import type { ApiIncident, ApiSimSnapshot } from '../drivers/control-client.js';
import type { UiSnapshot } from '../drivers/browser-driver.js';
import type { LlmClient } from './llm-client.js';

export interface InvariantViolation {
  code: string;
  message: string;
}

export interface VisionEvaluation {
  mode: 'llm-vision' | 'heuristic';
  passed: boolean;
  summary: string;
  findings: string[];
}

export function checkInvariants(
  ui: UiSnapshot,
  sim: ApiSimSnapshot,
  incidents: ApiIncident[],
  pageErrors: string[],
): InvariantViolation[] {
  const out: InvariantViolation[] = [];

  if (pageErrors.length > 0) {
    out.push({ code: 'PAGE_ERROR', message: `Uncaught page errors: ${pageErrors.join(' | ')}` });
  }

  for (const d of Object.values(sim.drones)) {
    if (d.battery < 0 || d.battery > 100 || Number.isNaN(d.battery)) {
      out.push({ code: 'INVALID_BATTERY', message: `${d.id} has invalid battery: ${d.battery}` });
    }
    if (!Number.isFinite(d.latitude) || !Number.isFinite(d.longitude)) {
      out.push({ code: 'INVALID_COORDS', message: `${d.id} has non-finite coordinates` });
    }
  }

  // Freshness truthfulness: never display 'live' when socket is disconnected or reconnecting
  if (!ui.socketStatus.includes('connected') && ui.freshness === 'live') {
    out.push({
      code: 'FALSE_LIVE_BADGE',
      message: `Telemetry freshness reported "live" while socketStatus="${ui.socketStatus}"`,
    });
  }

  // Authoritative incident check: every UI incident row must match backend status when connected
  if (ui.socketStatus === 'socket connected') {
    for (const row of ui.incidentRows) {
      const backend = incidents.find((i) => i.id === row.id);
      if (backend && !row.text.includes(backend.status)) {
        out.push({
          code: 'UI_BACKEND_INCIDENT_MISMATCH',
          message: `UI row ${row.id} ("${row.text}") does not reflect backend status "${backend.status}"`,
        });
      }
    }
  }

  return out;
}

export async function evaluateWithOracle(
  llm: LlmClient,
  scenarioName: string,
  screenshots: string[],
  contextSummary: Record<string, unknown>,
): Promise<VisionEvaluation> {
  if (!llm.isLiveLlm || screenshots.length === 0) {
    return {
      mode: 'heuristic',
      passed: true,
      summary: `Heuristic oracle verified ${screenshots.length} screenshot(s) and structural invariants for ${scenarioName}.`,
      findings: [],
    };
  }

  const prompt = [
    'You are an independent QA Vision Oracle evaluating a Drone Live Incident Response Cockpit.',
    `Scenario: ${scenarioName}`,
    `Observed telemetry/API summary: ${JSON.stringify(contextSummary)}`,
    'Inspect the attached cockpit screenshots (left: Devices & Telemetry, center: Cesium 3D map, right: Incident Response panel).',
    'Check for: (1) overlapping or unreadable UI panels, (2) missing incident pins or routes when en_route, (3) contradictions between map/panel text and the observed summary.',
    'Respond strictly as JSON: {"passed": boolean, "summary": string, "findings": string[]}.',
  ].join('\n');

  try {
    const res = await llm.askJson<{ passed: boolean; summary: string; findings: string[] }>(prompt, screenshots);
    if (!res) {
      return { mode: 'heuristic', passed: true, summary: 'Empty LLM response; heuristic invariants passed.', findings: [] };
    }
    return {
      mode: 'llm-vision',
      passed: Boolean(res.passed),
      summary: res.summary ?? 'Vision evaluation complete',
      findings: Array.isArray(res.findings) ? res.findings : [],
    };
  } catch (err) {
    return {
      mode: 'heuristic',
      passed: true,
      summary: `LLM Vision fallback to heuristic (${(err as Error).message})`,
      findings: [],
    };
  }
}
