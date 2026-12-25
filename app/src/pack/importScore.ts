// Direct browser import of MusicXML (.musicxml, .xml, .mxl) and MEI (.mei) scores.
// Uses Verovio (WASM worker) to convert MusicXML -> MEI, generate the timemap, and resolve
// exact MIDI pitches (per-staff key signatures & time-ordered accidentals), then builds a
// standard Pupitre Pack stored in IndexedDB alongside .zip archives.
import { strFromU8, unzipSync } from 'fflate';
import { set } from './db';
import { check, summary, type StoredPack, type WorkSummary } from './unpack';
import { problems } from './validate';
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
    let entries: Record<string, Uint8Array>;
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      entries = unzipSync(buf);
    } catch {
      throw new Error(tt('Archive .mxl invalide : aucun fichier MusicXML trouvé.'));
    }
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
      .slice(0, 36) || 'partition'
  );
}

/** Deterministic 8-char hex FNV-1a hash so non-Latin or duplicate titles never overwrite each other. */
function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function isAccompName(name: string): boolean {
  return /\b(piano|klavier|orgue|organ|clavecin|harpsichord|harpe|harp|accomp)/i.test(name);
}

function clefFromAttrs(el: Element, m: number, prefix: string): Clef | null {
  const shape = el.getAttribute(`${prefix}shape`);
  const line = Number(el.getAttribute(`${prefix}line`));
  if (!shape || !Number.isFinite(line)) return null;
  const sign = shape === 'G' || shape === 'F' || shape === 'C' || shape === 'percussion' ? shape : 'G';
  const dis = el.getAttribute(`${prefix}dis`);
  const disPlace = el.getAttribute(`${prefix}dis.place`);
  let octave: number | undefined;
  if (dis === '8') octave = disPlace === 'above' ? 1 : -1;
  else if (dis === '15') octave = disPlace === 'above' ? 2 : -2;
  return octave ? { m, sign, line, octave } : { m, sign, line };
}

/** Strip Verovio repeat-pass suffix (`-rend2`, `-rend3`...) back to the base MEI xml:id. */
function baseXmlId(rawId: string): string {
  return rawId.replace(/-rend\d+$/, '');
}

/** Build a Pupitre Pack from canonical MEI + Verovio timemap + optional Verovio MIDI pitch map
 *  (pure, testable without IndexedDB). Always stores concert pitch (applying `trans.semi`). */
export function buildPackFromMei(
  mei: string,
  timemap: readonly TimemapEntry[],
  filename: string,
  verovioPitches?: Readonly<Record<string, number>>,
  sourceHashText?: string,
): Pack {
  const doc = new DOMParser().parseFromString(mei, 'application/xml');
  if (!doc.documentElement || doc.documentElement.localName === 'parsererror') {
    throw new Error(tt('Le fichier musical n’a pas pu être lu.'));
  }

  const fallbackTitle = filename.replace(SCORE_EXT, '').replace(/[_-]+/g, ' ').trim() || tt('Partition importée');
  const titleEl = doc.querySelector('work > title, titleStmt > title, pgHead title, rend[type="title"]');
  const title = titleEl?.textContent?.trim() || fallbackTitle;
  const compEl = doc.querySelector('persName[role="composer"], composer, respStmt persName');
  const composer = compEl?.textContent?.trim() || '';

  // 1. Parts, initial clefs, per-staff key signatures, and per-staff transpositions (`trans.semi`)
  const scoreDef = doc.querySelector('scoreDef');
  const staffDefs = scoreDef ? Array.from(scoreDef.querySelectorAll('staffDef')) : [];
  const staffToPart = new Map<string, string>();
  const staffTransSemi = new Map<string, number>();
  const staffFifths = new Map<string, number>();
  const parts: Part[] = [];
  const clefs: Record<string, Clef[]> = {};
  const seenStaves = new Set<string>();

  const defaultScoreFifths =
    parseKeySig(scoreDef?.getAttribute('keysig')) ??
    parseKeySig(scoreDef?.querySelector(':scope > keySig')?.getAttribute('sig')) ??
    0;

  const staffGrps = scoreDef ? Array.from(scoreDef.querySelectorAll('staffGrp')) : [];
  const bracedStaves = new Set<Element>();
  for (const grp of staffGrps) {
    const sym = grp.getAttribute('symbol') ?? grp.querySelector(':scope > grpSym')?.getAttribute('symbol');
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
    const tsVal = Number(sd.getAttribute('trans.semi'));
    if (Number.isFinite(tsVal) && tsVal !== 0) staffTransSemi.set(nStr, tsVal);
    const sf =
      parseKeySig(sd.getAttribute('keysig')) ??
      parseKeySig(sd.querySelector(':scope > keySig')?.getAttribute('sig')) ??
      defaultScoreFifths;
    staffFifths.set(nStr, sf);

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
    staffFifths.set('1', defaultScoreFifths);
  }

  // 2. Index timemap: support repeated passes (`-rend2`...) so repeats play instead of silence
  const measureTime = new Map<string, { t: number; q: number }>();
  const rawOn = new Map<string, number>();
  const rawOff = new Map<string, number>();
  const baseToRawIds = new Map<string, string[]>();
  let maxT = 0;

  for (const ev of timemap) {
    if (ev.tstamp > maxT) maxT = ev.tstamp;
    if (ev.measureOn) {
      const bm = baseXmlId(ev.measureOn);
      if (!measureTime.has(bm)) {
        measureTime.set(bm, { t: Math.round(ev.tstamp), q: ev.qstamp ?? 0 });
      }
    }
    if (ev.on) {
      for (const rawId of ev.on) {
        if (!rawOn.has(rawId)) {
          rawOn.set(rawId, Math.round(ev.tstamp));
          const base = baseXmlId(rawId);
          let list = baseToRawIds.get(base);
          if (!list) baseToRawIds.set(base, (list = []));
          list.push(rawId);
        }
      }
    }
    if (ev.off) {
      for (const rawId of ev.off) rawOff.set(rawId, Math.round(ev.tstamp));
    }
  }

  // 3. Initial score-level meter and concert key signature
  const firstStaffN = String(parts[0].staves[0] ?? 1);
  let curFifths = staffFifths.get(firstStaffN) ?? defaultScoreFifths;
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

  // 5. Walk scoreDef changes and measures in document order (handles key/meter changes even
  // when separated from the next measure by <sb/>, <pb/>, <ending>, etc.)
  const measures: Measure[] = [];
  const rawNotes: PackNote[] = [];
  let mIdx = 0;

  for (const node of Array.from(doc.querySelectorAll('scoreDef, measure'))) {
    if (node.localName === 'scoreDef') {
      if (node === scoreDef) continue;
      const f = parseKeySig(node.getAttribute('keysig')) ?? parseKeySig(node.querySelector(':scope > keySig')?.getAttribute('sig'));
      if (f !== null) {
        curFifths = f;
        for (const k of staffFifths.keys()) staffFifths.set(k, f);
      }
      for (const sd of Array.from(node.querySelectorAll('staffDef'))) {
        const sn = sd.getAttribute('n');
        const sf = parseKeySig(sd.getAttribute('keysig')) ?? parseKeySig(sd.querySelector(':scope > keySig')?.getAttribute('sig'));
        if (sn && sf !== null) staffFifths.set(sn, sf);
      }
      if (staffFifths.has(firstStaffN)) curFifths = staffFifths.get(firstStaffN)!;
      const mc = Number(node.getAttribute('meter.count') ?? node.querySelector('meterSig')?.getAttribute('count'));
      const mu = Number(node.getAttribute('meter.unit') ?? node.querySelector('meterSig')?.getAttribute('unit'));
      if (mc > 0 && mu > 0) curTs = [mc, mu];
      continue;
    }

    const mEl = node;
    const curMIdx = mIdx++;
    const mid = mEl.getAttribute('xml:id') ?? `m-${curMIdx + 1}`;
    const nLabel = mEl.getAttribute('n') ?? String(curMIdx + 1);
    const mt = measureTime.get(mid) ?? { t: measures.length ? measures[measures.length - 1].t : 0, q: 0 };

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

    for (const stEl of Array.from(mEl.getElementsByTagName('staff'))) {
      const stN = stEl.getAttribute('n') ?? '1';
      const partId = staffToPart.get(stN) ?? parts[0].id;
      const transSemi = staffTransSemi.get(stN) ?? 0;
      const ksMap = keySigAccids(staffFifths.get(stN) ?? curFifths);
      const barAcc = new Map<string, number>();

      // Mid-measure clef changes: a clef appearing AFTER notes in the bar is cautionary for curMIdx + 1
      let seenNoteInStaff = false;
      for (const el of Array.from(stEl.getElementsByTagName('*'))) {
        if (el.localName === 'note') seenNoteInStaff = true;
        else if (el.localName === 'clef') {
          const targetM = seenNoteInStaff ? curMIdx + 1 : curMIdx;
          const c = clefFromAttrs(el, targetM, '');
          if (c) (clefs[stN] ??= []).push(c);
        }
      }

      for (const nEl of Array.from(stEl.getElementsByTagName('note'))) {
        const id = nEl.getAttribute('xml:id');
        if (!id || tiePrev.has(id)) continue;
        const occurrences = baseToRawIds.get(id);
        if (!occurrences?.length) continue;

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

        // Prefer Verovio's exact resolved MIDI pitch (per-staff key sig + time-ordered accidentals);
        // fall back to local MEI calculation if unavailable (e.g. unit tests without Verovio map).
        let writtenMidi: number;
        let sp: string | undefined;
        if (verovioPitches && typeof verovioPitches[id] === 'number') {
          writtenMidi = verovioPitches[id];
          const expectedNat = (oct + 1) * 12 + PNAME_SEMI[pname];
          sp = transSemi === 0 ? spelledName(pname, writtenMidi - expectedNat) : undefined;
        } else {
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
          writtenMidi = (oct + 1) * 12 + PNAME_SEMI[pname] + acc;
          sp = transSemi === 0 ? spelledName(pname, acc) : undefined;
        }

        // Store concert pitch so transposing instruments sound in tune with the ensemble
        const midi = writtenMidi + transSemi;
        if (midi < 12 || midi > 120) continue;

        // Emit one PackNote per repeat pass (all sharing the base MEI xml:id)
        for (const rawStartId of occurrences) {
          const suffix = rawStartId.slice(id.length); // '' or '-rend2'...
          const tStart = rawOn.get(rawStartId)!;
          const rawEndId = `${curId}${suffix}`;
          const tEnd = rawOff.get(rawEndId) ?? rawOff.get(rawStartId) ?? tStart + 250;
          const d = Math.max(40, tEnd - tStart);
          const note: PackNote = {
            id,
            ...(chain.length > 1 ? { ids: chain } : {}),
            part: partId,
            m: curMIdx,
            t: tStart,
            d,
            midi,
            ...(sp ? { sp } : {}),
          };
          rawNotes.push(note);
          if (tStart + d > maxT) maxT = tStart + d;
        }
      }
    }
  }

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
    id: `score-${slugify(title)}-${shortHash(sourceHashText ?? mei)}`,
    title,
    composer,
    defaultPart: parts[0].id,
    movements: [mv],
    pages: [],
  };
  check(pack);
  const errs = problems(pack, { [mv.mei]: mei }, []);
  if (errs.length) throw new Error(errs.join('\n'));
  return pack;
}

/** Unroll MusicXML `<repeat>` and `<ending>` (1st/2nd endings) into linear playback order
 *  before Verovio converts to MEI, so both the scrolling voice lane and audio execute repeats
 *  faithfully. Non-MusicXML (MEI) or repeat-free scores are returned unchanged. */
export function unrollMusicXmlRepeats(xml: string): string {
  if (!/<score-partwise\b/i.test(xml) || !/<repeat\b/i.test(xml)) return xml;
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.querySelector('parsererror')) return xml;
  const parts = Array.from(doc.querySelectorAll('score-partwise > part'));
  if (!parts.length) return xml;
  const refMeasures = Array.from(parts[0].querySelectorAll(':scope > measure'));
  if (!refMeasures.length) return xml;

  // Analyze repeat & volta markers on the reference part
  const meta = refMeasures.map((m) => {
    let repeatStart = false;
    let repeatEnd = 0;
    const endings: number[] = [];
    for (const r of Array.from(m.querySelectorAll('barline > repeat'))) {
      const dir = (r.getAttribute('direction') ?? '').toLowerCase();
      if (dir === 'forward') repeatStart = true;
      else if (dir === 'backward') {
        const times = parseInt(r.getAttribute('times') ?? '2', 10);
        repeatEnd = Math.max(repeatEnd, Number.isFinite(times) && times >= 2 ? times : 2);
      }
    }
    for (const e of Array.from(m.querySelectorAll('barline > ending'))) {
      const type = (e.getAttribute('type') ?? '').toLowerCase();
      if (type === 'start' || type === 'stop' || type === 'discontinue') {
        for (const tok of (e.getAttribute('number') ?? '').split(/[,\s]+/)) {
          const n = parseInt(tok, 10);
          if (Number.isFinite(n) && n >= 1 && !endings.includes(n)) endings.push(n);
        }
      }
    }
    return { repeatStart, repeatEnd, endings };
  });

  // Propagate multi-measure ending spans from type="start" until type="stop"|"discontinue"
  let activeEnding: number[] | null = null;
  for (let i = 0; i < refMeasures.length; i++) {
    const m = refMeasures[i];
    const starts = Array.from(m.querySelectorAll('barline > ending[type="start"]'));
    const stops = Array.from(m.querySelectorAll('barline > ending[type="stop"], barline > ending[type="discontinue"]'));
    if (starts.length) {
      const nums: number[] = [];
      for (const e of starts) {
        for (const tok of (e.getAttribute('number') ?? '').split(/[,\s]+/)) {
          const n = parseInt(tok, 10);
          if (Number.isFinite(n) && n >= 1 && !nums.includes(n)) nums.push(n);
        }
      }
      activeEnding = nums.length ? nums : null;
    }
    if (activeEnding && !meta[i].endings.length) meta[i].endings = [...activeEnding];
    if (stops.length) activeEnding = null;
  }

  // Compute unfolded measure index sequence
  const seq: number[] = [];
  let i = 0;
  let repeatStart = 0;
  let passNum = 1;
  let inPostRepeatEnding = false;
  const playedRepeats = new Map<number, number>();
  const maxSteps = Math.max(refMeasures.length * 20, 200);
  let steps = 0;
  while (i < refMeasures.length) {
    if (++steps > maxSteps) return xml;
    const info = meta[i];
    if (inPostRepeatEnding && !info.endings.length) {
      passNum = 1;
      inPostRepeatEnding = false;
      repeatStart = i;
    }
    if (info.repeatStart && passNum === 1) repeatStart = i;
    if (info.endings.length && !info.endings.includes(passNum)) {
      i++;
      continue;
    }
    if (info.endings.length && passNum > 1) inPostRepeatEnding = true;
    seq.push(i);
    if (info.repeatEnd > 0) {
      const c = (playedRepeats.get(i) ?? 0) + 1;
      playedRepeats.set(i, c);
      if (c < info.repeatEnd) {
        i = repeatStart;
        passNum = c + 1;
        inPostRepeatEnding = false;
        continue;
      }
      passNum = 1;
      inPostRepeatEnding = false;
      repeatStart = i + 1;
    }
    i++;
  }

  if (seq.length === refMeasures.length && seq.every((idx, k) => idx === k)) return xml;

  // Rebuild every part with cloned measures in unfolded order
  for (const part of parts) {
    const orig = Array.from(part.querySelectorAll(':scope > measure'));
    if (orig.length !== refMeasures.length) continue;
    for (const m of orig) part.removeChild(m);
    seq.forEach((idx, outIdx) => {
      const clone = orig[idx].cloneNode(true) as Element;
      clone.setAttribute('number', String(outIdx + 1));
      // Strip repeat & ending tags so Verovio treats the unfolded score linearly
      for (const el of Array.from(clone.querySelectorAll('barline > repeat, barline > ending'))) {
        el.parentNode?.removeChild(el);
      }
      // On repeated copies of measure 0, avoid repeating initial <staves> / <clef>
      if (outIdx > 0 && idx === 0) {
        for (const el of Array.from(clone.querySelectorAll(':scope > attributes > staves, :scope > attributes > clef'))) {
          el.parentNode?.removeChild(el);
        }
      }
      part.appendChild(clone);
    });
  }
  return new XMLSerializer().serializeToString(doc);
}

/** Import a .musicxml, .xml, .mxl, or .mei file directly in the browser and store in IndexedDB. */
export async function importScoreFile(file: File): Promise<WorkSummary> {
  const raw = await readScoreText(file, file.name);
  const prepared = unrollMusicXmlRepeats(raw);
  let converted: { mei: string; timemap: TimemapEntry[]; pitches: Record<string, number> };
  try {
    converted = await renderer().importScore(prepared);
  } catch {
    throw new Error(tt('Le fichier musical n’a pas pu être lu.'));
  }
  const pack = buildPackFromMei(converted.mei, converted.timemap, file.name, converted.pitches, raw);
  const stored: StoredPack = {
    pack,
    texts: { [pack.movements[0].mei]: converted.mei },
    blobs: {},
  };
  const s = summary(pack);
  await set(`pack:${pack.id}`, stored);
  await set(`packmeta:${pack.id}`, s);
  return s;
}
