import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';
import type { Artifact, CheckOutcome, FindingSeverity, FlowcheckRun, JourneyResult } from '../../flowcheck/types.ts';
import { artifactUrl } from '../flowcheck-api.ts';
import {
  captionsToVtt, chapters, neighbourFlow, orderJourneys, sanitizeSelection, seekSeconds,
} from '../flow-viewer-state.ts';
import type { FlowSelection } from '../flow-viewer-state.ts';
import { isTyping } from '../hotkeys.ts';
import '../flow-run-viewer.css';

const environmentsHref = '?page=flowcheck&tab=environments';
const SKIP_SECONDS = 5;

const statusLabels: Record<JourneyResult['status'], string> = {
  failed: 'Failed',
  incomplete: 'Incomplete',
  passed: 'Passed',
};

const checkLabels: Record<CheckOutcome['status'], string> = {
  passed: 'Passed',
  failed: 'Failed',
  blocked: 'Blocked',
  not_attempted: 'Not attempted',
};

const checkGlyphs: Record<CheckOutcome['status'], string> = {
  passed: '✓',
  failed: '✕',
  blocked: '⚠',
  not_attempted: '○',
};

const severityRank: Record<FindingSeverity, number> = { P0: 0, P1: 1, P2: 2 };

/** m:ss, or h:mm:ss from one hour on. */
export function formatClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = String(whole % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

/** The most serious severity among a flow's failed checks. */
function worstSeverity(journey: JourneyResult): FindingSeverity | undefined {
  let worst: FindingSeverity | undefined;
  for (const step of journey.steps) {
    for (const check of step.checks) {
      if (check.status !== 'failed' || !check.severity) continue;
      if (!worst || severityRank[check.severity] < severityRank[worst]) worst = check.severity;
    }
  }
  return worst;
}

function FlowMark({ journey }: { journey: JourneyResult }) {
  if (journey.status === 'passed') {
    return <span className="flow-viewer-outcome" data-status="passed" aria-hidden="true">{checkGlyphs.passed}</span>;
  }
  if (journey.status === 'failed') {
    const severity = worstSeverity(journey);
    return severity
      ? <span className="sev" data-severity={severity} aria-hidden="true">{severity}</span>
      : <span className="flow-viewer-outcome" data-status="failed" aria-hidden="true">{checkGlyphs.failed}</span>;
  }
  const blocked = journey.steps.some((step) => step.checks.some((check) => check.status === 'blocked'));
  const status = blocked ? 'blocked' : 'not_attempted';
  return <span className="flow-viewer-outcome" data-status={status} aria-hidden="true">{checkGlyphs[status]}</span>;
}

function CheckRow({ check, number, current, onSelect }: {
  check: CheckOutcome;
  number: number;
  current: boolean;
  onSelect: () => void;
}) {
  const note = check.status === 'blocked' ? `Blocked: ${check.reason ?? 'no reason recorded'}` : check.observed;
  return (
    <li>
      <button
        type="button"
        className="flow-viewer-check"
        data-status={check.status}
        aria-current={current ? 'true' : undefined}
        onClick={onSelect}
      >
        {check.status === 'failed' && check.severity
          ? <span className="sev" data-severity={check.severity} aria-hidden="true">{check.severity}</span>
          : <span className="flow-viewer-outcome" data-status={check.status} aria-hidden="true">{checkGlyphs[check.status]}</span>}
        <span className="flow-viewer-check-number" aria-hidden="true">{String(number).padStart(2, '0')}</span>
        <span className="flow-viewer-check-body">
          <span className="flow-viewer-label">{check.text}</span>
          {note && <span className="flow-viewer-observed">{note}</span>}
        </span>
        <span className="sr-only">{checkLabels[check.status]}</span>
      </button>
    </li>
  );
}

function setTrackModes(video: HTMLVideoElement | null, on: boolean) {
  if (!video) return;
  for (const track of Array.from(video.textTracks)) track.mode = on ? 'showing' : 'hidden';
}

function Recording({ runId, journey, available, seconds, seekNonce, stepLabel }: {
  runId: string;
  journey: JourneyResult;
  available: boolean;
  seconds: number | undefined;
  /** Changes on every step or check selection, so re-selecting the same step still rewinds. */
  seekNonce: number;
  stepLabel: string | undefined;
}) {
  const video = useRef<HTMLVideoElement | null>(null);
  const player = useRef<HTMLDivElement | null>(null);
  const timeline = useRef<HTMLDivElement | null>(null);
  const [captionsUrl, setCaptionsUrl] = useState<string>();
  const [captionsOn, setCaptionsOn] = useState(true);
  const [rate, setRate] = useState(1);
  const [playing, setPlaying] = useState(false);
  const [now, setNow] = useState(0);
  const [duration, setDuration] = useState(Number.NaN);
  const [fullscreen, setFullscreen] = useState(false);

  const total = Number.isFinite(duration) && duration > 0 ? duration : journey.durationMs / 1000;

  useEffect(() => {
    const url = URL.createObjectURL(new Blob([captionsToVtt(journey.captions, journey.durationMs)], { type: 'text/vtt' }));
    setCaptionsUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [journey.captions, journey.durationMs]);

  useEffect(() => { setTrackModes(video.current, captionsOn); }, [captionsOn, captionsUrl]);

  useEffect(() => {
    if (video.current) video.current.playbackRate = rate;
  }, [rate]);

  useEffect(() => {
    // Set through the CSSOM so the progress follows playback without a style attribute.
    timeline.current?.style.setProperty('--progress', String(total > 0 ? Math.min(1, now / total) : 0));
  }, [now, total]);

  useEffect(() => {
    const sync = () => setFullscreen(player.current !== null && document.fullscreenElement === player.current);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);

  function seekTo(at: number) {
    // Before the metadata arrives, onLoadedMetadata applies the requested time instead.
    const element = video.current;
    if (!element || element.readyState === 0) return;
    element.currentTime = at;
    setNow(at);
  }

  useEffect(() => {
    if (seconds !== undefined) seekTo(seconds);
    // seekNonce is what re-seeks when the same step is selected again.
  }, [seconds, seekNonce]);

  if (!journey.video) return <p className="flow-viewer-empty">This flow has no recording.</p>;
  if (!available) return <p className="flow-viewer-empty">Recording expired. Recordings are kept for 30 days.</p>;

  function togglePlay() {
    const element = video.current;
    if (!element) return;
    if (element.paused) element.play().catch(() => setPlaying(false));
    else element.pause();
  }

  function replay() {
    const element = video.current;
    if (!element) return;
    element.currentTime = 0;
    setNow(0);
    element.play().catch(() => setPlaying(false));
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) {
      void document.exitFullscreen();
      return;
    }
    player.current?.requestFullscreen().catch(() => setFullscreen(false));
  }

  function onTimelineKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Home') seekTo(0);
    else if (event.key === 'End') seekTo(total);
    else if (event.key === 'ArrowLeft') seekTo(Math.max(0, now - SKIP_SECONDS));
    else if (event.key === 'ArrowRight') seekTo(Math.min(total, now + SKIP_SECONDS));
    else return;
    event.preventDefault();
  }

  function onTimelineClick(event: MouseEvent<HTMLDivElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    if (bounds.width <= 0) return;
    seekTo(Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width)) * total);
  }

  const valueText = [`${formatClock(now)} of ${formatClock(total)}`, stepLabel].filter(Boolean).join(', ');

  return (
    <div className="flow-viewer-player" ref={player}>
      <video
        ref={video}
        className="flow-viewer-video"
        preload="metadata"
        src={artifactUrl(runId, journey.video)}
        aria-label={`Recording of ${journey.title}`}
        onLoadedMetadata={(event) => {
          setDuration(event.currentTarget.duration);
          setTrackModes(event.currentTarget, captionsOn);
          if (seconds !== undefined) seekTo(seconds);
        }}
        onDurationChange={(event) => setDuration(event.currentTarget.duration)}
        onTimeUpdate={(event) => setNow(event.currentTarget.currentTime)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
      >
        {captionsUrl && <track kind="captions" srcLang="en" label="Captions" default src={captionsUrl} />}
      </video>
      <div className="flow-viewer-controls">
        <button type="button" className="flow-viewer-control" aria-label="Replay recording" onClick={replay}>↺</button>
        <button type="button" className="flow-viewer-control" aria-label={playing ? 'Pause' : 'Play'} onClick={togglePlay}>
          {playing ? '❚❚' : '▶'}
        </button>
        <div
          ref={timeline}
          className="flow-viewer-timeline"
          role="slider"
          tabIndex={0}
          aria-label="Recording position"
          aria-valuemin={0}
          aria-valuemax={Math.round(total)}
          aria-valuenow={Math.round(now)}
          aria-valuetext={valueText}
          onClick={onTimelineClick}
          onKeyDown={onTimelineKey}
        >
          <span className="flow-viewer-chapters" aria-hidden="true">
            {chapters(journey).map((chapter) => (
              // Chapter weight is set through the CSSOM so the width follows the step's share.
              <span
                key={chapter.step}
                className="flow-viewer-chapter"
                ref={(item) => { item?.style.setProperty('flex-grow', String(chapter.length)); }}
              />
            ))}
          </span>
          <span className="flow-viewer-fill" aria-hidden="true" />
          <span className="flow-viewer-thumb" aria-hidden="true" />
        </div>
        <span className="flow-viewer-time">{formatClock(now)} / {formatClock(total)}</span>
        <button
          type="button"
          className="flow-viewer-control"
          aria-label="Captions"
          aria-pressed={captionsOn}
          disabled={journey.captions.length === 0}
          onClick={() => setCaptionsOn((on) => !on)}
        >
          CC
        </button>
        <button
          type="button"
          className="flow-viewer-control"
          aria-label="Playback speed"
          onClick={() => setRate((current) => (current === 1 ? 2 : 1))}
        >
          {rate}×
        </button>
        <button
          type="button"
          className="flow-viewer-control"
          aria-label={fullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
          disabled={!document.fullscreenEnabled}
          onClick={toggleFullscreen}
        >
          {fullscreen ? '⤡' : '⤢'}
        </button>
      </div>
    </div>
  );
}

export function FlowRunViewer({ run, artifacts, selection, onSelect, note }: {
  run: FlowcheckRun;
  artifacts: Artifact[];
  selection: FlowSelection;
  onSelect: (selection: FlowSelection) => void;
  /** Shown inside the open flow, for example when it comes from an older run. */
  note?: string;
}) {
  const [wide, setWide] = useState(false);
  const [seekNonce, setSeekNonce] = useState(0);
  const flowButtons = useRef(new Map<string, HTMLButtonElement>());
  const idBase = useId();

  const ordered = orderJourneys(run.report?.journeys ?? []);
  const selected = sanitizeSelection(selection, ordered);
  const journey = ordered.find((item) => item.journeyId === selected.flow) ?? ordered[0];
  const seconds = journey ? seekSeconds(journey, selected) : undefined;

  if (!run.report) return <p className="flow-viewer-empty">This run has no flow report.</p>;
  const { findings, blockers } = run.report;

  function select(next: FlowSelection) {
    if (next.step !== undefined) setSeekNonce((value) => value + 1);
    onSelect(next);
  }

  function moveFlow(delta: number) {
    if (!journey) return;
    const flow = neighbourFlow(ordered, journey.journeyId, delta);
    if (!flow || flow === journey.journeyId) return;
    // The focused check disappears with its flow, which would take focus out of the viewer.
    flowButtons.current.get(flow)?.focus();
    onSelect({ flow });
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (isTyping(event.target) || event.target instanceof HTMLMediaElement) return;
    // The recording's own controls keep their keys, including Up/Down.
    if (event.target instanceof Element && event.target.closest('.flow-viewer-player')) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      setWide(event.key === 'ArrowRight');
      return;
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    moveFlow(event.key === 'ArrowDown' ? 1 : -1);
  }

  const index = journey ? ordered.indexOf(journey) : -1;

  return (
    <section className="flow-viewer" aria-label="Flow results" tabIndex={0} onKeyDown={onKeyDown}>
      {findings.length > 0 && (
        <section className="flow-viewer-notices" aria-label="Findings">
          <h4>Findings</h4>
          <ul>
            {findings.map((finding, findingIndex) => (
              <li key={findingIndex}>
                <button type="button" className="flow-viewer-row" onClick={() => select({ flow: finding.journeyId, step: finding.step, check: finding.check })}>
                  <span className="sev" data-severity={finding.severity}>{finding.severity}</span>
                  <span className="flow-viewer-label">{finding.title}</span>
                </button>
                <p>{finding.detail}</p>
                {finding.path && <code>{finding.path}{finding.line === undefined ? '' : `:${finding.line}`}</code>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {blockers.length > 0 && (
        <section className="flow-viewer-notices" aria-label="Blockers">
          <h4>Blockers</h4>
          <ul>
            {blockers.map((blocker, blockerIndex) => (
              <li key={blockerIndex}><p><span aria-hidden="true">⚠ </span>{blocker.message}</p></li>
            ))}
          </ul>
          <a href={environmentsHref}>Fix in Flowcheck environments</a>
        </section>
      )}
      {!journey ? <p className="flow-viewer-empty">No flows were run.</p> : (
        <>
          <div className="flow-viewer-toolbar">
            <button type="button" className="icon-button flow-viewer-icon" aria-label="Previous flow" disabled={index <= 0} onClick={() => moveFlow(-1)}>
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 10l4-4 4 4" /></svg>
            </button>
            <button type="button" className="icon-button flow-viewer-icon" aria-label="Next flow" disabled={index >= ordered.length - 1} onClick={() => moveFlow(1)}>
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" /></svg>
            </button>
            <button type="button" className="icon-button flow-viewer-icon" aria-label="Widen recording" aria-pressed={wide} onClick={() => setWide(!wide)}>
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 5V2h3M14 5V2h-3M2 11v3h3M14 11v3h-3" /></svg>
            </button>
          </div>
          <ul className="flow-viewer-flows" aria-label="Flows">
            {ordered.map((item, itemIndex) => {
              const open = item === journey;
              const headerId = `${idBase}-header-${itemIndex}`;
              const panelId = `${idBase}-panel-${itemIndex}`;
              return (
                <li key={item.journeyId} className="flow-viewer-item" data-open={open}>
                  <button
                    type="button"
                    id={headerId}
                    className="flow-viewer-flow"
                    data-status={item.status}
                    aria-expanded={open}
                    aria-controls={open ? panelId : undefined}
                    aria-current={open ? 'true' : undefined}
                    ref={(button) => {
                      if (button) flowButtons.current.set(item.journeyId, button);
                      else flowButtons.current.delete(item.journeyId);
                    }}
                    onClick={() => select({ flow: item.journeyId })}
                  >
                    <span className="flow-viewer-label">{item.title}</span>{' '}
                    <FlowMark journey={item} />{' '}
                    <span className="sr-only">{statusLabels[item.status]}</span>
                    <span className="flow-viewer-chevron" aria-hidden="true" />
                  </button>
                  {open && (
                    <div id={panelId} role="region" aria-labelledby={headerId} className="flow-viewer-panel" data-wide={wide}>
                      <div className="flow-viewer-body">
                        <div className="flow-viewer-steps-column">
                          {note && <p className="flow-viewer-note">{note}</p>}
                          {item.problem && <p className="flow-viewer-problem">{item.problem}</p>}
                          <ol className="flow-viewer-steps" aria-label={`Steps of ${item.title}`}>
                            {item.steps.map((step, stepIndex) => {
                              const stepSelected = selected.step === stepIndex;
                              const stepNumber = stepIndex + 1;
                              return (
                                <li key={stepIndex} className="flow-viewer-step-item" data-selected={stepSelected}>
                                  <button
                                    type="button"
                                    className="flow-viewer-step"
                                    aria-label={`Step ${stepNumber}: ${step.action}${step.startMs === undefined ? ' (not reached)' : ''}`}
                                    aria-current={stepSelected ? 'step' : undefined}
                                    onClick={() => select({ flow: item.journeyId, step: stepIndex })}
                                  >
                                    <span className="flow-viewer-stepbox" aria-hidden="true">{String(stepNumber).padStart(2, '0')}</span>
                                    <span className="flow-viewer-step-text">{step.action}</span>
                                  </button>
                                  <ol className="flow-viewer-checks" aria-label={`Checks of step ${stepNumber}`}>
                                    {step.checks.map((check, checkIndex) => (
                                      <CheckRow
                                        key={checkIndex}
                                        check={check}
                                        number={checkIndex + 1}
                                        current={stepSelected && selected.check === checkIndex}
                                        onSelect={() => select({ flow: item.journeyId, step: stepIndex, check: checkIndex })}
                                      />
                                    ))}
                                  </ol>
                                </li>
                              );
                            })}
                          </ol>
                        </div>
                        <div className="flow-viewer-stage">
                          <Recording
                            key={`${run.id}/${item.journeyId}`}
                            runId={run.id}
                            journey={item}
                            available={artifacts.some((artifact) => artifact.name === item.video)}
                            seconds={seconds}
                            seekNonce={seekNonce}
                            stepLabel={selected.step === undefined ? undefined : `step ${selected.step + 1} of ${item.steps.length}`}
                          />
                        </div>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}
