import { INCIDENTS_TOPIC, parseTopic } from '@cockpit/protocol';
import type {
  AlertPayload,
  Command,
  CommandAck,
  CreateIncidentRequest,
  DeviceInfo,
  DispatchCandidate,
  FlightStatusPayload,
  Incident,
  IncidentSeverity,
  PublishMessage,
} from '@cockpit/protocol';
import { DEFAULT_FRESHNESS_MS, rankCandidates } from './selector.js';
import { TelemetryCache } from './telemetry-cache.js';

export interface IncidentStoreDeps {
  publish: (msg: PublishMessage) => void;
  devices: () => Promise<DeviceInfo[]>;
  sendCommand: (cmd: Command) => Promise<CommandAck>;
  isSimConnected: () => boolean;
  now?: () => number;
  freshnessMs?: number;
}

export class IncidentError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

const VALID_SEVERITIES = new Set<IncidentSeverity>(['low', 'medium', 'high', 'critical']);
const ACTIVE_STATUSES = new Set(['assigned', 'en_route', 'on_scene']);

function isValidCoord(lat: unknown, lon: unknown): boolean {
  return (
    typeof lat === 'number' &&
    Number.isFinite(lat) &&
    lat >= -90 &&
    lat <= 90 &&
    typeof lon === 'number' &&
    Number.isFinite(lon) &&
    lon >= -180 &&
    lon <= 180
  );
}

/**
 * Backend-owned incident lifecycle store.
 * All incident creation, dispatch decisions, and arrival/departure state
 * transitions happen here from live simulator telemetry—never from frontend UI state.
 */
export class IncidentStore {
  readonly telemetry: TelemetryCache;
  private incidents = new Map<string, Incident>();
  private nextSeq = 1;
  private dispatching = new Set<string>();
  private readonly now: () => number;
  private readonly freshnessMs: number;

  constructor(private readonly deps: IncidentStoreDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.freshnessMs = deps.freshnessMs ?? DEFAULT_FRESHNESS_MS;
    this.telemetry = new TelemetryCache(this.now);
  }

  list(): Incident[] {
    return [...this.incidents.values()].sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  }

  get(id: string): Incident | undefined {
    return this.incidents.get(id);
  }

  private broadcast(): void {
    this.deps.publish({ topic: INCIDENTS_TOPIC, payload: this.list() });
  }

  create(req: CreateIncidentRequest): Incident {
    const title = typeof req?.title === 'string' ? req.title.trim() : '';
    if (!title) throw new IncidentError(400, 'title is required');
    if (!isValidCoord(req?.latitude, req?.longitude)) {
      throw new IncidentError(400, 'valid latitude (-90..90) and longitude (-180..180) are required');
    }
    const severity: IncidentSeverity = req.severity && VALID_SEVERITIES.has(req.severity) ? req.severity : 'medium';
    const ts = this.now();
    const id = `inc-${this.nextSeq++}`;
    const incident: Incident = {
      id,
      title,
      description: typeof req.description === 'string' && req.description.trim() ? req.description.trim() : undefined,
      severity,
      status: 'open',
      latitude: req.latitude,
      longitude: req.longitude,
      assignedDroneId: null,
      createdAt: ts,
      updatedAt: ts,
      dispatchedAt: null,
      arrivedAt: null,
      resolvedAt: null,
      timeline: [{ timestamp: ts, status: 'open', message: `Incident created (${severity})` }],
    };
    this.incidents.set(id, incident);
    this.broadcast();
    return incident;
  }

  async candidates(id: string): Promise<DispatchCandidate[]> {
    const inc = this.incidents.get(id);
    if (!inc) throw new IncidentError(404, 'incident not found');
    const devices = await this.deps.devices();
    return rankCandidates(inc, devices, this.telemetry, this.list(), {
      simConnected: this.deps.isSimConnected(),
      now: this.now(),
      freshnessMs: this.freshnessMs,
    });
  }

  async dispatch(
    id: string,
    droneId?: string,
  ): Promise<{ incident: Incident; chosen: DispatchCandidate; candidates: DispatchCandidate[] }> {
    const inc = this.incidents.get(id);
    if (!inc) throw new IncidentError(404, 'incident not found');
    if (inc.status === 'resolved' || inc.status === 'cancelled') {
      throw new IncidentError(409, `cannot dispatch ${inc.status} incident`);
    }
    if (this.dispatching.has(id)) {
      throw new IncidentError(409, 'dispatch already in progress for this incident');
    }

    this.dispatching.add(id);
    try {
      const candidates = await this.candidates(id);
      let chosen: DispatchCandidate | undefined;
      if (droneId) {
        chosen = candidates.find((c) => c.droneId === droneId);
        if (!chosen) throw new IncidentError(404, `unknown drone: ${droneId}`, { candidates });
        if (!chosen.eligible) {
          throw new IncidentError(409, `drone ${droneId} is ineligible: ${chosen.reasons.join(', ')}`, { candidates });
        }
      } else {
        chosen = candidates.find((c) => c.eligible);
        if (!chosen) {
          throw new IncidentError(409, 'no eligible drones available for dispatch', { candidates });
        }
      }

      const ack = await this.deps.sendCommand({
        deviceId: chosen.droneId,
        type: 'dispatch',
        target: { latitude: inc.latitude, longitude: inc.longitude, incidentId: inc.id },
      });
      if (!ack.ok) {
        throw new IncidentError(409, ack.error ?? 'simulator rejected dispatch', { candidates });
      }

      const ts = this.now();
      const prevDrone = inc.assignedDroneId;
      inc.assignedDroneId = chosen.droneId;
      inc.status = 'en_route';
      inc.dispatchedAt = ts;
      inc.arrivedAt = null;
      inc.updatedAt = ts;
      const note =
        prevDrone && prevDrone !== chosen.droneId
          ? `Reassigned from ${prevDrone} to ${chosen.droneId} (${Math.round(chosen.distanceMeters ?? 0)}m, ETA ${chosen.estimatedEtaSeconds ?? 0}s)`
          : `Dispatched ${chosen.droneId} (${Math.round(chosen.distanceMeters ?? 0)}m, ETA ${chosen.estimatedEtaSeconds ?? 0}s)`;
      inc.timeline.push({ timestamp: ts, status: 'en_route', message: note });
      this.broadcast();
      return { incident: inc, chosen, candidates };
    } finally {
      this.dispatching.delete(id);
    }
  }

  update(id: string, patch: { status?: 'resolved' | 'cancelled'; note?: string }): Incident {
    const inc = this.incidents.get(id);
    if (!inc) throw new IncidentError(404, 'incident not found');
    const ts = this.now();
    let changed = false;

    if (typeof patch.note === 'string' && patch.note.trim()) {
      inc.timeline.push({ timestamp: ts, status: inc.status, message: patch.note.trim() });
      changed = true;
    }

    if (patch.status === 'resolved' || patch.status === 'cancelled') {
      if (inc.status !== patch.status) {
        inc.status = patch.status;
        if (patch.status === 'resolved') inc.resolvedAt = ts;
        inc.assignedDroneId = null;
        inc.timeline.push({ timestamp: ts, status: patch.status, message: `Incident marked ${patch.status}` });
        changed = true;
      }
    } else if (patch.status !== undefined) {
      throw new IncidentError(400, 'status must be resolved or cancelled');
    }

    if (changed) {
      inc.updatedAt = ts;
      this.broadcast();
    }
    return inc;
  }

  clear(): void {
    this.incidents.clear();
    this.broadcast();
  }

  /**
   * Process raw simulator telemetry published on /sim and advance incident states
   * without relying on any client/browser signal.
   */
  handleSimPublish(msg: PublishMessage): void {
    this.telemetry.ingest(msg.topic, msg.payload);
    const parsed = parseTopic(msg.topic);
    if (!parsed) return;

    if (parsed.attribute === 'flight_status') {
      this.reconcileFlightStatus(parsed.deviceId, msg.payload as FlightStatusPayload);
    } else if (parsed.attribute === 'alerts') {
      const alert = msg.payload as AlertPayload;
      if (alert.code === 'AUTO_RTH_LOW_BATTERY' || alert.code === 'CRITICAL_BATTERY') {
        this.noteDroneAlert(parsed.deviceId, alert);
      }
    }
  }

  private reconcileFlightStatus(droneId: string, fs: FlightStatusPayload): void {
    const active = [...this.incidents.values()].filter(
      (inc) => inc.assignedDroneId === droneId && ACTIVE_STATUSES.has(inc.status),
    );
    if (active.length === 0) return;

    const ts = this.now();
    let changed = false;

    for (const inc of active) {
      const sameMission = fs.mission?.incidentId === inc.id;

      if ((inc.status === 'assigned' || inc.status === 'en_route') && fs.flight_status === 'inspecting' && sameMission) {
        inc.status = 'on_scene';
        inc.arrivedAt = ts;
        inc.updatedAt = ts;
        inc.timeline.push({ timestamp: ts, status: 'on_scene', message: `${droneId} arrived on scene (inspecting)` });
        changed = true;
        continue;
      }

      const abortedBeforeArrival =
        (inc.status === 'assigned' || inc.status === 'en_route') &&
        (fs.flight_status === 'returning' ||
          fs.flight_status === 'landing' ||
          fs.flight_status === 'standby' ||
          fs.flight_status === 'in_flight' ||
          (fs.flight_status === 'en_route' && !sameMission));

      if (abortedBeforeArrival) {
        inc.status = 'open';
        inc.assignedDroneId = null;
        inc.updatedAt = ts;
        inc.timeline.push({
          timestamp: ts,
          status: 'open',
          message: `${droneId} ${fs.flight_status} before arrival; incident reopened`,
        });
        changed = true;
        continue;
      }

      const departedAfterArrival =
        inc.status === 'on_scene' &&
        (fs.flight_status === 'returning' ||
          fs.flight_status === 'landing' ||
          fs.flight_status === 'standby' ||
          (Boolean(fs.mission?.incidentId) && !sameMission));

      if (departedAfterArrival) {
        inc.assignedDroneId = null;
        inc.updatedAt = ts;
        inc.timeline.push({
          timestamp: ts,
          status: 'on_scene',
          message: `${droneId} departed scene (${fs.flight_status})`,
        });
        changed = true;
      }
    }

    if (changed) this.broadcast();
  }

  private noteDroneAlert(droneId: string, alert: AlertPayload): void {
    const active = [...this.incidents.values()].filter(
      (inc) => inc.assignedDroneId === droneId && ACTIVE_STATUSES.has(inc.status),
    );
    if (active.length === 0) return;
    const ts = this.now();
    for (const inc of active) {
      inc.updatedAt = ts;
      inc.timeline.push({ timestamp: ts, status: inc.status, message: `${alert.code}: ${alert.message}` });
    }
    this.broadcast();
  }
}
