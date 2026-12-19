import type { Coordinates, IncidentSeverity, IncidentStatus } from '@cockpit/protocol';
import type { DeviceData, TelemetryFreshness } from '../store/telemetry.store';

export const INCIDENT_SEVERITY_HEX: Record<IncidentSeverity, string> = {
  critical: '#f8473a',
  high: '#f16722',
  medium: '#fdb022',
  low: '#6d8ad3',
};

export const PLANNED_ROUTE_HEX = '#38bdf8';
export const RTH_ROUTE_HEX = '#fdb022';

export interface PlannedRouteInfo {
  target: Coordinates;
  distanceMeters: number;
  etaSeconds: number;
  isReturning: boolean;
  incidentId?: string;
}

export function isIncidentActiveOnMap(status: IncidentStatus): boolean {
  return status === 'open' || status === 'assigned' || status === 'en_route' || status === 'on_scene';
}

export function formatDroneMapLabel(name: string, status: string, freshness: TelemetryFreshness): string {
  const base = `${name} ${status}`.trim();
  if (freshness.state === 'live') return base;
  return `${base} (${freshness.state})`;
}

export function formatEtaLabel(
  distanceMeters: number,
  etaSeconds: number,
  freshness: TelemetryFreshness,
  isReturning = false,
): string {
  if (freshness.state === 'stale' || freshness.state === 'disconnected' || freshness.state === 'unavailable') {
    return `Route · ETA unavailable (${freshness.state})`;
  }
  const prefix = isReturning ? 'RTH' : 'ETA';
  const delayedNote = freshness.state === 'delayed' ? ' [delayed]' : '';
  return `${prefix} ${Math.round(etaSeconds)}s · ${Math.round(distanceMeters)}m${delayedNote}`;
}

export function computePlannedRoute(droneData: DeviceData | undefined): PlannedRouteInfo | null {
  const fs = droneData?.flight_status;
  const mission = fs?.mission;
  if (!fs || !mission?.target) return null;
  if (fs.flight_status !== 'en_route' && fs.flight_status !== 'taking_off' && fs.flight_status !== 'returning') {
    return null;
  }
  return {
    target: mission.target,
    distanceMeters: mission.distance_remaining_m,
    etaSeconds: mission.eta_seconds,
    isReturning: fs.flight_status === 'returning',
    incidentId: mission.incidentId,
  };
}
