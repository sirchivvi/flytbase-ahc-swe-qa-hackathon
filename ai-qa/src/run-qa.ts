import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LlmClient } from './ai/llm-client.js';
import { runAllScenarios, type ScenarioResult } from './ai/scenarios.js';
import { BrowserDriver } from './drivers/browser-driver.js';
import { ControlClient } from './drivers/control-client.js';
import { SocketSpy } from './drivers/socket-spy.js';

const API_URL = process.env.API_URL ?? 'http://localhost:4000';
const COCKPIT_URL = process.env.COCKPIT_URL ?? 'http://localhost:5173';
const ARTIFACTS_DIR = join(process.cwd(), 'artifacts');
const SCREENSHOTS_DIR = join(ARTIFACTS_DIR, 'qa-screenshots');

function renderMarkdownReport(
  results: ScenarioResult[],
  provider: string,
  model: string,
  spySummary: ReturnType<SocketSpy['summary']>,
): string {
  const passed = results.filter((r) => r.passed).length;
  const lines: string[] = [
    '# Independent AI-Powered QA Report',
    '',
    `- **Generated**: ${new Date().toISOString()}`,
    `- **Target Cockpit**: ${COCKPIT_URL}`,
    `- **Target Backend**: ${API_URL}`,
    `- **AI Oracle Mode**: \`${provider}\` (\`${model}\`)`,
    `- **Scenarios Passed**: ${passed} / ${results.length}`,
    `- **Socket Spy**: ${spySummary.totalMessages} telemetry messages across ${spySummary.totalTopicsObserved} topics, ${spySummary.incidentBroadcasts} incident broadcasts, ${spySummary.anomalies.length} stream anomalies`,
    '',
    '## Scenario Results',
    '',
    '| Scenario | Result | Duration | Faults | Oracle |',
    '|---|---|---|---|---|',
  ];

  for (const r of results) {
    const status = r.passed ? 'PASS' : 'FAIL';
    const faults = r.faultsInjected.length ? r.faultsInjected.join(', ') : 'none';
    lines.push(`| \`${r.id}\` | ${status} | ${(r.durationMs / 1000).toFixed(1)}s | ${faults} | ${r.oracle.mode} |`);
  }

  lines.push('');
  for (const r of results) {
    lines.push(`### ${r.passed ? 'PASS' : 'FAIL'} — ${r.title}`);
    if (r.error) lines.push(`- **Error**: \`${r.error}\``);
    for (const s of r.steps) lines.push(`- ${s}`);
    if (r.invariants.length > 0) {
      lines.push(`- **Invariant Violations**: ${r.invariants.map((v) => `${v.code}: ${v.message}`).join('; ')}`);
    }
    lines.push(`- **Oracle Summary**: ${r.oracle.summary}`);
    if (r.oracle.findings.length > 0) {
      lines.push(`- **Oracle Findings**: ${r.oracle.findings.join('; ')}`);
    }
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

  console.log(`[qa] Running independent QA suite (provider=${llm.config.provider}, model=${llm.config.model})`);

  try {
    const results = await runAllScenarios({ control, browser, llm });
    const spySummary = spy.summary();
    const allPassed = results.every((r) => r.passed) && spySummary.anomalies.length === 0;

    const jsonReport = {
      generatedAt: new Date().toISOString(),
      oracle: llm.config,
      socketSpy: spySummary,
      passedCount: results.filter((r) => r.passed).length,
      totalCount: results.length,
      results,
    };
    const mdReport = renderMarkdownReport(results, llm.config.provider, llm.config.model, spySummary);

    await writeFile(join(ARTIFACTS_DIR, 'qa-report.json'), JSON.stringify(jsonReport, null, 2));
    await writeFile(join(ARTIFACTS_DIR, 'qa-report.md'), mdReport);

    console.log(`\n[qa] Report written to ai-qa/artifacts/qa-report.md`);
    console.log(`[qa] Passed ${jsonReport.passedCount}/${jsonReport.totalCount} scenarios.`);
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
  console.error('[qa] Fatal error:', err);
  process.exit(1);
});
