import { create } from 'zustand';
import type {
  Command,
  Coordinates,
  CreateIncidentRequest,
  DispatchCandidate,
  Incident,
} from '@cockpit/protocol';
import {
  createIncidentApi,
  dispatchIncidentApi,
  fetchCandidatesApi,
  fetchIncidents,
  sendDroneCommandApi,
  updateIncidentApi,
} from '../api/client';

export interface IncidentFeedback {
  kind: 'info' | 'error';
  message: string;
}

export interface IncidentState {
  incidents: Incident[];
  selectedIncidentId: string | null;
  candidatesByIncident: Record<string, DispatchCandidate[]>;
  candidatesLoading: boolean;
  candidatesError: string | null;
  placingOnMap: boolean;
  draftCoords: Coordinates | null;
  busyAction: string | null;
  feedback: IncidentFeedback | null;

  setIncidents: (incidents: Incident[]) => void;
  selectIncident: (id: string | null) => void;
  setPlacingOnMap: (placing: boolean) => void;
  setDraftCoords: (coords: Coordinates | null) => void;
  clearFeedback: () => void;

  syncFromBackend: () => Promise<void>;
  loadCandidates: (incidentId: string) => Promise<void>;
  createIncident: (req: CreateIncidentRequest) => Promise<Incident | null>;
  dispatchIncident: (incidentId: string, droneId?: string) => Promise<boolean>;
  updateIncident: (incidentId: string, patch: { status?: 'resolved' | 'cancelled'; note?: string }) => Promise<boolean>;
  sendCommand: (cmd: Command) => Promise<boolean>;
  reset: () => void;
}

function pickSelectedId(incidents: Incident[], current: string | null): string | null {
  if (current && incidents.some((i) => i.id === current)) return current;
  const active = incidents.find((i) => i.status !== 'resolved' && i.status !== 'cancelled');
  return active?.id ?? incidents[0]?.id ?? null;
}

export const useIncidentStore = create<IncidentState>((set, get) => ({
  incidents: [],
  selectedIncidentId: null,
  candidatesByIncident: {},
  candidatesLoading: false,
  candidatesError: null,
  placingOnMap: false,
  draftCoords: null,
  busyAction: null,
  feedback: null,

  setIncidents(incidents) {
    set((s) => ({
      incidents,
      selectedIncidentId: pickSelectedId(incidents, s.selectedIncidentId),
    }));
  },

  selectIncident(id) {
    set({ selectedIncidentId: id, candidatesError: null });
  },

  setPlacingOnMap(placing) {
    set({ placingOnMap: placing });
  },

  setDraftCoords(coords) {
    set({ draftCoords: coords, placingOnMap: false });
  },

  clearFeedback() {
    set({ feedback: null });
  },

  async syncFromBackend() {
    try {
      const { incidents } = await fetchIncidents();
      get().setIncidents(incidents);
    } catch (e) {
      set({ feedback: { kind: 'error', message: `Failed to sync incidents: ${(e as Error).message}` } });
    }
  },

  async loadCandidates(incidentId) {
    set({ candidatesLoading: true, candidatesError: null });
    try {
      const { candidates } = await fetchCandidatesApi(incidentId);
      set((s) => ({
        candidatesLoading: false,
        candidatesByIncident: { ...s.candidatesByIncident, [incidentId]: candidates },
      }));
    } catch (e) {
      set({
        candidatesLoading: false,
        candidatesError: (e as Error).message,
      });
    }
  },

  async createIncident(req) {
    if (get().busyAction) return null;
    set({ busyAction: 'create', feedback: null });
    try {
      const { incident } = await createIncidentApi(req);
      set((s) => {
        const next = s.incidents.some((i) => i.id === incident.id)
          ? s.incidents.map((i) => (i.id === incident.id ? incident : i))
          : [incident, ...s.incidents];
        return {
          incidents: next,
          selectedIncidentId: incident.id,
          draftCoords: null,
          placingOnMap: false,
          busyAction: null,
          feedback: { kind: 'info', message: `Created ${incident.title}` },
        };
      });
      return incident;
    } catch (e) {
      set({
        busyAction: null,
        feedback: { kind: 'error', message: `Create failed: ${(e as Error).message}` },
      });
      return null;
    }
  },

  async dispatchIncident(incidentId, droneId) {
    const key = `dispatch:${incidentId}`;
    if (get().busyAction) return false;
    set({ busyAction: key, feedback: null });
    try {
      const res = await dispatchIncidentApi(incidentId, droneId);
      set((s) => ({
        incidents: s.incidents.map((i) => (i.id === res.incident.id ? res.incident : i)),
        candidatesByIncident: { ...s.candidatesByIncident, [incidentId]: res.candidates },
        busyAction: null,
        feedback: {
          kind: 'info',
          message: `Dispatched ${res.chosen.droneName} (${Math.round(res.chosen.distanceMeters ?? 0)}m, ETA ${res.chosen.estimatedEtaSeconds ?? 0}s)`,
        },
      }));
      return true;
    } catch (e) {
      set({
        busyAction: null,
        feedback: { kind: 'error', message: `Dispatch failed: ${(e as Error).message}` },
      });
      return false;
    }
  },

  async updateIncident(incidentId, patch) {
    const key = `update:${incidentId}`;
    if (get().busyAction) return false;
    set({ busyAction: key, feedback: null });
    try {
      const { incident } = await updateIncidentApi(incidentId, patch);
      set((s) => ({
        incidents: s.incidents.map((i) => (i.id === incident.id ? incident : i)),
        busyAction: null,
        feedback: {
          kind: 'info',
          message: patch.status ? `Incident marked ${patch.status}` : 'Note added to incident timeline',
        },
      }));
      return true;
    } catch (e) {
      set({
        busyAction: null,
        feedback: { kind: 'error', message: `Update failed: ${(e as Error).message}` },
      });
      return false;
    }
  },

  async sendCommand(cmd) {
    const key = `cmd:${cmd.deviceId}`;
    if (get().busyAction) return false;
    set({ busyAction: key, feedback: null });
    try {
      const ack = await sendDroneCommandApi(cmd);
      if (!ack.ok) {
        set({
          busyAction: null,
          feedback: { kind: 'error', message: `Command ${cmd.type} rejected: ${ack.error ?? 'unknown error'}` },
        });
        return false;
      }
      set({
        busyAction: null,
        feedback: { kind: 'info', message: `Sent ${cmd.type.toUpperCase()} to ${cmd.deviceId}` },
      });
      return true;
    } catch (e) {
      set({
        busyAction: null,
        feedback: { kind: 'error', message: `Command failed: ${(e as Error).message}` },
      });
      return false;
    }
  },

  reset() {
    set({
      incidents: [],
      selectedIncidentId: null,
      candidatesByIncident: {},
      candidatesLoading: false,
      candidatesError: null,
      placingOnMap: false,
      draftCoords: null,
      busyAction: null,
      feedback: null,
    });
  },
}));
