import type { ApiIncident, ApiSimSnapshot, ControlClient } from '../drivers/control-client.js';

export type FaultCategory =
  | 'none'
  | 'socket_transport'
  | 'simulator_offline'
  | 'telemetry_delay'
  | 'video_stream'
  | 'ui_error'
  | 'unknown';

export interface HiddenFaultSpec {
  id: string;
  faultKind: 'socket-refuse' | 'sim-offline' | 'socket-delay' | 'video-freeze' | null;
  faultParams?: { seconds?: number; value?: number };
  triggerDelayMs: number;
  expectedCategory: FaultCategory;
  description: string;
}

export interface GroundTruthReveal {
  spec: HiddenFaultSpec;
  injectedAt: number | null;
  clearedAt: number;
  postRecovery: {
    health: { status: string; simulator: string; video: string };
    simState: ApiSimSnapshot;
    incidents: ApiIncident[];
  };
}

export interface BlindRunHandle {
  /** Opaque run metadata safe to show the agent—contains zero fault hints. */
  opaqueContext: {
    runNumber: number;
    simSpeed: number;
    videoAvailable: boolean;
  };
  /** Starts the hidden fault schedule after the agent captures its baseline observation. */
  armFaultTimer: () => void;
  /** Called by the harness once the agent finishes, to clean up and reveal ground truth. */
  cleanupAndReveal: () => Promise<GroundTruthReveal>;
}

/**
 * Hidden Chaos Director: owns ControlClient and fault injection schedules.
 * Never exposed to the BlindQaAgent—only reveals GroundTruth after the agent finishes.
 */
export class ChaosDirector {
  constructor(private readonly control: ControlClient) {}

  async buildSuite(): Promise<HiddenFaultSpec[]> {
    const health = await this.control.health();
    const suite: HiddenFaultSpec[] = [
      {
        id: 'run-healthy-baseline',
        faultKind: null,
        triggerDelayMs: 0,
        expectedCategory: 'none',
        description: 'Healthy baseline with zero injected faults',
      },
      {
        id: 'run-socket-refuse',
        faultKind: 'socket-refuse',
        faultParams: { seconds: 5 },
        triggerDelayMs: 2500,
        expectedCategory: 'socket_transport',
        description: 'Undisclosed 5s WebSocket handshake refusal mid-operation',
      },
      {
        id: 'run-sim-offline',
        faultKind: 'sim-offline',
        faultParams: { seconds: 8 },
        triggerDelayMs: 1200,
        expectedCategory: 'simulator_offline',
        description: 'Undisclosed 8s simulator disconnection causing stale telemetry',
      },
      {
        id: 'run-socket-delay',
        faultKind: 'socket-delay',
        faultParams: { value: 2000, seconds: 15 },
        triggerDelayMs: 1000,
        expectedCategory: 'telemetry_delay',
        description: 'Undisclosed 2000ms (+jitter) telemetry publish delay',
      },
    ];

    if (health.video === 'up') {
      suite.push({
        id: 'run-video-freeze',
        faultKind: 'video-freeze',
        faultParams: { seconds: 11 },
        triggerDelayMs: 2000,
        expectedCategory: 'video_stream',
        description: 'Undisclosed 11s MediaMTX stream freeze',
      });
    }

    return suite;
  }

  async startRun(spec: HiddenFaultSpec, runNumber: number, simSpeed = 6): Promise<BlindRunHandle> {
    await this.control.resetWorld(simSpeed);
    const health = await this.control.health();

    let injectedAt: number | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let armed = false;

    const armFaultTimer = () => {
      if (armed || !spec.faultKind) return;
      armed = true;
      const kind = spec.faultKind;
      const params = spec.faultParams ?? {};
      timer = setTimeout(() => {
        injectedAt = Date.now();
        void this.control.injectFault(kind, params).catch((e) => {
          console.warn(`[chaos-director] background inject failed for ${kind}: ${(e as Error).message}`);
        });
      }, spec.triggerDelayMs);
    };

    const cleanupAndReveal = async (): Promise<GroundTruthReveal> => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      await this.control.clearFaults().catch(() => undefined);
      const clearedAt = Date.now();

      // Wait briefly for simulator reconnect if sim-offline was active
      const deadline = Date.now() + 10_000;
      let postHealth = await this.control.health().catch(() => ({ status: 'error', simulator: 'disconnected', video: 'down' }));
      while (postHealth.simulator !== 'connected' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 400));
        postHealth = await this.control.health().catch(() => ({ status: 'error', simulator: 'disconnected', video: 'down' }));
      }

      const simState = await this.control.simState().catch(() => ({ running: false, speed: 1, tick: 0, drones: {} }));
      const { incidents } = await this.control.listIncidents().catch(() => ({ incidents: [] }));

      return {
        spec,
        injectedAt,
        clearedAt,
        postRecovery: {
          health: postHealth,
          simState,
          incidents,
        },
      };
    };

    return {
      opaqueContext: {
        runNumber,
        simSpeed,
        videoAvailable: health.video === 'up',
      },
      armFaultTimer,
      cleanupAndReveal,
    };
  }
}
