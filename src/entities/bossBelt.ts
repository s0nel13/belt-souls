import * as THREE from 'three';
import { clamp, clampDelta, lerp } from '../core/constants';
import type { MaterialLibrary } from '../graphics/materials';
import { RibbonTrail } from '../graphics/ribbonTrail';

/**
 * Sculpted procedural leather whip-belt for «Надзиратель».
 *
 * One continuous skinned leather strap (28 curve rings × 8 beveled profile
 * vertices) is extruded along a real-time Catmull-Rom curve through 4
 * world-space control points. A forged medieval rectangular buckle, 10 iron
 * stud plates with brass rivet dots, and an articulated prong ride on the
 * strap tip. The BELT_AOE_SLAM choreography is an overhead vertical whip-slam
 * straight down onto the cobblestones.
 *
 * All world-space buffers (positions, normals, ring frames, instanced stud
 * matrices) are pre-allocated and updated in place: zero per-frame allocations.
 * The belt `group` stays at world identity so the world-space `RibbonTrail`
 * child renders correctly.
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

const RING_COUNT = 28;
const PROFILE_COUNT = 8;
const VERTEX_COUNT = RING_COUNT * PROFILE_COUNT;
const STUD_COUNT = 10;
const STUD_U_START = 0.14;
const STUD_U_END = 0.88;
const RIVETS_PER_PLATE = 2;

const MIN_Y = 0.06;
const GROUND_Y = 0.06;
const HAND_SIDE = 0.92;
const HAND_FWD = 0.35;
const BELT_HALF_WIDTH = 0.14;
const BELT_HALF_THICKNESS = 0.0225;
const BELT_UV_V_REPEAT = 10;
const SNAP_WHIP_START = 0.58;
const REVERSE_WHIP_START = 0.68;
const APEX_Y = 5.25;

const TRAIL_COLOR = 0xff2a10;
const BUCKLE_BASE_COLOR = 0xd49b4b;
const BUCKLE_BRONZE = 0x8a5624;
const BUCKLE_AMBER = 0xffae42;
const BUCKLE_ORANGE = 0xff9a34;
const BUCKLE_STRIKE = 0xff8430;
const BUCKLE_SNAP = 0xfff2c2;
const BUCKLE_PUNISH_RED = 0xff1e22;

// Beveled flat rectangular cross-section in local (width X, thickness Y).
const PROFILE_X_FRAC = [
  0.86, 1.0, 1.0, 0.86, -0.86, -1.0, -1.0, -0.86,
] as const;
const PROFILE_Y_FRAC = [
  1.0, 0.55, -0.55, -1.0, -1.0, -0.55, 0.55, 1.0,
] as const;
const PROFILE_U = [
  0.93, 1.0, 1.0, 0.93, 0.07, 0.0, 0.0, 0.07,
] as const;
// Smooth averaged outward normals for the chamfered profile.
const PROFILE_NX = [
  0.2667, 0.8697, 0.8697, 0.2667, -0.2667, -0.8697, -0.8697, -0.2667,
] as const;
const PROFILE_NY = [
  0.9638, 0.4936, -0.4936, -0.9638, -0.9638, -0.4936, 0.4936, 0.9638,
] as const;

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

function addOuterRect(shape: THREE.Shape, halfW: number, halfL: number): void {
  shape.moveTo(-halfW, -halfL);
  shape.lineTo(halfW, -halfL);
  shape.lineTo(halfW, halfL);
  shape.lineTo(-halfW, halfL);
  shape.closePath();
}

function addHoleRect(shape: THREE.Shape, halfW: number, halfL: number): void {
  const hole = new THREE.Path();
  hole.moveTo(-halfW, -halfL);
  hole.lineTo(-halfW, halfL);
  hole.lineTo(halfW, halfL);
  hole.lineTo(halfW, -halfL);
  hole.closePath();
  shape.holes.push(hole);
}

/** Solid beveled slab centered at origin: width X, thickness Y, length Z. */
function createBeveledSlabGeometry(
  width: number,
  length: number,
  depth: number,
  bevelThickness: number,
  bevelSize: number,
  bevelSegments: number,
): THREE.ExtrudeGeometry {
  const shape = new THREE.Shape();
  addOuterRect(shape, width * 0.5, length * 0.5);
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth,
    steps: 1,
    curveSegments: 1,
    bevelEnabled: true,
    bevelThickness,
    bevelSize,
    bevelSegments,
  });
  geometry.rotateX(Math.PI / 2);
  geometry.center();
  return geometry;
}

/** Beveled rectangular frame lying in XZ with thickness along Y. */
function createRectFrameXZGeometry(
  outerW: number,
  outerL: number,
  innerW: number,
  innerL: number,
  depth: number,
  bevelThickness: number,
  bevelSize: number,
  bevelSegments: number,
): THREE.ExtrudeGeometry {
  const shape = new THREE.Shape();
  addOuterRect(shape, outerW * 0.5, outerL * 0.5);
  addHoleRect(shape, innerW * 0.5, innerL * 0.5);
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth,
    steps: 1,
    curveSegments: 1,
    bevelEnabled: true,
    bevelThickness,
    bevelSize,
    bevelSegments,
  });
  geometry.rotateX(Math.PI / 2);
  geometry.center();
  return geometry;
}

/** Beveled rectangular keeper loop in XY extruded along Z. */
function createRectFrameXYGeometry(
  outerW: number,
  outerH: number,
  innerW: number,
  innerH: number,
  depth: number,
  bevelThickness: number,
  bevelSize: number,
  bevelSegments: number,
): THREE.ExtrudeGeometry {
  const shape = new THREE.Shape();
  addOuterRect(shape, outerW * 0.5, outerH * 0.5);
  addHoleRect(shape, innerW * 0.5, innerH * 0.5);
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth,
    steps: 1,
    curveSegments: 1,
    bevelEnabled: true,
    bevelThickness,
    bevelSize,
    bevelSegments,
  });
  geometry.center();
  return geometry;
}

export class BossBelt {
  readonly group = new THREE.Group();
  readonly trail: RibbonTrail;

  private readonly buckleGroup = new THREE.Group();
  private readonly prongGroup = new THREE.Group();
  private readonly buckleMaterial: THREE.MeshStandardMaterial;
  private readonly brassMaterial: THREE.MeshStandardMaterial;

  private readonly strapGeometry: THREE.BufferGeometry;
  private readonly strapMesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  private readonly strapPositions = new Float32Array(VERTEX_COUNT * 3);
  private readonly strapNormals = new Float32Array(VERTEX_COUNT * 3);
  private readonly strapPosAttr: THREE.BufferAttribute;
  private readonly strapNormalAttr: THREE.BufferAttribute;

  private readonly studPlates: THREE.InstancedMesh;
  private readonly studRivets: THREE.InstancedMesh;

  private readonly ownedGeometries: THREE.BufferGeometry[] = [];
  private readonly ownedMaterials: THREE.Material[] = [];

  private readonly ringX = new Float32Array(RING_COUNT);
  private readonly ringY = new Float32Array(RING_COUNT);
  private readonly ringZ = new Float32Array(RING_COUNT);
  private readonly ringNx = new Float32Array(RING_COUNT);
  private readonly ringNy = new Float32Array(RING_COUNT);
  private readonly ringNz = new Float32Array(RING_COUNT);
  private readonly ringBx = new Float32Array(RING_COUNT);
  private readonly ringBy = new Float32Array(RING_COUNT);
  private readonly ringBz = new Float32Array(RING_COUNT);
  private readonly ringTx = new Float32Array(RING_COUNT);
  private readonly ringTy = new Float32Array(RING_COUNT);
  private readonly ringTz = new Float32Array(RING_COUNT);
  private readonly ringWidthScale = new Float32Array(RING_COUNT);
  private readonly ringThickScale = new Float32Array(RING_COUNT);
  private readonly studU = new Float32Array(STUD_COUNT);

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
  private readonly studQuat = new THREE.Quaternion();
  private readonly buckleQuat = new THREE.Quaternion();
  private readonly scratchPos = new THREE.Vector3();
  private readonly scratchScale = new THREE.Vector3();
  private readonly scratchMatrix = new THREE.Matrix4();
  private readonly trailBase = new THREE.Vector3();
  private readonly trailTip = new THREE.Vector3();
  private readonly targetColorScratch = new THREE.Color();
  private readonly baseColorScratch = new THREE.Color(BUCKLE_BASE_COLOR);

  private animTime = 0;
  private initialized = false;
  private prongAngle = 0;
  private lastMode: BeltPoseMode = 'IDLE';

  constructor(materials: MaterialLibrary) {
    this.group.name = 'BossBelt';

    this.buckleMaterial = materials.buckleGlow.clone();
    this.buckleMaterial.name = 'BossBeltBuckleGlow';
    this.ownedMaterials.push(this.buckleMaterial);

    this.brassMaterial = new THREE.MeshStandardMaterial({
      color: 0xa98142,
      metalness: 0.82,
      roughness: 0.42,
      envMapIntensity: 0.6,
    });
    this.brassMaterial.name = 'BossBeltBrassRivets';
    this.ownedMaterials.push(this.brassMaterial);

    // Pre-compute strap taper near the buckle and stud parametrics.
    const lastRing = RING_COUNT - 1;
    for (let r = 0; r < RING_COUNT; r++) {
      const u = r / lastRing;
      const taperT = clamp((u - 0.78) / 0.22, 0, 1);
      const taper = ease01(taperT);
      this.ringWidthScale[r] = 1 - 0.16 * taper;
      this.ringThickScale[r] = 1 - 0.10 * taper;
    }
    for (let i = 0; i < STUD_COUNT; i++) {
      const f = STUD_COUNT > 1 ? i / (STUD_COUNT - 1) : 0.5;
      this.studU[i] = lerp(STUD_U_START, STUD_U_END, f);
    }

    this.strapGeometry = new THREE.BufferGeometry();
    this.strapPosAttr = new THREE.BufferAttribute(this.strapPositions, 3);
    this.strapPosAttr.setUsage(THREE.DynamicDrawUsage);
    this.strapNormalAttr = new THREE.BufferAttribute(this.strapNormals, 3);
    this.strapNormalAttr.setUsage(THREE.DynamicDrawUsage);
    this.strapGeometry.setAttribute('position', this.strapPosAttr);
    this.strapGeometry.setAttribute('normal', this.strapNormalAttr);
    this.strapGeometry.setAttribute('uv', this.buildStrapUvAttribute());
    this.strapGeometry.setAttribute('uv1', this.buildStrapUvAttribute());
    this.strapGeometry.setIndex(this.buildStrapIndex());
    this.strapPositions.fill(0);

    this.strapGeometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 1, 0), 64);

    this.strapMesh = new THREE.Mesh(this.strapGeometry, materials.agedLeather);
    this.strapMesh.name = 'BeltLeatherStrap';
    this.strapMesh.castShadow = true;
    this.strapMesh.receiveShadow = true;
    this.strapMesh.frustumCulled = false;
    this.group.add(this.strapMesh);

    this.buildBuckle(materials);
    this.group.add(this.buckleGroup);

    // 10 forged dark-iron grommet/stud trim plates + brass rivet dots.
    const studPlateGeo = createBeveledSlabGeometry(0.17, 0.078, 0.018, 0.006, 0.008, 2);
    const studRivetGeo = new THREE.SphereGeometry(0.014, 8, 6);
    this.ownedGeometries.push(studPlateGeo, studRivetGeo);

    this.studPlates = new THREE.InstancedMesh(studPlateGeo, materials.darkSteel, STUD_COUNT);
    this.studPlates.name = 'BeltStudPlates';
    this.studPlates.castShadow = true;
    this.studPlates.receiveShadow = false;
    this.studPlates.frustumCulled = false;
    this.studPlates.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.group.add(this.studPlates);

    this.studRivets = new THREE.InstancedMesh(
      studRivetGeo,
      this.brassMaterial,
      STUD_COUNT * RIVETS_PER_PLATE,
    );
    this.studRivets.name = 'BeltBrassRivets';
    this.studRivets.castShadow = false;
    this.studRivets.receiveShadow = false;
    this.studRivets.frustumCulled = false;
    this.studRivets.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.group.add(this.studRivets);

    this.scratchMatrix.makeScale(0, 0, 0);
    for (let i = 0; i < STUD_COUNT; i++) {
      this.studPlates.setMatrixAt(i, this.scratchMatrix);
    }
    const rivetCount = STUD_COUNT * RIVETS_PER_PLATE;
    for (let i = 0; i < rivetCount; i++) {
      this.studRivets.setMatrixAt(i, this.scratchMatrix);
    }
    this.scratchMatrix.identity();

    this.trail = new RibbonTrail(TRAIL_COLOR);
    this.group.add(this.trail.mesh);
  }

  private buildStrapUvAttribute(): THREE.BufferAttribute {
    const uvs = new Float32Array(VERTEX_COUNT * 2);
    const lastRing = RING_COUNT - 1;
    for (let r = 0; r < RING_COUNT; r++) {
      const v = (r / lastRing) * BELT_UV_V_REPEAT;
      for (let k = 0; k < PROFILE_COUNT; k++) {
        const idx = (r * PROFILE_COUNT + k) * 2;
        uvs[idx] = PROFILE_U[k];
        uvs[idx + 1] = v;
      }
    }
    return new THREE.BufferAttribute(uvs, 2);
  }

  private buildStrapIndex(): THREE.BufferAttribute {
    const indices = new Uint16Array((RING_COUNT - 1) * PROFILE_COUNT * 6);
    let cursor = 0;
    for (let r = 0; r < RING_COUNT - 1; r++) {
      const ringA = r * PROFILE_COUNT;
      const ringB = (r + 1) * PROFILE_COUNT;
      for (let k = 0; k < PROFILE_COUNT; k++) {
        const kNext = (k + 1) % PROFILE_COUNT;
        const a = ringA + k;
        const b = ringA + kNext;
        const c = ringB + k;
        const d = ringB + kNext;
        indices[cursor++] = a;
        indices[cursor++] = c;
        indices[cursor++] = b;
        indices[cursor++] = c;
        indices[cursor++] = d;
        indices[cursor++] = b;
      }
    }
    return new THREE.BufferAttribute(indices, 1);
  }

  private buildBuckle(materials: MaterialLibrary): void {
    this.buckleGroup.name = 'beltBuckle';

    // Heavy forged rectangular-arch iron buckle frame.
    const frameGeo = createRectFrameXZGeometry(
      0.44,
      0.56,
      0.30,
      0.42,
      0.08,
      0.02,
      0.018,
      2,
    );
    const glowRimGeo = createRectFrameXZGeometry(
      0.318,
      0.438,
      0.246,
      0.356,
      0.062,
      0.012,
      0.01,
      1,
    );
    const centerBarGeo = new THREE.CylinderGeometry(0.034, 0.034, 0.33, 8);
    const prongShaftGeo = new THREE.CylinderGeometry(0.024, 0.02, 0.42, 8);
    const prongTipGeo = new THREE.ConeGeometry(0.036, 0.14, 6);
    const foldTabGeo = createBeveledSlabGeometry(0.3, 0.17, 0.052, 0.012, 0.012, 2);
    const foldFlapGeo = createBeveledSlabGeometry(0.292, 0.13, 0.022, 0.006, 0.008, 1);
    const keeperGeo = createRectFrameXYGeometry(0.34, 0.112, 0.262, 0.058, 0.055, 0.008, 0.008, 1);
    const rivetGeo = new THREE.SphereGeometry(0.022, 8, 6);
    this.ownedGeometries.push(
      frameGeo,
      glowRimGeo,
      centerBarGeo,
      prongShaftGeo,
      prongTipGeo,
      foldTabGeo,
      foldFlapGeo,
      keeperGeo,
      rivetGeo,
    );

    const frame = new THREE.Mesh(frameGeo, materials.darkSteel);
    frame.name = 'buckleFrame';
    frame.castShadow = true;
    this.buckleGroup.add(frame);

    const centerBar = new THREE.Mesh(centerBarGeo, materials.wornSteel);
    centerBar.name = 'buckleCenterBar';
    centerBar.rotation.z = Math.PI / 2;
    centerBar.position.set(0, 0.008, 0.02);
    centerBar.castShadow = true;
    this.buckleGroup.add(centerBar);

    // Forge-heated inner rim / molten rune inlay tucked inside the frame.
    const glowRim = new THREE.Mesh(glowRimGeo, this.buckleMaterial);
    glowRim.name = 'buckleGlowRim';
    glowRim.castShadow = false;
    this.buckleGroup.add(glowRim);

    // Articulated forged-iron prong hinged at the rear bar.
    this.prongGroup.name = 'buckleProngAssembly';
    this.prongGroup.position.set(0, 0.064, -0.235);
    const prongShaft = new THREE.Mesh(prongShaftGeo, materials.wornSteel);
    prongShaft.name = 'buckleProng';
    prongShaft.rotation.x = Math.PI / 2;
    prongShaft.position.set(0, 0, 0.21);
    prongShaft.castShadow = true;
    this.prongGroup.add(prongShaft);

    const prongTip = new THREE.Mesh(prongTipGeo, this.buckleMaterial);
    prongTip.name = 'buckleProngTip';
    prongTip.rotation.x = Math.PI / 2;
    prongTip.position.set(0, 0, 0.46);
    prongTip.castShadow = false;
    this.prongGroup.add(prongTip);
    this.buckleGroup.add(this.prongGroup);

    // Riveted leather fold-tab wrapping the buckle base.
    const foldTab = new THREE.Mesh(foldTabGeo, materials.agedLeather);
    foldTab.name = 'buckleLeatherFoldTab';
    foldTab.position.set(0, 0, -0.315);
    foldTab.castShadow = true;
    foldTab.receiveShadow = true;
    this.buckleGroup.add(foldTab);

    const foldFlap = new THREE.Mesh(foldFlapGeo, materials.agedLeather);
    foldFlap.name = 'buckleLeatherFoldFlap';
    foldFlap.position.set(0, 0.062, -0.295);
    foldFlap.castShadow = true;
    foldFlap.receiveShadow = true;
    this.buckleGroup.add(foldFlap);

    // Iron keeper loop clamping the leather strap to the buckle base.
    const keeper = new THREE.Mesh(keeperGeo, materials.darkSteel);
    keeper.name = 'buckleKeeperLoop';
    keeper.position.set(0, 0.006, -0.43);
    keeper.castShadow = true;
    this.buckleGroup.add(keeper);

    // 3 iron rivets on the leather fold-tab.
    const rivetOffsets = [-0.095, 0, 0.095] as const;
    for (let i = 0; i < rivetOffsets.length; i++) {
      const rivet = new THREE.Mesh(rivetGeo, materials.wornSteel);
      rivet.name = `buckleRivet${i}`;
      rivet.position.set(rivetOffsets[i], 0.084, -0.295);
      rivet.scale.y = 0.55;
      rivet.castShadow = true;
      this.buckleGroup.add(rivet);
    }
  }

  /**
   * Update belt pose. All arguments are sanitized; the curve, continuous
   * strap, studs and buckle are evaluated in world space without allocating.
   */
  update(
    dt: number,
    handWorldPos: THREE.Vector3,
    bossYaw: number,
    mode: BeltPoseMode,
    phaseProgress: number,
    _phase: 1 | 2,
    elapsedSec: number,
    punishRedFlash: number,
    isReverseWindup = false,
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

    const fwdX = Math.sin(yaw);
    const fwdZ = Math.cos(yaw);
    const rightX = Math.cos(yaw);
    const rightZ = -Math.sin(yaw);

    // Approximate boss ground pivot from the right-hand grip position.
    const bcx = hx - rightX * HAND_SIDE - fwdX * HAND_FWD;
    const bcz = hz - rightZ * HAND_SIDE - fwdZ * HAND_FWD;

    const tX = this.tX;
    const tY = this.tY;
    const tZ = this.tZ;

    let direct = false;
    let rate = 0;
    let whipDownActive = false;

    if (mode === 'IDLE') {
      const sway = Math.sin(elapsed * 1.25) * 0.07;
      const sway2 = Math.sin(elapsed * 0.95 + 1.1) * 0.05;
      tX[1] = hx + fwdX * 0.28 + rightX * 0.12 + sway * 0.6;
      tY[1] = Math.max(0.25, hy - 1.10);
      tZ[1] = hz + fwdZ * 0.28 + rightZ * 0.12 + sway * 0.6;
      tX[2] = bcx + fwdX * 2.05 + rightX * 0.42 + sway;
      tY[2] = GROUND_Y + 0.07 + 0.03 * Math.sin(elapsed * 1.6);
      tZ[2] = bcz + fwdZ * 2.05 + rightZ * 0.42 + sway;
      tX[3] = bcx + fwdX * 4.05 + rightX * 0.22 + sway2 * 1.5;
      tY[3] = GROUND_Y + 0.02;
      tZ[3] = bcz + fwdZ * 4.05 + rightZ * 0.22 + sway2 * 1.5;
      rate = 6;
    } else if (mode === 'WINDUP') {
      // Raise the belt high overhead, arched back like a bullwhip.
      const k = ease01(p);
      const fromStrike =
        isReverseWindup ||
        this.lastMode === 'STRIKE' ||
        this.lastMode === 'REVERSE_STRIKE';
      if (fromStrike) {
        if (p < REVERSE_WHIP_START) {
          // Phase 2 reverse whip: quick left-shoulder snatch-up into a high coil.
          const coil = ease01(p / REVERSE_WHIP_START);
          tX[1] = bcx - rightX * lerp(0.15, 0.72, coil) - fwdX * 0.18;
          tY[1] = Math.max(hy + 0.6, lerp(2.2, 3.85, coil));
          tZ[1] = bcz - rightZ * lerp(0.15, 0.72, coil) - fwdZ * 0.18;
          tX[2] = bcx - rightX * lerp(0.25, 1.15, coil) - fwdX * 0.35;
          tY[2] = Math.max(hy + 1.0, lerp(2.8, 4.65, coil));
          tZ[2] = bcz - rightZ * lerp(0.25, 1.15, coil) - fwdZ * 0.35;
          tX[3] = bcx - rightX * lerp(0.2, 1.35, coil) - fwdX * 0.55;
          tY[3] = Math.max(hy + 1.4, lerp(3.4, APEX_Y, coil));
          tZ[3] = bcz - rightZ * lerp(0.2, 1.35, coil) - fwdZ * 0.55;
          rate = 28;
        } else {
          // Final downward whip so belt slams the cobblestones right as REVERSE_STRIKE hits!
          direct = true;
          whipDownActive = true;
          const q = clamp((p - REVERSE_WHIP_START) / (1 - REVERSE_WHIP_START), 0, 1);
          const impactDX = fwdX * 7.8 + rightX * 1.2;
          const impactDZ = fwdZ * 7.8 + rightZ * 1.2;
          const fall = Math.pow(q, 1.35);
          const f1 = 0.3 * Math.pow(q, 1.3);
          const f2 = 0.64 * Math.pow(q, 1.05);
          const f3 = Math.pow(q, 0.92);
          const yStart1 = Math.max(hy + 0.65, 3.55);
          const yStart2 = Math.max(hy + 1.15, 4.3);

          tX[1] = bcx + impactDX * f1;
          tY[1] = Math.max(GROUND_Y, lerp(yStart1, 0.12, Math.pow(q, 1.22)));
          tZ[1] = bcz + impactDZ * f1;
          tX[2] = bcx + impactDX * f2;
          tY[2] = Math.max(GROUND_Y, lerp(yStart2, 0.1, Math.pow(q, 1.42)));
          tZ[2] = bcz + impactDZ * f2;
          tX[3] = bcx + impactDX * f3;
          tY[3] = Math.max(GROUND_Y, lerp(APEX_Y, GROUND_Y, fall));
          tZ[3] = bcz + impactDZ * f3;
          rate = 0;
        }
      } else {
        tX[1] = hx + (rightX * 0.18 - fwdX * 0.10) * k;
        tY[1] = Math.max(0.25, hy + lerp(0.15, 1.1, k));
        tZ[1] = hz + (rightZ * 0.18 - fwdZ * 0.10) * k;
        tX[2] = lerp(hx, bcx, k) + (rightX * 0.08 - fwdX * 0.38) * k;
        tY[2] = Math.max(0.25, hy + lerp(0.35, 2.0, k));
        tZ[2] = lerp(hz, bcz, k) + (rightZ * 0.08 - fwdZ * 0.38) * k;
        tX[3] = lerp(hx, bcx, k) + (rightX * 0.16 - fwdX * 0.92) * k;
        tY[3] = Math.max(0.25, hy + lerp(0.25, 1.7, k));
        tZ[3] = lerp(hz, bcz, k) + (rightZ * 0.16 - fwdZ * 0.92) * k;
        rate = 16;
      }
    } else if (mode === 'RANDOM_HOLD') {
      // Heavy weighted overhead arc that progressively draws higher and farther
      // back with a slow pendulum sway (zero high-frequency buzzing jitter).
      const draw = ease01(p);
      const sway = Math.sin(elapsed * 2.2) * (0.14 + 0.08 * draw);
      const lift = Math.cos(elapsed * 1.9) * 0.06;
      const pullBack = lerp(0.42, 1.15, draw);
      const rightArc = lerp(0.32, 0.58, draw) + sway;

      tX[1] = bcx + rightX * (0.28 + sway * 0.4) - fwdX * lerp(0.12, 0.34, draw);
      tY[1] = Math.max(hy + 0.5, lerp(3.35, 3.92, draw)) + lift * 0.6;
      tZ[1] = bcz + rightZ * (0.28 + sway * 0.4) - fwdZ * lerp(0.12, 0.34, draw);
      tX[2] = bcx + rightX * rightArc * 0.65 - fwdX * (pullBack * 0.62);
      tY[2] = Math.max(hy + 0.95, lerp(3.98, 4.72, draw)) + lift;
      tZ[2] = bcz + rightZ * rightArc * 0.65 - fwdZ * (pullBack * 0.62);
      tX[3] = bcx + rightX * rightArc - fwdX * pullBack;
      tY[3] = Math.max(hy + 1.3, lerp(4.32, 5.1, draw)) + lift * 1.2;
      tZ[3] = bcz + rightZ * rightArc - fwdZ * pullBack;
      rate = 14;
    } else if (mode === 'SNAP_TELL') {
      if (p < SNAP_WHIP_START) {
        // Snaps taut to the peak apex straight above the boss's head.
        tX[1] = bcx + rightX * 0.2 - fwdX * 0.06;
        tY[1] = Math.max(hy + 0.7, 3.65);
        tZ[1] = bcz + rightZ * 0.2 - fwdZ * 0.06;
        tX[2] = bcx + rightX * 0.06 - fwdX * 0.02;
        tY[2] = Math.max(hy + 1.25, 4.35);
        tZ[2] = bcz + rightZ * 0.06 - fwdZ * 0.02;
        tX[3] = bcx;
        tY[3] = Math.max(hy + 1.5, APEX_Y);
        tZ[3] = bcz;
        rate = 34;
      } else {
        // Accelerates straight down from apex onto cobblestones so ground impact
        // lands at the exact start of STRIKE (no visual lag behind damage).
        direct = true;
        whipDownActive = true;
        const q = clamp((p - SNAP_WHIP_START) / (1 - SNAP_WHIP_START), 0, 1);
        const impactDX = fwdX * 7.0 - rightX * 1.2;
        const impactDZ = fwdZ * 7.0 - rightZ * 1.2;
        const fall = Math.pow(q, 1.35);
        const f1 = 0.3 * Math.pow(q, 1.3);
        const f2 = 0.64 * Math.pow(q, 1.05);
        const f3 = Math.pow(q, 0.92);
        const yStart1 = Math.max(hy + 0.65, 3.55);
        const yStart2 = Math.max(hy + 1.15, 4.3);

        tX[1] = bcx + impactDX * f1;
        tY[1] = Math.max(GROUND_Y, lerp(yStart1, 0.12, Math.pow(q, 1.22)));
        tZ[1] = bcz + impactDZ * f1;
        tX[2] = bcx + impactDX * f2;
        tY[2] = Math.max(GROUND_Y, lerp(yStart2, 0.1, Math.pow(q, 1.42)));
        tZ[2] = bcz + impactDZ * f2;
        tX[3] = bcx + impactDX * f3;
        tY[3] = Math.max(GROUND_Y, lerp(APEX_Y, GROUND_Y, fall));
        tZ[3] = bcz + impactDZ * f3;
        rate = 0;
      }
    } else if (mode === 'STRIKE' || mode === 'REVERSE_STRIKE') {
      // Belt is already slammed flat onto the cobblestones on frame 1 of STRIKE
      // (synchronized with damage, sound and VFX), rippling with ground rebound.
      direct = true;
      const isReverse = mode === 'REVERSE_STRIKE';
      const diagSign = isReverse ? 1 : -1;
      const groundReach = isReverse ? 7.8 : 7.0;
      const diagOffset = diagSign * 1.2;
      const impactX = bcx + fwdX * groundReach + rightX * diagOffset;
      const impactZ = bcz + fwdZ * groundReach + rightZ * diagOffset;
      const impactDX = impactX - bcx;
      const impactDZ = impactZ - bcz;

      const rebound = (1 - p) * (1 - p);
      const bounce = Math.abs(Math.sin(p * Math.PI * 3));

      tX[1] = bcx + impactDX * 0.3;
      tY[1] = GROUND_Y + 0.04 + 0.03 * rebound * bounce;
      tZ[1] = bcz + impactDZ * 0.3;
      tX[2] = bcx + impactDX * 0.64;
      tY[2] = GROUND_Y + 0.05 + 0.09 * rebound * bounce;
      tZ[2] = bcz + impactDZ * 0.64;
      tX[3] = impactX;
      tY[3] = GROUND_Y;
      tZ[3] = impactZ;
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
      tX[3] = hx + fwdX * reach + rightX * 0.1 * whip;
      tY[3] = Math.max(0.16, hy - 0.45 + 0.15 * whip);
      tZ[3] = hz + fwdZ * reach + rightZ * 0.1 * whip;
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
      // RECOVERY: slack belt sprawled flat on the cobbles, buckle ~6.2 m out.
      const e = ease01(p);
      const sway = Math.sin(elapsed * 2.1) * 0.05;
      tX[1] = hx + fwdX * lerp(1.0, 0.85, e) + rightX * 0.05;
      tY[1] = Math.max(GROUND_Y + 0.04, hy - 0.38);
      tZ[1] = hz + fwdZ * lerp(1.0, 0.85, e) + rightZ * 0.05;
      tX[2] = bcx + fwdX * 3.35 + rightX * 0.04 + sway * (0.3 + 0.7 * e);
      tY[2] = GROUND_Y + 0.04;
      tZ[2] = bcz + fwdZ * 3.35 + rightZ * 0.04 + sway * (0.3 + 0.7 * e);
      tX[3] = bcx + fwdX * 6.2 + sway;
      tY[3] = GROUND_Y;
      tZ[3] = bcz + fwdZ * 6.2 + sway;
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

    // Slow heavy breathing arc on control points removed high-frequency buzz.
    this.initialized = true;

    // Sample the 3-span Catmull-Rom curve into 28 smooth rings.
    const lastRing = RING_COUNT - 1;
    for (let r = 0; r < RING_COUNT; r++) {
      this.sampleCurveIntoRings(r / lastRing, r);
    }

    // Slapped-on-ground dying vertical whip-rebound wave along the strap.
    if (mode === 'STRIKE' || mode === 'REVERSE_STRIKE') {
      const q2 = p;
      const decay = (1 - q2) * (1 - q2);
      const waveAmp = 0.2 * decay;
      if (waveAmp > 0.001) {
        for (let r = 1; r < RING_COUNT - 1; r++) {
          const u = r / lastRing;
          const envelope = Math.sin(Math.PI * u);
          const bump = 0.5 * (1 + Math.sin(u * Math.PI * 7.0 - q2 * 22.0));
          this.ringY[r] = clamp(
            this.ringY[r] + waveAmp * bump * envelope,
            GROUND_Y,
            GROUND_Y + 0.65,
          );
        }
      }
    } else if (mode === 'RECOVERY') {
      const slackAmp = 0.028 * ease01(p);
      for (let r = 1; r < RING_COUNT - 1; r++) {
        const u = r / lastRing;
        const envelope = Math.sin(Math.PI * u);
        const slack = 0.5 * (1 + Math.sin(u * Math.PI * 5.0 - elapsed * 5.0));
        this.ringY[r] = clamp(
          this.ringY[r] + slackAmp * envelope * slack,
          GROUND_Y,
          GROUND_Y + 0.3,
        );
      }
    }

    // Compute ring tangents and orientation frames.
    for (let r = 0; r < RING_COUNT; r++) {
      const rPrev = r > 0 ? r - 1 : 0;
      const rNext = r < lastRing ? r + 1 : lastRing;
      let dx = this.ringX[rNext] - this.ringX[rPrev];
      let dy = this.ringY[rNext] - this.ringY[rPrev];
      let dz = this.ringZ[rNext] - this.ringZ[rPrev];
      let len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (!Number.isFinite(len) || len < 1e-5) {
        dx = fwdX;
        dy = 0;
        dz = fwdZ;
        len = 1;
      }
      const inv = 1 / len;
      const tx = dx * inv;
      const ty = dy * inv;
      const tz = dz * inv;
      this.ringTx[r] = tx;
      this.ringTy[r] = ty;
      this.ringTz[r] = tz;

      // Up vector = world up projected off the tangent.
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
      this.ringNx[r] = ux;
      this.ringNy[r] = uy;
      this.ringNz[r] = uz;

      // Binormal X = N × T keeps a right-handed frame.
      let bx = uy * tz - uz * ty;
      let by = uz * tx - ux * tz;
      let bz = ux * ty - uy * tx;
      const blen = Math.sqrt(bx * bx + by * by + bz * bz);
      if (!Number.isFinite(blen) || blen < 1e-4) {
        bx = 1;
        by = 0;
        bz = 0;
      } else {
        bx /= blen;
        by /= blen;
        bz /= blen;
      }
      this.ringBx[r] = bx;
      this.ringBy[r] = by;
      this.ringBz[r] = bz;
    }

    // Write the continuous strap vertex positions and smooth normals.
    const pos = this.strapPositions;
    const nrm = this.strapNormals;
    for (let r = 0; r < RING_COUNT; r++) {
      const cx = this.ringX[r];
      const cy = this.ringY[r];
      const cz = this.ringZ[r];
      const bx = this.ringBx[r];
      const by = this.ringBy[r];
      const bz = this.ringBz[r];
      const nx = this.ringNx[r];
      const ny = this.ringNy[r];
      const nz = this.ringNz[r];
      const ws = this.ringWidthScale[r];
      const ts = this.ringThickScale[r];
      for (let k = 0; k < PROFILE_COUNT; k++) {
        const lx = PROFILE_X_FRAC[k] * BELT_HALF_WIDTH * ws;
        const ly = PROFILE_Y_FRAC[k] * BELT_HALF_THICKNESS * ts;
        const vi = (r * PROFILE_COUNT + k) * 3;
        pos[vi] = cx + bx * lx + nx * ly;
        pos[vi + 1] = cy + by * lx + ny * ly;
        pos[vi + 2] = cz + bz * lx + nz * ly;
        const pnx = PROFILE_NX[k];
        const pny = PROFILE_NY[k];
        nrm[vi] = bx * pnx + nx * pny;
        nrm[vi + 1] = by * pnx + ny * pny;
        nrm[vi + 2] = bz * pnx + nz * pny;
      }
    }
    this.strapPosAttr.needsUpdate = true;
    this.strapNormalAttr.needsUpdate = true;

    // Track the 10 stud plates + brass rivet dots along the strap frames.
    const plateScale = 1;
    for (let i = 0; i < STUD_COUNT; i++) {
      const f = this.studU[i] * lastRing;
      let r0 = Math.floor(f);
      if (!Number.isFinite(r0) || r0 < 0) r0 = 0;
      else if (r0 > lastRing) r0 = lastRing;
      const r1 = r0 < lastRing ? r0 + 1 : lastRing;
      const frac = clamp(f - r0, 0, 1);

      const cx = lerp(this.ringX[r0], this.ringX[r1], frac);
      const cy = lerp(this.ringY[r0], this.ringY[r1], frac);
      const cz = lerp(this.ringZ[r0], this.ringZ[r1], frac);

      let tx = lerp(this.ringTx[r0], this.ringTx[r1], frac);
      let ty = lerp(this.ringTy[r0], this.ringTy[r1], frac);
      let tz = lerp(this.ringTz[r0], this.ringTz[r1], frac);
      let tlen = Math.sqrt(tx * tx + ty * ty + tz * tz);
      if (!Number.isFinite(tlen) || tlen < 1e-5) {
        tx = fwdX;
        ty = 0;
        tz = fwdZ;
        tlen = 1;
      }
      tx /= tlen;
      ty /= tlen;
      tz /= tlen;

      let nx = lerp(this.ringNx[r0], this.ringNx[r1], frac);
      let ny = lerp(this.ringNy[r0], this.ringNy[r1], frac);
      let nz = lerp(this.ringNz[r0], this.ringNz[r1], frac);
      let nd = nx * tx + ny * ty + nz * tz;
      nx -= tx * nd;
      ny -= ty * nd;
      nz -= tz * nd;
      let nlen = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (!Number.isFinite(nlen) || nlen < 1e-4) {
        const d = fwdX * tx + fwdZ * tz;
        nx = fwdX - tx * d;
        ny = -ty * d;
        nz = fwdZ - tz * d;
        nlen = Math.sqrt(nx * nx + ny * ny + nz * nz);
      }
      if (!Number.isFinite(nlen) || nlen < 1e-4) {
        nx = 0;
        ny = 1;
        nz = 0;
        nlen = 1;
      }
      nx /= nlen;
      ny /= nlen;
      nz /= nlen;

      let bx = ny * tz - nz * ty;
      let by = nz * tx - nx * tz;
      let bz = nx * ty - ny * tx;
      const blen = Math.sqrt(bx * bx + by * by + bz * bz);
      if (!Number.isFinite(blen) || blen < 1e-4) {
        bx = 1;
        by = 0;
        bz = 0;
      } else {
        bx /= blen;
        by /= blen;
        bz /= blen;
      }

      const thickMid = lerp(this.ringThickScale[r0], this.ringThickScale[r1], frac);
      const offsetY = BELT_HALF_THICKNESS * thickMid + 0.008;
      const px = cx + nx * offsetY;
      const py = cy + ny * offsetY;
      const pz = cz + nz * offsetY;

      this.basisX.set(bx, by, bz);
      this.basisY.set(nx, ny, nz);
      this.basisZ.set(tx, ty, tz);
      this.basisMatrix.makeBasis(this.basisX, this.basisY, this.basisZ);
      this.studQuat.setFromRotationMatrix(this.basisMatrix);
      if (
        !Number.isFinite(this.studQuat.x) ||
        !Number.isFinite(this.studQuat.y) ||
        !Number.isFinite(this.studQuat.z) ||
        !Number.isFinite(this.studQuat.w)
      ) {
        this.studQuat.identity();
      }

      this.scratchPos.set(px, py, pz);
      this.scratchScale.set(plateScale, plateScale, plateScale);
      this.scratchMatrix.compose(this.scratchPos, this.studQuat, this.scratchScale);
      this.studPlates.setMatrixAt(i, this.scratchMatrix);

      for (let side = 0; side < RIVETS_PER_PLATE; side++) {
        const sign = side === 0 ? -1 : 1;
        const rx = px + bx * sign * 0.054 + nx * 0.01;
        const ry = py + by * sign * 0.054 + ny * 0.01;
        const rz = pz + bz * sign * 0.054 + nz * 0.01;
        this.scratchPos.set(rx, ry, rz);
        this.scratchScale.set(1, 0.65, 1);
        this.scratchMatrix.compose(this.scratchPos, this.studQuat, this.scratchScale);
        this.studRivets.setMatrixAt(i * RIVETS_PER_PLATE + side, this.scratchMatrix);
      }
    }
    this.studPlates.instanceMatrix.needsUpdate = true;
    this.studRivets.instanceMatrix.needsUpdate = true;

    // Heavy forged rectangular buckle rides the belt tip.
    const tip = lastRing;
    const tipX = this.ringX[tip];
    const tipY = this.ringY[tip];
    const tipZ = this.ringZ[tip];
    this.buckleGroup.position.set(tipX, tipY, tipZ);
    this.basisX.set(this.ringBx[tip], this.ringBy[tip], this.ringBz[tip]);
    this.basisY.set(this.ringNx[tip], this.ringNy[tip], this.ringNz[tip]);
    this.basisZ.set(this.ringTx[tip], this.ringTy[tip], this.ringTz[tip]);
    this.basisMatrix.makeBasis(this.basisX, this.basisY, this.basisZ);
    this.buckleQuat.setFromRotationMatrix(this.basisMatrix);
    if (
      !Number.isFinite(this.buckleQuat.x) ||
      !Number.isFinite(this.buckleQuat.y) ||
      !Number.isFinite(this.buckleQuat.z) ||
      !Number.isFinite(this.buckleQuat.w)
    ) {
      this.buckleQuat.identity();
    }
    this.buckleGroup.quaternion.copy(this.buckleQuat);

    let buckleScale = 1;
    if (mode === 'SNAP_TELL') buckleScale = 1 + 0.16 * Math.sin(p * Math.PI);
    else if (mode === 'RANDOM_HOLD') buckleScale = 1 + 0.05 * p;
    this.buckleGroup.scale.setScalar(buckleScale);

    // Articulated prong pulls back smoothly with stored tension and kicks on impact.
    let prongTarget = 0;
    if (mode === 'RANDOM_HOLD') {
      prongTarget = -0.04 - 0.08 * p;
    } else if (mode === 'SNAP_TELL') {
      prongTarget = -0.14 * Math.sin(p * Math.PI);
    } else if (mode === 'STRIKE' || mode === 'REVERSE_STRIKE') {
      prongTarget = 0.08 * (1 - p);
    }
    const prongK = step > 0 ? 1 - Math.exp(-18 * step) : 0;
    this.prongAngle += (prongTarget - this.prongAngle) * prongK;
    this.prongGroup.rotation.x = this.prongAngle;

    this.updateBuckleGlow(step, mode, p, elapsed, flash);

    // Crimson-fire ribbon trail while the belt is whipping down or actively striking.
    const trailActive =
      whipDownActive ||
      mode === 'STRIKE' ||
      mode === 'REVERSE_STRIKE' ||
      mode === 'LUNGE' ||
      mode === 'SWIPE';
    this.trail.setActive(trailActive);
    if (trailActive && step > 0) {
      this.trailBase.set(this.ringX[0], this.ringY[0], this.ringZ[0]);
      this.trailTip.set(tipX, tipY, tipZ);
      this.trail.pushSample(this.trailBase, this.trailTip);
    }
    this.trail.update(step);
    this.lastMode = mode;
  }

  private updateBuckleGlow(
    step: number,
    mode: BeltPoseMode,
    progress: number,
    elapsed: number,
    punishRedFlash: number,
  ): void {
    let targetHex = BUCKLE_BRONZE;
    let targetIntensity = 0.42 + 0.05 * Math.sin(elapsed * 2.1);
    let direct = false;

    if (mode === 'WINDUP') {
      targetHex = BUCKLE_AMBER;
      targetIntensity = lerp(0.6, 1.15, progress);
    } else if (mode === 'RANDOM_HOLD') {
      targetHex = BUCKLE_ORANGE;
      targetIntensity = lerp(0.75, 2.35, progress);
      direct = true;
    } else if (mode === 'SNAP_TELL') {
      targetHex = BUCKLE_SNAP;
      targetIntensity = 4.0;
      direct = true;
    } else if (mode === 'STRIKE' || mode === 'REVERSE_STRIKE') {
      targetHex = BUCKLE_STRIKE;
      targetIntensity = lerp(2.6, 1.1, progress);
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
      targetIntensity = 3.2;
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

  private sampleCurveIntoRings(u: number, ringIndex: number): void {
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

    this.ringX[ringIndex] = Number.isFinite(x) ? x : fallbackX;
    this.ringY[ringIndex] = Math.max(
      MIN_Y,
      Number.isFinite(y) ? y : fallbackY,
    );
    this.ringZ[ringIndex] = Number.isFinite(z) ? z : fallbackZ;
  }

  getBuckleWorldPos(out: THREE.Vector3): THREE.Vector3 {
    const tip = RING_COUNT - 1;
    const x = this.ringX[tip];
    const y = this.ringY[tip];
    const z = this.ringZ[tip];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      out.set(0, 0, 0);
    } else {
      out.set(x, y, z);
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
    this.strapGeometry.dispose();
    this.studPlates.dispose();
    this.studRivets.dispose();
    for (let i = 0; i < this.ownedMaterials.length; i++) {
      const material = this.ownedMaterials[i];
      if (material) material.dispose();
    }
    this.ownedMaterials.length = 0;
  }
}
