import type { Coordinates, DeviceInfo, DispatchCandidate, Incident } from '@cockpit/protocol';
import { distanceM, estimateMissionBatteryPercent, estimateTravelSeconds } from './geo.js';
import type { TelemetryCache } from './telemetry-cache.js';

export const DEFAULT_FRESHNESS_MS = 5000;
const MAX_SCORE_DISTANCE_M = 5000;
const WEIGHT_DISTANCE = 0.65;
const WEIGHT_BATTERY = 0.35;

export interface SelectorOptions {
  simConnected: boolean;
  now?: number;
  freshnessMs?: number;
}

const AVAILABLE_FLIGHT_STATUSES = new Set(['standby', 'inspecting', 'in_flight']);
const ACTIVE_INCIDENT_STATUSES = new Set(['assigned', 'en_route', 'on_scene']);

/**
 * Deterministic, explainable drone selection for incident dispatch:
 * 1) Hard eligibility filters (sim online, fresh telemetry, availability, round-trip battery).
 * 2) Weighted distance + battery margin ranking among eligible candidates.
 */
export function rankCandidates(
  incident: Pick<Incident, 'id' | 'latitude' | 'longitude'>,
  devices: DeviceInfo[],
  telemetry: TelemetryCache,
  incidents: Incident[],
  opts: SelectorOptions,
): DispatchCandidate[] {
  const now = opts.now ?? Date.now();
  const freshnessMs = opts.freshnessMs ?? DEFAULT_FRESHNESS_MS;
  const target: Coordinates = { latitude: incident.latitude, longitude: incident.longitude };

  const busyDrones = new Set(
    incidents
      .filter((inc) => inc.id !== incident.id && ACTIVE_INCIDENT_STATUSES.has(inc.status) && inc.assignedDroneId)
      .map((inc) => inc.assignedDroneId as string),
  );

  const drones = devices.filter((d) => d.type === 'drone');

  const candidates = drones.map((drone): DispatchCandidate => {
    const reasons: string[] = [];
    const data = telemetry.get(drone.id);
    const telemetryAgeMs = data ? Math.max(0, now - data.lastSeenAt) : null;

    if (!opts.simConnected) {
      reasons.push('simulator_offline');
    }

    if (!data || telemetryAgeMs === null) {
      reasons.push('no_telemetry');
    } else if (telemetryAgeMs > freshnessMs) {
      reasons.push(`stale_telemetry (${telemetryAgeMs}ms > ${freshnessMs}ms)`);
    }

    if (data?.heartbeat && data.heartbeat.connected === false) {
      reasons.push('heartbeat_disconnected');
    }

    const pos = data?.global_position?.position;
    const home = data?.global_position?.home_position;
    const battery = data?.battery;
    const flight = data?.flight_status;

    if (!pos || !battery || !flight) {
      reasons.push('incomplete_telemetry');
    }

    if (busyDrones.has(drone.id)) {
      reasons.push('already_assigned');
    }

    if (flight && !AVAILABLE_FLIGHT_STATUSES.has(flight.flight_status)) {
      reasons.push(`busy_${flight.flight_status}`);
    }

    let distanceMeters: number | null = null;
    let estimatedEtaSeconds: number | null = null;
    let requiredBatteryPercent: number | null = null;

    if (pos) {
      const droneCoord: Coordinates = { latitude: pos.latitude, longitude: pos.longitude };
      const homeCoord: Coordinates = home ? { latitude: home.latitude, longitude: home.longitude } : droneCoord;
      const rawDist = distanceM(droneCoord, target);
      const returnDist = distanceM(target, homeCoord);
      distanceMeters = Math.round(rawDist * 10) / 10;
      const climbLeft = flight?.flight_status === 'standby' ? 30 : Math.max(0, 30 - pos.height);
      estimatedEtaSeconds = estimateTravelSeconds(rawDist, climbLeft);
      requiredBatteryPercent = estimateMissionBatteryPercent(rawDist, returnDist, pos.height);

      if (battery && battery.percent < requiredBatteryPercent) {
        reasons.push(`insufficient_battery (${battery.percent}% < ${requiredBatteryPercent}%)`);
      }
    }

    const eligible = reasons.length === 0;
    let score = 0;

    if (eligible && distanceMeters !== null && battery && requiredBatteryPercent !== null && flight) {
      const distScore = Math.max(0, 1 - distanceMeters / MAX_SCORE_DISTANCE_M) * 100;
      const margin = Math.max(0, battery.percent - requiredBatteryPercent);
      const denom = Math.max(1, 100 - requiredBatteryPercent);
      const batteryScore = Math.min(100, (margin / denom) * 100);
      score = Math.round((WEIGHT_DISTANCE * distScore + WEIGHT_BATTERY * batteryScore) * 100) / 100;
      reasons.push(
        `available (${flight.flight_status})`,
        `distance ${Math.round(distanceMeters)}m`,
        `battery ${battery.percent}% >= ${requiredBatteryPercent}% min`,
      );
    }

    return {
      droneId: drone.id,
      droneName: drone.name,
      eligible,
      score,
      reasons,
      distanceMeters,
      estimatedEtaSeconds,
      requiredBatteryPercent,
      batteryPercent: battery ? battery.percent : null,
      telemetryAgeMs,
    };
  });

  return candidates.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (a.eligible && b.eligible && a.score !== b.score) return b.score - a.score;
    const da = a.distanceMeters ?? Number.POSITIVE_INFINITY;
    const db = b.distanceMeters ?? Number.POSITIVE_INFINITY;
    if (da !== db) return da - db;
    return a.droneId.localeCompare(b.droneId);
  });
}
