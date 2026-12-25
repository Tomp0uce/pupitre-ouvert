/// <reference lib="webworker" />
// Verovio runs in a worker so layout never blocks the UI. One toolkit: the app only renders the
// followed staff as a single line (`line`).
import createVerovioModule from 'verovio/wasm';
import { VerovioToolkit } from 'verovio/esm';
import { flattenGlyphs } from './flatten';

type Req =
  | { id: number; kind: 'line'; mei: string; options: Record<string, unknown> }
  | { id: number; kind: 'import'; data: string }
  | { id: number; kind: 'page'; mei: string; page: number; options: Record<string, unknown>; measureIds?: string[] };

let tk: VerovioToolkit | null = null;
const ready = createVerovioModule().then((mod: unknown) => {
  tk = new VerovioToolkit(mod as never);
});

self.onmessage = async (e: MessageEvent<Req>) => {
  const req = e.data;
  try {
    await ready;
    if (req.kind === 'line') {
      // Verovio embeds its music font for text (58 kB of base64 in every SVG) for the symbols written
      // inside words: here only the note of the tempo mark, which the line does not show. Kept only
      // if such a symbol (SMuFL's private-use characters) appears elsewhere.
      const symbols = /[\uE000-\uF8FF]/.test(req.mei.replace(/<tempo\b[\s\S]*?<\/tempo>/g, ''));
      tk!.resetOptions();
      tk!.setOptions({ ...req.options, smuflTextFont: symbols ? 'embedded' : 'none' });
      tk!.loadData(req.mei);
      postMessage({ id: req.id, ok: true, svg: flattenGlyphs(tk!.renderToSVG(1)) });
    } else if (req.kind === 'import') {
      tk!.resetOptions();
      tk!.setOptions({ breaks: 'auto' });
      const loaded = tk!.loadData(req.data);
      if (!loaded) throw new Error('PARSE_FAILED');
      const mei = tk!.getMEI();
      const rawTimemap = tk!.renderToTimemap({ includeMeasures: true });
      const timemap = (typeof rawTimemap === 'string' ? JSON.parse(rawTimemap) : rawTimemap) as { on?: string[] }[];
      // Collect Verovio's exact resolved written MIDI pitch for every note (respects per-staff
      // key signatures and time-ordered accidentals across voices).
      const pitches: Record<string, number> = {};
      for (const ev of timemap) {
        if (!ev.on) continue;
        for (const rawId of ev.on) {
          const baseId = rawId.replace(/-rend\d+$/, '');
          if (baseId in pitches) continue;
          const v = tk!.getMIDIValuesForElement(rawId);
          if (typeof v?.pitch === 'number' && Number.isFinite(v.pitch)) pitches[baseId] = v.pitch;
        }
      }
      postMessage({ id: req.id, ok: true, mei, timemap, pitches });
    } else if (req.kind === 'page') {
      const symbols = /[\uE000-\uF8FF]/.test(req.mei.replace(/<tempo\b[\s\S]*?<\/tempo>/g, ''));
      tk!.resetOptions();
      tk!.setOptions({ ...req.options, smuflTextFont: symbols ? 'embedded' : 'none' });
      tk!.loadData(req.mei);
      const count = tk!.getPageCount();
      const page = Math.max(1, Math.min(count, req.page));
      const measurePages: Record<string, number> = {};
      if (req.measureIds) {
        for (const mid of req.measureIds) {
          const p = tk!.getPageWithElement(mid);
          if (p > 0) measurePages[mid] = p;
        }
      }
      postMessage({ id: req.id, ok: true, count, page, svg: flattenGlyphs(tk!.renderToSVG(page)), measurePages });
    } else postMessage({ id: (req as { id: number }).id, ok: false, error: `unknown request ${(req as { kind: string }).kind}` });
  } catch (err) {
    postMessage({ id: req.id, ok: false, error: String(err) });
  }
};
