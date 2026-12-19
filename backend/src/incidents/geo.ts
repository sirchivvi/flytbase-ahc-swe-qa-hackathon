import type { Coordinates } from '@cockpit/protocol';

const EARTH_RADIUS_M = 6371000;
const toRad = (d: number) => (d * Math.PI) / 180;

export const DISPATCH_CRUISE_SPEED = 10;
export const DISPATCH_APPROACH_RADIUS = 30;
export const DISPATCH_APPROACH_SPEED = 2;
export const DISPATCH_CLIMB_RATE = 3;
export const DISPATCH_CRUISE_HEIGHT = 30;
export const DISPATCH_ARRIVE_DISTANCE = 1;
export const DISPATCH_BATTERY_DRAIN_PER_SEC = 0.1;
export const DISPATCH_HOVER_BUFFER_SEC = 30;
export const DISPATCH_SAFETY_RESERVE_PCT = 15;

export function distanceM(a: Coordinates, b: Coordinates): number {
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const la1 = toRad(a.latitude);
  const la2 = toRad(b.latitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function estimateTravelSeconds(distanceMeters: number, climbRemainingMeters = 0): number {
  const climbSec = climbRemainingMeters > 0 ? climbRemainingMeters / DISPATCH_CLIMB_RATE : 0;
  if (distanceMeters <= DISPATCH_ARRIVE_DISTANCE) return Math.round(climbSec * 10) / 10;
  const cruiseDist = Math.max(0, distanceMeters - DISPATCH_APPROACH_RADIUS);
  const approachDist = Math.min(distanceMeters, DISPATCH_APPROACH_RADIUS);
  const travelSec = cruiseDist / DISPATCH_CRUISE_SPEED + approachDist / DISPATCH_APPROACH_SPEED;
  return Math.round((climbSec + travelSec) * 10) / 10;
}

/**
 * Minimum battery (%) needed to fly from current position to the incident,
 * hover briefly for inspection, return to the home dock, descend, and land
 * safely above DISPATCH_SAFETY_RESERVE_PCT.
 */
export function estimateMissionBatteryPercent(
  distToIncidentMeters: number,
  distReturnHomeMeters: number,
  currentHeightMeters: number,
): number {
  const climbLeft = Math.max(0, DISPATCH_CRUISE_HEIGHT - currentHeightMeters);
  const outboundSec = estimateTravelSeconds(distToIncidentMeters, climbLeft);
  const returnSec = estimateTravelSeconds(distReturnHomeMeters, 0) + DISPATCH_CRUISE_HEIGHT / DISPATCH_CLIMB_RATE;
  const totalSec = outboundSec + DISPATCH_HOVER_BUFFER_SEC + returnSec;
  return Math.round((totalSec * DISPATCH_BATTERY_DRAIN_PER_SEC + DISPATCH_SAFETY_RESERVE_PCT) * 10) / 10;
}
