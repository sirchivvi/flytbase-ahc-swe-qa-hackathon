import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';

export interface RequestFailureRecord {
  timestamp: number;
  url: string;
  method: string;
  failure: string;
}

export interface HttpErrorRecord {
  timestamp: number;
  url: string;
  status: number;
  isAppOrigin: boolean;
}

export interface VideoMetrics {
  tag: string;
  currentTime: number;
  readyState: number;
  videoWidth: number;
  videoHeight: number;
  paused: boolean;
}

export interface CandidateUiInfo {
  droneId: string;
  eligible: boolean;
  text: string;
}

export interface UiSnapshot {
  capturedAt: number;
  socketStatus: string;
  freshness: string;
  flightStatus: string;
  etaText: string;
  homeDistText: string;
  batteryText: string;
  videoState: string;
  videoMetrics: VideoMetrics | null;
  incidentRows: Array<{ id: string; text: string }>;
  candidateSummary: CandidateUiInfo[];
  autoDispatchEnabled: boolean;
  feedbackText: string | null;
}

function isLocalAppUrl(url: string, cockpitUrl: string): boolean {
  return (
    url.startsWith(cockpitUrl) ||
    url.startsWith('http://localhost:') ||
    url.startsWith('http://127.0.0.1:')
  );
}

export async function waitForCondition<T>(
  fn: () => Promise<T | null | false>,
  timeoutMs: number,
  label: string,
  intervalMs = 250,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const out = await fn();
    if (out) return out;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out (${timeoutMs}ms) waiting for: ${label}`);
}

export class BrowserDriver {
  private browser: Browser | null = null;
  private contexts: BrowserContext[] = [];
  private currentPage: Page | null = null;
  readonly pageErrors: string[] = [];
  readonly consoleErrors: string[] = [];
  readonly requestFailures: RequestFailureRecord[] = [];
  readonly httpErrors: HttpErrorRecord[] = [];

  constructor(
    private readonly cockpitUrl: string,
    private readonly screenshotDir: string,
  ) {}

  get activePage(): Page | null {
    return this.currentPage && !this.currentPage.isClosed() ? this.currentPage : null;
  }

  resetObservations(): void {
    this.pageErrors.length = 0;
    this.consoleErrors.length = 0;
    this.requestFailures.length = 0;
    this.httpErrors.length = 0;
  }

  async init(): Promise<void> {
    await mkdir(this.screenshotDir, { recursive: true });
    const channel = process.env.PW_CHANNEL ?? 'msedge';
    const args = ['--enable-webgl', '--ignore-gpu-blocklist'];
    try {
      this.browser = await chromium.launch({ channel, headless: process.env.HEADLESS !== 'false', args });
    } catch {
      this.browser = await chromium.launch({ headless: process.env.HEADLESS !== 'false', args });
    }
  }

  async openSession(): Promise<Page> {
    if (!this.browser) throw new Error('BrowserDriver not initialized');
    const context = await this.browser.newContext({ viewport: { width: 1440, height: 900 } });
    this.contexts.push(context);
    const page = await context.newPage();
    this.currentPage = page;

    page.on('pageerror', (e) => this.pageErrors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') this.consoleErrors.push(m.text());
    });
    page.on('requestfailed', (req) => {
      this.requestFailures.push({
        timestamp: Date.now(),
        url: req.url(),
        method: req.method(),
        failure: req.failure()?.errorText ?? 'request failed',
      });
    });
    page.on('response', (res) => {
      if (res.status() >= 400) {
        this.httpErrors.push({
          timestamp: Date.now(),
          url: res.url(),
          status: res.status(),
          isAppOrigin: isLocalAppUrl(res.url(), this.cockpitUrl),
        });
      }
    });

    await page.goto(this.cockpitUrl, { waitUntil: 'domcontentloaded' });
    await waitForCondition(
      async () => ((await page.getByTestId('socket-status').textContent())?.includes('connected') ? true : false),
      15_000,
      'socket connected',
    );
    await page.getByTestId('device-row-drone-1').waitFor({ state: 'visible', timeout: 15_000 });
    await page.getByTestId('map-canvas').waitFor({ state: 'visible', timeout: 15_000 });
    return page;
  }

  async snapshot(page: Page): Promise<UiSnapshot> {
    this.currentPage = page;
    const socketStatus = (await page.getByTestId('socket-status').textContent().catch(() => '')) ?? '';
    const freshness = (await page.getByTestId('telemetry-freshness').textContent().catch(() => '')) ?? '';
    const flightStatus = (await page.getByTestId('status-flight').textContent().catch(() => '')) ?? '';
    const etaText = (await page.getByTestId('telemetry-eta').textContent().catch(() => '')) ?? '';
    const homeDistText = (await page.getByTestId('telemetry-home-distance').textContent().catch(() => '')) ?? '';
    const batteryText = (await page.getByTestId('telemetry-battery').textContent().catch(() => '')) ?? '';
    const videoState = (await page.getByTestId('video-state').textContent().catch(() => '')) ?? '';

    const videoMetrics = await page
      .getByTestId('video-player')
      .evaluate((el) => {
        if (el instanceof HTMLVideoElement) {
          return {
            tag: 'video',
            currentTime: el.currentTime,
            readyState: el.readyState,
            videoWidth: el.videoWidth,
            videoHeight: el.videoHeight,
            paused: el.paused,
          };
        }
        return {
          tag: el.tagName.toLowerCase(),
          currentTime: 0,
          readyState: 0,
          videoWidth: 0,
          videoHeight: 0,
          paused: true,
        };
      })
      .catch(() => null);

    const rowLoc = page.locator('[data-testid^="incident-row-"]');
    const count = await rowLoc.count();
    const incidentRows: Array<{ id: string; text: string }> = [];
    for (let i = 0; i < count; i++) {
      const el = rowLoc.nth(i);
      const tid = (await el.getAttribute('data-testid')) ?? '';
      const text = (await el.textContent()) ?? '';
      incidentRows.push({ id: tid.replace('incident-row-', ''), text });
    }

    const candLoc = page.locator('[data-testid^="candidate-row-"]');
    const candCount = await candLoc.count();
    const candidateSummary: CandidateUiInfo[] = [];
    for (let i = 0; i < candCount; i++) {
      const el = candLoc.nth(i);
      const tid = (await el.getAttribute('data-testid')) ?? '';
      const cls = (await el.getAttribute('class')) ?? '';
      const text = (await el.textContent()) ?? '';
      candidateSummary.push({
        droneId: tid.replace('candidate-row-', ''),
        eligible: cls.includes('eligible') && !cls.includes('ineligible'),
        text,
      });
    }

    const autoBtn = page.getByTestId('incident-auto-dispatch');
    const autoDispatchEnabled = (await autoBtn.isVisible().catch(() => false))
      ? await autoBtn.isEnabled().catch(() => false)
      : false;
    const fb = page.getByTestId('incident-feedback');
    const feedbackText = (await fb.isVisible().catch(() => false)) ? await fb.textContent() : null;

    return {
      capturedAt: Date.now(),
      socketStatus: socketStatus.trim(),
      freshness: freshness.trim(),
      flightStatus: flightStatus.trim(),
      etaText: etaText.trim(),
      homeDistText: homeDistText.trim(),
      batteryText: batteryText.trim(),
      videoState: videoState.trim(),
      videoMetrics,
      incidentRows,
      candidateSummary,
      autoDispatchEnabled,
      feedbackText,
    };
  }

  async screenshot(page: Page, filename: string): Promise<string> {
    const full = join(this.screenshotDir, filename);
    await page.screenshot({ path: full, animations: 'disabled', timeout: 45_000 });
    return full;
  }

  async closeAllContexts(): Promise<void> {
    this.currentPage = null;
    for (const c of this.contexts) await c.close().catch(() => undefined);
    this.contexts = [];
  }

  async close(): Promise<void> {
    await this.closeAllContexts();
    await this.browser?.close();
    this.browser = null;
  }
}
