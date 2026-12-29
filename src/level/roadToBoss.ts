import * as THREE from 'three';
import { LEVEL_CONSTANTS, clampDelta } from '../core/constants';
import type {
  AABBCollider,
  EnemyArchetype,
  InteractableKind,
  InteractPrompt,
  Vec3,
  WorldColliders,
} from '../core/types';
import type { MaterialLibrary } from '../graphics/materials';
import type { FlameSource } from '../graphics/renderer';
import { FogGateVisual } from '../graphics/fogGateShader';
import { createRoadWorldColliders } from './colliders';

/**
 * «Дорога до босса» (~90 m dark-fantasy level): start plaza with bonfire and
 * weapon rack, warmup lane, courtyard with pillars, bridge, gothic fog gate
 * portal, vestibule, and the 18 m circular boss arena.
 *
 * The level creates ZERO THREE.Light instances: the bonfire and two braziers
 * export FlameSource descriptors so SceneRenderer feeds the single pooled warm
 * PointLight and the active dynamic light budget stays strictly <= 4.
 */

export interface MobSpawnPoint {
  readonly id: string;
  readonly archetype: EnemyArchetype;
  readonly position: Vec3;
  readonly yaw: number;
}

export interface DestructiblePropHit {
  readonly position: Vec3;
  readonly kind: 'crate' | 'candelabra';
}

interface FlameTongue {
  readonly mesh: THREE.Mesh;
  readonly baseY: number;
  readonly baseScaleX: number;
  readonly baseScaleY: number;
  readonly phase: number;
  readonly speed: number;
}

interface DestructibleProp {
  readonly kind: 'crate' | 'candelabra';
  readonly position: Vec3;
  readonly radius: number;
  readonly group: THREE.Group;
  broken: boolean;
}

interface TransformSpec {
  x: number;
  y: number;
  z: number;
  sx: number;
  sy: number;
  sz: number;
  rx?: number;
  ry?: number;
  rz?: number;
}

const TAU = Math.PI * 2;
const ASH_COUNT = 160;
const ASH_BOX = 24;
const ASH_HALF = ASH_BOX * 0.5;
const ASH_HEIGHT = 7;
const BONFIRE_PROMPT_RADIUS = 2.6;
const RACK_PROMPT_RADIUS = 2.6;
const FOG_GATE_PROMPT_DEPTH = 3.2;
const FOG_GATE_PROMPT_HALF_WIDTH = 4.5;
const ARENA_CENTER_Z = LEVEL_CONSTANTS.ARENA_CENTER.z;
const ARENA_RADIUS = LEVEL_CONSTANTS.ARENA_RADIUS;
const FOG_GATE_Z = LEVEL_CONSTANTS.FOG_GATE_Z;

const PROMPT_BONFIRE = '[E] Отдохнуть у костра';
const PROMPT_WEAPON_RACK = '[E] Сменить оружие';
const PROMPT_FOG_GATE = '[E] Войти в туман';

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

export class RoadToBossLevel {
  readonly group = new THREE.Group();
  readonly colliders: WorldColliders;
  readonly mobSpawns: readonly MobSpawnPoint[];
  readonly bossSpawn: Vec3;
  readonly fogEntryDestination: Vec3;

  private readonly materials: MaterialLibrary;
  private readonly fogGate: FogGateVisual;
  private readonly flameSources: readonly FlameSource[];
  private readonly flameTongues: FlameTongue[] = [];
  private readonly props: DestructibleProp[] = [];

  private readonly ownedGeometries = new Set<THREE.BufferGeometry>();
  private readonly ownedMaterials: THREE.Material[] = [];

  private readonly ashPositions: Float32Array;
  private readonly ashDriftX: Float32Array;
  private readonly ashDriftZ: Float32Array;
  private readonly ashFall: Float32Array;
  private readonly ashPhase: Float32Array;
  private readonly ashAttribute: THREE.BufferAttribute;

  private readonly scratchDummy = new THREE.Object3D();
  private readonly promptOut: { kind: InteractableKind; labelRu: string } = {
    kind: 'bonfire',
    labelRu: PROMPT_BONFIRE,
  };

  private sealed = false;
  private lastElapsedSec = 0;

  constructor(materials: MaterialLibrary) {
    this.materials = materials;
    this.group.name = 'RoadToBossLevel';
    this.colliders = createRoadWorldColliders();

    this.mobSpawns = [
      {
        id: 'guard-1',
        archetype: 'guard',
        position: { x: 0, y: 0, z: -21 },
        yaw: 0,
      },
      {
        id: 'fast-2',
        archetype: 'fast',
        position: { x: -3.5, y: 0, z: -42 },
        yaw: 0.28,
      },
      {
        id: 'shield-3',
        archetype: 'shield',
        position: { x: 3.2, y: 0, z: -46 },
        yaw: -0.2,
      },
      {
        id: 'elite-4',
        archetype: 'elite',
        position: { x: 0, y: 0, z: -73 },
        yaw: 0,
      },
    ];
    this.bossSpawn = { x: 0, y: 0, z: -114 };
    this.fogEntryDestination = { x: 0, y: 0, z: -93 };

    this.flameSources = [
      {
        position: {
          x: LEVEL_CONSTANTS.BONFIRE_POS.x,
          y: 1.15,
          z: LEVEL_CONSTANTS.BONFIRE_POS.z,
        },
        baseIntensity: 2.7,
        phaseOffset: 0,
      },
      {
        position: { x: -7.5, y: 1.72, z: -44 },
        baseIntensity: 2.15,
        phaseOffset: 1.7,
      },
      {
        position: { x: 3.6, y: 1.72, z: -72 },
        baseIntensity: 2.15,
        phaseOffset: 3.1,
      },
    ];

    // Shared unit primitives (tracked once for disposal).
    const unitBox = this.trackGeometry(new THREE.BoxGeometry(1, 1, 1));
    const unitCylinder = this.trackGeometry(new THREE.CylinderGeometry(1, 1, 1, 10));
    const unitSphere = this.trackGeometry(new THREE.SphereGeometry(1, 12, 8));
    const flameCone = this.trackGeometry(new THREE.ConeGeometry(1, 1, 7));
    flameCone.translate(0, 0.5, 0);

    const flameMaterial = this.trackMaterial(
      new THREE.MeshBasicMaterial({
        color: 0xffa53a,
        transparent: true,
        opacity: 0.82,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: false,
      }),
    );
    const flameCoreMaterial = this.trackMaterial(
      new THREE.MeshBasicMaterial({
        color: 0xffe2a8,
        transparent: true,
        opacity: 0.9,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: false,
      }),
    );
    const ashPileMaterial = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: 0x23252b,
        metalness: 0,
        roughness: 1,
      }),
    );
    const abyssMaterial = this.trackMaterial(
      new THREE.MeshBasicMaterial({
        color: 0x05070b,
        toneMapped: false,
      }),
    );

    this.buildFloorAndWalls(unitBox, abyssMaterial);
    this.buildArena();
    this.fogGate = this.buildFogGate();

    const archGeometry = this.createGothicArchGeometry();
    const columnGeometry = this.createColumnGeometry();
    const gravestoneGeometry = this.createGravestoneGeometry();
    const merlonGeometry = this.createMerlonGeometry();
    this.buildInstancedDecor(
      archGeometry,
      columnGeometry,
      gravestoneGeometry,
      merlonGeometry,
    );

    this.buildBonfire(
      unitCylinder,
      unitSphere,
      flameCone,
      flameMaterial,
      flameCoreMaterial,
      ashPileMaterial,
    );
    this.buildWeaponRack(unitBox, unitCylinder, unitSphere);
    this.buildBraziers(unitCylinder, flameCone, flameMaterial, flameCoreMaterial);
    this.buildDestructibleProps(unitBox, unitCylinder, flameCone, flameMaterial);

    const ash = this.buildAsh();
    this.ashPositions = ash.positions;
    this.ashDriftX = ash.driftX;
    this.ashDriftZ = ash.driftZ;
    this.ashFall = ash.fall;
    this.ashPhase = ash.phase;
    this.ashAttribute = ash.attribute;

    this.fogGate.update(0, false);
    this.colliders.fogGateClosed = false;
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  getFlameSources(): readonly FlameSource[] {
    return this.flameSources;
  }

  setFogGateSealed(sealed: boolean): void {
    const next = sealed === true;
    if (this.sealed === next) return;
    this.sealed = next;
    this.colliders.fogGateClosed = next;
    this.fogGate.update(this.lastElapsedSec, next);
  }

  isFogGateSealed(): boolean {
    return this.sealed;
  }

  getInteractPrompt(playerPos: Vec3): InteractPrompt | null {
    if (
      !playerPos ||
      !Number.isFinite(playerPos.x) ||
      !Number.isFinite(playerPos.z)
    ) {
      return null;
    }
    const px = playerPos.x;
    const pz = playerPos.z;
    let bestDistSq = Number.POSITIVE_INFINITY;
    let bestKind: InteractableKind | null = null;
    let bestLabel = '';

    const bonfireDx = px - LEVEL_CONSTANTS.BONFIRE_POS.x;
    const bonfireDz = pz - LEVEL_CONSTANTS.BONFIRE_POS.z;
    const bonfireDistSq = bonfireDx * bonfireDx + bonfireDz * bonfireDz;
    if (bonfireDistSq <= BONFIRE_PROMPT_RADIUS * BONFIRE_PROMPT_RADIUS) {
      bestDistSq = bonfireDistSq;
      bestKind = 'bonfire';
      bestLabel = PROMPT_BONFIRE;
    }

    const rackDx = px - LEVEL_CONSTANTS.WEAPON_RACK_POS.x;
    const rackDz = pz - LEVEL_CONSTANTS.WEAPON_RACK_POS.z;
    const rackDistSq = rackDx * rackDx + rackDz * rackDz;
    if (
      rackDistSq <= RACK_PROMPT_RADIUS * RACK_PROMPT_RADIUS &&
      rackDistSq < bestDistSq
    ) {
      bestDistSq = rackDistSq;
      bestKind = 'weapon_rack';
      bestLabel = PROMPT_WEAPON_RACK;
    }

    if (
      !this.sealed &&
      pz > FOG_GATE_Z - 0.5 &&
      pz <= FOG_GATE_Z + FOG_GATE_PROMPT_DEPTH &&
      Math.abs(px) <= FOG_GATE_PROMPT_HALF_WIDTH
    ) {
      const fogDz = pz - FOG_GATE_Z;
      const fogDistSq = px * px + fogDz * fogDz;
      if (fogDistSq < bestDistSq) {
        bestKind = 'fog_gate';
        bestLabel = PROMPT_FOG_GATE;
      }
    }

    if (bestKind === null) return null;
    this.promptOut.kind = bestKind;
    this.promptOut.labelRu = bestLabel;
    return this.promptOut;
  }

  tryBreakProps(origin: Vec3, reach: number): DestructiblePropHit[] {
    const hits: DestructiblePropHit[] = [];
    if (
      !origin ||
      !Number.isFinite(origin.x) ||
      !Number.isFinite(origin.z) ||
      !Number.isFinite(reach)
    ) {
      return hits;
    }
    const safeReach = Math.max(0, reach);
    for (let i = 0; i < this.props.length; i++) {
      const prop = this.props[i];
      if (!prop || prop.broken) continue;
      const dx = prop.position.x - origin.x;
      const dz = prop.position.z - origin.z;
      const dist = Math.hypot(dx, dz);
      if (dist <= safeReach + prop.radius + 1e-6) {
        prop.broken = true;
        prop.group.visible = false;
        hits.push({
          position: {
            x: prop.position.x,
            y: prop.position.y,
            z: prop.position.z,
          },
          kind: prop.kind,
        });
      }
    }
    return hits;
  }

  resetProps(): void {
    for (let i = 0; i < this.props.length; i++) {
      const prop = this.props[i];
      if (!prop) continue;
      prop.broken = false;
      prop.group.visible = true;
    }
  }

  update(dt: number, playerPos: Vec3, elapsedSec: number): void {
    const step = clampDelta(dt);
    const time = Number.isFinite(elapsedSec) ? Math.max(0, elapsedSec) : 0;
    this.lastElapsedSec = time;

    this.fogGate.update(time, this.sealed);

    for (let i = 0; i < this.flameTongues.length; i++) {
      const tongue = this.flameTongues[i];
      if (!tongue) continue;
      const wobble = Math.sin(time * tongue.speed + tongue.phase);
      const wobble2 = Math.sin(time * tongue.speed * 1.9 + tongue.phase * 1.7);
      const width = tongue.baseScaleX * (0.88 + 0.1 * wobble2);
      tongue.mesh.scale.set(
        width,
        tongue.baseScaleY * (0.84 + 0.18 * wobble + 0.06 * wobble2),
        width,
      );
      tongue.mesh.position.y = tongue.baseY + 0.035 * wobble;
      tongue.mesh.rotation.y = time * 0.7 + tongue.phase;
      tongue.mesh.rotation.z = 0.08 * wobble2;
    }

    if (step > 0) {
      this.updateAsh(step, playerPos, time);
    }
  }

  dispose(): void {
    if (this.group.parent) {
      this.group.parent.remove(this.group);
    }
    this.fogGate.dispose();
    this.ownedGeometries.forEach((geometry) => {
      geometry.dispose();
    });
    this.ownedGeometries.clear();
    for (let i = 0; i < this.ownedMaterials.length; i++) {
      const material = this.ownedMaterials[i];
      if (material) material.dispose();
    }
    this.ownedMaterials.length = 0;
    this.flameTongues.length = 0;
    this.props.length = 0;
  }

  // ---------------------------------------------------------------------------
  // Construction helpers
  // ---------------------------------------------------------------------------

  private trackGeometry<T extends THREE.BufferGeometry>(geometry: T): T {
    this.ownedGeometries.add(geometry);
    return geometry;
  }

  private trackMaterial<T extends THREE.Material>(material: T): T {
    this.ownedMaterials.push(material);
    return material;
  }

  private addMesh(
    parent: THREE.Object3D,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    x: number,
    y: number,
    z: number,
    sx = 1,
    sy = 1,
    sz = 1,
    castShadow = true,
    receiveShadow = true,
  ): THREE.Mesh {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    mesh.scale.set(sx, sy, sz);
    mesh.castShadow = castShadow;
    mesh.receiveShadow = receiveShadow;
    parent.add(mesh);
    return mesh;
  }

  private buildFloorAndWalls(
    unitBox: THREE.BufferGeometry,
    abyssMaterial: THREE.Material,
  ): void {
    const floorMaterial = this.materials.ancientStone;
    const trimMaterial = this.materials.stoneTrim;

    const floorSpecs: readonly { w: number; d: number; x: number; z: number }[] = [
      { w: 14, d: 18, x: 0, z: -1 }, // Start plaza
      { w: 10, d: 20, x: 0, z: -20 }, // Zone 1
      { w: 18, d: 28, x: 0, z: -44 }, // Courtyard
      { w: 8.5, d: 30, x: 0, z: -73 }, // Bridge
      { w: 6.2, d: 2.5, x: 0, z: -89.25 }, // Vestibule
    ];
    for (let i = 0; i < floorSpecs.length; i++) {
      const spec = floorSpecs[i];
      if (!spec) continue;
      this.addMesh(
        this.group,
        unitBox,
        floorMaterial,
        spec.x,
        -0.25,
        spec.z,
        spec.w,
        0.5,
        spec.d,
        false,
        true,
      );
    }

    // Dark abyss far below the bridge so the void reads through the parapets.
    const abyssGeometry = this.trackGeometry(new THREE.PlaneGeometry(150, 150));
    const abyss = new THREE.Mesh(abyssGeometry, abyssMaterial);
    abyss.rotation.x = -Math.PI / 2;
    abyss.position.set(0, -7, -72);
    abyss.castShadow = false;
    abyss.receiveShadow = false;
    this.group.add(abyss);

    // Wall blocks exactly follow the collision AABBs (inner faces match colliders).
    const wallMaterial = this.materials.ancientStone;
    const aabbs = this.colliders.aabbs;
    for (let i = 0; i < aabbs.length; i++) {
      const box = aabbs[i];
      if (!box) continue;
      const width = box.maxX - box.minX;
      const depth = box.maxZ - box.minZ;
      if (width <= 0 || depth <= 0) continue;
      const height = this.wallHeightFor(box);
      const cx = (box.minX + box.maxX) * 0.5;
      const cz = (box.minZ + box.maxZ) * 0.5;
      this.addMesh(
        this.group,
        unitBox,
        wallMaterial,
        cx,
        height * 0.5,
        cz,
        width,
        height,
        depth,
        true,
        true,
      );
      // Stacked cornice cap for authored silhouette.
      this.addMesh(
        this.group,
        unitBox,
        trimMaterial,
        cx,
        height + 0.05,
        cz,
        width + 0.08,
        0.1,
        depth + 0.08,
        true,
        true,
      );
    }
  }

  private wallHeightFor(box: AABBCollider): number {
    if (box.maxZ >= 7.99) return 4.2; // Start plaza back wall
    const isBridgeParapet =
      Math.abs(box.minZ + 88) < 0.01 && Math.abs(box.maxZ + 58) < 0.01;
    if (isBridgeParapet) return 1.15;
    if (box.maxZ <= -57.99 && box.minZ <= -58.99) return 2.4; // Bridge narrowing shoulders
    return 3.0;
  }

  private buildArena(): void {
    const floorGeometry = this.trackGeometry(
      new THREE.CircleGeometry(ARENA_RADIUS + 0.12, 64),
    );
    const floor = new THREE.Mesh(floorGeometry, this.materials.ancientStone);
    floor.rotation.x = -Math.PI / 2;
    floor.position.set(0, 0.004, ARENA_CENTER_Z);
    floor.castShadow = false;
    floor.receiveShadow = true;
    this.group.add(floor);

    // Concentric flagstone inlays + central medallion ring.
    const inlays: readonly { inner: number; outer: number; material: THREE.Material; y: number }[] = [
      { inner: 6.35, outer: 6.55, material: this.materials.stoneTrim, y: 0.012 },
      { inner: 11.85, outer: 12.08, material: this.materials.stoneTrim, y: 0.012 },
      { inner: 15.8, outer: 16.05, material: this.materials.stoneTrim, y: 0.012 },
      { inner: 17.62, outer: 18.12, material: this.materials.stoneTrim, y: 0.013 },
      { inner: 1.85, outer: 2.42, material: this.materials.darkSteel, y: 0.014 },
    ];
    for (let i = 0; i < inlays.length; i++) {
      const spec = inlays[i];
      if (!spec) continue;
      const ringGeometry = this.trackGeometry(
        new THREE.RingGeometry(spec.inner, spec.outer, 64),
      );
      const ring = new THREE.Mesh(ringGeometry, spec.material);
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(0, spec.y, ARENA_CENTER_Z);
      ring.castShadow = false;
      ring.receiveShadow = true;
      this.group.add(ring);
    }

    // Curved perimeter wall with a north doorway gap matching the vestibule.
    const wallMaterial = this.trackMaterial(this.materials.ancientStone.clone());
    wallMaterial.side = THREE.DoubleSide;
    wallMaterial.name = 'ArenaWallDoubleSided';

    const gapHalfAngle = 0.24;
    const thetaLength = TAU - gapHalfAngle * 2;
    const wallGeometry = this.trackGeometry(
      new THREE.CylinderGeometry(
        ARENA_RADIUS + 0.16,
        ARENA_RADIUS + 0.16,
        2.6,
        64,
        1,
        true,
        gapHalfAngle,
        thetaLength,
      ),
    );
    const wall = new THREE.Mesh(wallGeometry, wallMaterial);
    wall.position.set(0, 1.3, ARENA_CENTER_Z);
    wall.castShadow = true;
    wall.receiveShadow = true;
    this.group.add(wall);

    const rimGeometry = this.trackGeometry(
      new THREE.CylinderGeometry(
        ARENA_RADIUS + 0.26,
        ARENA_RADIUS + 0.26,
        0.22,
        64,
        1,
        true,
        gapHalfAngle,
        thetaLength,
      ),
    );
    const rim = new THREE.Mesh(rimGeometry, wallMaterial);
    rim.position.set(0, 2.54, ARENA_CENTER_Z);
    rim.castShadow = true;
    rim.receiveShadow = true;
    this.group.add(rim);
  }

  private buildFogGate(): FogGateVisual {
    const fogGate = new FogGateVisual();
    fogGate.mesh.position.set(0, 2.6, FOG_GATE_Z);
    this.group.add(fogGate.mesh);
    return fogGate;
  }

  private createGothicArchGeometry(): THREE.ExtrudeGeometry {
    const outer = new THREE.Shape();
    outer.moveTo(-4.9, 0);
    outer.lineTo(4.9, 0);
    outer.lineTo(4.9, 3.4);
    outer.quadraticCurveTo(4.6, 5.0, 0, 5.8);
    outer.quadraticCurveTo(-4.6, 5.0, -4.9, 3.4);
    outer.closePath();

    const hole = new THREE.Path();
    hole.moveTo(-4.2, 0.05);
    hole.lineTo(-4.2, 3.2);
    hole.quadraticCurveTo(-3.9, 4.5, 0, 5.1);
    hole.quadraticCurveTo(3.9, 4.5, 4.2, 3.2);
    hole.lineTo(4.2, 0.05);
    hole.closePath();
    outer.holes.push(hole);

    const geometry = new THREE.ExtrudeGeometry(outer, {
      depth: 0.55,
      bevelEnabled: false,
      curveSegments: 10,
    });
    geometry.translate(0, 0, -0.275);
    geometry.computeVertexNormals();
    return this.trackGeometry(geometry);
  }

  private createColumnGeometry(): THREE.LatheGeometry {
    const profile: THREE.Vector2[] = [
      new THREE.Vector2(0, 0),
      new THREE.Vector2(0.62, 0),
      new THREE.Vector2(0.62, 0.22),
      new THREE.Vector2(0.52, 0.32),
      new THREE.Vector2(0.47, 0.55),
      new THREE.Vector2(0.41, 1.25),
      new THREE.Vector2(0.39, 3.35),
      new THREE.Vector2(0.45, 3.52),
      new THREE.Vector2(0.57, 3.7),
      new THREE.Vector2(0.63, 3.92),
      new THREE.Vector2(0.54, 4.08),
      new THREE.Vector2(0.56, 4.24),
      new THREE.Vector2(0, 4.3),
    ];
    return this.trackGeometry(new THREE.LatheGeometry(profile, 12));
  }

  private createGravestoneGeometry(): THREE.ExtrudeGeometry {
    const shape = new THREE.Shape();
    shape.moveTo(-0.32, 0);
    shape.lineTo(0.32, 0);
    shape.lineTo(0.32, 0.72);
    shape.quadraticCurveTo(0.3, 1.0, 0, 1.12);
    shape.quadraticCurveTo(-0.3, 1.0, -0.32, 0.72);
    shape.closePath();

    const geometry = new THREE.ExtrudeGeometry(shape, {
      depth: 0.16,
      bevelEnabled: false,
      curveSegments: 6,
    });
    geometry.translate(0, 0, -0.08);
    geometry.computeVertexNormals();
    return this.trackGeometry(geometry);
  }

  private createMerlonGeometry(): THREE.CylinderGeometry {
    const geometry = new THREE.CylinderGeometry(0.22, 0.3, 0.72, 4, 1);
    geometry.rotateY(Math.PI / 4);
    geometry.translate(0, 0.36, 0);
    return this.trackGeometry(geometry);
  }

  private setInstances(
    mesh: THREE.InstancedMesh,
    transforms: readonly TransformSpec[],
  ): void {
    const dummy = this.scratchDummy;
    for (let i = 0; i < transforms.length; i++) {
      const t = transforms[i];
      if (!t) continue;
      dummy.position.set(t.x, t.y, t.z);
      dummy.rotation.set(t.rx ?? 0, t.ry ?? 0, t.rz ?? 0);
      dummy.scale.set(t.sx, t.sy, t.sz);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.group.add(mesh);
  }

  private buildInstancedDecor(
    archGeometry: THREE.BufferGeometry,
    columnGeometry: THREE.BufferGeometry,
    gravestoneGeometry: THREE.BufferGeometry,
    merlonGeometry: THREE.BufferGeometry,
  ): void {
    const stoneMaterial = this.materials.ancientStone;
    const trimMaterial = this.materials.stoneTrim;
    const rand = mulberry32(0x90a7);

    // --- Repeated gothic archways across the courtyard and bridge ---
    const archTransforms: TransformSpec[] = [
      { x: 0, y: 0, z: -31.6, sx: 1.85, sy: 1.2, sz: 1.5 },
      { x: 0, y: 0, z: -56.4, sx: 1.85, sy: 1.2, sz: 1.5 },
      { x: 0, y: 0, z: -64.5, sx: 0.96, sy: 0.95, sz: 1.2 },
      { x: 0, y: 0, z: -73.5, sx: 0.96, sy: 0.95, sz: 1.2 },
      { x: 0, y: 0, z: -82.5, sx: 0.96, sy: 0.95, sz: 1.2 },
    ];
    const archMesh = new THREE.InstancedMesh(
      archGeometry,
      trimMaterial,
      archTransforms.length,
    );
    archMesh.name = 'GothicArchways';
    this.setInstances(archMesh, archTransforms);

    // Dedicated gothic stone portal framing the fog gate plane.
    const portal = this.addMesh(
      this.group,
      archGeometry,
      trimMaterial,
      0,
      0,
      FOG_GATE_Z,
      0.79,
      1.05,
      1.3,
      true,
      true,
    );
    portal.name = 'FogGatePortal';

    // --- Repeated columns: courtyard pillars, bridge pilasters, arena rim ---
    const columnTransforms: TransformSpec[] = [];
    for (let i = 0; i < this.colliders.cylinders.length; i++) {
      const cylinder = this.colliders.cylinders[i];
      if (!cylinder) continue;
      const scaleXZ = Math.max(0.4, cylinder.radius / 0.62);
      columnTransforms.push({
        x: cylinder.x,
        y: 0,
        z: cylinder.z,
        sx: scaleXZ,
        sy: 1.07,
        sz: scaleXZ,
      });
    }

    const bridgePilasterZ = [-60.6, -68.9, -77.7, -85.8];
    for (let i = 0; i < bridgePilasterZ.length; i++) {
      const z = bridgePilasterZ[i];
      if (z === undefined) continue;
      for (let side = -1; side <= 1; side += 2) {
        columnTransforms.push({
          x: side * 4.78,
          y: 0,
          z,
          sx: 0.68,
          sy: 0.98,
          sz: 0.68,
        });
      }
    }

    const arenaColumnAngles: number[] = [];
    const arenaColumnCount = 14;
    const arenaGapAngle = 0.28;
    for (let i = 0; i < arenaColumnCount; i++) {
      const angle =
        arenaGapAngle +
        (i / (arenaColumnCount - 1)) * (TAU - arenaGapAngle * 2);
      arenaColumnAngles.push(angle);
      const broken = i % 5 === 2;
      const sy = broken ? 0.74 + rand() * 0.08 : 1.02 + rand() * 0.16;
      const radius = 18.45;
      columnTransforms.push({
        x: Math.sin(angle) * radius,
        y: 0,
        z: ARENA_CENTER_Z + Math.cos(angle) * radius,
        sx: 0.72,
        sy,
        sz: 0.72,
        ry: angle + (rand() - 0.5) * 0.2,
      });
    }

    const columnMesh = new THREE.InstancedMesh(
      columnGeometry,
      stoneMaterial,
      columnTransforms.length,
    );
    columnMesh.name = 'GothicColumns';
    this.setInstances(columnMesh, columnTransforms);

    // --- Repeated roadside gravestones ---
    const graveSpots: readonly (readonly [number, number])[] = [
      [-6.0, -4.2],
      [-6.2, -7.4],
      [6.1, -1.6],
      [6.0, -6.4],
      [-4.35, -13.8],
      [4.4, -16.8],
      [-4.3, -23.2],
      [4.35, -26.4],
      [-4.35, -28.2],
      [-8.35, -32.4],
      [-8.1, -38.6],
      [-8.3, -47.4],
      [-7.85, -55.4],
      [8.25, -33.1],
      [7.9, -40.6],
      [8.3, -47.2],
      [7.85, -55.2],
    ];
    const gravestoneTransforms: TransformSpec[] = [];
    for (let i = 0; i < graveSpots.length; i++) {
      const spot = graveSpots[i];
      if (!spot) continue;
      const scale = 0.82 + rand() * 0.36;
      gravestoneTransforms.push({
        x: spot[0],
        y: 0,
        z: spot[1],
        sx: scale,
        sy: scale * (0.9 + rand() * 0.28),
        sz: scale,
        rx: (rand() - 0.5) * 0.14,
        ry: (rand() - 0.5) * 1.4,
        rz: (rand() - 0.5) * 0.16,
      });
    }
    const gravestoneMesh = new THREE.InstancedMesh(
      gravestoneGeometry,
      trimMaterial,
      gravestoneTransforms.length,
    );
    gravestoneMesh.name = 'Gravestones';
    this.setInstances(gravestoneMesh, gravestoneTransforms);

    // --- Repeated parapet merlons on the bridge and arena rim ---
    const merlonTransforms: TransformSpec[] = [];
    for (let z = -59.8; z >= -86.8; z -= 2.3) {
      for (let side = -1; side <= 1; side += 2) {
        merlonTransforms.push({
          x: side * 4.78,
          y: 1.15,
          z,
          sx: 0.55,
          sy: 1.05,
          sz: 1.6,
        });
      }
    }

    const arenaMerlonCount = 28;
    const merlonGapAngle = 0.42;
    for (let i = 0; i < arenaMerlonCount; i++) {
      const angle =
        merlonGapAngle +
        (i / (arenaMerlonCount - 1)) * (TAU - merlonGapAngle * 2);
      let nearColumn = false;
      for (let c = 0; c < arenaColumnAngles.length; c++) {
        const ca = arenaColumnAngles[c];
        if (ca === undefined) continue;
        let diff = Math.abs(angle - ca);
        if (diff > Math.PI) diff = TAU - diff;
        if (diff < 0.17) {
          nearColumn = true;
          break;
        }
      }
      if (nearColumn) continue;
      const radius = 18.35;
      merlonTransforms.push({
        x: Math.sin(angle) * radius,
        y: 2.58,
        z: ARENA_CENTER_Z + Math.cos(angle) * radius,
        sx: 1.4,
        sy: 1.0,
        sz: 0.55,
        ry: angle,
      });
    }
    const merlonMesh = new THREE.InstancedMesh(
      merlonGeometry,
      stoneMaterial,
      merlonTransforms.length,
    );
    merlonMesh.name = 'ParapetMerlons';
    this.setInstances(merlonMesh, merlonTransforms);
  }

  private addFlameTongue(
    parent: THREE.Object3D,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    x: number,
    y: number,
    z: number,
    radius: number,
    height: number,
    phase: number,
    speed: number,
  ): void {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    mesh.scale.set(radius, height, radius);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    parent.add(mesh);
    this.flameTongues.push({
      mesh,
      baseY: y,
      baseScaleX: radius,
      baseScaleY: height,
      phase,
      speed,
    });
  }

  private buildBonfire(
    unitCylinder: THREE.BufferGeometry,
    unitSphere: THREE.BufferGeometry,
    flameCone: THREE.BufferGeometry,
    flameMaterial: THREE.Material,
    flameCoreMaterial: THREE.Material,
    ashPileMaterial: THREE.Material,
  ): void {
    const bonfire = new THREE.Group();
    bonfire.name = 'Bonfire';
    bonfire.position.set(
      LEVEL_CONSTANTS.BONFIRE_POS.x,
      LEVEL_CONSTANTS.BONFIRE_POS.y,
      LEVEL_CONSTANTS.BONFIRE_POS.z,
    );
    this.group.add(bonfire);

    // Ash mound + ember bed.
    this.addMesh(
      bonfire,
      unitSphere,
      ashPileMaterial,
      0,
      0.06,
      0,
      1.0,
      0.22,
      1.0,
      false,
      true,
    );
    const emberBed = this.trackGeometry(
      new THREE.CylinderGeometry(0.32, 0.58, 0.16, 10),
    );
    this.addMesh(
      bonfire,
      emberBed,
      this.materials.emberGlow,
      0,
      0.12,
      0,
      1,
      1,
      1,
      false,
      false,
    );

    // Scattered glowing embers.
    const emberOffsets: readonly (readonly [number, number, number])[] = [
      [0.28, 0.18, 0.16],
      [-0.24, 0.17, 0.22],
      [0.14, 0.19, -0.3],
      [-0.3, 0.16, -0.12],
    ];
    for (let i = 0; i < emberOffsets.length; i++) {
      const offset = emberOffsets[i];
      if (!offset) continue;
      const ember = this.addMesh(
        bonfire,
        unitSphere,
        this.materials.emberGlow,
        offset[0],
        offset[1],
        offset[2],
        0.085,
        0.06,
        0.085,
        false,
        false,
      );
      ember.rotation.y = i * 1.3;
    }

    // Coiled sword planted in the ash (blade down, hilt above).
    const swordGroup = new THREE.Group();
    swordGroup.name = 'BonfireCoiledSword';
    swordGroup.position.set(0.02, 0.1, 0);
    swordGroup.rotation.set(-0.1, 0.3, 0.22);
    bonfire.add(swordGroup);

    const bladeGeometry = this.trackGeometry(
      new THREE.CylinderGeometry(0.034, 0.02, 1.08, 6),
    );
    this.addMesh(
      swordGroup,
      bladeGeometry,
      this.materials.wornSteel,
      0,
      0.56,
      0,
      1,
      1,
      1,
      true,
      false,
    );
    const guardGeometry = this.trackGeometry(new THREE.BoxGeometry(0.4, 0.07, 0.09));
    this.addMesh(
      swordGroup,
      guardGeometry,
      this.materials.wornSteel,
      0,
      1.12,
      0,
      1,
      1,
      1,
      true,
      false,
    );
    this.addMesh(
      swordGroup,
      unitCylinder,
      this.materials.agedLeather,
      0,
      1.28,
      0,
      0.045,
      0.28,
      0.045,
      true,
      false,
    );
    this.addMesh(
      swordGroup,
      unitSphere,
      this.materials.darkSteel,
      0,
      1.45,
      0,
      0.07,
      0.07,
      0.07,
      true,
      false,
    );

    const coilGeometry = this.trackGeometry(
      new THREE.TorusGeometry(0.115, 0.022, 5, 10, Math.PI * 1.65),
    );
    const coilHeights = [0.28, 0.5, 0.72];
    for (let i = 0; i < coilHeights.length; i++) {
      const y = coilHeights[i];
      if (y === undefined) continue;
      const coil = this.addMesh(
        swordGroup,
        coilGeometry,
        this.materials.darkSteel,
        0,
        y,
        0,
        1,
        1,
        1,
        false,
        false,
      );
      coil.rotation.x = Math.PI / 2;
      coil.rotation.z = i * 1.1;
    }

    // Animated flame tongues (emissive + bloom; no lights created here).
    this.addFlameTongue(bonfire, flameCone, flameMaterial, 0, 0.2, 0, 0.3, 1.05, 0, 8.2);
    this.addFlameTongue(
      bonfire,
      flameCone,
      flameMaterial,
      0.18,
      0.18,
      0.12,
      0.2,
      0.72,
      1.4,
      9.4,
    );
    this.addFlameTongue(
      bonfire,
      flameCone,
      flameMaterial,
      -0.16,
      0.18,
      -0.1,
      0.18,
      0.64,
      2.7,
      10.1,
    );
    this.addFlameTongue(
      bonfire,
      flameCone,
      flameCoreMaterial,
      0.02,
      0.22,
      0.04,
      0.14,
      0.78,
      0.8,
      11.3,
    );
  }

  private buildWeaponRack(
    unitBox: THREE.BufferGeometry,
    unitCylinder: THREE.BufferGeometry,
    unitSphere: THREE.BufferGeometry,
  ): void {
    const rack = new THREE.Group();
    rack.name = 'WeaponRack';
    rack.position.set(
      LEVEL_CONSTANTS.WEAPON_RACK_POS.x,
      LEVEL_CONSTANTS.WEAPON_RACK_POS.y,
      LEVEL_CONSTANTS.WEAPON_RACK_POS.z,
    );
    rack.rotation.y = -0.55;
    this.group.add(rack);

    const wood = this.materials.woodProp;
    const steel = this.materials.wornSteel;
    const darkSteel = this.materials.darkSteel;

    // Rack frame.
    this.addMesh(rack, unitBox, wood, 0, 0.09, 0, 1.7, 0.18, 0.6);
    this.addMesh(rack, unitBox, wood, -0.72, 0.82, 0, 0.14, 1.5, 0.14);
    this.addMesh(rack, unitBox, wood, 0.72, 0.82, 0, 0.14, 1.5, 0.14);
    this.addMesh(rack, unitBox, wood, 0, 1.58, 0, 1.72, 0.14, 0.16);
    this.addMesh(rack, unitBox, wood, 0, 0.56, 0.17, 1.52, 0.1, 0.12);

    // Spare short sword.
    const spareSword = new THREE.Group();
    spareSword.position.set(-0.38, 0.58, 0.24);
    spareSword.rotation.z = -0.14;
    rack.add(spareSword);
    this.addMesh(spareSword, unitBox, steel, 0, 0.44, 0, 0.075, 1.02, 0.03);
    this.addMesh(spareSword, unitBox, steel, 0, 0.0, 0, 0.34, 0.075, 0.085);
    this.addMesh(spareSword, unitCylinder, this.materials.agedLeather, 0, -0.17, 0, 0.036, 0.28, 0.036);
    this.addMesh(spareSword, unitSphere, steel, 0, -0.33, 0, 0.055, 0.055, 0.055);
    const swordTipGeo = this.trackGeometry(new THREE.ConeGeometry(0.055, 0.18, 4));
    this.addMesh(spareSword, swordTipGeo, steel, 0, 1.03, 0, 1, 1, 1);

    // Spare war hammer.
    const spareHammer = new THREE.Group();
    spareHammer.position.set(0.4, 0.58, 0.24);
    spareHammer.rotation.z = 0.08;
    rack.add(spareHammer);
    this.addMesh(spareHammer, unitBox, wood, 0, 0.48, 0, 0.075, 1.32, 0.075);
    this.addMesh(spareHammer, unitBox, darkSteel, 0, 1.16, 0, 0.52, 0.26, 0.26);
    this.addMesh(spareHammer, unitBox, steel, -0.24, 1.16, 0, 0.08, 0.3, 0.3);
    this.addMesh(spareHammer, unitBox, steel, 0.24, 1.16, 0, 0.08, 0.3, 0.3);
  }

  private buildBraziers(
    unitCylinder: THREE.BufferGeometry,
    flameCone: THREE.BufferGeometry,
    flameMaterial: THREE.Material,
    flameCoreMaterial: THREE.Material,
  ): void {
    const bowlGeometry = this.trackGeometry(
      new THREE.CylinderGeometry(0.48, 0.25, 0.34, 10),
    );
    const brazierPositions: readonly (readonly [number, number, number])[] = [
      [-7.5, 0, -44],
      [3.6, 0, -72],
    ];
    for (let i = 0; i < brazierPositions.length; i++) {
      const spec = brazierPositions[i];
      if (!spec) continue;
      const [x, y, z] = spec;
      const brazier = new THREE.Group();
      brazier.name = `Brazier_${i + 1}`;
      brazier.position.set(x, y, z);
      this.group.add(brazier);

      this.addMesh(
        brazier,
        unitCylinder,
        this.materials.darkSteel,
        0,
        0.06,
        0,
        0.42,
        0.12,
        0.42,
      );
      this.addMesh(
        brazier,
        unitCylinder,
        this.materials.darkSteel,
        0,
        0.56,
        0,
        0.16,
        0.95,
        0.16,
      );
      this.addMesh(
        brazier,
        bowlGeometry,
        this.materials.darkSteel,
        0,
        1.24,
        0,
        1,
        1,
        1,
      );
      this.addMesh(
        brazier,
        unitCylinder,
        this.materials.emberGlow,
        0,
        1.39,
        0,
        0.36,
        0.05,
        0.36,
        false,
        false,
      );

      const basePhase = i * 2.3 + 1.1;
      this.addFlameTongue(
        brazier,
        flameCone,
        flameMaterial,
        0,
        1.4,
        0,
        0.23,
        0.78,
        basePhase,
        8.7,
      );
      this.addFlameTongue(
        brazier,
        flameCone,
        flameMaterial,
        0.14,
        1.4,
        0.08,
        0.15,
        0.52,
        basePhase + 1.2,
        9.8,
      );
      this.addFlameTongue(
        brazier,
        flameCone,
        flameCoreMaterial,
        -0.03,
        1.41,
        -0.02,
        0.1,
        0.56,
        basePhase + 0.5,
        10.6,
      );
    }
  }

  private buildDestructibleProps(
    unitBox: THREE.BufferGeometry,
    unitCylinder: THREE.BufferGeometry,
    flameCone: THREE.BufferGeometry,
    flameMaterial: THREE.Material,
  ): void {
    const specs: readonly {
      kind: 'crate' | 'candelabra';
      x: number;
      z: number;
      rotationY: number;
      radius: number;
    }[] = [
      { kind: 'crate', x: -5.8, z: -3.2, rotationY: 0.35, radius: 0.62 },
      { kind: 'crate', x: 5.9, z: -7.6, rotationY: -0.28, radius: 0.62 },
      { kind: 'candelabra', x: 4.1, z: -15.5, rotationY: 0.2, radius: 0.52 },
      { kind: 'crate', x: -4.0, z: -27.6, rotationY: -0.45, radius: 0.62 },
      { kind: 'candelabra', x: -8.0, z: -38.8, rotationY: -0.25, radius: 0.52 },
      { kind: 'crate', x: 8.1, z: -49.0, rotationY: 0.5, radius: 0.62 },
      { kind: 'candelabra', x: 3.5, z: -62.0, rotationY: 0.3, radius: 0.52 },
      { kind: 'crate', x: -3.4, z: -80.5, rotationY: -0.32, radius: 0.62 },
    ];

    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i];
      if (!spec) continue;
      const propGroup = new THREE.Group();
      propGroup.name = `Destructible_${spec.kind}_${i + 1}`;
      propGroup.position.set(spec.x, 0, spec.z);
      propGroup.rotation.y = spec.rotationY;
      this.group.add(propGroup);

      if (spec.kind === 'crate') {
        this.addMesh(
          propGroup,
          unitBox,
          this.materials.woodProp,
          0,
          0.43,
          0,
          0.86,
          0.86,
          0.86,
        );
        this.addMesh(
          propGroup,
          unitBox,
          this.materials.agedLeather,
          0,
          0.12,
          0,
          0.9,
          0.08,
          0.9,
        );
        this.addMesh(
          propGroup,
          unitBox,
          this.materials.agedLeather,
          0,
          0.74,
          0,
          0.9,
          0.08,
          0.9,
        );
        const braceFront = this.addMesh(
          propGroup,
          unitBox,
          this.materials.woodProp,
          0,
          0.43,
          0.445,
          0.08,
          1.02,
          0.05,
        );
        braceFront.rotation.z = 0.78;
        const braceSide = this.addMesh(
          propGroup,
          unitBox,
          this.materials.woodProp,
          0.445,
          0.43,
          0,
          0.05,
          1.02,
          0.08,
        );
        braceSide.rotation.x = 0.78;
      } else {
        this.addMesh(
          propGroup,
          unitCylinder,
          this.materials.darkSteel,
          0,
          0.06,
          0,
          0.34,
          0.12,
          0.34,
        );
        this.addMesh(
          propGroup,
          unitCylinder,
          this.materials.darkSteel,
          0,
          0.78,
          0,
          0.055,
          1.42,
          0.055,
        );
        this.addMesh(
          propGroup,
          unitBox,
          this.materials.darkSteel,
          0,
          1.5,
          0,
          0.78,
          0.06,
          0.06,
        );
        const cupX = [-0.34, 0, 0.34];
        for (let c = 0; c < cupX.length; c++) {
          const cx = cupX[c];
          if (cx === undefined) continue;
          const cupY = cx === 0 ? 1.59 : 1.55;
          this.addMesh(
            propGroup,
            unitCylinder,
            this.materials.darkSteel,
            cx,
            cupY,
            0,
            0.075,
            0.1,
            0.075,
          );
          this.addFlameTongue(
            propGroup,
            flameCone,
            flameMaterial,
            cx,
            cupY + 0.06,
            0,
            0.055,
            0.17,
            i * 1.7 + c * 1.3,
            12.2,
          );
        }
      }

      this.props.push({
        kind: spec.kind,
        position: { x: spec.x, y: 0, z: spec.z },
        radius: spec.radius,
        group: propGroup,
        broken: false,
      });
    }
  }

  private buildAsh(): {
    positions: Float32Array;
    driftX: Float32Array;
    driftZ: Float32Array;
    fall: Float32Array;
    phase: Float32Array;
    attribute: THREE.BufferAttribute;
  } {
    const positions = new Float32Array(ASH_COUNT * 3);
    const driftX = new Float32Array(ASH_COUNT);
    const driftZ = new Float32Array(ASH_COUNT);
    const fall = new Float32Array(ASH_COUNT);
    const phase = new Float32Array(ASH_COUNT);
    const rand = mulberry32(0xa541);

    for (let i = 0; i < ASH_COUNT; i++) {
      const idx = i * 3;
      positions[idx] = (rand() * 2 - 1) * ASH_HALF;
      positions[idx + 1] = 0.2 + rand() * ASH_HEIGHT;
      positions[idx + 2] = (rand() * 2 - 1) * ASH_HALF;
      driftX[i] = (rand() - 0.5) * 0.28;
      driftZ[i] = (rand() - 0.5) * 0.28;
      fall[i] = 0.18 + rand() * 0.32;
      phase[i] = rand() * TAU;
    }

    const geometry = this.trackGeometry(new THREE.BufferGeometry());
    const attribute = new THREE.BufferAttribute(positions, 3);
    attribute.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('position', attribute);

    const material = this.trackMaterial(
      new THREE.PointsMaterial({
        color: 0xb4bcc9,
        size: 0.11,
        sizeAttenuation: true,
        transparent: true,
        opacity: 0.62,
        depthWrite: false,
        blending: THREE.NormalBlending,
      }),
    );

    const points = new THREE.Points(geometry, material);
    points.name = 'FloatingAsh';
    points.frustumCulled = false;
    points.castShadow = false;
    points.receiveShadow = false;
    this.group.add(points);

    return { positions, driftX, driftZ, fall, phase, attribute };
  }

  private updateAsh(step: number, playerPos: Vec3, elapsedSec: number): void {
    const px = finiteOr(playerPos?.x ?? 0, 0);
    const pz = finiteOr(playerPos?.z ?? 0, 0);
    const positions = this.ashPositions;

    for (let i = 0; i < ASH_COUNT; i++) {
      const idx = i * 3;
      const phase = this.ashPhase[i] ?? 0;
      const sway = Math.sin(elapsedSec * 0.55 + phase) * 0.16;
      const crossSway = Math.cos(elapsedSec * 0.45 + phase) * 0.14;

      let x = (positions[idx] ?? 0) + ((this.ashDriftX[i] ?? 0) + sway) * step;
      let y =
        (positions[idx + 1] ?? 0) -
        (this.ashFall[i] ?? 0.25) * step +
        Math.sin(elapsedSec * 0.9 + phase * 1.7) * 0.02 * step;
      let z = (positions[idx + 2] ?? 0) + ((this.ashDriftZ[i] ?? 0) + crossSway) * step;

      // Wrap the particle field around the player (handles teleports too).
      let relX = x - px;
      relX = (((relX + ASH_HALF) % ASH_BOX) + ASH_BOX) % ASH_BOX - ASH_HALF;
      x = px + relX;
      let relZ = z - pz;
      relZ = (((relZ + ASH_HALF) % ASH_BOX) + ASH_BOX) % ASH_BOX - ASH_HALF;
      z = pz + relZ;

      if (y < 0.15) y += ASH_HEIGHT;
      else if (y > ASH_HEIGHT + 0.2) y -= ASH_HEIGHT;

      if (!Number.isFinite(x)) x = px;
      if (!Number.isFinite(y)) y = 1;
      if (!Number.isFinite(z)) z = pz;

      positions[idx] = x;
      positions[idx + 1] = y;
      positions[idx + 2] = z;
    }
    this.ashAttribute.needsUpdate = true;
  }
}
