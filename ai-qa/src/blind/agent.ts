import type { Page } from 'playwright';
import {
  waitForCondition,
  type BrowserDriver,
  type HttpErrorRecord,
  type RequestFailureRecord,
  type UiSnapshot,
} from '../drivers/browser-driver.js';
import type { LlmClient } from '../ai/llm-client.js';
import type { FaultCategory } from './chaos-director.js';

export type AgentActionName =
  | 'create_incident_map'
  | 'refresh_candidates'
  | 'auto_dispatch'
  | 'focus_assigned_drone'
  | 'wait_and_observe'
  | 'resolve_incident'
  | 'finish_diagnosis';

export interface AgentObservation {
  step: number;
  timestamp: number;
  elapsedMs: number;
  actionTaken: AgentActionName | 'initial_observe';
  actionNote: string;
  ui: UiSnapshot;
  videoTimeDelta: number | null;
  whepReconnect404s: number;
  appHttpErrors: HttpErrorRecord[];
  appRequestFailures: RequestFailureRecord[];
  thirdPartyHttpWarnings: number;
  appConsoleErrors: string[];
  pageErrors: string[];
  screenshotPath: string;
}

export interface BlindDiagnosis {
  overallHealth: 'healthy' | 'degraded' | 'failed';
  observedSymptoms: string[];
  suspectedFaultCategory: FaultCategory;
  severity: 'none' | 'low' | 'medium' | 'high';
  recovered: boolean;
  missionCompleted: boolean;
  evidence: string[];
  summary: string;
}

export interface BlindAgentResult {
  reasoningMode: 'live-llm' | 'deterministic-heuristic-fallback';
  modelLabel: string;
  diagnosis: BlindDiagnosis;
  observations: AgentObservation[];
  screenshots: string[];
  finalPage: Page;
}

const MAX_STEPS = 14;
const VALID_CATEGORIES = new Set<FaultCategory>([
  'none',
  'socket_transport',
  'simulator_offline',
  'telemetry_delay',
  'video_stream',
  'ui_error',
  'unknown',
]);

function isThirdPartyNoise(urlOrMsg: string): boolean {
  return (
    urlOrMsg.includes('cesium.com') ||
    urlOrMsg.includes('googleapis.com') ||
    urlOrMsg.includes('openstreetmap.org') ||
    urlOrMsg.includes('status of 401')
  );
}

function isWhepReconnectError(e: HttpErrorRecord): boolean {
  return e.isAppOrigin && (e.status === 400 || e.status === 404) && /\/whep(?:$|\?)/.test(e.url);
}

function parseEta(text: string): number | null {
  const m = /ETA\s+(\d+(?:\.\d+)?)s/i.exec(text) ?? /(\d+(?:\.\d+)?)s\s*·/i.exec(text);
  return m ? Number(m[1]) : null;
}

/**
 * User-perspective only viewport.
 * Has zero access to ControlClient, fault APIs, or Chaos Director state.
 */
class OperatorViewport {
  private prevVideoTime: number | null = null;
  private startMs = Date.now();
  createdIncidentId: string | null = null;
  hasResolvedIncident = false;
  readonly observations: AgentObservation[] = [];
  readonly screenshots: string[] = [];

  constructor(
    private readonly browser: BrowserDriver,
    private readonly page: Page,
    private readonly runTag: string,
  ) {}

  async observe(step: number, actionTaken: AgentActionName | 'initial_observe', actionNote: string): Promise<AgentObservation> {
    const ui = await this.browser.snapshot(this.page);
    const shotPath = await this.browser.screenshot(this.page, `${this.runTag}-step-${String(step).padStart(2, '0')}.png`);
    this.screenshots.push(shotPath);

    let videoTimeDelta: number | null = null;
    if (ui.videoMetrics && ui.videoMetrics.tag === 'video') {
      if (this.prevVideoTime !== null) {
        videoTimeDelta = Math.round((ui.videoMetrics.currentTime - this.prevVideoTime) * 100) / 100;
      }
      this.prevVideoTime = ui.videoMetrics.currentTime;
    }

    const whepReconnect404s = this.browser.httpErrors.filter(isWhepReconnectError).length;
    const appHttpErrors = this.browser.httpErrors.filter((e) => e.isAppOrigin && !isWhepReconnectError(e));
    const thirdPartyHttpWarnings = this.browser.httpErrors.filter((e) => !e.isAppOrigin).length;
    const appRequestFailures = this.browser.requestFailures.filter((r) => !isThirdPartyNoise(r.url));
    const appConsoleErrors = this.browser.consoleErrors.filter(
      (c) => !isThirdPartyNoise(c) && !(whepReconnect404s > 0 && /status of 40[04]/.test(c)),
    );

    const obs: AgentObservation = {
      step,
      timestamp: Date.now(),
      elapsedMs: Date.now() - this.startMs,
      actionTaken,
      actionNote,
      ui,
      videoTimeDelta,
      whepReconnect404s,
      appHttpErrors: [...appHttpErrors],
      appRequestFailures: [...appRequestFailures],
      thirdPartyHttpWarnings,
      appConsoleErrors: [...appConsoleErrors],
      pageErrors: [...this.browser.pageErrors],
      screenshotPath: shotPath,
    };
    this.observations.push(obs);
    return obs;
  }

  async act(action: AgentActionName): Promise<string> {
    switch (action) {
      case 'create_incident_map': {
        await this.page.getByTestId('incident-pick-map').click();
        const box = await this.page.getByTestId('map-canvas').boundingBox();
        if (!box) return 'Map canvas unavailable';
        await this.page.mouse.click(box.x + box.width * 0.54, box.y + box.height * 0.46);
        await this.page.getByTestId('incident-form').waitFor({ state: 'visible', timeout: 5000 });
        const title = `Blind Check ${this.runTag}`;
        await this.page.getByTestId('incident-input-title').fill(title);
        await this.page.getByTestId('incident-submit').click();
        const row = this.page.locator('[data-testid^="incident-row-"]', { hasText: title }).first();
        await row.waitFor({ state: 'visible', timeout: 6000 }).catch(() => undefined);
        const tid = await row.getAttribute('data-testid').catch(() => null);
        if (tid?.startsWith('incident-row-')) {
          this.createdIncidentId = tid.replace('incident-row-', '');
        }
        return `Created incident ${this.createdIncidentId ?? title} via Cesium map click`;
      }
      case 'refresh_candidates': {
        const btn = this.page.getByRole('button', { name: 'Refresh' });
        if (await btn.isVisible().catch(() => false)) {
          await btn.click().catch(() => undefined);
          await this.page.waitForTimeout(400);
          return 'Refreshed drone candidates';
        }
        return 'Refresh button not visible';
      }
      case 'auto_dispatch': {
        const btn = this.page.getByTestId('incident-auto-dispatch');
        const visible = await btn.isVisible().catch(() => false);
        const enabled = visible ? await btn.isEnabled().catch(() => false) : false;
        if (!visible || !enabled) {
          return 'Auto-Dispatch button is disabled or unavailable';
        }
        await btn.click();
        await this.page.waitForTimeout(600);
        return 'Clicked Auto-Dispatch';
      }
      case 'focus_assigned_drone': {
        const btn = this.page.getByRole('button', { name: 'Focus Drone' });
        if (await btn.isVisible().catch(() => false)) {
          await btn.click().catch(() => undefined);
          return 'Focused assigned drone telemetry';
        }
        return 'No assigned drone to focus yet';
      }
      case 'wait_and_observe': {
        await this.page.waitForTimeout(2400);
        return 'Waited 2.4s to monitor telemetry, flight, and link stability';
      }
      case 'resolve_incident': {
        const btn = this.page.getByTestId('incident-resolve');
        const enabled = (await btn.isVisible().catch(() => false)) && (await btn.isEnabled().catch(() => false));
        if (!enabled) return 'Resolve button not enabled';
        await btn.click();
        await this.page.waitForTimeout(600);
        this.hasResolvedIncident = true;
        return 'Clicked Resolve Incident';
      }
      case 'finish_diagnosis':
        return 'Finished observation loop';
    }
  }
}

function heuristicNextAction(
  obs: AgentObservation,
  videoAvailable: boolean,
  createdIncidentId: string | null,
  hasResolvedIncident: boolean,
): AgentActionName {
  const { ui } = obs;

  // Once the agent has resolved its incident, never create another one:
  // wait for recovery if degraded, otherwise finish cleanly.
  if (hasResolvedIncident) {
    const stillDegraded =
      !ui.socketStatus.includes('connected') ||
      ui.freshness === 'stale' ||
      (videoAvailable && ui.videoState === 'reconnecting');
    if (stillDegraded && obs.step < MAX_STEPS - 2) {
      return 'wait_and_observe';
    }
    return 'finish_diagnosis';
  }

  const activeInc = createdIncidentId
    ? ui.incidentRows.find((r) => r.id === createdIncidentId)
    : undefined;

  if (!createdIncidentId && !activeInc) {
    if (obs.step >= 2 && ui.freshness === 'stale') {
      return obs.step === 2 ? 'create_incident_map' : 'wait_and_observe';
    }
    return 'create_incident_map';
  }

  if (!activeInc) {
    return obs.step >= 10 ? 'finish_diagnosis' : 'wait_and_observe';
  }

  const isEnRoute = activeInc.text.includes('en_route');
  const isOnScene = activeInc.text.includes('on_scene');
  const isOpen = activeInc.text.includes('open');

  if (isOpen) {
    if (ui.autoDispatchEnabled && ui.socketStatus.includes('connected') && ui.freshness !== 'stale') {
      return 'auto_dispatch';
    }
    if (obs.step % 2 === 1) return 'refresh_candidates';
    return obs.step >= 10 ? 'finish_diagnosis' : 'wait_and_observe';
  }

  if (isEnRoute) {
    if (obs.actionTaken === 'auto_dispatch') return 'focus_assigned_drone';
    return 'wait_and_observe';
  }

  if (isOnScene) {
    if ((!ui.socketStatus.includes('connected') || (videoAvailable && ui.videoState === 'reconnecting')) && obs.step < 11) {
      return 'wait_and_observe';
    }
    if (videoAvailable && obs.step < 6) {
      return 'wait_and_observe';
    }
    return 'resolve_incident';
  }

  return obs.step >= 10 ? 'finish_diagnosis' : 'wait_and_observe';
}

function buildHeuristicDiagnosis(
  observations: AgentObservation[],
  videoAvailable: boolean,
  createdIncidentId: string | null,
): BlindDiagnosis {
  const symptoms: string[] = [];
  const evidence: string[] = [];

  const sawDisconnect = observations.some((o) => !o.ui.socketStatus.includes('connected'));
  const sawStaleWhileSocketUp = observations.some(
    (o) => o.ui.socketStatus.includes('connected') && o.ui.freshness === 'stale',
  );
  const delayedCount = observations.filter(
    (o) => o.ui.socketStatus.includes('connected') && o.ui.freshness === 'delayed',
  ).length;
  const liveVideoStalls = observations.filter(
    (o) => o.ui.videoState === 'live' && o.videoTimeDelta !== null && o.videoTimeDelta === 0,
  ).length;
  const maxWhep404s = Math.max(0, ...observations.map((o) => o.whepReconnect404s));
  const sawVideoIssue =
    videoAvailable &&
    (observations.some((o) => o.ui.videoState === 'reconnecting') || liveVideoStalls >= 2);
  const sawPageOrAppHttpErr = observations.some(
    (o) => o.pageErrors.length > 0 || o.appHttpErrors.length > 0 || o.appRequestFailures.length > 0,
  );
  const sawIneligibleBlock = observations.some((o) => {
    const row = createdIncidentId ? o.ui.incidentRows.find((r) => r.id === createdIncidentId) : o.ui.incidentRows[0];
    return Boolean(row && row.text.includes('open') && !o.ui.autoDispatchEnabled && o.ui.candidateSummary.length > 0 && o.ui.candidateSummary.every((c) => !c.eligible));
  });

  const incidentObs = createdIncidentId
    ? observations.filter((o) => o.ui.incidentRows.some((r) => r.id === createdIncidentId))
    : observations;
  const etaValues = incidentObs
    .map((o) => parseEta(o.ui.etaText))
    .filter((v): v is number => v !== null && v > 0);
  const etaDecreased = etaValues.length >= 2 && etaValues[etaValues.length - 1] < etaValues[0];
  const reachedOnScene = incidentObs.some((o) =>
    o.ui.incidentRows.some((r) => (!createdIncidentId || r.id === createdIncidentId) && r.text.includes('on_scene')),
  );
  const resolved = observations.some((o) => o.actionTaken === 'resolve_incident');

  const last = observations[observations.length - 1];
  const recovered =
    Boolean(last) &&
    last.ui.socketStatus.includes('connected') &&
    last.ui.freshness === 'live';

  if (sawDisconnect) {
    const first = observations.find((o) => !o.ui.socketStatus.includes('connected'))!;
    symptoms.push(`Socket status dropped to "${first.ui.socketStatus}" with freshness "${first.ui.freshness}"`);
    evidence.push(`Step ${first.step} (${first.elapsedMs}ms): socket=${first.ui.socketStatus}, freshness=${first.ui.freshness}`);
  }
  if (sawStaleWhileSocketUp) {
    const first = observations.find((o) => o.ui.socketStatus.includes('connected') && o.ui.freshness === 'stale')!;
    symptoms.push('Telemetry freshness degraded to "stale" while browser socket remained connected');
    evidence.push(`Step ${first.step} (${first.elapsedMs}ms): socket=${first.ui.socketStatus}, freshness=stale`);
  }
  if (sawIneligibleBlock) {
    const first = observations.find((o) => o.ui.candidateSummary.length > 0 && o.ui.candidateSummary.every((c) => !c.eligible))!;
    symptoms.push('All drone candidates became ineligible; Auto-Dispatch disabled');
    evidence.push(`Step ${first.step}: ${first.ui.candidateSummary[0]?.text ?? 'candidates ineligible'}`);
  }
  if (delayedCount >= 2) {
    const first = observations.find((o) => o.ui.socketStatus.includes('connected') && o.ui.freshness === 'delayed')!;
    symptoms.push(`Telemetry freshness degraded to "delayed" across ${delayedCount} observation(s)`);
    evidence.push(`Step ${first.step} (${first.elapsedMs}ms): freshness=delayed while socket connected`);
  }
  if (sawVideoIssue) {
    const first =
      observations.find((o) => o.ui.videoState === 'reconnecting') ??
      observations.find((o) => o.ui.videoState === 'live' && o.videoTimeDelta === 0)!;
    symptoms.push(`Video stream interrupted (state="${first.ui.videoState}", delta=${first.videoTimeDelta})`);
    evidence.push(
      `Step ${first.step}: videoState=${first.ui.videoState}, videoTimeDelta=${first.videoTimeDelta}, whepReconnect404s=${maxWhep404s}`,
    );
  }
  if (sawPageOrAppHttpErr) {
    const lastObs = observations[observations.length - 1];
    symptoms.push('Application runtime/HTTP error observed in browser');
    evidence.push(`pageErrors=${lastObs.pageErrors.length}, appHttpErrors=${lastObs.appHttpErrors.length}, reqFail=${lastObs.appRequestFailures.length}`);
  }

  // Classify primary suspected fault from user-visible symptoms only
  let suspectedFaultCategory: FaultCategory = 'none';
  let overallHealth: BlindDiagnosis['overallHealth'] = 'healthy';
  let severity: BlindDiagnosis['severity'] = 'none';

  if (sawDisconnect) {
    suspectedFaultCategory = 'socket_transport';
    overallHealth = 'degraded';
    severity = 'high';
  } else if (sawStaleWhileSocketUp || sawIneligibleBlock) {
    suspectedFaultCategory = 'simulator_offline';
    overallHealth = recovered ? 'degraded' : 'failed';
    severity = 'high';
  } else if (delayedCount >= 2) {
    suspectedFaultCategory = 'telemetry_delay';
    overallHealth = 'degraded';
    severity = 'medium';
  } else if (sawVideoIssue) {
    suspectedFaultCategory = 'video_stream';
    overallHealth = 'degraded';
    severity = 'medium';
  } else if (sawPageOrAppHttpErr) {
    suspectedFaultCategory = 'ui_error';
    overallHealth = 'failed';
    severity = 'high';
  } else {
    evidence.push(
      `Completed E2E workflow cleanly for ${createdIncidentId ?? 'incident'} (etaDecreased=${etaDecreased}, reachedOnScene=${reachedOnScene}, resolved=${resolved})`,
    );
  }

  const summary =
    overallHealth === 'healthy'
      ? 'Deterministic heuristic evaluation observed normal end-to-end operator workflow with live telemetry and zero anomalies.'
      : `Deterministic heuristic evaluation detected ${suspectedFaultCategory} (${symptoms.join('; ')}).`;

  return {
    overallHealth,
    observedSymptoms: symptoms,
    suspectedFaultCategory,
    severity,
    recovered,
    missionCompleted: reachedOnScene || resolved,
    evidence,
    summary,
  };
}

function summarizeObservationHistory(observations: AgentObservation[], videoAvailable: boolean) {
  const timeline = observations.map((o) => ({
    step: o.step,
    elapsedMs: o.elapsedMs,
    action: o.actionTaken,
    socketStatus: o.ui.socketStatus,
    freshness: o.ui.freshness,
    videoState: o.ui.videoState,
    videoTimeDelta: o.videoTimeDelta,
    incidents: o.ui.incidentRows,
  }));

  const confirmedDegradations: string[] = [];
  const supportingSignals: string[] = [];

  // 1. Socket transport (ignore step 0; require repeated drops or corroborated disconnected freshness)
  const disconnectSteps = observations.filter((o) => o.step > 0 && !o.ui.socketStatus.includes('connected'));
  if (
    disconnectSteps.length >= 2 ||
    (disconnectSteps.length === 1 && disconnectSteps[0].ui.freshness === 'disconnected')
  ) {
    confirmedDegradations.push(
      `[socket_transport] socket=${disconnectSteps[0].ui.socketStatus}, freshness=${disconnectSteps[0].ui.freshness} at step(s) ${disconnectSteps.map((d) => d.step).join(',')}`,
    );
  } else if (disconnectSteps.length === 1) {
    supportingSignals.push(
      `single transient socket=${disconnectSteps[0].ui.socketStatus} at step ${disconnectSteps[0].step}`,
    );
  }

  // 2. Telemetry delay (require >= 2 delayed observations while socket is connected)
  const delayedSteps = observations.filter(
    (o) => o.ui.socketStatus.includes('connected') && o.ui.freshness === 'delayed',
  );
  if (delayedSteps.length >= 2) {
    confirmedDegradations.push(
      `[telemetry_delay] freshness=delayed while socket connected across ${delayedSteps.length} steps (${delayedSteps.map((d) => d.step).join(',')})`,
    );
  } else if (delayedSteps.length === 1) {
    supportingSignals.push(`isolated freshness=delayed at step ${delayedSteps[0].step}`);
  }

  // 3. Simulator offline (stale freshness while connected, or candidates explicitly simulator_offline/ineligible)
  const staleSteps = observations.filter(
    (o) => o.ui.socketStatus.includes('connected') && o.ui.freshness === 'stale',
  );
  if (staleSteps.length >= 1) {
    confirmedDegradations.push(
      `[simulator_offline] freshness=stale while socket connected at step(s) ${staleSteps.map((s) => s.step).join(',')}`,
    );
  }
  const simBlockedSteps = observations.filter(
    (o) =>
      o.ui.incidentRows.some((r) => r.text.includes('open')) &&
      !o.ui.autoDispatchEnabled &&
      o.ui.candidateSummary.length > 0 &&
      o.ui.candidateSummary.some((c) => !c.eligible && c.text.includes('simulator_offline')),
  );
  if (simBlockedSteps.length >= 1) {
    confirmedDegradations.push(
      `[simulator_offline] candidates marked simulator_offline/ineligible preventing dispatch at step(s) ${simBlockedSteps.map((s) => s.step).join(',')}`,
    );
  }

  // 4. Video stream (ignore step 0 connecting / null delta; dt < -0.5 is supporting only)
  if (videoAvailable) {
    const videoReconnectingSteps = observations.filter((o) => o.step > 0 && o.ui.videoState === 'reconnecting');
    if (videoReconnectingSteps.length >= 1) {
      confirmedDegradations.push(
        `[video_stream] videoState=reconnecting at step(s) ${videoReconnectingSteps.map((v) => v.step).join(',')}`,
      );
    }

    const videoFrozenSteps = observations.filter(
      (o) => o.step > 0 && o.ui.videoState === 'live' && o.videoTimeDelta === 0,
    );
    if (videoFrozenSteps.length >= 2) {
      confirmedDegradations.push(
        `[video_stream] videoTimeDelta=0 while videoState=live across ${videoFrozenSteps.length} steps (${videoFrozenSteps.map((v) => v.step).join(',')})`,
      );
    } else if (videoFrozenSteps.length === 1) {
      supportingSignals.push(`single videoTimeDelta=0 while videoState=live at step ${videoFrozenSteps[0].step}`);
    }

    const videoResetSteps = observations.filter(
      (o) => o.step > 0 && o.videoTimeDelta !== null && o.videoTimeDelta < -0.5,
    );
    if (videoResetSteps.length >= 1) {
      supportingSignals.push(
        `negative videoTimeDelta (${videoResetSteps.map((v) => `step ${v.step}:${v.videoTimeDelta}`).join(', ')}) — possible stream reset`,
      );
    }

    const maxWhep404s = Math.max(0, ...observations.map((o) => o.whepReconnect404s));
    if (maxWhep404s > 0) {
      supportingSignals.push(`whepReconnect404s=${maxWhep404s} observed during video reconnect`);
    }
  }

  // 5. UI / application errors aggregated across every observation in the run
  const seenPageErrors = new Map<string, { step: number; timestamp: number; message: string }>();
  const seenReqFailures = new Map<string, { step: number; timestamp: number; method: string; url: string; failure: string }>();
  const seenHttpErrors = new Map<string, { step: number; timestamp: number; status: number; url: string; blocking: boolean }>();

  for (const o of observations) {
    for (const msg of o.pageErrors) {
      if (!seenPageErrors.has(msg)) {
        seenPageErrors.set(msg, { step: o.step, timestamp: o.timestamp, message: msg });
      }
    }
    const stepBlocked =
      Boolean(o.ui.feedbackText?.toLowerCase().includes('fail')) ||
      o.actionNote.includes('unavailable') ||
      o.actionNote.includes('disabled');
    for (const rf of o.appRequestFailures) {
      const isWhepReq = /\/whep(?:$|\?)/.test(rf.url);
      const isBenignAbort = rf.failure === 'net::ERR_ABORTED' && !stepBlocked;
      if (isWhepReq || isBenignAbort) continue;
      const key = `${rf.timestamp}|${rf.method}|${rf.url}|${rf.failure}`;
      if (!seenReqFailures.has(key)) {
        seenReqFailures.set(key, { step: o.step, timestamp: rf.timestamp, method: rf.method, url: rf.url, failure: rf.failure });
      }
    }
    for (const he of o.appHttpErrors) {
      const key = `${he.timestamp}|${he.status}|${he.url}`;
      const prev = seenHttpErrors.get(key);
      if (!prev) {
        seenHttpErrors.set(key, { step: o.step, timestamp: he.timestamp, status: he.status, url: he.url, blocking: stepBlocked });
      } else if (stepBlocked && !prev.blocking) {
        prev.blocking = true;
      }
    }
  }

  if (seenPageErrors.size > 0) {
    const entries = [...seenPageErrors.values()];
    confirmedDegradations.push(
      `[ui_error] ${entries.length} uncaught pageError(s): ${entries.map((e) => `step ${e.step} (${e.timestamp}): ${e.message}`).join('; ')}`,
    );
  }
  if (seenReqFailures.size > 0) {
    const entries = [...seenReqFailures.values()];
    confirmedDegradations.push(
      `[ui_error] ${entries.length} app request failure(s): ${entries.map((e) => `step ${e.step} (${e.timestamp}): ${e.method} ${e.url} (${e.failure})`).join('; ')}`,
    );
  }

  const httpEntries = [...seenHttpErrors.values()];
  const hasBlockingHttp = httpEntries.some((e) => e.blocking);
  if (httpEntries.length >= 2 || hasBlockingHttp) {
    confirmedDegradations.push(
      `[ui_error] ${httpEntries.length} repeated/blocking appHttpError(s): ${httpEntries.map((e) => `step ${e.step} (${e.timestamp}): ${e.status} ${e.url}`).join('; ')}`,
    );
  } else if (httpEntries.length === 1) {
    const e = httpEntries[0];
    supportingSignals.push(
      `single non-blocking appHttpError at step ${e.step} (${e.timestamp}): ${e.status} ${e.url}`,
    );
  }

  return {
    timeline,
    evidenceSummary: { confirmedDegradations, supportingSignals },
  };
}

export async function runBlindQaAgent(
  browser: BrowserDriver,
  llm: LlmClient,
  context: { runNumber: number; videoAvailable: boolean; onBaselineReady?: () => void },
): Promise<BlindAgentResult> {
  browser.resetObservations();
  const page = await browser.openSession();
  await page.waitForTimeout(1800);

  const runTag = `run-${context.runNumber}`;
  const viewport = new OperatorViewport(browser, page, runTag);

  let step = 0;
  let obs = await viewport.observe(step, 'initial_observe', 'Opened cockpit and verified initial render');
  context.onBaselineReady?.();
  let llmDiagnosis: BlindDiagnosis | null = null;
  let usedLiveLlm = false;

  while (step < MAX_STEPS - 1) {
    step++;
    let nextAction: AgentActionName = heuristicNextAction(
      obs,
      context.videoAvailable,
      viewport.createdIncidentId,
      viewport.hasResolvedIncident,
    );
    let actionReason = 'Heuristic policy';

    if (llm.isLiveLlm) {
      try {
        const { timeline, evidenceSummary } = summarizeObservationHistory(
          viewport.observations,
          context.videoAvailable,
        );
        const compactHistory = viewport.observations.slice(-5).map((o) => ({
          step: o.step,
          elapsedMs: o.elapsedMs,
          action: o.actionTaken,
          socketStatus: o.ui.socketStatus,
          freshness: o.ui.freshness,
          flightStatus: o.ui.flightStatus,
          eta: o.ui.etaText,
          videoState: o.ui.videoState,
          videoTimeDelta: o.videoTimeDelta,
          videoReset: o.videoTimeDelta !== null && o.videoTimeDelta < -0.5,
          incidents: o.ui.incidentRows,
          autoDispatchEnabled: o.ui.autoDispatchEnabled,
          candidates: o.ui.candidateSummary.slice(0, 2),
          appErrors: o.appHttpErrors.length + o.pageErrors.length,
        }));
        const prompt = [
          'You are an independent QA operator testing a live drone incident response cockpit.',
          'Test the normal workflow (create incident on map, dispatch drone, watch flight/ETA/video, resolve when arrived) and diagnose any system degradation based exclusively on observed evidence.',
          `Video stream expected: ${context.videoAvailable}`,
          `Complete timeline: ${JSON.stringify(timeline)}`,
          `Evidence summary: ${JSON.stringify(evidenceSummary)}`,
          `Recent observations: ${JSON.stringify(compactHistory)}`,
          'Allowed actions: "create_incident_map", "refresh_candidates", "auto_dispatch", "focus_assigned_drone", "wait_and_observe", "resolve_incident", "finish_diagnosis".',
          'Diagnosis rules:',
          '1. Distinguish missionCompleted from overallHealth: completing an incident successfully does NOT prove the system was healthy.',
          '2. If any confirmed degradation occurred at any point in the timeline/evidenceSummary, diagnose overallHealth: "degraded" (or "failed") even if the system recovered before the final observation.',
          '3. Set recovered: true when the observed fault subsequently clears and the relevant system returns to a healthy state (e.g. socket connected, freshness live, video live).',
          '4. Do NOT classify isolated supportingSignals (such as a lone negative videoTimeDelta or single transient) as confirmed faults by themselves.',
          '5. Ignore normal step-0 videoState="connecting" and videoTimeDelta=null during initial startup.',
          '6. Use exact category names: "none", "socket_transport", "telemetry_delay", "simulator_offline", "video_stream", "ui_error", "unknown".',
          '7. Base your diagnosis exclusively on observed evidence; never assume a fault merely because a scenario is being tested.',
          'Respond strictly as JSON: {"thought": string, "action": string, "diagnosis"?: {"overallHealth": "healthy"|"degraded"|"failed", "observedSymptoms": string[], "suspectedFaultCategory": "none"|"socket_transport"|"simulator_offline"|"telemetry_delay"|"video_stream"|"ui_error"|"unknown", "severity": "none"|"low"|"medium"|"high", "recovered": boolean, "missionCompleted": boolean, "evidence": string[], "summary": string}}.',
        ].join('\n');
        const reply = await llm.askJson<{ thought: string; action: AgentActionName; diagnosis?: BlindDiagnosis }>(
          prompt,
          [obs.screenshotPath],
        );
        if (reply?.action) {
          usedLiveLlm = true;
          nextAction = reply.action;
          actionReason = reply.thought ?? 'LLM reasoning';
          if (reply.action === 'finish_diagnosis' && reply.diagnosis) {
            llmDiagnosis = reply.diagnosis;
          }
        }
      } catch (err) {
        actionReason = `LLM error fallback (${(err as Error).message})`;
      }
    }

    if (nextAction === 'finish_diagnosis') {
      obs = await viewport.observe(step, 'finish_diagnosis', actionReason);
      break;
    }

    const note = await viewport.act(nextAction);
    obs = await viewport.observe(step, nextAction, `${actionReason}: ${note}`);
  }

  const diagnosedByLlm = usedLiveLlm && llmDiagnosis !== null;
  let finalDiagnosis: BlindDiagnosis;
  if (diagnosedByLlm && llmDiagnosis) {
    finalDiagnosis = {
      ...llmDiagnosis,
      suspectedFaultCategory: VALID_CATEGORIES.has(llmDiagnosis.suspectedFaultCategory)
        ? llmDiagnosis.suspectedFaultCategory
        : 'unknown',
    };
  } else {
    finalDiagnosis = buildHeuristicDiagnosis(viewport.observations, context.videoAvailable, viewport.createdIncidentId);
  }

  return {
    reasoningMode: diagnosedByLlm ? 'live-llm' : 'deterministic-heuristic-fallback',
    modelLabel: diagnosedByLlm ? `${llm.config.provider}/${llm.config.model}` : 'deterministic-state-machine',
    diagnosis: finalDiagnosis,
    observations: viewport.observations,
    screenshots: viewport.screenshots,
    finalPage: page,
  };
}
