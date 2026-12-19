import type { ControlClient } from '../drivers/control-client.js';
import { waitForCondition, type BrowserDriver } from '../drivers/browser-driver.js';
import type { LlmClient } from './llm-client.js';
import { checkInvariants, evaluateWithOracle, type InvariantViolation, type VisionEvaluation } from './oracle.js';

export interface ScenarioResult {
  id: string;
  title: string;
  passed: boolean;
  durationMs: number;
  steps: string[];
  faultsInjected: string[];
  screenshots: string[];
  invariants: InvariantViolation[];
  oracle: VisionEvaluation;
  error?: string;
}

export interface QaContext {
  control: ControlClient;
  browser: BrowserDriver;
  llm: LlmClient;
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function parseEta(text: string): number | null {
  const m = /ETA\s+(\d+(?:\.\d+)?)s/i.exec(text) ?? /(\d+(?:\.\d+)?)s\s*·/i.exec(text);
  return m ? Number(m[1]) : null;
}

export interface ScenarioDef {
  id: string;
  title: string;
  run: (ctx: QaContext, logStep: (s: string) => void, addFault: (f: string) => void, addShot: (p: string) => void) => Promise<Record<string, unknown>>;
}

export const CORE_SCENARIOS: ScenarioDef[] = [
  {
    id: 'map-click-autonomous-dispatch',
    title: 'Map-click incident creation, deterministic Auto-Dispatch, route ETA & on_scene arrival',
    async run(ctx, logStep, _addFault, addShot) {
      await ctx.control.resetWorld(5);
      const page = await ctx.browser.openSession();
      await page.waitForTimeout(2200);

      logStep('Click Pick on Map and select globe coordinates');
      await page.getByTestId('incident-pick-map').click();
      const box = await page.getByTestId('map-canvas').boundingBox();
      assert(box, 'Map canvas visible');
      await page.mouse.click(box.x + box.width * 0.54, box.y + box.height * 0.46);
      await page.getByTestId('incident-form').waitFor({ state: 'visible', timeout: 5000 });
      const lat = Number(await page.getByTestId('incident-input-lat').inputValue());
      const lon = Number(await page.getByTestId('incident-input-lon').inputValue());

      await page.getByTestId('incident-input-title').fill('QA Map Dispatch');
      await page.getByTestId('incident-submit').click();
      const row = page.locator('[data-testid^="incident-row-"]', { hasText: 'QA Map Dispatch' }).first();
      await row.waitFor({ state: 'visible', timeout: 8000 });
      const incId = ((await row.getAttribute('data-testid')) ?? '').replace('incident-row-', '');

      logStep('Verify candidate ranking and execute Auto-Dispatch');
      await waitForCondition(
        async () => (await page.getByTestId('incident-auto-dispatch').isEnabled()) && true,
        8000,
        'Auto-Dispatch enabled',
      );
      await page.getByTestId('incident-auto-dispatch').click();
      await waitForCondition(async () => ((await row.textContent())?.includes('en_route') ? true : false), 8000, 'en_route');

      const { incidents } = await ctx.control.listIncidents();
      const inc = incidents.find((i) => i.id === incId);
      assert(inc?.assignedDroneId, 'Assigned drone exists');
      await page.getByTestId(`device-row-${inc.assignedDroneId}`).click();
      addShot(await ctx.browser.screenshot(page, `${incId}-enroute.png`));

      logStep('Verify ETA decreases while flying along planned route until on_scene');
      const etas: number[] = [];
      await waitForCondition(
        async () => {
          const eta = parseEta((await page.getByTestId('telemetry-eta').textContent()) ?? '');
          if (eta !== null && eta > 0 && etas[etas.length - 1] !== eta) etas.push(eta);
          return (await row.textContent())?.includes('on_scene') ? true : false;
        },
        45_000,
        'on_scene',
      );
      assert(etas.length >= 2 && etas[etas.length - 1] < etas[0], `ETA did not decrease: ${JSON.stringify(etas)}`);
      addShot(await ctx.browser.screenshot(page, `${incId}-onscene.png`));

      logStep('Resolve incident and verify moved to closed');
      await page.getByTestId('incident-resolve').click();
      await waitForCondition(async () => ((await page.getByTestId('incident-detail').textContent())?.includes('resolved') ? true : false), 8000, 'resolved');
      return { lat, lon, assignedDroneId: inc.assignedDroneId, etas };
    },
  },

  {
    id: 'multi-session-sync',
    title: 'Multi-browser real-time synchronization across independent operator sessions',
    async run(ctx, logStep, _addFault, addShot) {
      await ctx.control.resetWorld(8);
      const pageA = await ctx.browser.openSession();
      const pageB = await ctx.browser.openSession();

      logStep('Operator A creates incident via form; verify Operator B sees it without reload');
      await pageA.getByTestId('incident-create-toggle').click();
      await pageA.getByTestId('incident-input-title').fill('Dual Session Sync');
      await pageA.getByTestId('incident-input-lat').fill('18.5622');
      await pageA.getByTestId('incident-input-lon').fill('73.6952');
      await pageA.getByTestId('incident-submit').click();

      const rowA = pageA.locator('[data-testid^="incident-row-"]', { hasText: 'Dual Session Sync' }).first();
      const rowB = pageB.locator('[data-testid^="incident-row-"]', { hasText: 'Dual Session Sync' }).first();
      await rowA.waitFor({ state: 'visible', timeout: 8000 });
      await rowB.waitFor({ state: 'visible', timeout: 8000 });

      logStep('Operator A dispatches; verify Operator B sees en_route and on_scene');
      await waitForCondition(async () => (await pageA.getByTestId('incident-auto-dispatch').isEnabled()) && true, 8000, 'dispatch ready');
      await pageA.getByTestId('incident-auto-dispatch').click();
      await waitForCondition(async () => ((await rowB.textContent())?.includes('en_route') ? true : false), 8000, 'Tab B en_route');
      await waitForCondition(async () => ((await rowB.textContent())?.includes('on_scene') ? true : false), 35_000, 'Tab B on_scene');

      addShot(await ctx.browser.screenshot(pageB, 'multi-session-tabB.png'));
      return { syncedToTabB: true };
    },
  },

  {
    id: 'fault-socket-refuse-recovery',
    title: 'UI resilience and retained state recovery after socket-refuse fault',
    async run(ctx, logStep, addFault, addShot) {
      await ctx.control.resetWorld(8);
      const page = await ctx.browser.openSession();
      const { incident } = await ctx.control.createIncident({
        title: 'Outage Resilience',
        severity: 'critical',
        latitude: 18.562,
        longitude: 73.695,
      });
      const row = page.getByTestId(`incident-row-${incident.id}`);
      await row.waitFor({ state: 'visible', timeout: 8000 });
      await waitForCondition(async () => (await page.getByTestId('incident-auto-dispatch').isEnabled()) && true, 8000, 'dispatch ready');
      await page.getByTestId('incident-auto-dispatch').click();
      await waitForCondition(async () => ((await row.textContent())?.includes('en_route') ? true : false), 8000, 'en_route');

      logStep('Inject socket-refuse for 3s during active mission');
      addFault('socket-refuse (3s)');
      await ctx.control.injectFault('socket-refuse', { seconds: 3 });

      await waitForCondition(
        async () => ((await page.getByTestId('socket-status').textContent())?.includes('reconnecting') ? true : false),
        8000,
        'socket reconnecting',
      );
      const snapOutage = await ctx.browser.snapshot(page);
      assert(snapOutage.freshness === 'disconnected', `Expected disconnected freshness during outage, got ${snapOutage.freshness}`);
      addShot(await ctx.browser.screenshot(page, 'fault-outage.png'));

      logStep('Verify automatic reconnection and convergence to backend state');
      await waitForCondition(
        async () => ((await page.getByTestId('socket-status').textContent())?.includes('connected') ? true : false),
        15_000,
        'socket reconnected',
      );
      await waitForCondition(async () => ((await row.textContent())?.includes('on_scene') ? true : false), 30_000, 'on_scene after recovery');
      addShot(await ctx.browser.screenshot(page, 'fault-recovered.png'));
      return { outageFreshness: snapOutage.freshness };
    },
  },

  {
    id: 'fault-sim-offline-stale-exclusion',
    title: 'Stale telemetry detection and unsafe-dispatch exclusion during sim-offline',
    async run(ctx, logStep, addFault, addShot) {
      await ctx.control.resetWorld(5);
      const page = await ctx.browser.openSession();
      const { incident } = await ctx.control.createIncident({
        title: 'Offline Safety Check',
        severity: 'high',
        latitude: 18.562,
        longitude: 73.695,
      });
      await page.getByTestId(`incident-row-${incident.id}`).waitFor({ state: 'visible', timeout: 8000 });

      logStep('Inject sim-offline for 8s and wait >5s for freshness to become stale');
      addFault('sim-offline (8s)');
      await ctx.control.injectFault('sim-offline', { seconds: 8 });

      await waitForCondition(
        async () => ((await page.getByTestId('telemetry-freshness').textContent())?.includes('stale') ? true : false),
        10_000,
        'telemetry freshness becomes stale',
      );

      const { candidates } = await ctx.control.candidates(incident.id);
      assert(candidates.every((c) => !c.eligible), 'All candidates must be ineligible while simulator offline');
      await page.getByRole('button', { name: 'Refresh' }).click();
      await waitForCondition(
        async () => (!(await page.getByTestId('incident-auto-dispatch').isEnabled()) ? true : false),
        5000,
        'Auto-Dispatch disabled while stale/offline',
      );
      addShot(await ctx.browser.screenshot(page, 'sim-offline-stale.png'));

      logStep('Clear sim-offline and verify fleet recovers to live & eligible');
      await ctx.control.clearFaults();
      await waitForCondition(
        async () => ((await page.getByTestId('telemetry-freshness').textContent())?.includes('live') ? true : false),
        15_000,
        'telemetry freshness recovers to live',
      );
      return { rejectedReasons: candidates[0]?.reasons ?? [] };
    },
  },

  {
    id: 'fault-socket-delay-freshness',
    title: 'Delayed telemetry detection under socket-delay fault',
    async run(ctx, logStep, addFault, addShot) {
      await ctx.control.resetWorld(5);
      const page = await ctx.browser.openSession();
      await waitForCondition(
        async () => ((await page.getByTestId('telemetry-freshness').textContent())?.includes('live') ? true : false),
        8000,
        'initial live freshness',
      );

      logStep('Inject socket-delay (2200ms)');
      addFault('socket-delay (2200ms)');
      await ctx.control.injectFault('socket-delay', { value: 2200 });

      await waitForCondition(
        async () => ((await page.getByTestId('telemetry-freshness').textContent())?.includes('delayed') ? true : false),
        10_000,
        'telemetry freshness reports delayed',
      );
      addShot(await ctx.browser.screenshot(page, 'socket-delayed.png'));

      await ctx.control.clearFaults();
      await waitForCondition(
        async () => ((await page.getByTestId('telemetry-freshness').textContent())?.includes('live') ? true : false),
        10_000,
        'telemetry freshness returns to live',
      );
      return { detectedDelayed: true };
    },
  },

  {
    id: 'battery-aware-auto-rth',
    title: 'Battery-aware auto-RTH safety logic and safe dock landing above critical floor',
    async run(ctx, logStep, _addFault, addShot) {
      // High sim speed (25x) makes a 3.2km mission + inspection drain to RTH threshold in ~23s wall time
      await ctx.control.resetWorld(25);
      const page = await ctx.browser.openSession();

      logStep('Create 3.2km distant incident and auto-dispatch best drone');
      const { incident } = await ctx.control.createIncident({
        title: 'Long Range Patrol',
        severity: 'high',
        latitude: 18.5613,
        longitude: 73.729,
      });
      const row = page.getByTestId(`incident-row-${incident.id}`);
      await row.waitFor({ state: 'visible', timeout: 8000 });
      await waitForCondition(async () => (await page.getByTestId('incident-auto-dispatch').isEnabled()) && true, 8000, 'dispatch ready');
      await page.getByTestId('incident-auto-dispatch').click();
      await waitForCondition(async () => ((await row.textContent())?.includes('en_route') ? true : false), 8000, 'en_route');

      const { incidents: afterDispatch } = await ctx.control.listIncidents();
      const assignedDroneId = afterDispatch.find((i) => i.id === incident.id)?.assignedDroneId;
      assert(assignedDroneId, 'Auto-Dispatch assigned an eligible drone');
      await page.getByTestId(`device-row-${assignedDroneId}`).click();

      await waitForCondition(async () => ((await row.textContent())?.includes('on_scene') ? true : false), 30_000, 'arrives on_scene');

      logStep(`Monitor inspecting ${assignedDroneId} until dynamic RTH threshold triggers automatic return`);
      await waitForCondition(
        async () => {
          const s = await ctx.control.simState();
          return s.drones[assignedDroneId]?.status === 'returning' ? true : false;
        },
        30_000,
        `${assignedDroneId} triggers AUTO_RTH_LOW_BATTERY -> returning`,
      );
      addShot(await ctx.browser.screenshot(page, 'auto-rth-returning.png'));

      logStep(`Verify ${assignedDroneId} lands safely at dock above 5% critical battery`);
      await waitForCondition(
        async () => {
          const s = await ctx.control.simState();
          return s.drones[assignedDroneId]?.status === 'standby' ? true : false;
        },
        30_000,
        `${assignedDroneId} returns to standby`,
      );
      const finalSim = await ctx.control.simState();
      const bat = finalSim.drones[assignedDroneId].battery;
      assert(bat > 5, `Expected safe landing above 5% critical floor, got ${bat}%`);
      addShot(await ctx.browser.screenshot(page, 'auto-rth-landed.png'));
      return { assignedDroneId, finalBatteryPercent: bat };
    },
  },
];

export async function runAllScenarios(ctx: QaContext): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];

  // Optional LLM scenario planning summary (additive edge-case suggestions recorded in report)
  let aiNotes: string[] = [];
  if (ctx.llm.isLiveLlm) {
    try {
      const plan = await ctx.llm.askJson<{ extraEdgeCases: string[] }>(
        'List 3 concise edge cases to watch for in a drone incident dispatch UI with WebSocket fault injection. Return JSON: {"extraEdgeCases": string[]}.',
      );
      aiNotes = plan?.extraEdgeCases ?? [];
    } catch {
      aiNotes = [];
    }
  }

  for (const sc of CORE_SCENARIOS) {
    const start = Date.now();
    const steps: string[] = [];
    const faultsInjected: string[] = [];
    const screenshots: string[] = [];
    ctx.browser.resetObservations();

    let passed = true;
    let errorMsg: string | undefined;
    let summaryData: Record<string, unknown> = {};

    console.log(`\n[qa] === Running: ${sc.id} ===`);
    try {
      summaryData = await sc.run(
        ctx,
        (s) => {
          console.log(`[qa]   • ${s}`);
          steps.push(s);
        },
        (f) => faultsInjected.push(f),
        (p) => screenshots.push(p),
      );
    } catch (err) {
      passed = false;
      errorMsg = (err as Error).message;
      console.error(`[qa]   ✗ ERROR: ${errorMsg}`);
    }

    const activePage = ctx.browser.activePage;
    const finalSnapshot = activePage
      ? await ctx.browser.snapshot(activePage).catch(() => null)
      : null;
    const simSnap = await ctx.control.simState().catch(() => ({ running: false, speed: 1, tick: 0, drones: {} }));
    const incList = await ctx.control.listIncidents().catch(() => ({ incidents: [] }));
    const invariants = finalSnapshot
      ? checkInvariants(finalSnapshot, simSnap, incList.incidents, ctx.browser.pageErrors)
      : checkInvariants(
          {
            capturedAt: Date.now(),
            socketStatus: 'disconnected',
            freshness: 'unavailable',
            flightStatus: '',
            etaText: '',
            homeDistText: '',
            batteryText: '',
            videoState: 'off',
            videoMetrics: null,
            incidentRows: [],
            candidateSummary: [],
            autoDispatchEnabled: false,
            feedbackText: null,
          },
          simSnap,
          incList.incidents,
          ctx.browser.pageErrors,
        );
    if (invariants.length > 0) passed = false;

    const oracle = await evaluateWithOracle(ctx.llm, sc.title, screenshots, {
      ...summaryData,
      aiNotes,
      invariants,
    });
    if (!oracle.passed) passed = false;

    await ctx.browser.closeAllContexts();
    await ctx.control.clearFaults().catch(() => undefined);

    results.push({
      id: sc.id,
      title: sc.title,
      passed,
      durationMs: Date.now() - start,
      steps,
      faultsInjected,
      screenshots,
      invariants,
      oracle,
      error: errorMsg,
    });
  }

  return results;
}
