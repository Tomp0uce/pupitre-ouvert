// Instrument transcription & transposition: extensible instrument catalog, exact Verovio interval
// calculation, MEI clef normalization, tessitura (playable range) analysis, and audio pitch shift.
import type { Clef, PackNote } from '../pack/types';
import { ttKey } from '../i18n';

export type InstrumentId = 'concert' | 'clarinet-bb' | 'sax-eb' | 'horn-f' | 'bass-c';
export type AudioPitchMode = 'concert' | 'written';

export interface InstrumentRange {
  /** Lowest playable written MIDI pitch. */
  min: number;
  /** Highest playable written MIDI pitch. */
  max: number;
  /** Comfortable low written MIDI pitch. */
  comfortMin: number;
  /** Comfortable high written MIDI pitch. */
  comfortMax: number;
}

export interface InstrumentProfile {
  id: InstrumentId;
  /** Full name in French (passed through tt()). */
  label: string;
  /** Compact label for the lane header pill (passed through tt()). */
  shortLabel: string;
  /** Short musical hint in French (passed through tt()). */
  hint: string;
  /** Written pitch minus concert pitch in semitones (+2 for Bb clarinet: written C4 sounds Bb3). */
  semitones: number;
  /** Diatonic steps up from concert pitch (1 = 2nd for Bb clarinet). */
  diatonicSteps: number;
  /** Key signature shift in fifths from concert pitch (+2 sharps for Bb clarinet). */
  fifthsDelta: number;
  /** Target clef when transcribing to this instrument (null = keep the score's clef). */
  clef: { sign: 'G' | 'F' | 'C'; line: number } | null;
  /** Playable and comfortable written range (null = no range check). */
  range: InstrumentRange | null;
}

/** Extensible catalog of instruments. Adding new transposing instruments (e.g. alto sax Eb,
 *  trumpet Bb, horn F, viola C3) only requires appending entries here and updating InstrumentId. */
export const INSTRUMENT_PROFILES: readonly InstrumentProfile[] = [
  {
    id: 'concert',
    label: ttKey('Original (Ut)'),
    shortLabel: ttKey('Ut'),
    hint: ttKey('Hauteur réelle, clé d’origine'),
    semitones: 0,
    diatonicSteps: 0,
    fifthsDelta: 0,
    clef: null,
    range: null,
  },
  {
    id: 'clarinet-bb',
    label: ttKey('Clarinette Si♭'),
    shortLabel: ttKey('Clar. Si♭'),
    hint: ttKey('+1 ton · clé de Sol · Mi2–Do6'),
    semitones: 2,
    diatonicSteps: 1,
    fifthsDelta: 2,
    clef: { sign: 'G', line: 2 },
    // Standard Boehm Bb clarinet written range: E3 (52) to C7 (96); comfortable G3 (55) to C6 (84, altissimo starts at C#6 = 85)
    range: { min: 52, max: 96, comfortMin: 55, comfortMax: 84 },
  },
  {
    id: 'sax-eb',
    label: ttKey('Saxophone Alto Mi♭'),
    shortLabel: ttKey('Saxo Mi♭'),
    hint: ttKey('+sixte maj. · clé de Sol · Si♭2–Fa5'),
    semitones: 9,
    diatonicSteps: 5,
    fifthsDelta: 3,
    clef: { sign: 'G', line: 2 },
    // Standard Eb alto saxophone written range: Bb3 (58) to F6 (89); comfortable C4 (60) to C6 (84)
    range: { min: 58, max: 89, comfortMin: 60, comfortMax: 84 },
  },
  {
    id: 'horn-f',
    label: ttKey('Cor en Fa'),
    shortLabel: ttKey('Cor Fa'),
    hint: ttKey('+quinte · clé de Sol · Fa♯1–Do5'),
    semitones: 7,
    diatonicSteps: 4,
    fifthsDelta: 1,
    clef: { sign: 'G', line: 2 },
    // Standard F horn written range: F#2 (42) to C6 (84); comfortable G3 (55) to G5 (79)
    range: { min: 42, max: 84, comfortMin: 55, comfortMax: 79 },
  },
  {
    id: 'bass-c',
    label: ttKey('Violoncelle / Basson (Ut)'),
    shortLabel: ttKey('Clé de Fa'),
    hint: ttKey('Ut · clé de Fa · Do1–La3'),
    semitones: 0,
    diatonicSteps: 0,
    fifthsDelta: 0,
    clef: { sign: 'F', line: 4 },
    // Bass-clef concert range (cello / bassoon / trombone): C2 (36) to A4 (69); comfortable C2 (36) to E4 (64)
    range: { min: 36, max: 69, comfortMin: 36, comfortMax: 64 },
  },
];

const BY_ID = new Map<InstrumentId, InstrumentProfile>(INSTRUMENT_PROFILES.map((p) => [p.id, p]));

export function instrumentProfile(id: InstrumentId): InstrumentProfile {
  return BY_ID.get(id) ?? INSTRUMENT_PROFILES[0];
}

export function isInstrumentId(v: unknown): v is InstrumentId {
  return typeof v === 'string' && BY_ID.has(v as InstrumentId);
}

export interface TranscribeConfig {
  source: InstrumentId;
  target: InstrumentId;
  octave: number; // -2..2
  audio: AudioPitchMode;
}

export const DEFAULT_TRANSCRIBE: TranscribeConfig = {
  source: 'concert',
  target: 'concert',
  octave: 0,
  audio: 'concert',
};

export function clampOctave(v: unknown): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(-2, Math.min(2, n)) : 0;
}

export function isTranscribeActive(cfg: TranscribeConfig): boolean {
  return cfg.source !== 'concert' || cfg.target !== 'concert' || cfg.octave !== 0;
}

/** Net written transposition in semitones (written_target - written_source + octave * 12). */
export function netSemitones(cfg: TranscribeConfig): number {
  const src = instrumentProfile(cfg.source);
  const dst = instrumentProfile(cfg.target);
  return dst.semitones - src.semitones + cfg.octave * 12;
}

/** Net key signature shift in fifths. */
export function netFifthsDelta(cfg: TranscribeConfig): number {
  const src = instrumentProfile(cfg.source);
  const dst = instrumentProfile(cfg.target);
  return dst.fifthsDelta - src.fifthsDelta;
}

/** Choose one consistent fifths shift (`delta`, `delta - 12`, or `delta + 12`) across all
 *  measures of a movement, minimizing the largest |fifths| so the Verovio staff and the header
 *  key signature always agree even across mid-score key changes. Returns 0 when fifthsDelta === 0. */
export function movementFifthsShift(cfg: TranscribeConfig, allFifths: readonly number[] | number = 0): number {
  const delta = netFifthsDelta(cfg);
  if (delta === 0) return 0;
  const list = typeof allFifths === 'number' ? [allFifths] : allFifths.length ? allFifths : [0];
  const unique = [...new Set(list)];
  let best = delta;
  let bestScore = Infinity;
  for (const cand of [delta, delta - 12, delta + 12]) {
    const worst = Math.max(...unique.map((f) => Math.abs(f + cand)));
    // Prefer the canonical shift `delta` when it already stays within [-6..+6]
    const score = worst * 100 + (cand === delta ? 0 : 1);
    if (score < bestScore) {
      bestScore = score;
      best = cand;
    }
  }
  return best;
}

/** Transposed key signature fifths using the movement-wide enharmonic shift (unchanged if shift = 0). */
export function transposedFifths(origFifths: number, cfg: TranscribeConfig, allFifths?: readonly number[]): number {
  const shift = movementFifthsShift(cfg, allFifths ?? origFifths);
  return origFifths + shift;
}

// Major / perfect semitone distances within one octave for diatonic steps 0..6 (1st..7th)
const BASE_SEMI = [0, 2, 4, 5, 7, 9, 11];
const IS_PERFECT = [true, false, false, true, true, false, false];

/** Exact Verovio `transpose` interval string (e.g. "+M2", "-M2", "+d3", "+M9", "-m7", "+P8"),
 *  or "" when no pitch transposition is needed. Uses the movement-wide enharmonic shift so
 *  Verovio's staff and the header key signature always agree across key changes. */
export function verovioTransposeInterval(cfg: TranscribeConfig, origFifths: number | readonly number[] = 0): string {
  const src = instrumentProfile(cfg.source);
  const dst = instrumentProfile(cfg.target);
  const deltaSemi = dst.semitones - src.semitones + cfg.octave * 12;
  let deltaDiatonic = dst.diatonicSteps - src.diatonicSteps + cfg.octave * 7;
  if (deltaSemi === 0 && deltaDiatonic === 0) return '';

  const rawDelta = dst.fifthsDelta - src.fifthsDelta;
  const chosenShift = movementFifthsShift(cfg, origFifths);
  if (chosenShift < rawDelta) deltaDiatonic += 1;
  else if (chosenShift > rawDelta) deltaDiatonic -= 1;

  const sign = deltaSemi >= 0 ? '+' : '-';
  const s = Math.abs(deltaSemi);
  const d = Math.abs(deltaDiatonic);
  const octaves = Math.floor(d / 7);
  const step = d % 7;
  const expectedSemi = octaves * 12 + BASE_SEMI[step];
  const diff = s - expectedSemi;

  let quality: string;
  if (IS_PERFECT[step]) {
    if (diff === 0) quality = 'P';
    else if (diff === 1) quality = 'A';
    else if (diff === -1) quality = 'd';
    else quality = 'P';
  } else {
    if (diff === 0) quality = 'M';
    else if (diff === -1) quality = 'm';
    else if (diff === 1) quality = 'A';
    else if (diff === -2) quality = 'd';
    else quality = 'M';
  }
  return `${sign}${quality}${d + 1}`;
}

/** MIDI shift to apply to audio playback for a given part. */
export function audioMidiShift(cfg: TranscribeConfig, isFollowedPart: boolean): number {
  const src = instrumentProfile(cfg.source);
  if (cfg.audio === 'written' && isFollowedPart) {
    return netSemitones(cfg);
  }
  // Concert pitch: undo any source transposition so all parts sound in concert pitch
  return src.semitones === 0 ? 0 : -src.semitones;
}

/** Target clef override when transcribing, or null to keep the score's original clef. */
export function targetClefOf(cfg: TranscribeConfig): Clef | null {
  const dst = instrumentProfile(cfg.target);
  if (!dst.clef) return null;
  return { m: 0, sign: dst.clef.sign, line: dst.clef.line };
}

/** Rewrite all clefs in a filtered single-part MEI to the target instrument's clef (e.g. G2 treble
 *  clef for Bb clarinet, removing tenor 8vb displacement or bass/C clefs). */
export function applyTargetClef(mei: string, clef: Pick<Clef, 'sign' | 'line'> | null): string {
  if (!clef) return mei;
  const doc = new DOMParser().parseFromString(mei, 'application/xml');
  if (!doc.documentElement || doc.documentElement.localName === 'parsererror') return mei;

  for (const el of Array.from(doc.getElementsByTagName('staffDef'))) {
    el.setAttribute('clef.shape', clef.sign);
    el.setAttribute('clef.line', String(clef.line));
    el.removeAttribute('clef.dis');
    el.removeAttribute('clef.dis.place');
  }
  // Update clefs inside <staffDef>; remove mid-score <clef> changes so Verovio doesn't redraw
  // redundant treble clefs wherever the original part switched clefs.
  for (const el of Array.from(doc.getElementsByTagName('clef'))) {
    if (el.parentElement?.localName === 'staffDef') {
      el.setAttribute('shape', clef.sign);
      el.setAttribute('line', String(clef.line));
      el.removeAttribute('dis');
      el.removeAttribute('dis.place');
    } else {
      el.remove();
    }
  }
  return new XMLSerializer().serializeToString(doc);
}

export interface RangeAnalysis {
  total: number;
  outLow: number;
  outHigh: number;
  extreme: number;
  /** MEI note xml:ids outside playable range. */
  outIds: Set<string>;
  /** MEI note xml:ids in playable but extreme register (altissimo / lowest semitones). */
  extremeIds: Set<string>;
  minWritten: number | null;
  maxWritten: number | null;
  /** Optimal octave shift (-2..2) that minimizes out-of-range notes, then extreme notes. */
  suggestedOctave: number;
}

function evalOctave(midis: readonly number[], baseSemi: number, oct: number, range: InstrumentRange) {
  const shift = baseSemi + oct * 12;
  let out = 0;
  let extreme = 0;
  for (const m of midis) {
    const w = m + shift;
    if (w < range.min || w > range.max) out++;
    else if (w < range.comfortMin || w > range.comfortMax) extreme++;
  }
  return { out, extreme };
}

/** Analyze written tessitura for the followed part against the target instrument's playable range. */
export function analyzeRange(notes: readonly PackNote[], partId: string, cfg: TranscribeConfig): RangeAnalysis {
  const dst = instrumentProfile(cfg.target);
  const src = instrumentProfile(cfg.source);
  const outIds = new Set<string>();
  const extremeIds = new Set<string>();
  const partNotes = notes.filter((n) => n.part === partId);

  if (!partNotes.length || !dst.range) {
    return {
      total: partNotes.length,
      outLow: 0,
      outHigh: 0,
      extreme: 0,
      outIds,
      extremeIds,
      minWritten: null,
      maxWritten: null,
      suggestedOctave: cfg.octave,
    };
  }

  const shift = netSemitones(cfg);
  const range = dst.range;
  let outLow = 0;
  let outHigh = 0;
  let extreme = 0;
  let minWritten = Infinity;
  let maxWritten = -Infinity;

  for (const n of partNotes) {
    const w = n.midi + shift;
    if (w < minWritten) minWritten = w;
    if (w > maxWritten) maxWritten = w;
    const ids = n.ids ?? [n.id];
    if (w < range.min) {
      outLow++;
      for (const id of ids) outIds.add(id);
    } else if (w > range.max) {
      outHigh++;
      for (const id of ids) outIds.add(id);
    } else if (w < range.comfortMin || w > range.comfortMax) {
      extreme++;
      for (const id of ids) extremeIds.add(id);
    }
  }

  // Find best octave in -2..2
  const baseSemi = dst.semitones - src.semitones;
  const midis = partNotes.map((n) => n.midi);
  let bestOct = 0;
  let bestScore = evalOctave(midis, baseSemi, 0, range);
  for (const oct of [-1, 1, -2, 2]) {
    const sc = evalOctave(midis, baseSemi, oct, range);
    if (
      sc.out < bestScore.out ||
      (sc.out === bestScore.out && sc.extreme < bestScore.extreme) ||
      (sc.out === bestScore.out && sc.extreme === bestScore.extreme && Math.abs(oct) < Math.abs(bestOct))
    ) {
      bestOct = oct;
      bestScore = sc;
    }
  }

  return {
    total: partNotes.length,
    outLow,
    outHigh,
    extreme,
    outIds,
    extremeIds,
    minWritten,
    maxWritten,
    suggestedOctave: bestOct,
  };
}
