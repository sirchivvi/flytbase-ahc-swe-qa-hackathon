import type {
  Command,
  CommandAck,
  CreateIncidentRequest,
  DispatchCandidate,
  Incident,
} from '@cockpit/protocol';
import { config } from '../config';

export interface ApiOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
}

export async function apiFetch<T = unknown>(path: string, opts: ApiOptions = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${config.apiUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  let json: (T & { error?: string }) | undefined;
  try {
    json = (await res.json()) as T & { error?: string };
  } catch {
    json = undefined;
  }
  if (!res.ok) throw new Error(json?.error ?? `request failed (${res.status})`);
  return json as T;
}

export function fetchIncidents(): Promise<{ incidents: Incident[] }> {
  return apiFetch('/api/incidents');
}

export function createIncidentApi(req: CreateIncidentRequest): Promise<{ incident: Incident }> {
  return apiFetch('/api/incidents', { method: 'POST', body: req });
}

export function fetchCandidatesApi(incidentId: string): Promise<{ candidates: DispatchCandidate[] }> {
  return apiFetch(`/api/incidents/${encodeURIComponent(incidentId)}/candidates`);
}

export function dispatchIncidentApi(
  incidentId: string,
  droneId?: string,
): Promise<{ incident: Incident; chosen: DispatchCandidate; candidates: DispatchCandidate[] }> {
  return apiFetch(`/api/incidents/${encodeURIComponent(incidentId)}/dispatch`, {
    method: 'POST',
    body: droneId ? { droneId } : {},
  });
}

export function updateIncidentApi(
  incidentId: string,
  patch: { status?: 'resolved' | 'cancelled'; note?: string },
): Promise<{ incident: Incident }> {
  return apiFetch(`/api/incidents/${encodeURIComponent(incidentId)}`, {
    method: 'PATCH',
    body: patch,
  });
}

export function sendDroneCommandApi(cmd: Command): Promise<CommandAck> {
  return apiFetch('/api/control/command', { method: 'POST', body: cmd });
}
