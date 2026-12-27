import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { Artifact, CheckOutcome, FlowcheckRun, JourneyResult } from '../../flowcheck/types.ts';
import { artifactUrl } from '../flowcheck-api.ts';
import {
  captionsToVtt, chapters, neighbourFlow, orderJourneys, sanitizeSelection, seekSeconds,
} from '../flow-viewer-state.ts';
import type { FlowSelection } from '../flow-viewer-state.ts';
import { isTyping } from '../hotkeys.ts';
import '../flow-run-viewer.css';

const environmentsHref = '?page=flowcheck&tab=environments';

const statusLabels: Record<JourneyResult['status'], string> = {
  failed: 'Failed',
  incomplete: 'Incomplete',
  passed: 'Passed',
};

function Outcome({ check }: { check: CheckOutcome }) {
  switch (check.status) {
    case 'failed':
      return (
        <span className="flow-viewer-outcome" data-status="failed">
          {check.severity && <span className="sev" data-severity={check.severity}>{check.severity}</span>}
          Failed
        </span>
      );
    case 'passed':
      return <span className="flow-viewer-outcome" data-status="passed"><span aria-hidden="true">✓</span>Passed</span>;
    case 'blocked':
      return (
        <span className="flow-viewer-outcome" data-status="blocked">
          <span aria-hidden="true">⚠</span>Blocked{check.reason ? `: ${check.reason}` : ''}
        </span>
      );
    case 'not_attempted':
      return <span className="flow-viewer-outcome" data-status="not_attempted">Not attempted</span>;
  }
}

function Recording({ runId, journey, available, seconds, videoRef }: {
  runId: string;
  journey: JourneyResult;
  available: boolean;
  seconds: number | undefined;
  videoRef: (video: HTMLVideoElement | null) => void;
}) {
  const [track, setTrack] = useState('');

  useEffect(() => {
    const url = URL.createObjectURL(new Blob([captionsToVtt(journey.captions, journey.durationMs)], { type: 'text/vtt' }));
    setTrack(url);
    return () => URL.revokeObjectURL(url);
  }, [journey]);

  if (!journey.video) return <p className="flow-viewer-empty">This flow has no recording.</p>;
  if (!available) return <p className="flow-viewer-empty">Recording expired. Recordings are kept for 30 days.</p>;
  return (
    <video
      className="flow-viewer-video"
      ref={videoRef}
      controls
      preload="metadata"
      src={artifactUrl(runId, journey.video)}
      aria-label={`Recording of ${journey.title}`}
      onLoadedMetadata={(event) => { if (seconds !== undefined) event.currentTarget.currentTime = seconds; }}
    >
      {track && <track kind="captions" srcLang="en" label="Captions" src={track} default />}
    </video>
  );
}

export function FlowRunViewer({ run, artifacts, selection, onSelect }: {
  run: FlowcheckRun;
  artifacts: Artifact[];
  selection: FlowSelection;
  onSelect: (selection: FlowSelection) => void;
}) {
  const [wide, setWide] = useState(false);
  const video = useRef<HTMLVideoElement | null>(null);
  const flowButtons = useRef(new Map<string, HTMLButtonElement>());

  const ordered = orderJourneys(run.report?.journeys ?? []);
  const selected = sanitizeSelection(selection, ordered);
  const journey = ordered.find((item) => item.journeyId === selected.flow) ?? ordered[0];
  const seconds = journey && seekSeconds(journey, selected);

  function seek(at: number | undefined) {
    // Before the metadata arrives, onLoadedMetadata applies the time instead.
    if (at !== undefined && video.current && video.current.readyState > 0) video.current.currentTime = at;
  }

  useEffect(() => seek(seconds), [run.id, journey?.journeyId, seconds]);

  if (!run.report) return <p className="flow-viewer-empty">This run has no flow report.</p>;
  const { findings, blockers } = run.report;

  function select(next: FlowSelection) {
    // Selecting the current step again must still rewind to it.
    if (next.flow === journey?.journeyId) seek(seekSeconds(journey, next));
    onSelect(next);
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (isTyping(event.target) || event.target instanceof HTMLMediaElement) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      setWide(event.key === 'ArrowRight');
      return;
    }
    if ((event.key !== 'ArrowUp' && event.key !== 'ArrowDown') || !journey) return;
    event.preventDefault();
    const flow = neighbourFlow(ordered, journey.journeyId, event.key === 'ArrowDown' ? 1 : -1);
    if (!flow || flow === journey.journeyId) return;
    // The focused step disappears with its flow, which would take focus out of the viewer.
    flowButtons.current.get(flow)?.focus();
    onSelect({ flow });
  }

  return (
    <section className="flow-viewer" aria-label="Flow results" tabIndex={0} onKeyDown={onKeyDown}>
      {findings.length > 0 && (
        <section className="flow-viewer-notices" aria-label="Findings">
          <h4>Findings</h4>
          <ul>
            {findings.map((finding, index) => (
              <li key={index}>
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
            {blockers.map((blocker, index) => (
              <li key={index}><p><span aria-hidden="true">⚠ </span>{blocker.message}</p></li>
            ))}
          </ul>
          <a href={environmentsHref}>Fix in Flowcheck environments</a>
        </section>
      )}
      {!journey ? <p className="flow-viewer-empty">No flows were run.</p> : (
        <>
          <div className="segmented flow-viewer-width" role="group" aria-label="View width">
            <button type="button" aria-pressed={!wide} onClick={() => setWide(false)}>Normal</button>
            <button type="button" aria-pressed={wide} onClick={() => setWide(true)}>Wide</button>
          </div>
          <div className="flow-viewer-layout" data-wide={wide}>
            <div className="flow-viewer-list">
              <ul className="flow-viewer-flows" aria-label="Flows">
                {ordered.map((item) => (
                  <li key={item.journeyId}>
                    <button
                      type="button"
                      className="flow-viewer-row"
                      aria-current={item === journey ? 'true' : undefined}
                      ref={(button) => {
                        if (button) flowButtons.current.set(item.journeyId, button);
                        else flowButtons.current.delete(item.journeyId);
                      }}
                      onClick={() => select({ flow: item.journeyId })}
                    >
                      <span className="flow-viewer-label">{item.title}</span>
                      <span className="flow-viewer-status" data-status={item.status}>{statusLabels[item.status]}</span>
                    </button>
                  </li>
                ))}
              </ul>
              {journey.problem && <p className="flow-viewer-problem">{journey.problem}</p>}
              <ol className="flow-viewer-steps" aria-label={`Steps of ${journey.title}`}>
                {journey.steps.map((step, stepIndex) => (
                  <li key={stepIndex}>
                    <button
                      type="button"
                      className="flow-viewer-row"
                      aria-current={selected.step === stepIndex && selected.check === undefined ? 'step' : undefined}
                      onClick={() => select({ flow: journey.journeyId, step: stepIndex })}
                    >
                      <span className="flow-viewer-number">{stepIndex + 1}</span>
                      <span className="flow-viewer-label">{step.action}</span>
                    </button>
                    <ul>
                      {step.checks.map((check, checkIndex) => (
                        <li key={checkIndex}>
                          <button
                            type="button"
                            className="flow-viewer-row flow-viewer-check"
                            data-status={check.status}
                            aria-current={selected.step === stepIndex && selected.check === checkIndex ? 'true' : undefined}
                            onClick={() => select({ flow: journey.journeyId, step: stepIndex, check: checkIndex })}
                          >
                            <span className="flow-viewer-label">{check.text}</span>
                            <Outcome check={check} />
                          </button>
                          {check.status === 'failed' && check.observed && <p className="flow-viewer-observed">{check.observed}</p>}
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ol>
            </div>
            <div className="flow-viewer-stage">
              <Recording
                key={`${run.id}/${journey.journeyId}`}
                runId={run.id}
                journey={journey}
                available={artifacts.some((artifact) => artifact.name === journey.video)}
                seconds={seconds}
                videoRef={(element) => { video.current = element; }}
              />
              <ol className="flow-viewer-chapters" aria-label="Chapters">
                {chapters(journey).map((chapter) => (
                  // Set through the CSSOM so the width follows the step's share without a style attribute.
                  <li key={chapter.step} ref={(item) => { item?.style.setProperty('flex-grow', String(chapter.length)); }}>
                    <button
                      type="button"
                      data-reached={chapter.startMs !== undefined}
                      aria-current={selected.step === chapter.step ? 'step' : undefined}
                      aria-label={`Step ${chapter.step + 1}: ${journey.steps[chapter.step]?.action}${chapter.startMs === undefined ? ' (not reached)' : ''}`}
                      onClick={() => select({ flow: journey.journeyId, step: chapter.step })}
                    >
                      {chapter.step + 1}
                    </button>
                  </li>
                ))}
              </ol>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
