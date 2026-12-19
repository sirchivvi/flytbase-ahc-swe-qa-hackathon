import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { DEVICES_TOPIC, INCIDENTS_TOPIC } from '@cockpit/protocol';
import type { Incident } from '@cockpit/protocol';

const handlers = new Map<string, Set<(p: unknown) => void>>();
const statusListeners = new Set<(s: 'disconnected' | 'connecting' | 'connected' | 'reconnecting') => void>();

const socketMocks = vi.hoisted(() => ({
  status: 'connected' as 'disconnected' | 'connecting' | 'connected' | 'reconnecting',
  connect: vi.fn(),
  disconnect: vi.fn(),
}));

const apiMocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  fetchIncidents: vi.fn(),
  createIncidentApi: vi.fn(),
  fetchCandidatesApi: vi.fn(),
  dispatchIncidentApi: vi.fn(),
  updateIncidentApi: vi.fn(),
  sendDroneCommandApi: vi.fn(),
}));

vi.mock('../socket/socket-client', () => ({
  socketClient: {
    get status() {
      return socketMocks.status;
    },
    connect: socketMocks.connect,
    disconnect: socketMocks.disconnect,
    subscribe(topic: string, cb: (p: unknown) => void) {
      let set = handlers.get(topic);
      if (!set) {
        set = new Set();
        handlers.set(topic, set);
      }
      set.add(cb);
      return () => set?.delete(cb);
    },
    onStatus(cb: (s: 'disconnected' | 'connecting' | 'connected' | 'reconnecting') => void) {
      statusListeners.add(cb);
      return () => statusListeners.delete(cb);
    },
  },
}));

vi.mock('../api/client', () => apiMocks);
vi.mock('../components/CesiumMap', () => ({ CesiumMap: () => <div data-testid="mock-cesium" /> }));
vi.mock('../components/VideoTile', () => ({ VideoTile: () => <div data-testid="mock-video" /> }));

import { useIncidentStore } from '../store/incident.store';
import { useTelemetryStore } from '../store/telemetry.store';
import { incidentRowTestId } from '../testids';
import { CockpitPage } from './CockpitPage';

describe('CockpitPage real-time incident sync & reconnection', () => {
  beforeEach(() => {
    handlers.clear();
    statusListeners.clear();
    useIncidentStore.getState().reset();
    useTelemetryStore.getState().reset();
    socketMocks.status = 'connected';
    vi.clearAllMocks();
    apiMocks.apiFetch.mockResolvedValue({ devices: [] });
    apiMocks.fetchIncidents.mockResolvedValue({ incidents: [] });
    apiMocks.fetchCandidatesApi.mockResolvedValue({ candidates: [] });
  });

  it('subscribes to incidents topic, reflects backend updates, and resyncs after reconnect', async () => {
    render(<CockpitPage />);

    expect(handlers.has(DEVICES_TOPIC)).toBe(true);
    expect(handlers.has(INCIDENTS_TOPIC)).toBe(true);
    await waitFor(() => expect(apiMocks.fetchIncidents).toHaveBeenCalledTimes(1));

    const inc: Incident = {
      id: 'inc-10',
      title: 'Substation Alarm',
      severity: 'critical',
      status: 'en_route',
      latitude: 18.56,
      longitude: 73.69,
      assignedDroneId: 'drone-1',
      createdAt: 1000,
      updatedAt: 2000,
      dispatchedAt: 2000,
      arrivedAt: null,
      resolvedAt: null,
      timeline: [],
    };
    // Emit authoritative incident list from backend over socket
    act(() => {
      for (const cb of handlers.get(INCIDENTS_TOPIC) ?? []) cb([inc]);
    });

    await waitFor(() => expect(screen.getByTestId(incidentRowTestId('inc-10'))).toBeInTheDocument());
    expect(screen.getByTestId(incidentRowTestId('inc-10'))).toHaveTextContent('en_route');

    // Simulate disconnect and reconnect -> CockpitPage resyncs incidents from backend
    act(() => {
      socketMocks.status = 'reconnecting';
      for (const cb of statusListeners) cb('reconnecting');
    });

    apiMocks.fetchIncidents.mockResolvedValue({
      incidents: [{ ...inc, status: 'on_scene', arrivedAt: 3000 }],
    });
    act(() => {
      socketMocks.status = 'connected';
      for (const cb of statusListeners) cb('connected');
    });

    await waitFor(() => expect(apiMocks.fetchIncidents).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId(incidentRowTestId('inc-10'))).toHaveTextContent('on_scene'));
  });
});
