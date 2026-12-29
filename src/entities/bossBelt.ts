import * as THREE from 'three';
import { BOSS_CONSTANTS, clamp, clampDelta, lerp } from '../core/constants';
import type { MaterialLibrary } from '../graphics/materials';
import { RibbonTrail } from '../graphics/ribbonTrail';

/**
 * Procedural 12-segment riveted leather belt for «Надзиратель».
 * Segments and the heavy iron/gold buckle are driven along a real-time
 * Catmull-Rom curve through 4 dynamically computed world-space control points.
 * All world-space positions are written into pre-allocated arrays and scratch
 * objects: the update path performs zero allocations.
 *
 * The belt `group` must stay at world identity (it is positioned in world
 * coordinates) so the world-space `RibbonTrail` child renders correctly.
 */

export type BeltPoseMode =
  | 'IDLE'
  | 'WINDUP'
  | 'RANDOM_HOLD'
  | 'SNAP_TELL'
  | 'STRIKE'
  | 'REVERSE_STRIKE'
  | 'LUNGE'
  | 'SWIPE'
  | 'RECOVERY';

const SEGMENT_COUNT = 12;
const SEGMENT_LENGTH = 0.46;
const SAMPLE_COUNT = SEGMENT_COUNT + 1;
const MIN_Y = 0.08;
const HAND_SIDE = 0.92;
const HAND_FWD = 0.35;
const TRAIL_COLOR = 0xff4822;
const BUCKLE_BASE_COLOR = 0xd49b4b;
const BUCKLE_AMBER = 0xffae42;
const BUCKLE_ORANGE = 0xff9a34;
const BUCKLE_STRIKE = 0xff8430;
const BUCKLE_SNAP = 0xfff2c2;
const BUCKLE_PUNISH_RED = 0xff1e22;

interface BeltSegment {
  readonly group: THREE.Group;
}

function sanitize01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return clamp(value, 0, 1);
}

function ease01(value: number): number {
  const t = clamp(value, 0, 1);
  return t * t * (3 - 2 * t);
}

function catmull(
  p0: number,
  p1: number,
  p2: number,
  p3: number,
  t: number,
): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

export class BossBelt {
  readonly group = new THREE.Group();
  readonly trail: RibbonTrail;

  private readonly segments: BeltSegment[] = [];
  private readonly buckleGroup = new THREE.Group();
  private readonly buckleMaterial: THREE.MeshStandardMaterial;

  private readonly ownedGeometries: THREE.BufferGeometry[] = [];
  private readonly ownedMaterials: THREE.Material[] = [];

  private readonly samplePositions: THREE.Vector3[] = [];
  private readonly cpX = new Float64Array(4);
  private readonly cpY = new Float64Array(4);
  private readonly cpZ = new Float64Array(4);
  private readonly tX = new Float64Array(4);
  private readonly tY = new Float64Array(4);
  private readonly tZ = new Float64Array(4);

  // Scratch math objects reused every frame.
  private readonly basisX = new THREE.Vector3();
  private readonly basisY = new THREE.Vector3();
  private readonly basisZ = new THREE.Vector3();
  private readonly basisMatrix = new THREE.Matrix4();
  private readonly segQuat = new THREE.Quaternion();
  private readonly buckleQuat = new THREE.Quaternion();
  private readonly targetColorScratch = new THREE.Color();
  private readonly baseColorScratch = new THREE.Color(BUCKLE_BASE_COLOR);

  private animTime = 0;
  private initialized = false;
  private sweepEndSign = -1;

  constructor(materials: MaterialLibrary) {
    this.group.name = 'BossBelt';

    this.buckleMaterial = materials.buckleGlow.clone();
    this.buckleMaterial.name = 'BossBeltBuckleGlow';
    this.ownedMaterials.push(this.buckleMaterial);

    // Shared segment geometries.
    const leatherGeo = new THREE.BoxGeometry(0.30, 0.055, SEGMENT_LENGTH * 0.93);
    const rivetGeo = new THREE.SphereGeometry(0.032, 6, 4);
    this.ownedGeometries.push(leatherGeo, rivetGeo);

    const leatherMat = materials.agedLeather;
    const rivetMat = materials.wornSteel;

    for (let i = 0; i < SEGMENT_COUNT; i++) {
      const segGroup = new THREE.Group();
      segGroup.name = `beltSegment${i}`;

      const leather = new THREE.Mesh(leatherGeo, leatherMat);
      leather.name = `beltLeather${i}`;
      leather.castShadow = true;
      leather.receiveShadow = false;
      segGroup.add(leather);

      const rivetA = new THREE.Mesh(rivetGeo, rivetMat);
      rivetA.name = `beltRivetA${i}`;
      rivetA.position.set(0.082, 0.034, 0.105);
      rivetA.scale.y = 0.6;
      rivetA.castShadow = false;
      segGroup.add(rivetA);

      const rivetB = new THREE.Mesh(rivetGeo, rivetMat);
      rivetB.name = `beltRivetB${i}`;
      rivetB.position.set(-0.082, 0.034, -0.105);
      rivetB.scale.y = 0.6;
      rivetB.castShadow = false;
      segGroup.add(rivetB);

      this.group.add(segGroup);
      this.segments.push({ group: segGroup });
    }

    this.buildBuckle(materials);

    for (let i = 0; i < SAMPLE_COUNT; i++) {
      this.samplePositions.push(new THREE.Vector3(0, 0, 0));
    }

    this.trail = new RibbonTrail(TRAIL_COLOR);
    this.group.add(this.trail.mesh);
  }

  private buildBuckle(materials: MaterialLibrary): void {
    this.buckleGroup.name = 'beltBuckle';

    const frameGeo = new THREE.TorusGeometry(0.30, 0.08, 8, 16);
    const plateGeo = new THREE.CylinderGeometry(0.26, 0.30, 0.10, 8);
    const gemGeo = new THREE.OctahedronGeometry(0.19, 0);
    const innerRingGeo = new THREE.TorusGeometry(0.21, 0.028, 6, 16);
    const prongGeo = new THREE.CylinderGeometry(0.026, 0.03, 0.46, 6);
    const spikeGeo = new THREE.ConeGeometry(0.055, 0.24, 5);
    this.ownedGeometries.push(frameGeo, plateGeo, gemGeo, innerRingGeo, prongGeo, spikeGeo);

    // Heavy iron frame (torus rotated into the buckle's XZ face plane).
    const frame = new THREE.Mesh(frameGeo, materials.wornSteel);
    frame.name = 'buckleFrame';
    frame.rotation.x = Math.PI / 2;
    frame.scale.set(1.10, 1.18, 1.0);
    frame.castShadow = true;
    this.buckleGroup.add(frame);

    const plate = new THREE.Mesh(plateGeo, materials.darkSteel);
    plate.name = 'bucklePlate';
    plate.position.set(0, -0.035, 0);
    plate.castShadow = true;
    this.buckleGroup.add(plate);

    const innerRing = new THREE.Mesh(innerRingGeo, this.buckleMaterial);
    innerRing.name = 'buckleGlowRing';
    innerRing.rotation.x = Math.PI / 2;
    innerRing.position.y = 0.04;
    innerRing.scale.set(1.0, 1.25, 1.0);
    this.buckleGroup.add(innerRing);

    const gem = new THREE.Mesh(gemGeo, this.buckleMaterial);
    gem.name = 'buckleGem';
    gem.position.y = 0.065;
    gem.rotation.y = Math.PI / 4;
    gem.scale.set(0.95, 0.55, 0.95);
    gem.castShadow = false;
    this.buckleGroup.add(gem);

    const prong = new THREE.Mesh(prongGeo, materials.wornSteel);
    prong.name = 'buckleProng';
    prong.rotation.z = Math.PI / 2;
    prong.position.set(0.03, 0.075, 0.02);
    prong.castShadow = true;
    this.buckleGroup.add(prong);

    for (let side = -1; side <= 1; side += 2) {
      const spike = new THREE.Mesh(spikeGeo, materials.wornSteel);
      spike.name = `buckleSpike${side}`;
      spike.position.set(side * 0.33, 0.0, 0.0);
      spike.rotation.z = side > 0 ? -Math.PI / 2 : Math.PI / 2;
      spike.castShadow = true;
      this.buckleGroup.add(spike);
    }

    this.group.add(this.buckleGroup);
  }

  /**
   * Update belt pose. All arguments are sanitized; the curve and segments are
   * evaluated in world space without allocating.
   */
  update(
    dt: number,
    handWorldPos: THREE.Vector3,
    bossYaw: number,
    mode: BeltPoseMode,
    phaseProgress: number,
    phase: 1 | 2,
    elapsedSec: number,
    punishRedFlash: number,
  ): void {
    const step = clampDelta(dt);
    this.animTime += step;

    const yaw = Number.isFinite(bossYaw) ? bossYaw : 0;
    const hx = Number.isFinite(handWorldPos.x) ? handWorldPos.x : 0;
    const hyRaw = Number.isFinite(handWorldPos.y) ? handWorldPos.y : 1.4;
    const hy = Math.max(MIN_Y + 0.05, hyRaw);
    const hz = Number.isFinite(handWorldPos.z) ? handWorldPos.z : 0;
    const p = sanitize01(phaseProgress);
    const elapsed = Number.isFinite(elapsedSec) ? elapsedSec : this.animTime;
    const flash = sanitize01(punishRedFlash);
    const phase2 = phase === 2;

    const fwdX = Math.sin(yaw);
    const fwdZ = Math.cos(yaw);
    const rightX = Math.cos(yaw);
    const rightZ = -Math.sin(yaw);

    // Approximate boss ground pivot from the right-hand grip position.
    const bcx = hx - rightX * HAND_SIDE - fwdX * HAND_FWD;
    const bcz = hz - rightZ * HAND_SIDE - fwdZ * HAND_FWD;

    const arcDeg = phase2
      ? BOSS_CONSTANTS.BELT_SLAM.P2_ARC_DEG
      : BOSS_CONSTANTS.BELT_SLAM.P1_ARC_DEG;
    const sweepHalf = ((arcDeg * Math.PI) / 180) * 0.5 * 0.94;

    const tX = this.tX;
    const tY = this.tY;
    const tZ = this.tZ;

    let direct = false;
    let rate = 0;

    if (mode === 'IDLE') {
      const sway = Math.sin(elapsed * 1.25) * 0.07;
      const sway2 = Math.sin(elapsed * 0.95 + 1.1) * 0.05;
      tX[1] = hx + fwdX * 0.28 + rightX * 0.12 + sway * 0.6;
      tY[1] = Math.max(0.25, hy - 1.10);
      tZ[1] = hz + fwdZ * 0.28 + rightZ * 0.12 + sway * 0.6;
      tX[2] = bcx + fwdX * 2.05 + rightX * 0.42 + sway;
      tY[2] = 0.16 + 0.03 * Math.sin(elapsed * 1.6);
      tZ[2] = bcz + fwdZ * 2.05 + rightZ * 0.42 + sway;
      tX[3] = bcx + fwdX * 4.05 + rightX * 0.22 + sway2 * 1.5;
      tY[3] = 0.10;
      tZ[3] = bcz + fwdZ * 4.05 + rightZ * 0.22 + sway2 * 1.5;
      rate = 6;
    } else if (mode === 'WINDUP') {
      const k = ease01(p);
      tX[1] = hx + (-fwdX * 0.62 + rightX * 0.40) * k;
      tY[1] = Math.max(0.25, hy + lerp(-0.55, 0.60, k));
      tZ[1] = hz + (-fwdZ * 0.62 + rightZ * 0.40) * k;
      tX[2] = hx + (-fwdX * 1.55 + rightX * 0.92) * k;
      tY[2] = Math.max(0.25, hy + lerp(-0.45, 1.15, k));
      tZ[2] = hz + (-fwdZ * 1.55 + rightZ * 0.92) * k;
      tX[3] = hx + (-fwdX * 2.10 + rightX * 0.55) * k;
      tY[3] = Math.max(0.25, hy + lerp(-0.35, 0.50, k));
      tZ[3] = hz + (-fwdZ * 2.10 + rightZ * 0.55) * k;
      rate = 16;
    } else if (mode === 'RANDOM_HOLD') {
      const taut = 0.02 * Math.sin(elapsed * 9.0);
      tX[1] = hx + (-fwdX * 0.55 + rightX * 0.36);
      tY[1] = Math.max(0.3, hy + 0.66 + taut);
      tZ[1] = hz + (-fwdZ * 0.55 + rightZ * 0.36);
      tX[2] = hx + (-fwdX * 1.62 + rightX * 0.98);
      tY[2] = Math.max(0.3, hy + 1.25 + taut);
      tZ[2] = hz + (-fwdZ * 1.62 + rightZ * 0.98);
      tX[3] = hx + (-fwdX * 2.42 + rightX * 0.60);
      tY[3] = Math.max(0.3, hy + 0.82 + taut * 1.5);
      tZ[3] = hz + (-fwdZ * 2.42 + rightZ * 0.60);
      rate = 26;
    } else if (mode === 'SNAP_TELL') {
      tX[1] = hx + (-fwdX * 0.62 + rightX * 0.35);
      tY[1] = Math.max(0.3, hy + 0.68);
      tZ[1] = hz + (-fwdZ * 0.62 + rightZ * 0.35);
      tX[2] = hx + (-fwdX * 1.70 + rightX * 0.98);
      tY[2] = Math.max(0.3, hy + 1.30);
      tZ[2] = hz + (-fwdZ * 1.70 + rightZ * 0.98);
      tX[3] = hx + (-fwdX * 2.56 + rightX * 0.78);
      tY[3] = Math.max(0.3, hy + 1.08);
      tZ[3] = hz + (-fwdZ * 2.56 + rightZ * 0.78);
      rate = 34;
    } else if (mode === 'STRIKE' || mode === 'REVERSE_STRIKE') {
      direct = true;
      const sweep = ease01(p);
      const sign = mode === 'REVERSE_STRIKE' ? 1 : -1;
      const start = -sign * sweepHalf;
      const thetaTip = start + sign * 2 * sweepHalf * sweep;
      const theta2 = thetaTip - sign * 0.48;
      const theta1 = thetaTip - sign * 0.95;
      const sinTip = Math.sin(thetaTip);
      const cosTip = Math.cos(thetaTip);
      const sin2 = Math.sin(theta2);
      const cos2 = Math.cos(theta2);
      const sin1 = Math.sin(theta1);
      const cos1 = Math.cos(theta1);

      const r1 = 1.95;
      const r2 = 3.75;
      const r3 = 5.55;
      const isReverse = mode === 'REVERSE_STRIKE';
      const tipY = isReverse
        ? lerp(0.55, 2.05, sweep)
        : lerp(2.25, 0.42, sweep);
      const midY = isReverse
        ? lerp(1.0, 1.85, sweep)
        : lerp(1.95, 0.82, sweep) + 0.12 * Math.sin(sweep * Math.PI);
      const nearY = Math.max(0.18, lerp(hy, 1.45, 0.55) + 0.10 * Math.sin(sweep * Math.PI));

      tX[1] = bcx + (fwdX * cos1 + rightX * sin1) * r1;
      tY[1] = Math.max(0.14, nearY);
      tZ[1] = bcz + (fwdZ * cos1 + rightZ * sin1) * r1;
      tX[2] = bcx + (fwdX * cos2 + rightX * sin2) * r2;
      tY[2] = Math.max(0.14, midY);
      tZ[2] = bcz + (fwdZ * cos2 + rightZ * sin2) * r2;
      tX[3] = bcx + (fwdX * cosTip + rightX * sinTip) * r3;
      tY[3] = Math.max(0.12, tipY);
      tZ[3] = bcz + (fwdZ * cosTip + rightZ * sinTip) * r3;

      this.sweepEndSign = sign;
      rate = 0;
    } else if (mode === 'LUNGE') {
      direct = true;
      const e = ease01(p);
      const reach = lerp(4.8, 6.4, e);
      const whip = Math.sin(e * Math.PI);
      tX[1] = hx + fwdX * 1.45 + rightX * 0.22 * (1 - 0.5 * e);
      tY[1] = Math.max(0.3, hy - 0.04);
      tZ[1] = hz + fwdZ * 1.45 + rightZ * 0.22 * (1 - 0.5 * e);
      tX[2] = hx + fwdX * 3.55 - rightX * 0.16 * whip;
      tY[2] = Math.max(0.25, hy - 0.22 - 0.08 * whip);
      tZ[2] = hz + fwdZ * 3.55 - rightZ * 0.16 * whip;
      tX[3] = hx + fwdX * reach + rightX * 0.10 * whip;
      tY[3] = Math.max(0.16, hy - 0.45 + 0.15 * whip);
      tZ[3] = hz + fwdZ * reach + rightZ * 0.10 * whip;
      rate = 0;
    } else if (mode === 'SWIPE') {
      direct = true;
      const s = ease01(p);
      const thetaTip = 0.72 - 1.44 * s;
      const theta2 = thetaTip + 0.32;
      const theta1 = thetaTip + 0.62;
      const sinTip = Math.sin(thetaTip);
      const cosTip = Math.cos(thetaTip);
      const sin2 = Math.sin(theta2);
      const cos2 = Math.cos(theta2);
      const sin1 = Math.sin(theta1);
      const cos1 = Math.cos(theta1);
      tX[1] = bcx + (fwdX * cos1 + rightX * sin1) * 1.55;
      tY[1] = Math.max(0.3, hy - 0.05);
      tZ[1] = bcz + (fwdZ * cos1 + rightZ * sin1) * 1.55;
      tX[2] = bcx + (fwdX * cos2 + rightX * sin2) * 2.75;
      tY[2] = Math.max(0.24, hy - 0.25);
      tZ[2] = bcz + (fwdZ * cos2 + rightZ * sin2) * 2.75;
      tX[3] = bcx + (fwdX * cosTip + rightX * sinTip) * 3.85;
      tY[3] = Math.max(0.2, lerp(hy - 0.15, 0.55, s));
      tZ[3] = bcz + (fwdZ * cosTip + rightZ * sinTip) * 3.85;
      rate = 0;
    } else {
      // RECOVERY: slack drag near floor on the follow-through side.
      const e = ease01(p);
      const theta = this.sweepEndSign * sweepHalf * lerp(0.85, 0.42, e);
      const theta2 = theta * 0.62;
      const sway = Math.sin(elapsed * 2.1) * 0.05;
      const sinTip = Math.sin(theta);
      const cosTip = Math.cos(theta);
      const sin2 = Math.sin(theta2);
      const cos2 = Math.cos(theta2);
      tX[1] = hx + fwdX * 0.42 - rightX * 0.15;
      tY[1] = Math.max(0.28, hy - 0.38);
      tZ[1] = hz + fwdZ * 0.42 - rightZ * 0.15;
      tX[2] = bcx + (fwdX * cos2 + rightX * sin2) * 2.05 + sway * 0.4;
      tY[2] = 0.17;
      tZ[2] = bcz + (fwdZ * cos2 + rightZ * sin2) * 2.05 + sway * 0.4;
      tX[3] = bcx + (fwdX * cosTip + rightX * sinTip) * 4.25 + sway;
      tY[3] = 0.10;
      tZ[3] = bcz + (fwdZ * cosTip + rightZ * sinTip) * 4.25 + sway;
      rate = 8;
    }

    // Control point 0 always tracks the hand grip exactly.
    const cpX = this.cpX;
    const cpY = this.cpY;
    const cpZ = this.cpZ;
    cpX[0] = hx;
    cpY[0] = hy;
    cpZ[0] = hz;

    for (let i = 1; i < 4; i++) {
      if (direct || !this.initialized) {
        cpX[i] = tX[i];
        cpY[i] = tY[i];
        cpZ[i] = tZ[i];
      } else {
        const k = rate > 0 && step > 0 ? 1 - Math.exp(-rate * step) : 0;
        cpX[i] += (tX[i] - cpX[i]) * k;
        cpY[i] += (tY[i] - cpY[i]) * k;
        cpZ[i] += (tZ[i] - cpZ[i]) * k;
      }
    }

    // Visible high-frequency trembling tension during RANDOM_HOLD.
    if (mode === 'RANDOM_HOLD') {
      const amp = 0.018 + 0.05 * p;
      cpX[1] += Math.sin(elapsed * 43.0 + 0.4) * amp * 0.8;
      cpY[1] += Math.cos(elapsed * 37.0 + 1.3) * amp;
      cpZ[1] += Math.sin(elapsed * 51.0) * amp * 0.7;
      cpX[2] += Math.sin(elapsed * 47.0 + 2.1) * amp * 1.15;
      cpY[2] += Math.cos(elapsed * 41.0 + 0.2) * amp * 1.1;
      cpZ[2] += Math.sin(elapsed * 39.0 + 1.7) * amp * 1.0;
      cpX[3] += Math.cos(elapsed * 53.0 + 0.9) * amp * 1.5;
      cpY[3] += Math.sin(elapsed * 45.0 + 2.8) * amp * 1.4;
      cpZ[3] += Math.cos(elapsed * 49.0 + 1.1) * amp * 1.3;
    }
    this.initialized = true;

    // Sample the 3-span Catmull-Rom curve through all 4 control points.
    for (let i = 0; i < SAMPLE_COUNT; i++) {
      this.writeCurvePoint(i / (SAMPLE_COUNT - 1), this.samplePositions[i]);
    }

    // Position and orient the 12 leather segments along the curve.
    for (let i = 0; i < SEGMENT_COUNT; i++) {
      const a = this.samplePositions[i];
      const b = this.samplePositions[i + 1];
      if (!a || !b) continue;
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      let dz = b.z - a.z;
      let len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (!Number.isFinite(len) || len < 1e-5) {
        dx = fwdX;
        dy = 0;
        dz = fwdZ;
        len = 1;
      }
      const invLen = 1 / len;
      const tx = dx * invLen;
      const ty = dy * invLen;
      const tz = dz * invLen;
      this.orientQuat(tx, ty, tz, fwdX, fwdZ, this.segQuat);
      const seg = this.segments[i];
      if (!seg) continue;
      seg.group.position.set((a.x + b.x) * 0.5, (a.y + b.y) * 0.5, (a.z + b.z) * 0.5);
      seg.group.quaternion.copy(this.segQuat);
      seg.group.scale.set(1, 1, clamp(len / SEGMENT_LENGTH, 0.35, 1.95));
    }

    // Buckle at the tip of the belt.
    const bucklePos = this.samplePositions[SEGMENT_COUNT];
    if (bucklePos) {
      this.buckleGroup.position.copy(bucklePos);
      const prev = this.samplePositions[SEGMENT_COUNT - 1];
      if (prev) {
        let dx = bucklePos.x - prev.x;
        let dy = bucklePos.y - prev.y;
        let dz = bucklePos.z - prev.z;
        let len = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (!Number.isFinite(len) || len < 1e-5) {
          dx = fwdX;
          dy = 0;
          dz = fwdZ;
          len = 1;
        }
        const invLen = 1 / len;
        this.orientQuat(dx * invLen, dy * invLen, dz * invLen, fwdX, fwdZ, this.buckleQuat);
        this.buckleGroup.quaternion.copy(this.buckleQuat);
      }
    }
    let buckleScale = 1;
    if (mode === 'SNAP_TELL') buckleScale = 1 + 0.16 * Math.sin(p * Math.PI);
    else if (mode === 'RANDOM_HOLD') buckleScale = 1 + 0.05 * p;
    this.buckleGroup.scale.setScalar(buckleScale);

    this.updateBuckleGlow(step, mode, p, elapsed, flash);

    // Crimson-fire ribbon trail while the belt is actively sweeping.
    const trailActive =
      mode === 'STRIKE' ||
      mode === 'REVERSE_STRIKE' ||
      mode === 'LUNGE' ||
      mode === 'SWIPE';
    this.trail.setActive(trailActive);
    if (trailActive && step > 0) {
      const base = this.samplePositions[0];
      const tip = this.samplePositions[SEGMENT_COUNT];
      if (base && tip) this.trail.pushSample(base, tip);
    }
    this.trail.update(step);
  }

  private updateBuckleGlow(
    step: number,
    mode: BeltPoseMode,
    progress: number,
    elapsed: number,
    punishRedFlash: number,
  ): void {
    let targetHex = BUCKLE_AMBER;
    let targetIntensity = 0.55 + 0.06 * Math.sin(elapsed * 2.1);
    let direct = false;

    if (mode === 'WINDUP') {
      targetHex = BUCKLE_AMBER;
      targetIntensity = lerp(0.55, 0.95, progress);
    } else if (mode === 'RANDOM_HOLD') {
      targetHex = BUCKLE_ORANGE;
      targetIntensity = lerp(0.6, 1.8, progress);
      direct = true;
    } else if (mode === 'SNAP_TELL') {
      targetHex = BUCKLE_SNAP;
      targetIntensity = 3.5;
      direct = true;
    } else if (mode === 'STRIKE' || mode === 'REVERSE_STRIKE') {
      targetHex = BUCKLE_STRIKE;
      targetIntensity = lerp(2.3, 1.1, progress);
      direct = true;
    } else if (mode === 'LUNGE') {
      targetHex = 0xff8a34;
      targetIntensity = lerp(1.7, 2.3, progress);
      direct = true;
    } else if (mode === 'SWIPE') {
      targetHex = 0xff9638;
      targetIntensity = 2.0;
      direct = true;
    } else if (mode === 'RECOVERY') {
      targetHex = BUCKLE_AMBER;
      targetIntensity = lerp(1.15, 0.5, progress);
    }

    if (punishRedFlash > 0) {
      targetHex = BUCKLE_PUNISH_RED;
      if (mode === 'LUNGE') {
        targetIntensity = 3.2;
      } else {
        targetIntensity = Math.max(targetIntensity, 0.6 + 2.6 * punishRedFlash);
      }
      direct = true;
    }

    this.targetColorScratch.setHex(targetHex);
    if (direct) {
      this.buckleMaterial.emissive.setHex(targetHex);
      this.buckleMaterial.emissiveIntensity = targetIntensity;
      const isHot =
        mode === 'SNAP_TELL' || punishRedFlash > 0 || mode === 'RANDOM_HOLD';
      this.buckleMaterial.color.setHex(isHot ? targetHex : BUCKLE_BASE_COLOR);
    } else {
      const k = step > 0 ? 1 - Math.exp(-11 * step) : 0;
      this.buckleMaterial.emissive.lerp(this.targetColorScratch, k);
      this.buckleMaterial.color.lerp(this.baseColorScratch, k);
      this.buckleMaterial.emissiveIntensity +=
        (targetIntensity - this.buckleMaterial.emissiveIntensity) * k;
    }
  }

  private axisValue(arr: Float64Array, index: number): number {
    if (index < 0) return 2 * arr[0] - arr[1];
    if (index > 3) return 2 * arr[3] - arr[2];
    return arr[index];
  }

  private writeCurvePoint(u: number, out: THREE.Vector3): void {
    const spanF = clamp(u, 0, 1) * 3;
    let span = Math.floor(spanF);
    if (span < 0) span = 0;
    else if (span > 2) span = 2;
    const t = spanF - span;

    const i0 = span === 0 ? -1 : span === 1 ? 0 : 1;
    const i1 = span === 0 ? 0 : span === 1 ? 1 : 2;
    const i2 = span === 0 ? 1 : span === 1 ? 2 : 3;
    const i3 = span === 0 ? 2 : span === 1 ? 3 : 4;

    const x = catmull(
      this.axisValue(this.cpX, i0),
      this.axisValue(this.cpX, i1),
      this.axisValue(this.cpX, i2),
      this.axisValue(this.cpX, i3),
      t,
    );
    const y = catmull(
      this.axisValue(this.cpY, i0),
      this.axisValue(this.cpY, i1),
      this.axisValue(this.cpY, i2),
      this.axisValue(this.cpY, i3),
      t,
    );
    const z = catmull(
      this.axisValue(this.cpZ, i0),
      this.axisValue(this.cpZ, i1),
      this.axisValue(this.cpZ, i2),
      this.axisValue(this.cpZ, i3),
      t,
    );

    const fallbackX = Number.isFinite(this.cpX[0]) ? this.cpX[0] : 0;
    const fallbackY = Number.isFinite(this.cpY[0]) ? this.cpY[0] : 1.4;
    const fallbackZ = Number.isFinite(this.cpZ[0]) ? this.cpZ[0] : 0;

    const safeX = Number.isFinite(x) ? x : fallbackX;
    const safeY = Number.isFinite(y) ? y : fallbackY;
    const safeZ = Number.isFinite(z) ? z : fallbackZ;
    out.set(safeX, Math.max(MIN_Y, safeY), safeZ);
  }

  private orientQuat(
    tx: number,
    ty: number,
    tz: number,
    fwdX: number,
    fwdZ: number,
    out: THREE.Quaternion,
  ): void {
    // Local Y (belt thickness normal) tracks world up projected off the tangent.
    let ux = -tx * ty;
    let uy = 1 - ty * ty;
    let uz = -tz * ty;
    let ulen = Math.sqrt(ux * ux + uy * uy + uz * uz);

    if (!Number.isFinite(ulen) || ulen < 1e-4) {
      const d = fwdX * tx + fwdZ * tz;
      ux = fwdX - tx * d;
      uy = -ty * d;
      uz = fwdZ - tz * d;
      ulen = Math.sqrt(ux * ux + uy * uy + uz * uz);
    }
    if (!Number.isFinite(ulen) || ulen < 1e-4) {
      const d = tz;
      ux = -tx * d;
      uy = -ty * d;
      uz = 1 - tz * d;
      ulen = Math.sqrt(ux * ux + uy * uy + uz * uz);
    }
    if (!Number.isFinite(ulen) || ulen < 1e-4) {
      ux = 0;
      uy = 1;
      uz = 0;
      ulen = 1;
    }
    ux /= ulen;
    uy /= ulen;
    uz /= ulen;

    // Local X = Y × Z keeps a right-handed basis with Z along the tangent.
    let xx = uy * tz - uz * ty;
    let xy = uz * tx - ux * tz;
    let xz = ux * ty - uy * tx;
    const xlen = Math.sqrt(xx * xx + xy * xy + xz * xz);
    if (!Number.isFinite(xlen) || xlen < 1e-4) {
      xx = 1;
      xy = 0;
      xz = 0;
    } else {
      xx /= xlen;
      xy /= xlen;
      xz /= xlen;
    }

    this.basisX.set(xx, xy, xz);
    this.basisY.set(ux, uy, uz);
    this.basisZ.set(tx, ty, tz);
    this.basisMatrix.makeBasis(this.basisX, this.basisY, this.basisZ);
    out.setFromRotationMatrix(this.basisMatrix);

    if (
      !Number.isFinite(out.x) ||
      !Number.isFinite(out.y) ||
      !Number.isFinite(out.z) ||
      !Number.isFinite(out.w)
    ) {
      out.identity();
    }
  }

  getBuckleWorldPos(out: THREE.Vector3): THREE.Vector3 {
    const tip = this.samplePositions[SEGMENT_COUNT];
    if (!tip || !Number.isFinite(tip.x) || !Number.isFinite(tip.y) || !Number.isFinite(tip.z)) {
      out.set(0, 0, 0);
    } else {
      out.copy(tip);
    }
    return out;
  }

  clearTrail(): void {
    this.trail.clear();
  }

  dispose(): void {
    if (this.group.parent) this.group.parent.remove(this.group);
    this.trail.dispose();
    for (let i = 0; i < this.ownedGeometries.length; i++) {
      const geometry = this.ownedGeometries[i];
      if (geometry) geometry.dispose();
    }
    this.ownedGeometries.length = 0;
    for (let i = 0; i < this.ownedMaterials.length; i++) {
      const material = this.ownedMaterials[i];
      if (material) material.dispose();
    }
    this.ownedMaterials.length = 0;
    this.segments.length = 0;
  }
}
