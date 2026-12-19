import { describe, expect, it } from 'vitest';
import {
  computePlannedRoute,
  formatDroneMapLabel,
  formatEtaLabel,
  INCIDENT_SEVERITY_HEX,
  isIncidentActiveOnMap,
} from './mapHelpers';
import type { DeviceData } from '../store/telemetry.store';

describe('mapHelpers', () => {
  it('computes planned routes only for active flight/return states with mission target', () => {
    const enRoute: DeviceData = {
      flight_status: {
        flight_status: 'en_route',
        mode: 'auto',
        in_air: true,
        armed: true,
        mission: {
          incidentId: 'inc-1',
          target: { latitude: 18.562, longitude: 73.696 },
          distance_remaining_m: 145,
          eta_seconds: 22.5,
        },
      },
    };
    expect(computePlannedRoute(enRoute)).toEqual({
      target: { latitude: 18.562, longitude: 73.696 },
      distanceMeters: 145,
      etaSeconds: 22.5,
      isReturning: false,
      incidentId: 'inc-1',
    });

    const returning: DeviceData = {
      flight_status: {
        flight_status: 'returning',
        mode: 'auto',
        in_air: true,
        armed: true,
        mission: {
          target: { latitude: 18.5613, longitude: 73.6944 },
          distance_remaining_m: 80,
          eta_seconds: 12,
        },
      },
    };
    expect(computePlannedRoute(returning)?.isReturning).toBe(true);

    const inspecting: DeviceData = {
      flight_status: {
        flight_status: 'inspecting',
        mode: 'auto',
        in_air: true,
        armed: true,
        mission: {
          incidentId: 'inc-1',
          target: { latitude: 18.562, longitude: 73.696 },
          distance_remaining_m: 0,
          eta_seconds: 0,
        },
      },
    };
    expect(computePlannedRoute(inspecting)).toBeNull();
  });

  it('never renders stale or disconnected telemetry as live in map or ETA labels', () => {
    expect(formatDroneMapLabel('Drone 1', 'en_route', { state: 'live', ageMs: 100 })).toBe('Drone 1 en_route');
    expect(formatDroneMapLabel('Drone 1', 'en_route', { state: 'stale', ageMs: 8000 })).toBe('Drone 1 en_route (stale)');
    expect(formatDroneMapLabel('Drone 1', 'en_route', { state: 'disconnected', ageMs: null })).toBe(
      'Drone 1 en_route (disconnected)',
    );

    expect(formatEtaLabel(145, 22.4, { state: 'live', ageMs: 100 }, false)).toBe('ETA 22s · 145m');
    expect(formatEtaLabel(145, 22.4, { state: 'delayed', ageMs: 2000 }, true)).toBe('RTH 22s · 145m [delayed]');
    expect(formatEtaLabel(145, 22.4, { state: 'stale', ageMs: 7000 }, false)).toBe('Route · ETA unavailable (stale)');
  });

  it('marks active incidents for map visibility and defines distinct severity colors', () => {
    expect(isIncidentActiveOnMap('open')).toBe(true);
    expect(isIncidentActiveOnMap('en_route')).toBe(true);
    expect(isIncidentActiveOnMap('on_scene')).toBe(true);
    expect(isIncidentActiveOnMap('resolved')).toBe(false);
    expect(isIncidentActiveOnMap('cancelled')).toBe(false);
    expect(new Set(Object.values(INCIDENT_SEVERITY_HEX)).size).toBe(4);
  });
});
