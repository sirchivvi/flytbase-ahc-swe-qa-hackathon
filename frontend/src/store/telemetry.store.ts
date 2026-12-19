import { create } from 'zustand';
import type {
  AlertPayload,
  AttitudePayload,
  BatteryPayload,
  DeviceInfo,
  DockPayload,
  FlightStatusPayload,
  GlobalPositionPayload,
  HeartbeatPayload,
  TelemetryAttribute,
  VideoPayload,
} from '@cockpit/protocol';
import type { SocketStatus } from '../socket/socket-client';

export interface DeviceData {
  heartbeat?: HeartbeatPayload;
  global_position?: GlobalPositionPayload;
  attitude?: AttitudePayload;
  battery?: BatteryPayload;
  flight_status?: FlightStatusPayload;
  video?: VideoPayload;
  dock?: DockPayload;
}

export interface RigAlert extends AlertPayload {
  id: string;
  deviceId: string;
}

export type TrackPoint = [lon: number, lat: number, asl: number];

export type TelemetryFreshnessState = 'live' | 'delayed' | 'stale' | 'disconnected' | 'unavailable';

export interface TelemetryFreshness {
  state: TelemetryFreshnessState;
  ageMs: number | null;
}

export const DELAYED_AFTER_MS = 1500;
export const STALE_AFTER_MS = 5000;

const MAX_ALERTS = 20;
const MAX_TRACK = 2000;

let alertSeq = 0;

/**
 * Computes operator-visible telemetry freshness from socket connection status,
 * local receipt timestamp, and payload timestamps.
 */
export function getTelemetryFreshness(
  deviceData: DeviceData | undefined,
  lastReceivedAt: number | undefined,
  socketStatus: SocketStatus,
  now = Date.now(),
): TelemetryFreshness {
  if (socketStatus !== 'connected') {
    return {
      state: 'disconnected',
      ageMs: lastReceivedAt !== undefined ? Math.max(0, now - lastReceivedAt) : null,
    };
  }
  const hasCore = Boolean(deviceData?.heartbeat || deviceData?.global_position || deviceData?.flight_status);
  if (!hasCore || lastReceivedAt === undefined || deviceData?.heartbeat?.connected === false) {
    return { state: 'unavailable', ageMs: null };
  }
  const receiptAge = Math.max(0, now - lastReceivedAt);
  const gpTs = deviceData?.global_position?.timestamp;
  const hbTs = deviceData?.heartbeat?.device_heartbeat_timestamp;
  const payloadTs =
    gpTs !== undefined && hbTs !== undefined ? Math.max(gpTs, hbTs) : (gpTs ?? hbTs);
  const payloadAge = payloadTs !== undefined ? Math.max(0, now - payloadTs) : 0;
  const ageMs = Math.max(receiptAge, payloadAge);

  if (ageMs > STALE_AFTER_MS) return { state: 'stale', ageMs };
  if (ageMs > DELAYED_AFTER_MS) return { state: 'delayed', ageMs };
  return { state: 'live', ageMs };
}

export interface TelemetryState {
  devices: DeviceInfo[];
  selectedDeviceId: string | null;
  data: Record<string, DeviceData>;
  lastReceivedAt: Record<string, number>;
  track: Record<string, TrackPoint[]>;
  alerts: RigAlert[];
  /** Bumped by panTo(); the map flies to the device when it sees a new seq. */
  panRequest: { deviceId: string; seq: number } | null;
  setDevices: (devices: DeviceInfo[]) => void;
  select: (deviceId: string) => void;
  panTo: (deviceId: string) => void;
  applyPayload: (deviceId: string, attribute: TelemetryAttribute, payload: unknown, receivedAt?: number) => void;
  pushAlert: (deviceId: string, alert: AlertPayload) => void;
  dismissAlert: (id: string) => void;
  reset: () => void;
}

export const useTelemetryStore = create<TelemetryState>((set, get) => ({
  devices: [],
  selectedDeviceId: null,
  panRequest: null,
  data: {},
  lastReceivedAt: {},
  track: {},
  alerts: [],

  setDevices(devices) {
    const { selectedDeviceId: current, data, lastReceivedAt, track } = get();
    const ids = new Set(devices.map((d) => d.id));
    const stillThere = current !== null && ids.has(current);
    const firstDrone = devices.find((d) => d.type === 'drone')?.id ?? devices[0]?.id ?? null;
    const prune = <T,>(rec: Record<string, T>): Record<string, T> =>
      Object.fromEntries(Object.entries(rec).filter(([id]) => ids.has(id)));
    set({
      devices,
      selectedDeviceId: stillThere ? current : firstDrone,
      data: prune(data),
      lastReceivedAt: prune(lastReceivedAt),
      track: prune(track),
    });
  },

  select(deviceId) {
    set({ selectedDeviceId: deviceId });
  },

  panTo(deviceId) {
    set({ panRequest: { deviceId, seq: (get().panRequest?.seq ?? 0) + 1 } });
  },

  applyPayload(deviceId, attribute, payload, receivedAt = Date.now()) {
    if (attribute === 'alerts') {
      get().pushAlert(deviceId, payload as AlertPayload);
      return;
    }
    set((s) => {
      const next: DeviceData = { ...(s.data[deviceId] ?? {}), [attribute]: payload };
      const patch: Partial<TelemetryState> = {
        data: { ...s.data, [deviceId]: next },
        lastReceivedAt: { ...s.lastReceivedAt, [deviceId]: receivedAt },
      };
      if (attribute === 'global_position') {
        const p = (payload as GlobalPositionPayload).position;
        const prev = s.track[deviceId] ?? [];
        const appended = [...prev, [p.longitude, p.latitude, p.elevation] as TrackPoint];
        patch.track = { ...s.track, [deviceId]: appended.length > MAX_TRACK ? appended.slice(-MAX_TRACK) : appended };
      }
      return patch;
    });
  },

  pushAlert(deviceId, alert) {
    set((s) => {
      const entry: RigAlert = { ...alert, deviceId, id: `a-${++alertSeq}` };
      const alerts = [...s.alerts, entry];
      return { alerts: alerts.length > MAX_ALERTS ? alerts.slice(-MAX_ALERTS) : alerts };
    });
  },

  dismissAlert(id) {
    set((s) => ({ alerts: s.alerts.filter((a) => a.id !== id) }));
  },

  reset() {
    set({ devices: [], selectedDeviceId: null, data: {}, lastReceivedAt: {}, track: {}, alerts: [], panRequest: null });
  },
}));
