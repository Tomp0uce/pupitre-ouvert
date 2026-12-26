// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import {
  analyzeRange,
  applyTargetClef,
  audioMidiShift,
  DEFAULT_TRANSCRIBE,
  netSemitones,
  transposedFifths,
  verovioTransposeInterval,
  type TranscribeConfig,
} from '../src/score/transcribe';
import type { PackNote } from '../src/pack/types';

const cfg = (patch: Partial<TranscribeConfig>): TranscribeConfig => ({ ...DEFAULT_TRANSCRIBE, ...patch });

describe('verovioTransposeInterval', () => {
  it('computes exact Verovio intervals for concert and Bb clarinet with octaves', () => {
    expect(verovioTransposeInterval(DEFAULT_TRANSCRIBE)).toBe('');
    expect(verovioTransposeInterval(cfg({ target: 'clarinet-bb' }))).toBe('+M2');
    expect(verovioTransposeInterval(cfg({ source: 'clarinet-bb', target: 'concert' }))).toBe('-M2');
    expect(verovioTransposeInterval(cfg({ source: 'clarinet-bb', target: 'clarinet-bb' }))).toBe('');
    expect(verovioTransposeInterval(cfg({ octave: 1 }))).toBe('+P8');
    expect(verovioTransposeInterval(cfg({ octave: -1 }))).toBe('-P8');
    expect(verovioTransposeInterval(cfg({ target: 'clarinet-bb', octave: 1 }))).toBe('+M9');
    expect(verovioTransposeInterval(cfg({ target: 'clarinet-bb', octave: -1 }))).toBe('-m7');
    expect(verovioTransposeInterval(cfg({ source: 'clarinet-bb', target: 'concert', octave: 1 }))).toBe('+m7');
    expect(verovioTransposeInterval(cfg({ source: 'clarinet-bb', target: 'concert', octave: -1 }))).toBe('-M9');
    // Enharmonic wrap: B major (5#) -> Bb clarinet uses +d3 (Db major, 5b) matching transposedFifths
    expect(verovioTransposeInterval(cfg({ target: 'clarinet-bb' }), 5)).toBe('+d3');
    expect(verovioTransposeInterval(cfg({ source: 'clarinet-bb', target: 'concert' }), -5)).toBe('-d3');
  });
});

describe('transposedFifths', () => {
  it('shifts key signatures and wraps enharmonically to [-6..+6]', () => {
    expect(transposedFifths(0, cfg({ target: 'clarinet-bb' }))).toBe(2); // C -> D
    expect(transposedFifths(-2, cfg({ target: 'clarinet-bb' }))).toBe(0); // Bb -> C
    expect(transposedFifths(5, cfg({ target: 'clarinet-bb' }))).toBe(-5); // B (5#) -> C#/Db (5b)
    expect(transposedFifths(2, cfg({ source: 'clarinet-bb', target: 'concert' }))).toBe(0);
  });
});

describe('applyTargetClef', () => {
  it('normalizes bass and tenor 8vb clefs to treble G2 for Bb clarinet', () => {
    const mei = `<?xml version="1.0"?>
<mei xmlns="http://www.music-encoding.org/ns/mei">
  <music><body><mdiv><score>
    <scoreDef><staffGrp><staffDef n="1" lines="5"><clef shape="F" line="4" dis="8"/></staffDef></staffGrp></scoreDef>
    <section><measure n="1"><staff n="1"><layer n="1"><clef shape="C" line="3"/><note xml:id="n1" pname="c" oct="4" dur="4"/></layer></staff></measure></section>
  </score></mdiv></body></music>
</mei>`;
    const out = applyTargetClef(mei, { sign: 'G', line: 2 });
    expect(out).toContain('clef.shape="G"');
    expect(out).toContain('clef.line="2"');
    expect(out).toContain('shape="G"');
    expect(out).toContain('line="2"');
    expect(out).not.toContain('dis="8"');
    expect(out).not.toContain('shape="F"');
    expect(out).not.toContain('shape="C"');
    // Mid-score clef was removed rather than redrawn as a redundant treble clef
    expect(out.match(/<clef\b/g)?.length).toBe(1);
  });
});

describe('analyzeRange', () => {
  const mk = (id: string, midi: number, part = 'B'): PackNote => ({ id, part, m: 0, t: 0, d: 500, midi });

  it('detects out-of-range bass notes on Bb clarinet and suggests +1 octave', () => {
    const notes = [mk('n1', 43), mk('n2', 48), mk('n3', 55)]; // G2, C3, G3 concert -> A2 (45), D3 (50), A3 (57) written
    const res = analyzeRange(notes, 'B', cfg({ target: 'clarinet-bb' }));
    expect(res.outLow).toBe(2); // 45 and 50 are below E3 (52)
    expect(res.outHigh).toBe(0);
    expect(res.outIds.has('n1')).toBe(true);
    expect(res.outIds.has('n2')).toBe(true);
    expect(res.outIds.has('n3')).toBe(false);
    expect(res.suggestedOctave).toBe(1); // +1 octave puts them at 57, 62, 69 (all comfortable!)
  });

  it('reports zero issues when notes fit comfortably', () => {
    const notes = [mk('n1', 60, 'S'), mk('n2', 67, 'S'), mk('n3', 72, 'S')];
    const res = analyzeRange(notes, 'S', cfg({ target: 'clarinet-bb' }));
    expect(res.outLow).toBe(0);
    expect(res.outHigh).toBe(0);
    expect(res.extreme).toBe(0);
    expect(res.suggestedOctave).toBe(0);
  });
});

describe('audioMidiShift', () => {
  it('keeps concert pitch by default and shifts followed part in written mode', () => {
    const bb = cfg({ target: 'clarinet-bb', audio: 'concert' });
    expect(audioMidiShift(bb, true)).toBe(0);
    expect(audioMidiShift(bb, false)).toBe(0);

    const bbWritten = cfg({ target: 'clarinet-bb', audio: 'written' });
    expect(audioMidiShift(bbWritten, true)).toBe(2);
    expect(audioMidiShift(bbWritten, false)).toBe(0);
    expect(netSemitones(bbWritten)).toBe(2);

    const fromBbConcert = cfg({ source: 'clarinet-bb', target: 'concert', audio: 'concert' });
    expect(audioMidiShift(fromBbConcert, true)).toBe(-2);
    expect(audioMidiShift(fromBbConcert, false)).toBe(-2);
  });

  it('supports Eb alto sax (+M6), F horn (+P5), bass-clef C (F4), and instrument-to-instrument combinations', () => {
    expect(verovioTransposeInterval(cfg({ target: 'sax-eb' }))).toBe('+M6');
    expect(transposedFifths(0, cfg({ target: 'sax-eb' }))).toBe(3); // C -> A major
    expect(verovioTransposeInterval(cfg({ target: 'horn-f' }))).toBe('+P5');
    expect(transposedFifths(0, cfg({ target: 'horn-f' }))).toBe(1); // C -> G major
    expect(verovioTransposeInterval(cfg({ target: 'bass-c' }))).toBe('');
    expect(verovioTransposeInterval(cfg({ source: 'sax-eb', target: 'clarinet-bb' }))).toBe('-P5');
    expect(verovioTransposeInterval(cfg({ source: 'clarinet-bb', target: 'horn-f' }))).toBe('+P4');
    // Written range check: concert C4-C5 on Eb alto sax -> written A4-A5 (0 out, suggest 0)
    const saxRange = analyzeRange(
      [
        { id: 'a', part: 'S', m: 0, t: 0, d: 500, midi: 60 },
        { id: 'b', part: 'S', m: 0, t: 500, d: 500, midi: 72 },
      ],
      'S',
      cfg({ target: 'sax-eb' }),
    );
    expect(saxRange.outLow).toBe(0);
    expect(saxRange.outHigh).toBe(0);
    expect(saxRange.suggestedOctave).toBe(0);
    // Movement-wide enharmonic consistency across key change (C -> E on Eb sax: +3 -> 3 and 7 vs -9 -> -9 and -5)
    const modFifths = [0, 4];
    expect(transposedFifths(0, cfg({ target: 'sax-eb' }), modFifths)).toBe(3);
    expect(transposedFifths(4, cfg({ target: 'sax-eb' }), modFifths)).toBe(7);
    expect(verovioTransposeInterval(cfg({ target: 'sax-eb' }), modFifths)).toBe('+M6');
    // Octave-only shift in C# major (7#) does not enharmonically respell the staff
    expect(verovioTransposeInterval(cfg({ octave: 1 }), 7)).toBe('+P8');
    expect(transposedFifths(7, cfg({ octave: 1 }))).toBe(7);
  });
});
