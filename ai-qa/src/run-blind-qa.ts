import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LlmClient } from './ai/llm-client.js';
import { BrowserDriver } from './drivers/browser-driver.js';
import { ControlClient } from './drivers/control-client.js';
import { SocketSpy } from './drivers/socket-spy.js';
import { runBlindQaAgent } from './blind/agent.js';
import { ChaosDirector } from './blind/chaos-director.js';
import { scoreBlindRun, type BlindRunScore } from './blind/scorer.js';

const API_URL = process.env.API_URL ?? 'http://localhost:4000';
const COCKPIT_URL = process.env.COCKPIT_URL ?? 'http://localhost:5173';
const ARTIFACTS_DIR = join(process.cwd(), 'artifacts');
const SCREENSHOTS_DIR = join(ARTIFACTS_DIR, 'blind-screenshots');

function renderMarkdown(scores: BlindRunScore[], spySummary: ReturnType<SocketSpy['summary']>): string {
  const passedCount = scores.filter((s) => s.passed).length;
  const firstMode = scores[0]?.reasoningMode ?? 'deterministic-heuristic-fallback';
  const firstModel = scores[0]?.modelLabel ?? 'deterministic-state-machine';
  const modeDisclaimer =
    firstMode === 'live-llm'
      ? `Live LLM agentic reasoning (\`${firstModel}\`) selected operator actions and diagnosed faults from screenshots and DOM telemetry.`
      : `Deterministic heuristic fallback (\`${firstModel}\`) ran because no live LLM API key was configured. This mode uses rule-based operator state-machine reasoning, not live LLM inference.`;

  const lines: string[] = [
    '# Independent Blind Agentic QA Report',
    '',
    `- **Generated**: ${new Date().toISOString()}`,
    `- **Target Cockpit**: ${COCKPIT_URL}`,
    `- **Target Backend**: ${API_URL}`,
    `- **Reasoning Mode**: \`${firstMode}\` (\`${firstModel}\`)`,
    `- **Mode Note**: ${modeDisclaimer}`,
    `- **Runs Passed**: ${passedCount} / ${scores.length}`,
    `- **External Socket Spy**: ${spySummary.totalMessages} messages across ${spySummary.totalTopicsObserved} topics, ${spySummary.anomalies.length} stream anomalies`,
    '',
    '## Summary Scorecard',
    '',
    '| Run | Hidden Ground Truth | Agent Suspected Category | Outcome | Recovery | Score |',
    '|---|---|---|---|---|---|',
  ];

  for (const s of scores) {
    const gt = s.truth.spec.faultKind ?? 'none (healthy baseline)';
    lines.push(
      `| \`${s.runId}\` | \`${gt}\` | \`${s.agentResult.diagnosis.suspectedFaultCategory}\` | \`${s.outcome}\` | ${s.recoveryVerified ? 'OK' : 'FAIL'} | **${s.passed ? 'PASS' : 'FAIL'}** |`,
    );
  }

  lines.push('');
  for (const s of scores) {
    const gt = s.truth.spec.faultKind ?? 'none';
    lines.push(`## ${s.passed ? 'PASS' : 'FAIL'} — \`${s.runId}\``);
    lines.push(`- **Reasoning Mode**: \`${s.reasoningMode}\` (\`${s.modelLabel}\`)`);
    lines.push(`- **Duration**: ${(s.agentDurationMs / 1000).toFixed(1)}s (${s.agentResult.observations.length} observations)`);
    lines.push(`- **Agent Diagnosis (Blind)**: health=\`${s.agentResult.diagnosis.overallHealth}\`, category=\`${s.agentResult.diagnosis.suspectedFaultCategory}\`, severity=\`${s.agentResult.diagnosis.severity}\`, recovered=\`${s.agentResult.diagnosis.recovered}\``);
    lines.push(`- **Agent Summary**: ${s.agentResult.diagnosis.summary}`);
    lines.push(`- **Hidden Ground Truth (Post-Run Reveal)**: faultKind=\`${gt}\`, expectedCategory=\`${s.truth.spec.expectedCategory}\` (${s.truth.spec.description})`);
    lines.push(`- **Scoring Outcome**: \`${s.outcome}\` (falsePositive=${s.falsePositive}, recoveryVerified=${s.recoveryVerified})`);
    if (s.agentResult.diagnosis.observedSymptoms.length > 0) {
      lines.push(`- **Observed Symptoms**:`);
      for (const sym of s.agentResult.diagnosis.observedSymptoms) lines.push(`  - ${sym}`);
    }
    if (s.agentResult.diagnosis.evidence.length > 0) {
      lines.push(`- **Evidence**:`);
      for (const ev of s.agentResult.diagnosis.evidence) lines.push(`  - ${ev}`);
    }
    lines.push(
      `- **Post-Recovery State**: socket=\`${s.postRecoveryUi.socketStatus}\`, freshness=\`${s.postRecoveryUi.freshness}\`, simulator=\`${s.truth.postRecovery.health.simulator}\`, invariants=${s.invariants.length}`,
    );
    if (s.socketSpyRun) {
      lines.push(
        `- **Socket Spy (Run)**: ${s.socketSpyRun.runMessages} messages across ${s.socketSpyRun.runTopicsObserved} topics, ${s.socketSpyRun.runIncidentBroadcasts} incident broadcasts, ${s.socketSpyRun.runAnomaliesCount} anomalies`,
      );
    }
    if (s.invariants.length > 0) {
      lines.push(`- **Invariant Violations**: ${s.invariants.map((v) => `${v.code}: ${v.message}`).join('; ')}`);
    }
    lines.push(`- **Screenshots**: ${s.agentResult.screenshots.length} captured in \`ai-qa/artifacts/blind-screenshots/\``);
    lines.push('');
  }

  return lines.join('\n');
}

async function main(): Promise<void> {
  await mkdir(ARTIFACTS_DIR, { recursive: true });
  const control = new ControlClient(API_URL);
  const health = await control.health();
  if (health.simulator !== 'connected') {
    throw new Error(`Simulator is not connected (health=${JSON.stringify(health)})`);
  }

  const spy = new SocketSpy();
  await spy.connect(API_URL);

  const llm = new LlmClient();
  const browser = new BrowserDriver(COCKPIT_URL, SCREENSHOTS_DIR);
  await browser.init();

  const director = new ChaosDirector(control);
  const suite = await director.buildSuite();
  const scores: BlindRunScore[] = [];

  console.log(
    `[blind-qa] Starting ${suite.length} blind runs (reasoning=${llm.isLiveLlm ? `live-llm:${llm.config.provider}/${llm.config.model}` : 'deterministic-heuristic-fallback'}, video=${health.video})`,
  );

  try {
    for (let idx = 0; idx < suite.length; idx++) {
      const spec = suite[idx];
      const runNumber = idx + 1;
      console.log(`\n[blind-qa] === Blind Run ${runNumber}/${suite.length} ===`);

      // Reset per-run spy counters; ChaosDirector starts world; agent arms timer after step 0
      spy.resetRun();
      const handle = await director.startRun(spec, runNumber, 6);
      const t0 = Date.now();
      const agentResult = await runBlindQaAgent(browser, llm, {
        runNumber: handle.opaqueContext.runNumber,
        videoAvailable: handle.opaqueContext.videoAvailable,
        onBaselineReady: handle.armFaultTimer,
      });
      const agentDurationMs = Date.now() - t0;

      // Agent is finished; now clear faults, wait for fresh post-recovery telemetry, and reveal ground truth
      const truth = await handle.cleanupAndReveal();
      const recDeadline = Date.now() + 4500;
      let postRecoveryUi = await browser.snapshot(agentResult.finalPage);
      while (
        (postRecoveryUi.freshness !== 'live' || !postRecoveryUi.socketStatus.includes('connected')) &&
        Date.now() < recDeadline
      ) {
        await agentResult.finalPage.waitForTimeout(300);
        postRecoveryUi = await browser.snapshot(agentResult.finalPage);
      }

      const runSpy = spy.runSummary();
      const score = scoreBlindRun(agentResult, truth, postRecoveryUi, agentDurationMs, browser.pageErrors, {
        runTopicsObserved: runSpy.runTopicsObserved,
        runMessages: runSpy.runMessages,
        runIncidentBroadcasts: runSpy.runIncidentBroadcasts,
        runAnomaliesCount: runSpy.runAnomalies.length,
      });
      scores.push(score);

      console.log(
        `[blind-qa]   Result: ${score.passed ? 'PASS' : 'FAIL'} | outcome=${score.outcome} | agent=${agentResult.diagnosis.suspectedFaultCategory} | truth=${truth.spec.expectedCategory}`,
      );

      await browser.closeAllContexts();
    }

    const spySummary = spy.summary();
    const allPassed = scores.every((s) => s.passed) && spySummary.anomalies.length === 0;
    const md = renderMarkdown(scores, spySummary);
    const jsonOut = {
      generatedAt: new Date().toISOString(),
      reasoningMode: scores[0]?.reasoningMode ?? 'deterministic-heuristic-fallback',
      modelLabel: scores[0]?.modelLabel ?? 'deterministic-state-machine',
      passedCount: scores.filter((s) => s.passed).length,
      totalCount: scores.length,
      socketSpy: spySummary,
      scores,
    };

    await writeFile(join(ARTIFACTS_DIR, 'blind-qa-report.md'), md);
    await writeFile(join(ARTIFACTS_DIR, 'blind-qa-report.json'), JSON.stringify(jsonOut, null, 2));

    console.log(`\n[blind-qa] Report written to ai-qa/artifacts/blind-qa-report.md`);
    console.log(`[blind-qa] Passed ${jsonOut.passedCount}/${jsonOut.totalCount} blind runs.`);
    if (!allPassed) process.exitCode = 1;
  } finally {
    spy.close();
    await browser.close();
    await control.clearFaults().catch(() => undefined);
    await control.simControl('reset').catch(() => undefined);
    await control.simControl('start', 5).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error('[blind-qa] Fatal error:', err);
  process.exit(1);
});
