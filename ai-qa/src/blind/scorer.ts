import type { UiSnapshot } from '../drivers/browser-driver.js';
import { checkInvariants, type InvariantViolation } from '../ai/oracle.js';
import type { BlindAgentResult } from './agent.js';
import type { GroundTruthReveal } from './chaos-director.js';

export type ScoringOutcome =
  | 'true_negative_healthy'
  | 'true_positive_exact'
  | 'true_positive_wrong_category'
  | 'false_positive'
  | 'missed_fault';

export interface SocketSpyRunMetrics {
  runTopicsObserved: number;
  runMessages: number;
  runIncidentBroadcasts: number;
  runAnomaliesCount: number;
}

export interface BlindRunScore {
  runId: string;
  passed: boolean;
  outcome: ScoringOutcome;
  faultDetectedCorrectly: boolean;
  categoryMatched: boolean;
  falsePositive: boolean;
  recoveryVerified: boolean;
  invariants: InvariantViolation[];
  reasoningMode: BlindAgentResult['reasoningMode'];
  modelLabel: string;
  agentDurationMs: number;
  truth: GroundTruthReveal;
  agentResult: Omit<BlindAgentResult, 'finalPage'>;
  postRecoveryUi: UiSnapshot;
  socketSpyRun?: SocketSpyRunMetrics;
}

export function scoreBlindRun(
  agentResult: BlindAgentResult,
  truth: GroundTruthReveal,
  postRecoveryUi: UiSnapshot,
  agentDurationMs: number,
  pageErrors: string[],
  socketSpyRun?: SocketSpyRunMetrics,
): BlindRunScore {
  const hasHiddenFault = truth.spec.faultKind !== null;
  const agentFlaggedFault = agentResult.diagnosis.overallHealth !== 'healthy';

  let outcome: ScoringOutcome;
  if (!hasHiddenFault && !agentFlaggedFault) {
    outcome = 'true_negative_healthy';
  } else if (!hasHiddenFault && agentFlaggedFault) {
    outcome = 'false_positive';
  } else if (hasHiddenFault && !agentFlaggedFault) {
    outcome = 'missed_fault';
  } else if (agentResult.diagnosis.suspectedFaultCategory === truth.spec.expectedCategory) {
    outcome = 'true_positive_exact';
  } else {
    outcome = 'true_positive_wrong_category';
  }

  const faultDetectedCorrectly = hasHiddenFault === agentFlaggedFault;
  const categoryMatched = agentResult.diagnosis.suspectedFaultCategory === truth.spec.expectedCategory;
  const falsePositive = !hasHiddenFault && agentFlaggedFault;

  const invariants = checkInvariants(
    postRecoveryUi,
    truth.postRecovery.simState,
    truth.postRecovery.incidents,
    pageErrors,
  );

  const recoveryVerified =
    truth.postRecovery.health.simulator === 'connected' &&
    postRecoveryUi.socketStatus.includes('connected') &&
    postRecoveryUi.freshness === 'live' &&
    invariants.length === 0;

  const passed =
    faultDetectedCorrectly &&
    categoryMatched &&
    !falsePositive &&
    recoveryVerified &&
    invariants.length === 0;

  const { finalPage: _omit, ...agentSummary } = agentResult;

  return {
    runId: truth.spec.id,
    passed,
    outcome,
    faultDetectedCorrectly,
    categoryMatched,
    falsePositive,
    recoveryVerified,
    invariants,
    reasoningMode: agentResult.reasoningMode,
    modelLabel: agentResult.modelLabel,
    agentDurationMs,
    truth,
    agentResult: agentSummary,
    postRecoveryUi,
    socketSpyRun,
  };
}
