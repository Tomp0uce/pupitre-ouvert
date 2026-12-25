// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { buildPackFromMei, isScoreFile, readScoreText } from '../src/pack/importScore';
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
});
