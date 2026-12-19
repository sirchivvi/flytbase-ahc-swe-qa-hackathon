import type {
  AlertPayload,
  AttitudePayload,
  BatteryPayload,
  Command,
  CommandAck,
  Coordinates,
  DroneSnapshot,
  FlightStatus,
  FlightStatusPayload,
  GlobalPositionPayload,
  HeartbeatPayload,
  MissionProgress,
  MissionTarget,
} from '@cockpit/protocol';
import { bearingDeg, destination, distanceM, type LatLon } from './geo.js';

export const CRUISE_SPEED = 10;
export const CLIMB_RATE = 3;
export const CRUISE_HEIGHT = 30;
export const BATTERY_DRAIN_PER_SEC = 0.1;
export const AUTO_LAND_BATTERY = 5;
export const LOW_BATTERY_WARN = 20;
/** Safety buffer (%) kept above AUTO_LAND_BATTERY when triggering battery-aware RTH. */
export const RTH_SAFETY_RESERVE = 5;
/** Within this distance of the target/dock a drone slows to APPROACH_SPEED. */
export const APPROACH_RADIUS = 30;
export const APPROACH_SPEED = 2;
/** Closer than this, the drone snaps onto the target/dock. */
export const ARRIVE_DISTANCE = 1;

/** Deterministic ETA (seconds) accounting for two-speed approach and optional climb. */
export function estimateTravelSeconds(distanceMeters: number, climbRemainingMeters = 0): number {
  const climbSec = climbRemainingMeters > 0 ? climbRemainingMeters / CLIMB_RATE : 0;
  if (distanceMeters <= ARRIVE_DISTANCE) return Math.round(climbSec * 10) / 10;
  const cruiseDist = Math.max(0, distanceMeters - APPROACH_RADIUS);
  const approachDist = Math.min(distanceMeters, APPROACH_RADIUS);
  const travelSec = cruiseDist / CRUISE_SPEED + approachDist / APPROACH_SPEED;
  return Math.round((climbSec + travelSec) * 10) / 10;
}

/** Minimum battery (%) required to fly home from current position and descend safely above AUTO_LAND_BATTERY. */
export function estimateRthBatteryPercent(distToHomeMeters: number, heightMeters: number): number {
  const returnFlightSec = estimateTravelSeconds(distToHomeMeters, 0);
  const descentSec = Math.max(0, heightMeters) / CLIMB_RATE;
  return (returnFlightSec + descentSec) * BATTERY_DRAIN_PER_SEC + AUTO_LAND_BATTERY + RTH_SAFETY_RESERVE;
}

function isValidTarget(target: MissionTarget | undefined): target is MissionTarget {
  if (!target) return false;
  return (
    typeof target.latitude === 'number' &&
    Number.isFinite(target.latitude) &&
    target.latitude >= -90 &&
    target.latitude <= 90 &&
    typeof target.longitude === 'number' &&
    Number.isFinite(target.longitude) &&
    target.longitude >= -180 &&
    target.longitude <= 180
  );
}

export interface DroneOptions {
  id: string;
  name: string;
  dockId: string;
  home: LatLon;
  homeElevation: number;
  heading: number;
}

export class Drone {
  readonly id: string;
  readonly name: string;
  readonly dockId: string;
  readonly home: LatLon;
  readonly homeElevation: number;
  readonly heading: number;

  status: FlightStatus = 'standby';
  latitude: number;
  longitude: number;
  height = 0;
  hSpeed = 0;
  vSpeed = 0;
  battery = 100;
  gpsSats = 18;
  roll = 0;
  pitch = 0;
  landedAtSimTime: number | null = null;
  /** Current yaw. Equals `heading` outbound; points at the dock while returning. */
  yaw: number;
  /** True for a critical-battery landing: descend where the drone is instead of returning. */
  landInPlace = false;

  private simTime = 0;
  private lowBatteryWarned = false;
  private pendingAlerts: AlertPayload[] = [];
  private missionTarget: MissionTarget | null = null;
  private missionActive = false;
  private autoRthTriggered = false;

  constructor(opts: DroneOptions) {
    this.id = opts.id;
    this.name = opts.name;
    this.dockId = opts.dockId;
    this.home = { ...opts.home };
    this.homeElevation = opts.homeElevation;
    this.heading = opts.heading;
    this.latitude = opts.home.latitude;
    this.longitude = opts.home.longitude;
    this.yaw = opts.heading;
  }

  get inAir(): boolean {
    return this.status !== 'standby';
  }

  command(cmd: Command): CommandAck {
    switch (cmd.type) {
      case 'takeoff': {
        if (this.status !== 'standby') return { ok: false, error: 'not_on_ground' };
        this.status = 'taking_off';
        this.missionTarget = null;
        this.missionActive = false;
        this.autoRthTriggered = false;
        this.landedAtSimTime = null;
        this.landInPlace = false;
        this.yaw = this.heading;
        this.alert('info', 'TAKEOFF', `${this.name} taking off`);
        return { ok: true };
      }
      case 'dispatch': {
        if (!isValidTarget(cmd.target)) return { ok: false, error: 'invalid_target' };
        if (this.battery <= AUTO_LAND_BATTERY || (this.status === 'landing' && this.landInPlace)) {
          return { ok: false, error: 'critical_battery' };
        }
        this.missionTarget = { ...cmd.target };
        this.missionActive = true;
        this.autoRthTriggered = false;
        this.landedAtSimTime = null;
        this.landInPlace = false;
        const here = { latitude: this.latitude, longitude: this.longitude };
        this.yaw = Math.round(bearingDeg(here, this.missionTarget) * 10) / 10;
        if (this.status === 'standby') {
          this.status = 'taking_off';
          this.alert('info', 'TAKEOFF', `${this.name} taking off`);
        } else if (this.status !== 'taking_off') {
          this.status = 'en_route';
        }
        this.alert('info', 'DISPATCHED', `${this.name} dispatched to target`);
        return { ok: true };
      }
      case 'hover': {
        if (this.status === 'standby' || this.status === 'landing') return { ok: false, error: 'not_in_air' };
        if (this.status !== 'inspecting') {
          this.missionTarget = null;
          this.missionActive = true;
          this.status = 'inspecting';
          this.hSpeed = 0;
          this.vSpeed = 0;
          this.alert('info', 'HOVER', `${this.name} holding position`);
        }
        return { ok: true };
      }
      case 'rth': {
        if (this.status === 'standby') return { ok: false, error: 'not_in_air' };
        if (this.status === 'landing' && this.landInPlace) return { ok: false, error: 'critical_battery' };
        if (this.status === 'returning' || (this.status === 'landing' && !this.landInPlace)) {
          return { ok: true };
        }
        this.missionTarget = null;
        this.missionActive = true;
        this.landInPlace = false;
        this.status = this.atDock() ? 'landing' : 'returning';
        this.alert('info', 'RTH', `${this.name} returning to home`);
        return { ok: true };
      }
      case 'land': {
        if (
          this.status !== 'taking_off' &&
          this.status !== 'in_flight' &&
          this.status !== 'en_route' &&
          this.status !== 'inspecting' &&
          this.status !== 'returning'
        ) {
          return { ok: false, error: 'not_in_air' };
        }
        this.missionTarget = null;
        this.missionActive = false;
        this.status = 'landing';
        this.landInPlace = false;
        return { ok: true };
      }
      default:
        return { ok: false, error: 'unknown command' };
    }
  }

  tick(dtSec: number): void {
    this.simTime += dtSec;
    this.hSpeed = 0;
    this.vSpeed = 0;

    switch (this.status) {
      case 'taking_off': {
        this.vSpeed = CLIMB_RATE;
        this.height = Math.min(CRUISE_HEIGHT, this.height + CLIMB_RATE * dtSec);
        if (this.height >= CRUISE_HEIGHT) {
          this.status = this.missionTarget ? 'en_route' : 'in_flight';
        }
        break;
      }
      case 'in_flight': {
        this.hSpeed = CRUISE_SPEED;
        const next = destination({ latitude: this.latitude, longitude: this.longitude }, this.heading, CRUISE_SPEED * dtSec);
        this.latitude = next.latitude;
        this.longitude = next.longitude;
        break;
      }
      case 'en_route': {
        if (!this.missionTarget) {
          this.status = 'inspecting';
          break;
        }
        if (this.flyToward(this.missionTarget, dtSec)) {
          this.status = 'inspecting';
          this.hSpeed = 0;
          this.alert('info', 'ARRIVED_ON_SCENE', `${this.name} arrived at target`);
        }
        break;
      }
      case 'inspecting':
        break;
      case 'returning': {
        if (this.flyToward(this.home, dtSec)) {
          this.status = 'landing';
          this.landInPlace = false;
        }
        break;
      }
      case 'landing': {
        if (!this.landInPlace && !this.atDock()) {
          this.flyToward(this.home, dtSec);
          break;
        }
        this.vSpeed = -CLIMB_RATE;
        this.height = Math.max(0, this.height - CLIMB_RATE * dtSec);
        if (this.height <= 0) {
          this.status = 'standby';
          this.landedAtSimTime = this.simTime;
          this.missionTarget = null;
          this.missionActive = false;
          this.autoRthTriggered = false;
          this.alert('info', 'LANDED', `${this.name} landed`);
        }
        break;
      }
      case 'standby':
        break;
    }

    if (this.inAir) {
      this.battery = Math.max(0, this.battery - BATTERY_DRAIN_PER_SEC * dtSec);
      if (this.battery <= LOW_BATTERY_WARN && !this.lowBatteryWarned) {
        this.lowBatteryWarned = true;
        this.alert('warning', 'LOW_BATTERY', `${this.name} battery at ${Math.round(this.battery)}%`);
      }
      if (
        this.missionActive &&
        !this.autoRthTriggered &&
        this.status !== 'returning' &&
        this.status !== 'landing' &&
        this.battery > AUTO_LAND_BATTERY
      ) {
        const distHome = distanceM({ latitude: this.latitude, longitude: this.longitude }, this.home);
        if (this.battery <= estimateRthBatteryPercent(distHome, this.height)) {
          this.autoRthTriggered = true;
          this.missionTarget = null;
          this.landInPlace = false;
          this.status = this.atDock() ? 'landing' : 'returning';
          this.alert(
            'warning',
            'AUTO_RTH_LOW_BATTERY',
            `${this.name} low battery for safe return (${Math.round(this.battery)}%), auto-returning to home`,
          );
        }
      }
      if (this.battery <= AUTO_LAND_BATTERY && this.status !== 'landing') {
        this.status = 'landing';
        this.landInPlace = true;
        this.missionTarget = null;
        this.missionActive = false;
        this.alert('error', 'CRITICAL_BATTERY', `${this.name} critical battery, auto-landing`);
      }
      this.roll = 2 * Math.sin(this.simTime * 0.7);
      const cruising = this.status === 'in_flight' || this.status === 'en_route' || this.status === 'returning';
      this.pitch = cruising ? -5 + Math.sin(this.simTime * 0.5) : Math.sin(this.simTime * 0.9);
    } else {
      this.roll = 0;
      this.pitch = 0;
    }
  }

  reset(): void {
    this.status = 'standby';
    this.latitude = this.home.latitude;
    this.longitude = this.home.longitude;
    this.height = 0;
    this.hSpeed = 0;
    this.vSpeed = 0;
    this.battery = 100;
    this.roll = 0;
    this.pitch = 0;
    this.landedAtSimTime = null;
    this.landInPlace = false;
    this.yaw = this.heading;
    this.lowBatteryWarned = false;
    this.pendingAlerts = [];
    this.missionTarget = null;
    this.missionActive = false;
    this.autoRthTriggered = false;
  }

  heartbeat(now = Date.now()): HeartbeatPayload {
    return { connected: true, system_time: now, device_heartbeat_timestamp: now };
  }

  globalPosition(now = Date.now()): GlobalPositionPayload {
    return {
      position: {
        latitude: this.latitude,
        longitude: this.longitude,
        height: this.height,
        elevation: this.homeElevation + this.height,
        gps_satellites: this.gpsSats,
      },
      speed: { horizontal: this.hSpeed, vertical: this.vSpeed },
      home_position: {
        latitude: this.home.latitude,
        longitude: this.home.longitude,
        distance: distanceM(this.home, { latitude: this.latitude, longitude: this.longitude }),
      },
      timestamp: now,
    };
  }

  attitude(): AttitudePayload {
    return { roll: this.roll, pitch: this.pitch, yaw: this.yaw };
  }

  batteryPayload(): BatteryPayload {
    return {
      percent: Math.round(this.battery * 10) / 10,
      voltage: Math.round((22.2 + (this.battery / 100) * 3) * 100) / 100,
      temperature: 30,
      remaining_flight_time: Math.round(this.battery / BATTERY_DRAIN_PER_SEC),
    };
  }

  flightStatus(): FlightStatusPayload {
    return { flight_status: this.status, mode: 'auto', in_air: this.inAir, armed: this.inAir, mission: this.missionProgress() };
  }

  drainAlerts(): AlertPayload[] {
    const out = this.pendingAlerts;
    this.pendingAlerts = [];
    return out;
  }

  snapshot(): DroneSnapshot {
    return {
      id: this.id,
      status: this.status,
      latitude: this.latitude,
      longitude: this.longitude,
      height: this.height,
      heading: this.yaw,
      battery: Math.round(this.battery * 10) / 10,
      mission: this.missionProgress(),
    };
  }

  private missionProgress(): MissionProgress | null {
    const here = { latitude: this.latitude, longitude: this.longitude };
    if (this.status === 'returning') {
      const dist = distanceM(here, this.home);
      return {
        target: { latitude: this.home.latitude, longitude: this.home.longitude },
        distance_remaining_m: Math.round(dist * 10) / 10,
        eta_seconds: estimateTravelSeconds(dist, 0),
      };
    }
    if (this.missionTarget && (this.status === 'taking_off' || this.status === 'en_route' || this.status === 'inspecting')) {
      const dist = this.status === 'inspecting' ? 0 : distanceM(here, this.missionTarget);
      const climbLeft = this.status === 'taking_off' ? Math.max(0, CRUISE_HEIGHT - this.height) : 0;
      return {
        incidentId: this.missionTarget.incidentId,
        target: { latitude: this.missionTarget.latitude, longitude: this.missionTarget.longitude },
        distance_remaining_m: Math.round(dist * 10) / 10,
        eta_seconds: this.status === 'inspecting' ? 0 : estimateTravelSeconds(dist, climbLeft),
      };
    }
    return null;
  }

  private atDock(): boolean {
    return this.latitude === this.home.latitude && this.longitude === this.home.longitude;
  }

  /** Fly level towards `dest`, slowing inside APPROACH_RADIUS; snap onto it and return true on arrival. */
  private flyToward(dest: Coordinates, dtSec: number): boolean {
    const here = { latitude: this.latitude, longitude: this.longitude };
    const dist = distanceM(here, dest);
    const speed = dist > APPROACH_RADIUS ? CRUISE_SPEED : APPROACH_SPEED;
    const step = speed * dtSec;
    if (dist <= ARRIVE_DISTANCE || step >= dist) {
      this.latitude = dest.latitude;
      this.longitude = dest.longitude;
      this.hSpeed = dtSec > 0 ? Math.min(speed, dist / dtSec) : 0;
      return true;
    }
    this.yaw = Math.round(bearingDeg(here, dest) * 10) / 10;
    this.hSpeed = speed;
    const next = destination(here, this.yaw, step);
    this.latitude = next.latitude;
    this.longitude = next.longitude;
    return false;
  }

  private alert(level: AlertPayload['level'], code: string, message: string): void {
    this.pendingAlerts.push({ level, code, message, timestamp: Date.now() });
  }
}
