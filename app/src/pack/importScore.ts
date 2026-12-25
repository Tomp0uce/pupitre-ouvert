// Direct browser import of MusicXML (.musicxml, .xml, .mxl) and MEI (.mei) scores.
// Uses Verovio (WASM worker) to convert MusicXML -> MEI and generate the timemap, then builds
// a standard Pupitre Pack stored in IndexedDB alongside .zip archives.
import { strFromU8, unzipSync } from 'fflate';
import { set } from './db';
import { check, summary, type StoredPack, type WorkSummary } from './unpack';
import { PACK_MAJOR, type Clef, type Measure, type Movement, type Pack, type PackNote, type Part } from './types';
import { renderer, type TimemapEntry } from '../score/renderer';
import { tt } from '../i18n';

const SCORE_EXT = /\.(musicxml|xml|mxl|mei)$/i;
export function isScoreFile(name: string): boolean {
  return SCORE_EXT.test(name);
}

/** Extract MusicXML or MEI text from a user-selected file (handles compressed .mxl archives). */
export async function readScoreText(file: File | Blob, filename: string): Promise<string> {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.mxl')) {
    const buf = new Uint8Array(await file.arrayBuffer());
    const entries = unzipSync(buf);
    let rootPath: string | null = null;
    const containerBytes = entries['META-INF/container.xml'];
    if (containerBytes) {
      const cxml = strFromU8(containerBytes);
      const m = /full-path\s*=\s*["']([^"']+)["']/.exec(cxml);
      if (m) rootPath = m[1];
    }
    if (!rootPath) {
      rootPath = Object.keys(entries).find((k) => !k.startsWith('META-INF/') && /\.(musicxml|xml)$/i.test(k)) ?? null;
    }
    if (!rootPath || !entries[rootPath]) {
      throw new Error(tt('Archive .mxl invalide : aucun fichier MusicXML trouvé.'));
    }
    return strFromU8(entries[rootPath]);
  }
  return await file.text();
}

const PNAME_SEMI: Record<string, number> = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };
const PNAME_FR: Record<string, string> = { c: 'do', d: 're', e: 'mi', f: 'fa', g: 'sol', a: 'la', b: 'si' };
const ACCID_SEMI: Record<string, number> = { s: 1, f: -1, n: 0, ss: 2, x: 2, ff: -2 };
const SHARP_ORDER = ['f', 'c', 'g', 'd', 'a', 'e', 'b'];
const FLAT_ORDER = ['b', 'e', 'a', 'd', 'g', 'c', 'f'];
// Major tonic pitch class (0..11) for fifths -7..+7
const FIFTHS_TONIC = (f: number) => (((f * 7) % 12) + 12) % 12;

function parseKeySig(sig: string | null | undefined): number | null {
  if (!sig) return null;
  if (sig === '0') return 0;
  const m = /^(\d+)([sf])$/.exec(sig.trim());
  if (!m) return null;
  return m[2] === 's' ? Number(m[1]) : -Number(m[1]);
}

function keySigAccids(fifths: number): Record<string, number> {
  const out: Record<string, number> = {};
  if (fifths > 0) for (let i = 0; i < Math.min(7, fifths); i++) out[SHARP_ORDER[i]] = 1;
  else if (fifths < 0) for (let i = 0; i < Math.min(7, -fifths); i++) out[FLAT_ORDER[i]] = -1;
  return out;
}

function spelledName(pname: string, acc: number): string | undefined {
  const base = PNAME_FR[pname];
  if (!base) return undefined;
  if (acc === 1) return `${base}s`;
  if (acc === -1) return `${base}b`;
  if (acc === 0) return base;
  return undefined;
}

function slugify(s: string): string {
  return (
    s
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'partition'
  );
}

function isAccompName(name: string): boolean {
  return /\b(piano|klavier|orgue|organ|clavecin|harpsichord|harpe|harp|accomp)/i.test(name);
}

function attrOf(el: Element, name: string): string | null {
  return el.getAttribute(name);
}

function clefFromAttrs(el: Element, m: number, prefix: string): Clef | null {
  const shape = attrOf(el, `${prefix}shape`);
  const line = Number(attrOf(el, `${prefix}line`));
  if (!shape || !Number.isFinite(line)) return null;
  const sign = shape === 'G' || shape === 'F' || shape === 'C' || shape === 'percussion' ? shape : 'G';
  const dis = attrOf(el, `${prefix}dis`);
  const disPlace = attrOf(el, `${prefix}dis.place`);
  let octave: number | undefined;
  if (dis === '8') octave = disPlace === 'above' ? 1 : -1;
  else if (dis === '15') octave = disPlace === 'above' ? 2 : -2;
  return octave ? { m, sign, line, octave } : { m, sign, line };
}

/** Build a Pupitre Pack from canonical MEI + Verovio timemap (pure, testable without IndexedDB). */
export function buildPackFromMei(mei: string, timemap: readonly TimemapEntry[], filename: string): Pack {
  const doc = new DOMParser().parseFromString(mei, 'application/xml');
  if (!doc.documentElement || doc.documentElement.localName === 'parsererror') {
    throw new Error(tt('Le fichier musical n’a pas pu être lu.'));
  }

  const fallbackTitle = filename.replace(SCORE_EXT, '').replace(/[_-]+/g, ' ').trim() || tt('Partition importée');
  const titleEl = doc.querySelector('work > title, titleStmt > title, pgHead title, rend[type="title"]');
  const title = titleEl?.textContent?.trim() || fallbackTitle;
  const compEl = doc.querySelector('persName[role="composer"], composer, respStmt persName');
  const composer = compEl?.textContent?.trim() || '';

  // 1. Parts and initial clefs from scoreDef / staffDef
  const scoreDef = doc.querySelector('scoreDef');
  const staffDefs = Array.from(doc.querySelectorAll('scoreDef staffDef'));
  const staffToPart = new Map<string, string>();
  const parts: Part[] = [];
  const clefs: Record<string, Clef[]> = {};
  const seenStaves = new Set<string>();

  // Group braced grand staves (e.g. Piano) into one Part
  const staffGrps = Array.from(doc.querySelectorAll('scoreDef staffGrp'));
  const bracedStaves = new Set<Element>();
  for (const grp of staffGrps) {
    const sym = grp.getAttribute('symbol');
    const directDefs = Array.from(grp.children).filter((c) => c.localName === 'staffDef');
    if (sym === 'brace' && directDefs.length >= 2) {
      const nums = directDefs.map((d) => Number(d.getAttribute('n'))).filter((n) => Number.isFinite(n));
      if (!nums.length) continue;
      for (const d of directDefs) bracedStaves.add(d);
      const rawName =
        grp.querySelector(':scope > label')?.textContent?.trim() ||
        directDefs[0].querySelector(':scope > label')?.textContent?.trim() ||
        directDefs[0].getAttribute('label')?.trim() ||
        'Piano';
      const id = `P${parts.length + 1}`;
      parts.push({ id, name: rawName, sourceName: rawName, kind: 'accomp', staves: nums });
      for (const n of nums) {
        staffToPart.set(String(n), id);
        seenStaves.add(String(n));
      }
    }
  }

  for (const sd of staffDefs) {
    const nStr = sd.getAttribute('n') ?? '1';
    const n = Number(nStr) || 1;
    const c = clefFromAttrs(sd, 0, 'clef.') ?? (sd.querySelector('clef') ? clefFromAttrs(sd.querySelector('clef')!, 0, '') : null);
    if (c) clefs[nStr] = [c];
    if (bracedStaves.has(sd) || seenStaves.has(nStr)) continue;
    seenStaves.add(nStr);
    const rawName =
      sd.querySelector(':scope > label')?.textContent?.trim() ||
      sd.getAttribute('label')?.trim() ||
      sd.querySelector(':scope > labelAbbr')?.textContent?.trim() ||
      `${tt('Partie')} ${n}`;
    const id = `P${parts.length + 1}`;
    parts.push({
      id,
      name: rawName,
      sourceName: rawName,
      kind: isAccompName(rawName) ? 'accomp' : 'voice',
      staves: [n],
    });
    staffToPart.set(nStr, id);
  }

  if (!parts.length) {
    parts.push({ id: 'P1', name: tt('Partie 1'), sourceName: 'Part 1', kind: 'voice', staves: [1] });
    staffToPart.set('1', 'P1');
  }

  // 2. Index timemap by measure id and note id
  const measureTime = new Map<string, { t: number; q: number }>();
  const noteOn = new Map<string, number>();
  const noteOff = new Map<string, number>();
  let maxT = 0;

  for (const ev of timemap) {
    if (ev.tstamp > maxT) maxT = ev.tstamp;
    if (ev.measureOn && !measureTime.has(ev.measureOn)) {
      measureTime.set(ev.measureOn, { t: Math.round(ev.tstamp), q: ev.qstamp ?? 0 });
    }
    if (ev.on) {
      for (const id of ev.on) if (!noteOn.has(id)) noteOn.set(id, Math.round(ev.tstamp));
    }
    if (ev.off) {
      for (const id of ev.off) noteOff.set(id, Math.round(ev.tstamp));
    }
  }

  // 3. Initial key signature & meter from scoreDef
  let curFifths =
    parseKeySig(scoreDef?.getAttribute('keysig')) ??
    parseKeySig(scoreDef?.querySelector('keySig')?.getAttribute('sig')) ??
    parseKeySig(staffDefs[0]?.getAttribute('keysig')) ??
    parseKeySig(staffDefs[0]?.querySelector('keySig')?.getAttribute('sig')) ??
    0;
  let curTs: [number, number] = [
    Number(scoreDef?.getAttribute('meter.count') ?? scoreDef?.querySelector('meterSig')?.getAttribute('count') ?? 4) || 4,
    Number(scoreDef?.getAttribute('meter.unit') ?? scoreDef?.querySelector('meterSig')?.getAttribute('unit') ?? 4) || 4,
  ];

  // 4. Tie graph: map startid -> endid so tied notes merge into one sustained sound
  const tieNext = new Map<string, string>();
  const tiePrev = new Set<string>();
  for (const tie of Array.from(doc.getElementsByTagName('tie'))) {
    const s = (tie.getAttribute('startid') ?? '').replace(/^#/, '');
    const e = (tie.getAttribute('endid') ?? '').replace(/^#/, '');
    if (s && e) {
      tieNext.set(s, e);
      tiePrev.add(e);
    }
  }

  // 5. Walk measures and notes
  const measureEls = Array.from(doc.getElementsByTagName('measure'));
  const measures: Measure[] = [];
  const rawNotes: PackNote[] = [];

  measureEls.forEach((mEl, mIdx) => {
    const mid = mEl.getAttribute('xml:id') ?? `m-${mIdx + 1}`;
    const nLabel = mEl.getAttribute('n') ?? String(mIdx + 1);
    const mt = measureTime.get(mid) ?? { t: measures.length ? measures[measures.length - 1].t : 0, q: 0 };

    // Check for preceding scoreDef changes inside section
    const prevEl = mEl.previousElementSibling;
    if (prevEl?.localName === 'scoreDef') {
      const f = parseKeySig(prevEl.getAttribute('keysig')) ?? parseKeySig(prevEl.querySelector('keySig')?.getAttribute('sig'));
      if (f !== null) curFifths = f;
      const mc = Number(prevEl.getAttribute('meter.count') ?? prevEl.querySelector('meterSig')?.getAttribute('count'));
      const mu = Number(prevEl.getAttribute('meter.unit') ?? prevEl.querySelector('meterSig')?.getAttribute('unit'));
      if (mc > 0 && mu > 0) curTs = [mc, mu];
    }

    measures.push({
      id: mid,
      n: nLabel,
      t: mt.t,
      q: mt.q,
      mark: null,
      tonic: FIFTHS_TONIC(curFifths),
      minor: false,
      fifths: curFifths,
      ts: [curTs[0], curTs[1]],
    });

    const ksMap = keySigAccids(curFifths);
    for (const stEl of Array.from(mEl.getElementsByTagName('staff'))) {
      const stN = stEl.getAttribute('n') ?? '1';
      const partId = staffToPart.get(stN) ?? parts[0].id;
      const barAcc = new Map<string, number>();

      // Mid-measure clef changes
      for (const cEl of Array.from(stEl.getElementsByTagName('clef'))) {
        const c = clefFromAttrs(cEl, mIdx, '');
        if (c) (clefs[stN] ??= []).push(c);
      }

      for (const nEl of Array.from(stEl.getElementsByTagName('note'))) {
        const id = nEl.getAttribute('xml:id');
        if (!id || tiePrev.has(id)) continue;
        const tStart = noteOn.get(id);
        if (tStart === undefined) continue;

        const pname = (nEl.getAttribute('pname') ?? '').toLowerCase();
        const oct = Number(nEl.getAttribute('oct'));
        if (!(pname in PNAME_SEMI) || !Number.isFinite(oct)) continue;

        // Follow tie chain for full duration and linked xml:ids
        const chain = [id];
        let curId = id;
        while (tieNext.has(curId)) {
          const nxt = tieNext.get(curId)!;
          if (chain.includes(nxt)) break;
          chain.push(nxt);
          curId = nxt;
        }
        const tEnd = noteOff.get(curId) ?? noteOff.get(id) ?? tStart + 250;
        const d = Math.max(40, tEnd - tStart);

        // Determine accidental: explicit accid.ges -> child <accid accid.ges/accid> -> bar accidental -> key signature
        const accEl = nEl.querySelector('accid');
        const rawAcc =
          nEl.getAttribute('accid.ges') ??
          accEl?.getAttribute('accid.ges') ??
          nEl.getAttribute('accid') ??
          accEl?.getAttribute('accid');
        let acc: number;
        const pitchKey = `${pname}${oct}`;
        if (rawAcc && rawAcc in ACCID_SEMI) {
          acc = ACCID_SEMI[rawAcc];
          barAcc.set(pitchKey, acc);
        } else if (barAcc.has(pitchKey)) {
          acc = barAcc.get(pitchKey)!;
        } else {
          acc = ksMap[pname] ?? 0;
        }

        const midi = (oct + 1) * 12 + PNAME_SEMI[pname] + acc;
        if (midi < 12 || midi > 120) continue;

        const sp = spelledName(pname, acc);
        const note: PackNote = {
          id,
          ...(chain.length > 1 ? { ids: chain } : {}),
          part: partId,
          m: mIdx,
          t: tStart,
          d,
          midi,
          ...(sp ? { sp } : {}),
        };
        rawNotes.push(note);
        if (tStart + d > maxT) maxT = tStart + d;
      }
    }
  });

  if (!measures.length) {
    throw new Error(tt('Aucune mesure trouvée dans ce fichier.'));
  }

  rawNotes.sort((a, b) => a.t - b.t || a.midi - b.midi);
  const durationMs = Math.max(Math.round(maxT), measures[measures.length - 1].t + 500);
  const mvId = 'm1';
  const mv: Movement = {
    id: mvId,
    title,
    mei: `${mvId}.mei`,
    parts,
    lyricLines: [],
    measures,
    notes: rawNotes,
    durationMs,
    clefs,
  };

  const pack: Pack = {
    version: PACK_MAJOR,
    id: `score-${slugify(title)}`,
    title,
    composer,
    defaultPart: parts[0].id,
    movements: [mv],
    pages: [],
  };
  check(pack);
  return pack;
}

/** Import a .musicxml, .xml, .mxl, or .mei file directly in the browser and store in IndexedDB. */
export async function importScoreFile(file: File): Promise<WorkSummary> {
  const raw = await readScoreText(file, file.name);
  const { mei, timemap } = await renderer().importScore(raw);
  const pack = buildPackFromMei(mei, timemap, file.name);
  const stored: StoredPack = {
    pack,
    texts: { [pack.movements[0].mei]: mei },
    blobs: {},
  };
  const s = summary(pack);
  await set(`pack:${pack.id}`, stored);
  await set(`packmeta:${pack.id}`, s);
  return s;
}
