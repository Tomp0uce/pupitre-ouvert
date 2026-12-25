// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { buildPackFromMei, isScoreFile, readScoreText, unrollMusicXmlRepeats } from '../src/pack/importScore';
import type { TimemapEntry } from '../src/score/renderer';

const SAMPLE_MEI = `<?xml version="1.0" encoding="UTF-8"?>
<mei xmlns="http://www.music-encoding.org/ns/mei">
  <meiHead>
    <fileDesc><titleStmt><title>Étude en Ré</title><respStmt><persName role="composer">Test Composer</persName></respStmt></titleStmt></fileDesc>
  </meiHead>
  <music><body><mdiv><score>
    <scoreDef>
      <keySig sig="2s"/>
      <meterSig count="4" unit="4"/>
      <staffGrp>
        <staffDef n="1" lines="5"><clef shape="G" line="2"/><label>Clarinette</label></staffDef>
      </staffGrp>
    </scoreDef>
    <section>
      <measure xml:id="m1" n="1">
        <staff n="1"><layer n="1">
          <note xml:id="n1" pname="d" oct="4" dur="4"></note>
          <note xml:id="n2" pname="f" oct="4" dur="4"></note>
          <note xml:id="n3" pname="a" oct="4" dur="2"></note>
        </layer></staff>
      </measure>
    </section>
  </score></mdiv></body></music>
</mei>`;

const SAMPLE_TIMEMAP: TimemapEntry[] = [
  { tstamp: 0, qstamp: 0, measureOn: 'm1', on: ['n1'] },
  { tstamp: 500, qstamp: 1, off: ['n1'], on: ['n2'] },
  { tstamp: 1000, qstamp: 2, off: ['n2'], on: ['n3'] },
  { tstamp: 2000, qstamp: 4, off: ['n3'] },
];

describe('importScore', () => {
  it('recognizes MusicXML, MXL and MEI file extensions', () => {
    expect(isScoreFile('piece.musicxml')).toBe(true);
    expect(isScoreFile('piece.XML')).toBe(true);
    expect(isScoreFile('piece.mxl')).toBe(true);
    expect(isScoreFile('piece.mei')).toBe(true);
    expect(isScoreFile('pack.zip')).toBe(false);
  });

  it('extracts root MusicXML from a compressed .mxl archive', async () => {
    const xml = '<score-partwise version="3.1"/>';
    const container = '<?xml version="1.0"?><container><rootfiles><rootfile full-path="score.musicxml"/></rootfiles></container>';
    const bytes = zipSync({
      'META-INF/container.xml': strToU8(container),
      'score.musicxml': strToU8(xml),
    });
    const blob = new Blob([bytes as Uint8Array<ArrayBuffer>]);
    expect(await readScoreText(blob, 'test.mxl')).toBe(xml);
  });

  it('builds a valid Pupitre Pack from MEI and timemap with key signature accidentals', () => {
    const pack = buildPackFromMei(SAMPLE_MEI, SAMPLE_TIMEMAP, 'etude.musicxml');
    expect(pack.title).toBe('Étude en Ré');
    expect(pack.composer).toBe('Test Composer');
    expect(pack.movements).toHaveLength(1);
    const mv = pack.movements[0];
    expect(mv.parts[0].name).toBe('Clarinette');
    expect(mv.measures[0].fifths).toBe(2);
    expect(mv.notes).toHaveLength(3);
    // D4 = 62, F#4 (from 2s key signature) = 66, A4 = 69
    expect(mv.notes.map((n) => n.midi)).toEqual([62, 66, 69]);
    expect(mv.notes[1].sp).toBe('fas');
    expect(mv.durationMs).toBe(2000);
  });

  it('handles multi-staff keys, transposing instruments, repeats (-rend2), ties, cautionary clefs, and non-Latin titles', () => {
    const multiMei = `<?xml version="1.0" encoding="UTF-8"?>
<mei xmlns="http://www.music-encoding.org/ns/mei">
  <meiHead><fileDesc><titleStmt><title>Вокализ</title></titleStmt></fileDesc></meiHead>
  <music><body><mdiv><score>
    <scoreDef>
      <meterSig count="4" unit="4"/>
      <staffGrp>
        <staffDef n="1" lines="5"><label>Clarinette Si♭</label><clef shape="G" line="2"/><keySig sig="2s"/></staffDef>
        <staffDef n="2" lines="5"><label>Violon</label><clef shape="G" line="2"/><keySig sig="0"/></staffDef>
      </staffGrp>
    </scoreDef>
    <section>
      <measure xml:id="m1" n="1">
        <staff n="1"><layer n="1">
          <note xml:id="c1" pname="d" oct="4" dur="2"/>
          <note xml:id="c2" pname="d" oct="4" dur="2"/>
          <clef shape="F" line="4"/>
        </layer></staff>
        <staff n="2"><layer n="1">
          <note xml:id="v1" pname="f" oct="4" dur="1"/>
        </layer></staff>
        <tie startid="#c1" endid="#c2"/>
      </measure>
    </section>
  </score></mdiv></body></music>
</mei>`;
    const tm: TimemapEntry[] = [
      { tstamp: 0, qstamp: 0, measureOn: 'm1', on: ['c1', 'v1'] },
      { tstamp: 1000, qstamp: 2, off: ['c1'], on: ['c2'] },
      { tstamp: 2000, qstamp: 4, off: ['c2', 'v1'], measureOn: 'm1-rend2', on: ['c1-rend2', 'v1-rend2'] },
      { tstamp: 3000, qstamp: 6, off: ['c1-rend2'], on: ['c2-rend2'] },
      { tstamp: 4000, qstamp: 8, off: ['c2-rend2', 'v1-rend2'] },
    ];
    const pack1 = buildPackFromMei(multiMei, tm, 'vokaliz.musicxml', { c1: 62, c2: 62, v1: 65 });
    const pack2 = buildPackFromMei(multiMei.replace('Вокализ', 'Калинка'), tm, 'kalinka.musicxml', { c1: 62, c2: 62, v1: 65 });

    // Non-Latin titles get distinct hashed IDs
    expect(pack1.id).not.toBe(pack2.id);
    // Violin keeps F4 natural (65), not Clarinet's F# (66)
    const vNotes = pack1.movements[0].notes.filter((n) => n.part === 'P2');
    expect(vNotes.map((n) => n.midi)).toEqual([65, 65]);
    // Repeats emit both passes (t=0 and t=2000) with tied duration 2000 ms
    const cNotes = pack1.movements[0].notes.filter((n) => n.part === 'P1');
    expect(cNotes).toHaveLength(2);
    expect(cNotes[0]).toMatchObject({ id: 'c1', ids: ['c1', 'c2'], t: 0, d: 2000 });
    expect(cNotes[1]).toMatchObject({ id: 'c1', ids: ['c1', 'c2'], t: 2000, d: 2000 });
    // Cautionary clef after notes in bar 0 is recorded for bar 1
    expect(pack1.movements[0].clefs?.['1']).toEqual([
      { m: 0, sign: 'G', line: 2 },
      { m: 1, sign: 'F', line: 4 },
    ]);
  });

  it('tracks mid-score key changes even when separated from the next measure by a system break', () => {
    const mei = `<?xml version="1.0" encoding="UTF-8"?>
<mei xmlns="http://www.music-encoding.org/ns/mei">
  <music><body><mdiv><score>
    <scoreDef><keySig sig="0"/><meterSig count="4" unit="4"/><staffGrp><staffDef n="1" lines="5"><clef shape="G" line="2"/></staffDef></staffGrp></scoreDef>
    <section>
      <measure xml:id="m1" n="1"><staff n="1"><layer n="1"><note xml:id="n1" pname="c" oct="4" dur="1"/></layer></staff></measure>
      <scoreDef><keySig sig="3f"/></scoreDef>
      <sb/>
      <measure xml:id="m2" n="2"><staff n="1"><layer n="1"><note xml:id="n2" pname="e" oct="4" dur="1"/></layer></staff></measure>
    </section>
  </score></mdiv></body></music>
</mei>`;
    const tm: TimemapEntry[] = [
      { tstamp: 0, qstamp: 0, measureOn: 'm1', on: ['n1'] },
      { tstamp: 2000, qstamp: 4, off: ['n1'], measureOn: 'm2', on: ['n2'] },
      { tstamp: 4000, qstamp: 8, off: ['n2'] },
    ];
    const pack = buildPackFromMei(mei, tm, 'mod.mei');
    expect(pack.movements[0].measures[0].fifths).toBe(0);
    expect(pack.movements[0].measures[1].fifths).toBe(-3);
    // Eb4 = 63 (from 3 flats key change across <sb/>)
    expect(pack.movements[0].notes.map((n) => n.midi)).toEqual([60, 63]);
  });

  it('unrolls MusicXML repeats with 1st and 2nd endings into linear playback order', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1">
  <part-list><score-part id="P1"><part-name>Voix</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1"><note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note></measure>
    <measure number="2"><barline location="left"><repeat direction="forward"/></barline><note><pitch><step>D</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note></measure>
    <measure number="3"><barline location="left"><ending number="1" type="start"/></barline><note><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note><barline location="right"><ending number="1" type="stop"/><repeat direction="backward"/></barline></measure>
    <measure number="4"><barline location="left"><ending number="2" type="start"/></barline><note><pitch><step>F</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note><barline location="right"><ending number="2" type="discontinue"/></barline></measure>
    <measure number="5"><note><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note></measure>
  </part>
</score-partwise>`;
    const out = unrollMusicXmlRepeats(xml);
    const doc = new DOMParser().parseFromString(out, 'application/xml');
    const steps = Array.from(doc.querySelectorAll('measure > note > pitch > step')).map((el) => el.textContent);
    // m1 (C) -> m2 (D) -> m3 1st ending (E) -> repeat back to m2 (D) -> skip m3 -> m4 2nd ending (F) -> m5 (G)
    expect(steps).toEqual(['C', 'D', 'E', 'D', 'F', 'G']);
    expect(doc.querySelectorAll('repeat, ending')).toHaveLength(0);
    expect(Array.from(doc.querySelectorAll('measure')).map((m) => m.getAttribute('number'))).toEqual(['1', '2', '3', '4', '5', '6']);
  });
});
