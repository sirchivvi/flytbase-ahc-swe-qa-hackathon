import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DispatchCandidate, Incident } from '@cockpit/protocol';

const apiMocks = vi.hoisted(() => ({
  fetchIncidents: vi.fn(),
  createIncidentApi: vi.fn(),
  fetchCandidatesApi: vi.fn(),
  dispatchIncidentApi: vi.fn(),
  updateIncidentApi: vi.fn(),
  sendDroneCommandApi: vi.fn(),
}));

const socketMocks = vi.hoisted(() => ({
  status: 'connected' as const,
  listeners: new Set<(s: 'disconnected' | 'connecting' | 'connected' | 'reconnecting') => void>(),
  onStatus(cb: (s: 'disconnected' | 'connecting' | 'connected' | 'reconnecting') => void) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  },
}));

vi.mock('../api/client', () => apiMocks);
vi.mock('../socket/socket-client', () => ({ socketClient: socketMocks }));

import { useIncidentStore } from '../store/incident.store';
import { useTelemetryStore } from '../store/telemetry.store';
import { TESTIDS, candidateDispatchTestId, candidateRowTestId, incidentRowTestId } from '../testids';
import { IncidentPanel } from './IncidentPanel';

function makeIncident(overrides: Partial<Incident> = {}): Incident {
  return {
    id: 'inc-1',
    title: 'Perimeter Alert',
    severity: 'critical',
    status: 'open',
    latitude: 18.5625,
    longitude: 73.696,
    assignedDroneId: null,
    createdAt: 1000,
    updatedAt: 1000,
    dispatchedAt: null,
    arrivedAt: null,
    resolvedAt: null,
    timeline: [{ timestamp: 1000, status: 'open', message: 'Incident created (critical)' }],
    ...overrides,
  };
}

describe('IncidentPanel', () => {
  beforeEach(() => {
    useIncidentStore.getState().reset();
    useTelemetryStore.getState().reset();
    socketMocks.status = 'connected';
    socketMocks.listeners.clear();
    vi.clearAllMocks();
  });

  it('creates an incident from map-picked coordinates and submits to backend', async () => {
    const created = makeIncident({ id: 'inc-9', title: 'East Gate Fire', latitude: 18.564, longitude: 73.698 });
    apiMocks.createIncidentApi.mockResolvedValue({ incident: created });
    apiMocks.fetchCandidatesApi.mockResolvedValue({ candidates: [] });

    render(<IncidentPanel />);
    fireEvent.click(screen.getByTestId(TESTIDS.incidentPickMap));
    expect(useIncidentStore.getState().placingOnMap).toBe(true);

    // Simulate Cesium map click setting draft coordinates
    act(() => {
      useIncidentStore.getState().setDraftCoords({ latitude: 18.564, longitude: 73.698 });
    });

    await waitFor(() => expect(screen.getByTestId(TESTIDS.incidentForm)).toBeInTheDocument());
    fireEvent.change(screen.getByTestId(TESTIDS.incidentInputTitle), { target: { value: 'East Gate Fire' } });
    fireEvent.click(screen.getByTestId(TESTIDS.incidentSubmit));

    await waitFor(() => expect(apiMocks.createIncidentApi).toHaveBeenCalledTimes(1));
    expect(apiMocks.createIncidentApi).toHaveBeenCalledWith({
      title: 'East Gate Fire',
      severity: 'high',
      latitude: 18.564,
      longitude: 73.698,
      description: undefined,
    });
    expect(screen.getByTestId(incidentRowTestId('inc-9'))).toHaveTextContent('East Gate Fire');
  });

  it('shows eligible & rejected drone candidates, dispatches, and resolves an incident', async () => {
    const inc = makeIncident();
    const candidates: DispatchCandidate[] = [
      {
        droneId: 'drone-1',
        droneName: 'Drone 1',
        eligible: true,
        score: 94.2,
        reasons: ['available (standby)', 'distance 110m'],
        distanceMeters: 110,
        estimatedEtaSeconds: 26,
        requiredBatteryPercent: 18,
        batteryPercent: 98,
        telemetryAgeMs: 120,
      },
      {
        droneId: 'drone-2',
        droneName: 'Drone 2',
        eligible: false,
        score: 0,
        reasons: ['insufficient_battery (8% < 22%)'],
        distanceMeters: 300,
        estimatedEtaSeconds: 45,
        requiredBatteryPercent: 22,
        batteryPercent: 8,
        telemetryAgeMs: 150,
      },
    ];
    apiMocks.fetchCandidatesApi.mockResolvedValue({ candidates });
    apiMocks.dispatchIncidentApi.mockResolvedValue({
      incident: { ...inc, status: 'en_route', assignedDroneId: 'drone-1', dispatchedAt: 2000 },
      chosen: candidates[0],
      candidates,
    });
    apiMocks.updateIncidentApi.mockResolvedValue({
      incident: { ...inc, status: 'resolved', assignedDroneId: null, resolvedAt: 5000 },
    });

    useIncidentStore.getState().setIncidents([inc]);
    render(<IncidentPanel />);

    await waitFor(() => expect(screen.getByTestId(candidateRowTestId('drone-1'))).toBeInTheDocument());
    expect(screen.getByTestId(candidateRowTestId('drone-1'))).toHaveTextContent('score 94.2');
    expect(screen.getByTestId(candidateRowTestId('drone-2'))).toHaveTextContent('insufficient_battery (8% < 22%)');
    expect(screen.getByTestId(candidateDispatchTestId('drone-2'))).toBeDisabled();

    fireEvent.click(screen.getByTestId(TESTIDS.incidentAutoDispatch));
    await waitFor(() => expect(apiMocks.dispatchIncidentApi).toHaveBeenCalledWith('inc-1', undefined));
    expect(screen.getByTestId(TESTIDS.incidentFeedback)).toHaveTextContent('Dispatched Drone 1');

    fireEvent.click(screen.getByTestId(TESTIDS.incidentResolve));
    await waitFor(() => expect(apiMocks.updateIncidentApi).toHaveBeenCalledWith('inc-1', { status: 'resolved' }));
  });
});
