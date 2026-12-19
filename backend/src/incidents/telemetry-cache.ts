import { parseTopic } from '@cockpit/protocol';
import type {
  BatteryPayload,
  FlightStatusPayload,
  GlobalPositionPayload,
  HeartbeatPayload,
  TelemetryAttribute,
} from '@cockpit/protocol';

export interface DeviceTelemetry {
  heartbeat?: HeartbeatPayload;
  global_position?: GlobalPositionPayload;
  battery?: BatteryPayload;
  flight_status?: FlightStatusPayload;
  lastSeenAt: number;
}

/**
 * Tracks the latest raw telemetry received directly from the simulator (/sim)
 * along with wall-clock receipt timestamps, independent of client socket faults.
 */
export class TelemetryCache {
  private byDevice = new Map<string, DeviceTelemetry>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  ingest(topicStr: string, payload: unknown): { deviceId: string; attribute: TelemetryAttribute } | null {
    const parsed = parseTopic(topicStr);
    if (!parsed) return null;
    const { deviceId, attribute } = parsed;
    const existing = this.byDevice.get(deviceId) ?? { lastSeenAt: this.now() };
    existing.lastSeenAt = this.now();
    switch (attribute) {
      case 'heartbeat':
        existing.heartbeat = payload as HeartbeatPayload;
        break;
      case 'global_position':
        existing.global_position = payload as GlobalPositionPayload;
        break;
      case 'battery':
        existing.battery = payload as BatteryPayload;
        break;
      case 'flight_status':
        existing.flight_status = payload as FlightStatusPayload;
        break;
      default:
        break;
    }
    this.byDevice.set(deviceId, existing);
    return { deviceId, attribute };
  }

  get(deviceId: string): DeviceTelemetry | undefined {
    return this.byDevice.get(deviceId);
  }

  clear(): void {
    this.byDevice.clear();
  }
}
