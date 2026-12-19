import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DispatchCandidate, Incident } from '@cockpit/protocol';

const mocks = vi.hoisted(() => ({
  fetchIncidents: vi.fn(),
  createIncidentApi: vi.fn(),
  fetchCandidatesApi: vi.fn(),
  dispatchIncidentApi: vi.fn(),
  updateIncidentApi: vi.fn(),
  sendDroneCommandApi: vi.fn(),
}));

vi.mock('../api/client', () => mocks);

import { useIncidentStore } from './incident.store';

function makeIncident(overrides: Partial<Incident> = {}): Incident {
  return {
    id: 'inc-1',
    title: 'Fence Breach',
    severity: 'critical',
    status: 'open',
    latitude: 18.562,
    longitude: 73.696,
    assignedDroneId: null,
    createdAt: 1000,
    updatedAt: 1000,
    dispatchedAt: null,
    arrivedAt: null,
    resolvedAt: null,
    timeline: [{ timestamp: 1000, status: 'open', message: 'Incident created' }],
    ...overrides,
  };
}

describe('incident store', () => {
  beforeEach(() => {
    useIncidentStore.getState().reset();
    vi.clearAllMocks();
  });

  it('syncs incidents from backend and picks the first active incident', async () => {
    const resolved = makeIncident({ id: 'inc-1', status: 'resolved' });
    const open = makeIncident({ id: 'inc-2', status: 'open', title: 'Smoke' });
    mocks.fetchIncidents.mockResolvedValue({ incidents: [resolved, open] });

    await useIncidentStore.getState().syncFromBackend();
    expect(useIncidentStore.getState().incidents).toHaveLength(2);
    expect(useIncidentStore.getState().selectedIncidentId).toBe('inc-2');
  });

  it('captures map coordinates via setDraftCoords and clears placingOnMap', () => {
    const s = useIncidentStore.getState();
    s.setPlacingOnMap(true);
    expect(useIncidentStore.getState().placingOnMap).toBe(true);
    s.setDraftCoords({ latitude: 18.57, longitude: 73.71 });
    expect(useIncidentStore.getState().placingOnMap).toBe(false);
    expect(useIncidentStore.getState().draftCoords).toEqual({ latitude: 18.57, longitude: 73.71 });
  });

  it('creates, loads candidates, dispatches, and prevents duplicate concurrent dispatches', async () => {
    const inc = makeIncident();
    const cand: DispatchCandidate = {
      droneId: 'drone-1',
      droneName: 'Drone 1',
      eligible: true,
      score: 92.5,
      reasons: ['available (standby)', 'distance 120m'],
      distanceMeters: 120,
      estimatedEtaSeconds: 32,
      requiredBatteryPercent: 18,
      batteryPercent: 98,
      telemetryAgeMs: 250,
    };
    mocks.createIncidentApi.mockResolvedValue({ incident: inc });
    mocks.fetchCandidatesApi.mockResolvedValue({ candidates: [cand] });

    let resolveDispatch!: (v: unknown) => void;
    mocks.dispatchIncidentApi.mockReturnValue(new Promise((r) => { resolveDispatch = r; }));

    const created = await useIncidentStore.getState().createIncident({
      title: 'Fence Breach',
      severity: 'critical',
      latitude: 18.562,
      longitude: 73.696,
    });
    expect(created?.id).toBe('inc-1');

    await useIncidentStore.getState().loadCandidates('inc-1');
    expect(useIncidentStore.getState().candidatesByIncident['inc-1']).toEqual([cand]);

    const first = useIncidentStore.getState().dispatchIncident('inc-1');
    const second = useIncidentStore.getState().dispatchIncident('inc-1');
    expect(await second).toBe(false); // duplicate blocked while in flight
    expect(mocks.dispatchIncidentApi).toHaveBeenCalledTimes(1);

    resolveDispatch({
      incident: { ...inc, status: 'en_route', assignedDroneId: 'drone-1' },
      chosen: cand,
      candidates: [cand],
    });
    expect(await first).toBe(true);
    expect(useIncidentStore.getState().incidents[0].status).toBe('en_route');
  });

  it('handles candidate errors, dispatch failures, and command rejections gracefully', async () => {
    useIncidentStore.getState().setIncidents([makeIncident()]);
    mocks.fetchCandidatesApi.mockRejectedValue(new Error('simulator unreachable'));
    await useIncidentStore.getState().loadCandidates('inc-1');
    expect(useIncidentStore.getState().candidatesError).toBe('simulator unreachable');

    mocks.dispatchIncidentApi.mockRejectedValue(new Error('no eligible drones'));
    expect(await useIncidentStore.getState().dispatchIncident('inc-1')).toBe(false);
    expect(useIncidentStore.getState().feedback).toEqual({
      kind: 'error',
      message: 'Dispatch failed: no eligible drones',
    });

    mocks.sendDroneCommandApi.mockResolvedValue({ ok: false, error: 'not_in_air' });
    expect(await useIncidentStore.getState().sendCommand({ deviceId: 'drone-1', type: 'rth' })).toBe(false);
    expect(useIncidentStore.getState().feedback?.kind).toBe('error');
  });
});
