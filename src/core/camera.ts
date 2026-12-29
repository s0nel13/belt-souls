import * as THREE from 'three';
import { PLAYER_CONSTANTS, angleDiff, clamp, clampDelta, normalizeAngle } from './constants';
import type { LockOnScreen, Vec2, Vec3 } from './types';

/**
 * Elden Ring style third-person camera: unlocked free 360-degree pointer-lock
 * orbit, soft lock-on tracking that frames player + target, trauma shake, and
 * optional wall clamping for level colliders.
 */

export interface LockOnTarget {
  readonly id: string;
  readonly position: Vec3;
  readonly height: number;
  readonly isAlive: boolean;
}

export type CameraClampFn = (origin: Vec3, desired: Vec3, out: Vec3) => void;

const FOV_DEG = 58;
const NEAR = 0.1;
const FAR = 260;

const CAMERA_DISTANCE = 5.2;
const SHOULDER_OFFSET = 0.45;
const FOCUS_HEIGHT = 1.5;
const BASE_ELEVATION = 0.1157;
const MIN_PITCH = -0.42;
const MAX_PITCH = 1.05;
const MOUSE_RADIANS_PER_PIXEL = 0.0022;
const LOCK_ON_RANGE_MULT = 1.15;
const LOCK_ON_YAW_RATE = 4.0;
const LOCK_ON_PITCH_TARGET = 0.06;
const LOCK_ON_LOOKAHEAD_RATE = 5.0;
const LOCK_ON_POS_RATE = 8.5;
const UNLOCKED_POS_RATE = 18.0;
const LOCK_ON_LOOK_RATE = 8.0;
const UNLOCKED_LOOK_RATE = 20.0;
const TRAUMA_DECAY_PER_SEC = 1.65;

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

export class ThirdPersonCamera {
  readonly camera: THREE.PerspectiveCamera;

  private yawRad = 0;
  private pitchRad = 0;
  private trauma = 0;
  private elapsedSec = 0;
  private initialized = false;

  private lockOnId: string | null = null;
  private hasLockedTargetPos = false;
  private readonly lockedTargetPos: Vec3 = { x: 0, y: 0, z: 0 };
  private lockedTargetHeight = 1.8;
  private smoothedLookAhead = 0.85;

  // Reused scratch objects (zero per-frame allocations).
  private readonly smoothedPlayer = new THREE.Vector3();
  private readonly smoothedCamPos = new THREE.Vector3();
  private readonly smoothedLookPoint = new THREE.Vector3();
  private readonly focus = new THREE.Vector3();
  private readonly desired = new THREE.Vector3();
  private readonly clamped = new THREE.Vector3();
  private readonly lookPoint = new THREE.Vector3();
  private readonly chest = new THREE.Vector3();
  private readonly lockOnScreenOut: { x: number; y: number; visible: boolean } = {
    x: 0,
    y: 0,
    visible: false,
  };

  constructor(aspect: number = 16 / 9) {
    const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 9;
    this.camera = new THREE.PerspectiveCamera(FOV_DEG, safeAspect, NEAR, FAR);
    this.camera.name = 'ThirdPersonCamera';
    this.camera.position.set(0, 2.1, -5.2);
    this.camera.lookAt(0, FOCUS_HEIGHT, 0);
  }

  getYaw(): number {
    return this.yawRad;
  }

  getPitch(): number {
    return this.pitchRad;
  }

  getTrauma(): number {
    return this.trauma;
  }

  resetBehind(playerPos: Vec3, yaw: number): void {
    const px = finiteOr(playerPos.x, 0);
    const py = finiteOr(playerPos.y, 0);
    const pz = finiteOr(playerPos.z, 0);
    this.yawRad = Number.isFinite(yaw) ? normalizeAngle(yaw) : 0;
    this.pitchRad = 0;
    this.trauma = 0;
    this.elapsedSec = 0;
    this.lockOnId = null;
    this.hasLockedTargetPos = false;
    this.smoothedLookAhead = 0.85;
    this.smoothedPlayer.set(px, py, pz);
    this.initialized = true;
    this.placeCamera(px, py, pz);
    this.smoothedCamPos.copy(this.camera.position);
    this.smoothedLookPoint.copy(this.lookPoint);
  }

  toggleLockOn(playerPos: Vec3, candidates: readonly LockOnTarget[]): void {
    if (this.lockOnId !== null) {
      this.clearLockOn();
      return;
    }

    const px = finiteOr(playerPos.x, 0);
    const pz = finiteOr(playerPos.z, 0);
    const fx = Math.sin(this.yawRad);
    const fz = Math.cos(this.yawRad);

    let best: LockOnTarget | null = null;
    let bestScore = Number.POSITIVE_INFINITY;

    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      if (!candidate || !candidate.isAlive) continue;
      const tx = candidate.position.x;
      const tz = candidate.position.z;
      if (!Number.isFinite(tx) || !Number.isFinite(tz)) continue;
      const dx = tx - px;
      const dz = tz - pz;
      const dist = Math.hypot(dx, dz);
      if (!Number.isFinite(dist) || dist > PLAYER_CONSTANTS.LOCK_ON_MAX_DIST) continue;

      let angle = 0;
      if (dist > 1e-4) {
        const dot = clamp((dx * fx + dz * fz) / dist, -1, 1);
        angle = Math.acos(dot);
      }
      // Prefer nearby targets while weighting how centered they are on screen.
      const score = dist + angle * 4.5;
      if (score < bestScore) {
        bestScore = score;
        best = candidate;
      }
    }

    if (!best) return;
    this.lockOnId = best.id;
    this.cacheLockedTarget(best);
  }

  clearLockOn(): void {
    this.lockOnId = null;
    this.hasLockedTargetPos = false;
  }

  getLockedTargetId(): string | null {
    return this.lockOnId;
  }

  addTrauma(amount: number): void {
    if (!Number.isFinite(amount) || amount <= 0) return;
    this.trauma = clamp(this.trauma + amount, 0, 1);
  }

  update(
    dt: number,
    playerPos: Vec3,
    mouseDx: number,
    mouseDy: number,
    sensitivity: number,
    candidates: readonly LockOnTarget[],
    clampCamera?: CameraClampFn,
  ): void {
    const step = clampDelta(dt);
    const safeDx = Number.isFinite(mouseDx) ? mouseDx : 0;
    const safeDy = Number.isFinite(mouseDy) ? mouseDy : 0;
    const sens = Number.isFinite(sensitivity) && sensitivity > 0 ? sensitivity : 1;

    const px = finiteOr(playerPos.x, 0);
    const py = finiteOr(playerPos.y, 0);
    const pz = finiteOr(playerPos.z, 0);

    if (!this.initialized) {
      this.smoothedPlayer.set(px, py, pz);
      this.placeCamera(px, py, pz);
      this.smoothedCamPos.copy(this.camera.position);
      this.smoothedLookPoint.copy(this.lookPoint);
      this.initialized = true;
    } else if (step > 0) {
      const followLerp = 1 - Math.exp(-12 * step);
      this.smoothedPlayer.x += (px - this.smoothedPlayer.x) * followLerp;
      this.smoothedPlayer.y += (py - this.smoothedPlayer.y) * followLerp;
      this.smoothedPlayer.z += (pz - this.smoothedPlayer.z) * followLerp;
    }

    // Validate existing lock-on target.
    let lockedTarget: LockOnTarget | null = null;
    if (this.lockOnId !== null) {
      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        if (!candidate || candidate.id !== this.lockOnId) continue;
        if (!candidate.isAlive) break;
        const tx = candidate.position.x;
        const tz = candidate.position.z;
        if (!Number.isFinite(tx) || !Number.isFinite(tz)) break;
        const dist = Math.hypot(tx - px, tz - pz);
        if (!Number.isFinite(dist) || dist > PLAYER_CONSTANTS.LOCK_ON_MAX_DIST * LOCK_ON_RANGE_MULT) {
          break;
        }
        lockedTarget = candidate;
        break;
      }
      if (!lockedTarget) {
        this.clearLockOn();
      } else {
        this.cacheLockedTarget(lockedTarget);
      }
    }

    if (lockedTarget) {
      const dx = lockedTarget.position.x - px;
      const dz = lockedTarget.position.z - pz;
      const dist = Math.hypot(dx, dz);
      if (dist > 0.25) {
        const desiredYaw = Math.atan2(dx, dz);
        // Ease yaw speed down slightly when circling very close so the camera never whips 180° in one step.
        const closeDamp = clamp(dist / 2.4, 0.35, 1.0);
        const turnLerp = step > 0 ? 1 - Math.exp(-LOCK_ON_YAW_RATE * closeDamp * step) : 1;
        this.yawRad = normalizeAngle(this.yawRad + angleDiff(this.yawRad, desiredYaw) * turnLerp);
      }
      const pitchLerp = step > 0 ? 1 - Math.exp(-3.2 * step) : 1;
      this.pitchRad += (LOCK_ON_PITCH_TARGET - this.pitchRad) * pitchLerp;
    } else {
      this.yawRad = normalizeAngle(this.yawRad - safeDx * MOUSE_RADIANS_PER_PIXEL * sens);
      this.pitchRad = clamp(
        this.pitchRad + safeDy * MOUSE_RADIANS_PER_PIXEL * sens,
        MIN_PITCH,
        MAX_PITCH,
      );
    }

    this.elapsedSec += step;
    const decay = Math.max(0, this.trauma - TRAUMA_DECAY_PER_SEC * step);
    this.trauma = decay < 0.001 ? 0 : decay;

    this.focus.set(
      this.smoothedPlayer.x,
      this.smoothedPlayer.y + FOCUS_HEIGHT,
      this.smoothedPlayer.z,
    );

    // Frame the player (and smoothly ease the look point toward the locked target).
    let targetLookAhead = 0.85;
    if (lockedTarget) {
      const distToTarget = Math.hypot(
        lockedTarget.position.x - px,
        lockedTarget.position.z - pz,
      );
      targetLookAhead = clamp(distToTarget * 0.3, 1.0, 4.2);
    }
    const lookAheadLerp = step > 0 ? 1 - Math.exp(-LOCK_ON_LOOKAHEAD_RATE * step) : 1;
    this.smoothedLookAhead += (targetLookAhead - this.smoothedLookAhead) * lookAheadLerp;
    const lookAhead = this.smoothedLookAhead;

    const fx = Math.sin(this.yawRad);
    const fz = Math.cos(this.yawRad);
    const rx = -fz;
    const rz = fx;

    const elevation = BASE_ELEVATION + this.pitchRad;
    const cosElev = Math.cos(elevation);
    const sinElev = Math.sin(elevation);
    const horizontalDist = CAMERA_DISTANCE * cosElev;
    const verticalOffset = CAMERA_DISTANCE * sinElev;

    this.desired.set(
      this.focus.x - fx * horizontalDist + rx * SHOULDER_OFFSET,
      this.focus.y + verticalOffset,
      this.focus.z - fz * horizontalDist + rz * SHOULDER_OFFSET,
    );
    if (this.desired.y < 0.3) this.desired.y = 0.3;

    if (clampCamera) {
      clampCamera(this.focus, this.desired, this.clamped);
      if (
        !Number.isFinite(this.clamped.x) ||
        !Number.isFinite(this.clamped.y) ||
        !Number.isFinite(this.clamped.z)
      ) {
        this.clamped.copy(this.desired);
      }
    } else {
      this.clamped.copy(this.desired);
    }

    this.lookPoint.set(this.focus.x + fx * lookAhead, this.focus.y + 0.1, this.focus.z + fz * lookAhead);

    if (step > 0) {
      const posRate = lockedTarget ? LOCK_ON_POS_RATE : UNLOCKED_POS_RATE;
      const lookRate = lockedTarget ? LOCK_ON_LOOK_RATE : UNLOCKED_LOOK_RATE;
      const posLerp = 1 - Math.exp(-posRate * step);
      const lookLerp = 1 - Math.exp(-lookRate * step);
      this.smoothedCamPos.lerp(this.clamped, posLerp);
      this.smoothedLookPoint.lerp(this.lookPoint, lookLerp);
    } else {
      this.smoothedCamPos.copy(this.clamped);
      this.smoothedLookPoint.copy(this.lookPoint);
    }

    const shake = this.trauma * this.trauma;
    const shakeX = Math.sin(this.elapsedSec * 47.3 + 1.7) * 0.11 * shake;
    const shakeY = Math.sin(this.elapsedSec * 41.9 + 0.3) * 0.09 * shake;
    const shakeZ = Math.sin(this.elapsedSec * 53.1 + 2.4) * 0.11 * shake;
    const shakeRoll = Math.sin(this.elapsedSec * 39.7 + 0.6) * 0.035 * shake;

    this.camera.position.set(
      this.smoothedCamPos.x + shakeX,
      this.smoothedCamPos.y + shakeY,
      this.smoothedCamPos.z + shakeZ,
    );
    this.camera.lookAt(this.smoothedLookPoint);
    this.camera.rotation.z += shakeRoll;

    this.camera.updateMatrixWorld();
    this.camera.matrixWorldInverse.copy(this.camera.matrixWorld).invert();
  }

  getForwardXZ(out: Vec2): Vec2 {
    out.x = Math.sin(this.yawRad);
    out.z = Math.cos(this.yawRad);
    return out;
  }

  getRightXZ(out: Vec2): Vec2 {
    out.x = -Math.cos(this.yawRad);
    out.z = Math.sin(this.yawRad);
    return out;
  }

  setAspect(width: number, height: number): void {
    if (
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0
    ) {
      return;
    }
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  getLockOnScreen(viewportWidth: number, viewportHeight: number): LockOnScreen | null {
    if (this.lockOnId === null || !this.hasLockedTargetPos) return null;
    if (
      !Number.isFinite(viewportWidth) ||
      !Number.isFinite(viewportHeight) ||
      viewportWidth <= 0 ||
      viewportHeight <= 0
    ) {
      return null;
    }

    this.chest.set(
      this.lockedTargetPos.x,
      this.lockedTargetPos.y + this.lockedTargetHeight * 0.62,
      this.lockedTargetPos.z,
    );
    this.chest.project(this.camera);

    const ndcX = this.chest.x;
    const ndcY = this.chest.y;
    const ndcZ = this.chest.z;
    if (!Number.isFinite(ndcX) || !Number.isFinite(ndcY) || !Number.isFinite(ndcZ)) {
      return null;
    }

    const screenX = (ndcX * 0.5 + 0.5) * viewportWidth;
    const screenY = (-ndcY * 0.5 + 0.5) * viewportHeight;
    const visible =
      ndcZ > -1 &&
      ndcZ < 1 &&
      screenX >= 0 &&
      screenX <= viewportWidth &&
      screenY >= 0 &&
      screenY <= viewportHeight;

    this.lockOnScreenOut.x = screenX;
    this.lockOnScreenOut.y = screenY;
    this.lockOnScreenOut.visible = visible;
    return this.lockOnScreenOut;
  }

  private cacheLockedTarget(target: LockOnTarget): void {
    this.lockedTargetPos.x = finiteOr(target.position.x, 0);
    this.lockedTargetPos.y = finiteOr(target.position.y, 0);
    this.lockedTargetPos.z = finiteOr(target.position.z, 0);
    this.lockedTargetHeight =
      Number.isFinite(target.height) && target.height > 0 ? target.height : 1.8;
    this.hasLockedTargetPos = true;
  }

  private placeCamera(px: number, py: number, pz: number): void {
    this.focus.set(px, py + FOCUS_HEIGHT, pz);
    const fx = Math.sin(this.yawRad);
    const fz = Math.cos(this.yawRad);
    const rx = -fz;
    const rz = fx;
    const cosElev = Math.cos(BASE_ELEVATION + this.pitchRad);
    const sinElev = Math.sin(BASE_ELEVATION + this.pitchRad);
    const horizontalDist = CAMERA_DISTANCE * cosElev;
    const verticalOffset = CAMERA_DISTANCE * sinElev;

    this.desired.set(
      this.focus.x - fx * horizontalDist + rx * SHOULDER_OFFSET,
      this.focus.y + verticalOffset,
      this.focus.z - fz * horizontalDist + rz * SHOULDER_OFFSET,
    );
    if (this.desired.y < 0.3) this.desired.y = 0.3;
    this.clamped.copy(this.desired);

    this.lookPoint.set(this.focus.x + fx * 0.85, this.focus.y + 0.1, this.focus.z + fz * 0.85);
    this.camera.position.copy(this.clamped);
    this.camera.lookAt(this.lookPoint);
    this.camera.updateMatrixWorld();
    this.camera.matrixWorldInverse.copy(this.camera.matrixWorld).invert();
  }
}
