// Instrument transcription popover integrated into the followed voice's header (Lane.tsx).
// Quiet when inactive (concert pitch); shows active target, octave shift, tessitura alert, and
// concert vs written audio playback toggle when transcribing (e.g. Bb clarinet).
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { movement, myPart, resetTranscribe, setTranscribe, transcribe } from '../state';
import {
  analyzeRange,
  INSTRUMENT_PROFILES,
  instrumentProfile,
  isTranscribeActive,
  type AudioPitchMode,
  type InstrumentId,
} from '../score/transcribe';
import { noteName } from '../audio/notes';
import { ClefGlyph } from './Glyph';
import { Icon } from './Icon';
import { useDismiss } from './popover';
import { tt } from '../i18n';

const TREBLE_CLEF = { m: 0, sign: 'G' as const, line: 2 };

export function TranscribePicker() {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(false);
  useDismiss(open, box, () => setOpen(false));

  // Move focus into the dialog on open (selected instrument first) and restore to trigger on close.
  useEffect(() => {
    if (open) {
      wasOpen.current = true;
      (popRef.current?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]') ?? popRef.current?.querySelector<HTMLElement>('button'))?.focus();
    } else if (wasOpen.current) {
      wasOpen.current = false;
      trigger.current?.focus();
    }
  }, [open]);

  const cfg = transcribe.value;
  const mv = movement.value;
  const me = myPart.value;
  const active = isTranscribeActive(cfg);
  const target = instrumentProfile(cfg.target);

  const range = useMemo(() => (mv ? analyzeRange(mv.notes, me, cfg) : null), [mv, me, cfg.source, cfg.target, cfg.octave]);
  const outCount = range ? range.outLow + range.outHigh : 0;
  const canSuggestOctave = !!range && !!target.range && range.suggestedOctave !== cfg.octave && (outCount > 0 || range.extreme > 0);

  const pillLabel = active ? tt(target.shortLabel) : tt('Transcrire');
  const octBadge = cfg.octave !== 0 ? `${cfg.octave > 0 ? '+' : ''}${cfg.octave}` : '';
  const focusSelectedTarget = () => {
    window.requestAnimationFrame(() => {
      popRef.current?.querySelector<HTMLElement>('.tr-choice[aria-checked="true"]')?.focus();
    });
  };
  const ariaParts = [
    active ? tt('Transcription : {inst}', { inst: tt(target.label) }) : tt('Transcrire pour un instrument'),
    octBadge,
    outCount > 0 ? tt('{n} note(s) hors tessiture', { n: outCount }) : '',
  ].filter(Boolean);
  const ariaState = ariaParts.join(', ');

  const onRadioKey = (e: KeyboardEvent) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    const group = e.currentTarget as HTMLElement;
    const radios = Array.from(group.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)'));
    const idx = radios.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0 || radios.length < 2) return;
    e.preventDefault();
    e.stopPropagation();
    const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
    const next = radios[(idx + dir + radios.length) % radios.length];
    next.focus();
    next.click();
  };

  return (
    <div class="tr-pick" ref={box}>
      <button
        ref={trigger}
        type="button"
        class={`lane-tr ${active ? 'on' : ''} ${outCount > 0 ? 'warn' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={ariaState}
        title={ariaState}
        onClick={() => setOpen((o) => !o)}
      >
        <span class="tr-clef" aria-hidden="true">
          <ClefGlyph clef={target.clef ? { m: 0, sign: target.clef.sign, line: target.clef.line } : TREBLE_CLEF} px={13} />
        </span>
        <span class="tr-lbl">{pillLabel}</span>
        {octBadge && <span class="tr-oct-tag">{octBadge}</span>}
        {outCount > 0 && (
          <span class="tr-warn-dot" title={tt('{n} note(s) hors tessiture', { n: outCount })} aria-hidden="true">
            !
          </span>
        )}
        <Icon name="chevron" size={13} />
      </button>

      {open && (
        <div
          class="tr-pop"
          ref={popRef}
          role="dialog"
          aria-labelledby="tr-title"
          onFocusOut={(e) => {
            const next = e.relatedTarget as Node | null;
            if (next && !box.current?.contains(next)) setOpen(false);
          }}
        >
          <div class="tr-head">
            <h2 id="tr-title" class="tr-title">{tt('Transcription')}</h2>
            <div class="tr-head-acts">
              {active && (
                <button
                  type="button"
                  class="tr-reset"
                  onClick={() => {
                    resetTranscribe();
                    focusSelectedTarget();
                  }}
                >
                  {tt('Réinitialiser')}
                </button>
              )}
              <button type="button" class="tr-close" aria-label={tt('Fermer')} onClick={() => setOpen(false)}>
                <Icon name="close" size={16} />
              </button>
            </div>
          </div>

          <div class="tr-section">
            <div class="tr-label">{tt('Instrument cible')}</div>
            <div class="tr-choices" role="radiogroup" aria-label={tt('Instrument cible')} onKeyDown={onRadioKey}>
              {INSTRUMENT_PROFILES.map((inst) => (
                <button
                  type="button"
                  key={inst.id}
                  role="radio"
                  aria-checked={cfg.target === inst.id}
                  tabIndex={cfg.target === inst.id ? 0 : -1}
                  class={`tr-choice ${cfg.target === inst.id ? 'on' : ''}`}
                  onClick={() => setTranscribe({ target: inst.id })}
                >
                  <b>{tt(inst.label)}</b>
                  <span>{tt(inst.hint)}</span>
                </button>
              ))}
            </div>
          </div>

          <div class="tr-row">
            <label class="tr-field" for="tr-source-select">
              <span class="tr-label">{tt('Partition d’origine')}</span>
              <select
                id="tr-source-select"
                class="tr-select"
                value={cfg.source}
                onChange={(e) => setTranscribe({ source: (e.target as HTMLSelectElement).value as InstrumentId })}
              >
                {INSTRUMENT_PROFILES.map((inst) => (
                  <option key={inst.id} value={inst.id}>
                    {tt(inst.label)}
                  </option>
                ))}
              </select>
            </label>

            <div class="tr-field">
              <span class="tr-label">{tt('Octave')}</span>
              <div class="tr-oct" role="group" aria-label={tt('Décalage d’octave')}>
                <button
                  type="button"
                  disabled={cfg.octave <= -2}
                  aria-label={tt('Baisser d’une octave')}
                  onClick={() => setTranscribe({ octave: cfg.octave - 1 })}
                >
                  −
                </button>
                <span class="tr-oct-val">
                  {cfg.octave === 0 ? '0' : `${cfg.octave > 0 ? '+' : ''}${cfg.octave}`}
                </span>
                <button
                  type="button"
                  disabled={cfg.octave >= 2}
                  aria-label={tt('Monter d’une octave')}
                  onClick={() => setTranscribe({ octave: cfg.octave + 1 })}
                >
                  +
                </button>
              </div>
            </div>
          </div>

          {target.range && range && range.total > 0 && (
            <div class={`tr-range ${outCount > 0 ? 'has-warn' : range.extreme > 0 ? 'has-ext' : 'is-ok'}`} role="status" aria-live="polite">
              <div class="tr-range-top">
                <span class="tr-range-span">
                  {range.minWritten !== null && range.maxWritten !== null
                    ? tt('Tessiture écrite : {lo} – {hi}', {
                        lo: noteName(range.minWritten),
                        hi: noteName(range.maxWritten),
                      })
                    : ''}
                </span>
                {outCount > 0 ? (
                  <span class="tr-badge warn">{tt('{n} hors tessiture', { n: outCount })}</span>
                ) : range.extreme > 0 ? (
                  <span class="tr-badge ext">{tt('{n} registre extrême', { n: range.extreme })}</span>
                ) : (
                  <span class="tr-badge ok">{tt('Tessiture adaptée')}</span>
                )}
              </div>
              {canSuggestOctave && (
                <button
                  type="button"
                  class="tr-suggest"
                  onClick={() => {
                    setTranscribe({ octave: range.suggestedOctave });
                    focusSelectedTarget();
                  }}
                >
                  {tt('Adapter l’octave ({oct})', {
                    oct: range.suggestedOctave === 0 ? '0' : `${range.suggestedOctave > 0 ? '+' : ''}${range.suggestedOctave} oct`,
                  })}
                </button>
              )}
            </div>
          )}

          <div class="tr-section">
            <div class="tr-label">{tt('Écoute audio')}</div>
            <div class="tr-audio" role="radiogroup" aria-label={tt('Écoute audio')} onKeyDown={onRadioKey}>
              {(
                [
                  [
                    'concert',
                    tt('Hauteur réelle'),
                    cfg.octave !== 0
                      ? tt('Jouer à la hauteur d’origine avec les autres voix (sans décalage d’octave)')
                      : tt('Jouer avec les autres voix en Ut'),
                  ],
                  ['written', tt('Hauteur écrite'), tt('Entendre la hauteur transposée sur la portée')],
                ] as [AudioPitchMode, string, string][]
              ).map(([mode, label, title]) => (
                <button
                  type="button"
                  key={mode}
                  role="radio"
                  aria-checked={cfg.audio === mode}
                  class={cfg.audio === mode ? 'on' : ''}
                  title={title}
                  onClick={() => setTranscribe({ audio: mode })}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
