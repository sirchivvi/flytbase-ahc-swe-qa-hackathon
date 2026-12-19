import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';

const FRONTEND_URL = process.env.COCKPIT_URL ?? 'http://localhost:5173';
const API_URL = process.env.API_URL ?? 'http://localhost:4000';
const ARTIFACTS_DIR = join(process.cwd(), 'artifacts', 'smoke');

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${JSON.stringify(json)}`);
  return json as T;
}

async function launchBrowser(): Promise<Browser> {
  const channel = process.env.PW_CHANNEL ?? 'msedge';
  const args = ['--enable-webgl', '--ignore-gpu-blocklist'];
  try {
    return await chromium.launch({
      channel,
      headless: process.env.HEADLESS !== 'false',
      args,
    });
  } catch {
    return await chromium.launch({
      headless: process.env.HEADLESS !== 'false',
      args,
    });
  }
}

function parseEtaSeconds(text: string): number | null {
  const m = /ETA\s+(\d+(?:\.\d+)?)s/i.exec(text) ?? /(\d+(?:\.\d+)?)s\s*·/i.exec(text);
  return m ? Number(m[1]) : null;
}

async function waitFor<T>(fn: () => Promise<T | null | false>, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

async function runSmoke(): Promise<void> {
  await mkdir(ARTIFACTS_DIR, { recursive: true });

  console.log('[smoke] Resetting simulator, faults, and incidents...');
  await api('DELETE', '/api/control/fault');
  await api('DELETE', '/api/incidents');
  await api('POST', '/api/control/sim', { action: 'reset' });
  await api('POST', '/api/control/sim', { action: 'start', speed: 5 });

  const browser = await launchBrowser();
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page: Page = await context.newPage();

    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    console.log(`[smoke] Opening ${FRONTEND_URL}...`);
    await page.goto(FRONTEND_URL, { waitUntil: 'domcontentloaded' });

    await page.getByTestId('socket-status').waitFor({ state: 'visible', timeout: 15_000 });
    await waitFor(
      async () => ((await page.getByTestId('socket-status').textContent())?.includes('connected') ? true : false),
      15_000,
      'socket connected',
    );
    await page.getByTestId('device-row-drone-1').waitFor({ state: 'visible', timeout: 15_000 });
    await page.getByTestId('map-canvas').waitFor({ state: 'visible', timeout: 15_000 });

    // Wait for Cesium initial flyTo(1.5s) and live telemetry to settle
    await page.waitForTimeout(2500);

    // 1. Create an incident by clicking the Cesium map
    console.log('[smoke] 1. Clicking Pick on Map...');
    await page.getByTestId('incident-pick-map').click({ timeout: 5000 });
    const mapBox = await page.getByTestId('map-canvas').boundingBox();
    assert(mapBox && mapBox.width > 100 && mapBox.height > 100, 'Cesium map canvas has valid bounding box');

    const clickX = mapBox.x + mapBox.width * 0.54;
    const clickY = mapBox.y + mapBox.height * 0.46;
    console.log(`[smoke] 1b. Clicking Cesium canvas at (${Math.round(clickX)}, ${Math.round(clickY)})...`);
    await page.mouse.click(clickX, clickY);

    console.log('[smoke] 1c. Waiting for incident-form...');
    await page.getByTestId('incident-form').waitFor({ state: 'visible', timeout: 5_000 });
    const pickedLat = Number(await page.getByTestId('incident-input-lat').inputValue());
    const pickedLon = Number(await page.getByTestId('incident-input-lon').inputValue());
    assert(
      Number.isFinite(pickedLat) && Math.abs(pickedLat - 18.5613) < 0.2,
      `Picked latitude (${pickedLat}) should be near simulated site (18.5613)`,
    );
    assert(
      Number.isFinite(pickedLon) && Math.abs(pickedLon - 73.6944) < 0.2,
      `Picked longitude (${pickedLon}) should be near simulated site (73.6944)`,
    );
    assert(
      Math.abs(pickedLat - 18.5625) > 0.00001 || Math.abs(pickedLon - 73.696) > 0.00001,
      'Picked coordinates came from the Cesium globe click, not default form values',
    );

    await page.getByTestId('incident-input-title').fill('Browser Smoke Breach');
    await page.getByTestId('incident-submit').click();

    // 2. Verify incident appears in UI & backend at exact picked location
    const incRow = page.locator('[data-testid^="incident-row-"]', { hasText: 'Browser Smoke Breach' }).first();
    await incRow.waitFor({ state: 'visible', timeout: 10_000 });
    const incTestId = (await incRow.getAttribute('data-testid')) ?? '';
    const incidentId = incTestId.replace('incident-row-', '');
    assert(incidentId.startsWith('inc-'), `Expected valid incident ID, got "${incidentId}"`);

    const apiList = await api<{ incidents: Array<{ id: string; latitude: number; longitude: number; status: string }> }>(
      'GET',
      '/api/incidents',
    );
    const created = apiList.incidents.find((i) => i.id === incidentId);
    assert(created, `Backend returned created incident ${incidentId}`);
    assert(
      Math.abs(created.latitude - pickedLat) < 1e-5 && Math.abs(created.longitude - pickedLon) < 1e-5,
      `Incident marker coordinates match picked globe coordinates (${created.latitude}, ${created.longitude})`,
    );
    await page.screenshot({ path: join(ARTIFACTS_DIR, '01-incident-created.png') });
    console.log(`[smoke] 2. Incident ${incidentId} created at (${pickedLat.toFixed(5)}, ${pickedLon.toFixed(5)})`);

    // 3. Auto-Dispatch selects an eligible drone
    await page.getByTestId('incident-candidates').waitFor({ state: 'visible', timeout: 10_000 });
    await waitFor(
      async () => ((await page.getByTestId('incident-auto-dispatch').isEnabled()) ? true : false),
      10_000,
      'Auto-Dispatch button enabled',
    );
    await page.getByTestId('incident-auto-dispatch').click();

    await waitFor(
      async () => ((await incRow.textContent())?.includes('en_route') ? true : false),
      10_000,
      'incident transitions to en_route',
    );
    const incAfterDispatch = (
      await api<{ incident: { assignedDroneId: string | null } }>('GET', `/api/incidents/${incidentId}`)
    ).incident;
    assert(incAfterDispatch.assignedDroneId, 'Auto-Dispatch assigned an eligible drone');
    const assignedDroneId = incAfterDispatch.assignedDroneId;
    // Focus the assigned drone in the UI so TelemetryPanel tracks its live ETA
    await page.getByTestId(`device-row-${assignedDroneId}`).click();
    await page.screenshot({ path: join(ARTIFACTS_DIR, '02-dispatched-route.png') });
    console.log(`[smoke] 3. Auto-Dispatch assigned ${assignedDroneId}`);

    // 4 & 5. Observe drone moving along planned route & ETA decreasing
    const etaSamples: number[] = [];
    const distSamples: number[] = [];
    let midShotTaken = false;

    await waitFor(
      async () => {
        const incText = (await incRow.textContent()) ?? '';
        const etaText = (await page.getByTestId('telemetry-eta').textContent()) ?? '';
        const eta = parseEtaSeconds(etaText);
        if (eta !== null && eta > 0 && etaSamples[etaSamples.length - 1] !== eta) {
          etaSamples.push(eta);
        }
        const homeDistText = (await page.getByTestId('telemetry-home-distance').textContent()) ?? '';
        const dm = /(\d+(?:\.\d+)?)\s*m/.exec(homeDistText);
        if (dm) distSamples.push(Number(dm[1]));

        if (!midShotTaken && etaSamples.length >= 2) {
          midShotTaken = true;
          await page.screenshot({ path: join(ARTIFACTS_DIR, '03-midflight.png') });
        }
        return incText.includes('on_scene') ? true : false;
      },
      45_000,
      'incident transitions to on_scene after arrival',
    );

    assert(etaSamples.length >= 2, `Expected multiple ETA samples while en_route, got ${JSON.stringify(etaSamples)}`);
    assert(
      etaSamples[etaSamples.length - 1] < etaSamples[0],
      `Expected ETA to decrease as drone approaches (${etaSamples[0]}s -> ${etaSamples[etaSamples.length - 1]}s)`,
    );
    assert(
      distSamples.length >= 2 && Math.max(...distSamples) > Math.min(...distSamples),
      `Expected drone distance from home to change visibly (${JSON.stringify(distSamples.slice(0, 5))})`,
    );

    // 6. Verify on_scene + inspecting
    const flightStatus = (await page.getByTestId('status-flight').textContent()) ?? '';
    assert(flightStatus.includes('inspecting'), `Expected assigned drone in inspecting state, got "${flightStatus}"`);
    await page.screenshot({ path: join(ARTIFACTS_DIR, '04-on-scene.png') });
    console.log(`[smoke] 4-6. ETA decreased (${etaSamples.join('s -> ')}s), arrived -> on_scene / ${flightStatus}`);

    // 7. Verify recovery after socket disconnect fault
    console.log('[smoke] 7. Injecting socket-refuse fault for 3s...');
    await api('POST', '/api/control/fault', { kind: 'socket-refuse', seconds: 3 });

    await waitFor(
      async () => ((await page.getByTestId('socket-status').textContent())?.includes('reconnecting') ? true : false),
      8_000,
      'socket badge shows reconnecting during fault',
    );
    const freshnessDuringDrop = (await page.getByTestId('telemetry-freshness').textContent()) ?? '';
    assert(
      freshnessDuringDrop.includes('disconnected'),
      `Expected telemetry freshness to show disconnected during outage, got "${freshnessDuringDrop}"`,
    );

    await waitFor(
      async () => ((await page.getByTestId('socket-status').textContent())?.includes('connected') ? true : false),
      15_000,
      'socket badge recovers to connected',
    );
    await waitFor(
      async () => ((await incRow.textContent())?.includes('on_scene') ? true : false),
      8_000,
      'incident state preserved/resynced as on_scene after reconnect',
    );
    await page.screenshot({ path: join(ARTIFACTS_DIR, '05-recovered.png') });
    console.log('[smoke] 7. Socket reconnected and incident/telemetry state recovered cleanly.');

    assert(pageErrors.length === 0, `Uncaught page errors: ${pageErrors.join(' | ')}`);
    console.log(`[smoke] PASS! All 7 runtime checks verified. Console errors: ${consoleErrors.length}`);
    if (consoleErrors.length > 0) console.log('[smoke] Console errors:', consoleErrors);
  } finally {
    await browser.close();
  }
}

runSmoke().catch((err) => {
  console.error('[smoke] FAILED:', err);
  process.exit(1);
});
