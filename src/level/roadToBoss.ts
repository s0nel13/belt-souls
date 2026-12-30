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
import { cloneStaticProp, type LoadedAssets } from '../graphics/assets';
import type { FlameSource } from '../graphics/renderer';
import { FogGateVisual } from '../graphics/fogGateShader';
import {
  createCrossedFlameGeometry,
  createFlameShaderMaterial,
} from '../graphics/flameShader';
import { createRoadWorldColliders } from './colliders';

/**
 * «Дорога до босса» (~90 m dark-fantasy level): start plaza with bonfire and
 * weapon rack, warmup lane, courtyard with pillars, bridge viaduct, gothic fog
 * gate gatehouse, vestibule, and the 18 m circular boss arena set against a
 * misty mountain valley and distant ruined citadels.
 *
 * The level creates ZERO THREE.Light instances: the bonfire and six braziers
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
const TILE_SIZE = 2.4;
const VALLEY_Y = -18;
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

function smoothstep01(t: number): number {
  const c = Math.min(1, Math.max(0, t));
  return c * c * (3 - 2 * c);
}

function hash2D(x: number, z: number, seed: number): number {
  const value = Math.sin(x * 127.1 + z * 311.7 + seed * 74.7) * 43758.5453123;
  return value - Math.floor(value);
}

function valueNoise2D(x: number, z: number, seed: number): number {
  const x0 = Math.floor(x);
  const z0 = Math.floor(z);
  const fx = x - x0;
  const fz = z - z0;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash2D(x0, z0, seed);
  const b = hash2D(x0 + 1, z0, seed);
  const c = hash2D(x0, z0 + 1, seed);
  const d = hash2D(x0 + 1, z0 + 1, seed);
  return (a * (1 - ux) + b * ux) * (1 - uz) + (c * (1 - ux) + d * ux) * uz;
}

/** Height of the surrounding ridged mountain ranges above the valley floor. */
function mountainHeightAt(x: number, z: number): number {
  const ax = Math.abs(x);
  let height = 0;
  const sideT = smoothstep01((ax - 34) / 96);
  if (sideT > 0) {
    const ridgedBase = valueNoise2D(x * 0.032, z * 0.032, 1.7);
    const ridged = 1 - Math.abs(ridgedBase * 2 - 1);
    const peakShape = Math.pow(ridged, 1.35);
    const detail = valueNoise2D(x * 0.105, z * 0.095, 5.3);
    const fine = valueNoise2D(x * 0.26, z * 0.24, 8.9);
    height = Math.max(
      height,
      sideT * (9 + peakShape * 32 + detail * 7 + fine * 2.5),
    );
  }
  const farT = smoothstep01((-z - 148) / 76);
  if (farT > 0) {
    const farNoise = valueNoise2D(x * 0.024 + 3.1, z * 0.05, 9.2);
    const farRidge = 1 - Math.abs(farNoise * 2 - 1);
    const saddle = 0.22 + 0.78 * smoothstep01((ax - 8) / 46);
    const farHeight =
      (9 +
        Math.pow(farRidge, 1.3) * 34 +
        valueNoise2D(x * 0.085, z * 0.07, 13.1) * 6) *
      saddle;
    height = Math.max(height, farT * farHeight);
  }
  return height;
}

function terrainVisualHeightAt(x: number, z: number): number {
  return VALLEY_Y - 0.55 + mountainHeightAt(x, z);
}

function copyUvToUv1(geometry: THREE.BufferGeometry): void {
  const uv = geometry.getAttribute('uv');
  if (uv) {
    geometry.setAttribute('uv1', uv);
  }
}

/**
 * Box geometry with UVs scaled in real meters so a 512x512 ashlar texture
 * keeps constant texel density on every floor, wall, parapet and arena block.
 */
function createTiledBoxGeometry(
  width: number,
  height: number,
  depth: number,
  tileSize = TILE_SIZE,
): THREE.BoxGeometry {
  const geometry = new THREE.BoxGeometry(width, height, depth);
  const uv = geometry.getAttribute('uv') as THREE.BufferAttribute | undefined;
  if (uv) {
    // BoxGeometry face order: +X, -X, +Y, -Y, +Z, -Z (4 vertices per face).
    const scalesU = [
      depth / tileSize,
      depth / tileSize,
      width / tileSize,
      width / tileSize,
      width / tileSize,
      width / tileSize,
    ];
    const scalesV = [
      height / tileSize,
      height / tileSize,
      depth / tileSize,
      depth / tileSize,
      height / tileSize,
      height / tileSize,
    ];
    for (let face = 0; face < 6; face++) {
      const su = scalesU[face] ?? 1;
      const sv = scalesV[face] ?? 1;
      const base = face * 4;
      for (let i = 0; i < 4; i++) {
        const index = base + i;
        uv.setXY(index, uv.getX(index) * su, uv.getY(index) * sv);
      }
    }
    uv.needsUpdate = true;
  }
  copyUvToUv1(geometry);
  return geometry;
}

function scaleGeometryUv(
  geometry: THREE.BufferGeometry,
  uScale: number,
  vScale: number,
): void {
  const uv = geometry.getAttribute('uv') as THREE.BufferAttribute | undefined;
  if (!uv) return;
  for (let i = 0; i < uv.count; i++) {
    uv.setXY(i, uv.getX(i) * uScale, uv.getY(i) * vScale);
  }
  uv.needsUpdate = true;
}

/** Tapered box (wider at the base) with metrically tiled UVs. */
function createTaperedBoxGeometry(
  bottomWidth: number,
  bottomDepth: number,
  topWidth: number,
  topDepth: number,
  height: number,
  tileSize = TILE_SIZE,
): THREE.BufferGeometry {
  const geometry = new THREE.BoxGeometry(bottomWidth, height, bottomDepth);
  const position = geometry.getAttribute('position') as THREE.BufferAttribute;
  const scaleX = topWidth / bottomWidth;
  const scaleZ = topDepth / bottomDepth;
  for (let i = 0; i < position.count; i++) {
    if (position.getY(i) > 0) {
      position.setX(i, position.getX(i) * scaleX);
      position.setZ(i, position.getZ(i) * scaleZ);
    }
  }
  position.needsUpdate = true;

  const uv = geometry.getAttribute('uv') as THREE.BufferAttribute | undefined;
  if (uv) {
    const avgWidth = (bottomWidth + topWidth) * 0.5;
    const avgDepth = (bottomDepth + topDepth) * 0.5;
    const scalesU = [
      avgDepth / tileSize,
      avgDepth / tileSize,
      avgWidth / tileSize,
      avgWidth / tileSize,
      avgWidth / tileSize,
      avgWidth / tileSize,
    ];
    const scalesV = [
      height / tileSize,
      height / tileSize,
      avgDepth / tileSize,
      avgDepth / tileSize,
      height / tileSize,
      height / tileSize,
    ];
    for (let face = 0; face < 6; face++) {
      const su = scalesU[face] ?? 1;
      const sv = scalesV[face] ?? 1;
      const base = face * 4;
      for (let i = 0; i < 4; i++) {
        const index = base + i;
        uv.setXY(index, uv.getX(index) * su, uv.getY(index) * sv);
      }
    }
    uv.needsUpdate = true;
  }
  geometry.computeVertexNormals();
  return geometry;
}

/** Merge simple indexed/non-indexed geometries that share position/normal/uv. */
function mergeSimpleGeometries(
  parts: readonly THREE.BufferGeometry[],
): THREE.BufferGeometry {
  const nonIndexed = parts.map((part) =>
    part.index ? part.toNonIndexed() : part.clone(),
  );
  let totalVertices = 0;
  for (let i = 0; i < nonIndexed.length; i++) {
    totalVertices += nonIndexed[i]?.getAttribute('position')?.count ?? 0;
  }
  const positions = new Float32Array(totalVertices * 3);
  const normals = new Float32Array(totalVertices * 3);
  const uvs = new Float32Array(totalVertices * 2);
  let vertexOffset = 0;
  for (let i = 0; i < nonIndexed.length; i++) {
    const part = nonIndexed[i];
    if (!part) continue;
    const pos = part.getAttribute('position') as THREE.BufferAttribute;
    const nor = part.getAttribute('normal') as THREE.BufferAttribute | undefined;
    const uv = part.getAttribute('uv') as THREE.BufferAttribute | undefined;
    const count = pos.count;
    for (let v = 0; v < count; v++) {
      const dst = (vertexOffset + v) * 3;
      positions[dst] = pos.getX(v);
      positions[dst + 1] = pos.getY(v);
      positions[dst + 2] = pos.getZ(v);
      if (nor) {
        normals[dst] = nor.getX(v);
        normals[dst + 1] = nor.getY(v);
        normals[dst + 2] = nor.getZ(v);
      }
      const uvDst = (vertexOffset + v) * 2;
      if (uv) {
        uvs[uvDst] = uv.getX(v);
        uvs[uvDst + 1] = uv.getY(v);
      }
    }
    vertexOffset += count;
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.computeBoundingSphere();
  for (let i = 0; i < nonIndexed.length; i++) {
    nonIndexed[i]?.dispose();
  }
  for (let i = 0; i < parts.length; i++) {
    parts[i]?.dispose();
  }
  return geometry;
}

export class RoadToBossLevel {
  readonly group = new THREE.Group();
  readonly colliders: WorldColliders;
  readonly mobSpawns: readonly MobSpawnPoint[];
  readonly bossSpawn: Vec3;
  readonly fogEntryDestination: Vec3;

  private readonly materials: MaterialLibrary;
  private readonly fogGate: FogGateVisual;
  private readonly flameSources: FlameSource[];
  private readonly flameTongues: FlameTongue[] = [];
  private readonly flameUniformMaterials: THREE.ShaderMaterial[] = [];
  private readonly props: DestructibleProp[] = [];
  private readonly flameConeGeometry: THREE.BufferGeometry;
  private readonly flameMaterial: THREE.Material;
  private readonly flameCoreMaterial: THREE.Material;
  private readonly clonedPropGroups: THREE.Group[] = [];
  private readonly clonedPropMaterials: THREE.Material[] = [];

  private readonly ownedGeometries = new Set<THREE.BufferGeometry>();
  private readonly ownedMaterials: THREE.Material[] = [];
  private readonly ownedTextures: THREE.Texture[] = [];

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
  private gltfPropsAttached = false;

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
      {
        position: { x: -3.8, y: 1.72, z: -86.2 },
        baseIntensity: 2.15,
        phaseOffset: 4.6,
      },
      {
        position: { x: 3.8, y: 1.72, z: -86.2 },
        baseIntensity: 2.15,
        phaseOffset: 5.9,
      },
      {
        position: { x: -5.2, y: 1.72, z: -94.5 },
        baseIntensity: 2.3,
        phaseOffset: 7.3,
      },
      {
        position: { x: 5.2, y: 1.72, z: -94.5 },
        baseIntensity: 2.3,
        phaseOffset: 8.6,
      },
    ];

    // Shared unit primitives (tracked once for disposal).
    const unitBox = this.trackGeometry(new THREE.BoxGeometry(1, 1, 1));
    const unitCylinder = this.trackGeometry(new THREE.CylinderGeometry(1, 1, 1, 10));
    const unitSphere = this.trackGeometry(new THREE.SphereGeometry(1, 12, 8));
    // Volumetric crossed-plane fire shader (zero polyhedral cone facets).
    const flameCone = this.trackGeometry(createCrossedFlameGeometry());

    const flameMaterial = this.trackMaterial(
      createFlameShaderMaterial({
        phase: 0.0,
        speed: 1.05,
        intensity: 1.55,
        coreColor: 0xfff0c2,
        midColor: 0xff7818,
        tipColor: 0x941b09,
      }),
    );
    const flameCoreMaterial = this.trackMaterial(
      createFlameShaderMaterial({
        phase: 2.3,
        speed: 1.35,
        intensity: 1.75,
        coreColor: 0xfff8dc,
        midColor: 0xffa62e,
        tipColor: 0xc83a0e,
      }),
    );
    this.flameUniformMaterials.push(flameMaterial, flameCoreMaterial);
    this.flameConeGeometry = flameCone;
    this.flameMaterial = flameMaterial;
    this.flameCoreMaterial = flameCoreMaterial;
    const ashPileMaterial = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: 0x3b3836,
        map: this.materials.ancientStone.map,
        normalMap: this.materials.ancientStone.normalMap,
        roughnessMap: this.materials.ancientStone.roughnessMap,
        normalScale: new THREE.Vector2(1.1, 1.1),
        metalness: 0.0,
        roughness: 0.96,
        envMapIntensity: 0.16,
      }),
    );

    this.buildFloorAndWalls();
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
    this.buildBridgeViaduct();
    this.buildArchitecturalDetails();
    this.buildBackdrop();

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

  attachGltfProps(assets: LoadedAssets): void {
    if (this.gltfPropsAttached) return;
    this.gltfPropsAttached = true;

    const trackProp = (prop: THREE.Group): void => {
      this.clonedPropGroups.push(prop);
      prop.traverse((object) => {
        if (!(object instanceof THREE.Mesh)) return;
        const material = object.material;
        if (Array.isArray(material)) {
          for (let i = 0; i < material.length; i++) {
            const entry = material[i];
            if (entry && !this.clonedPropMaterials.includes(entry)) {
              this.clonedPropMaterials.push(entry);
            }
          }
        } else if (material && !this.clonedPropMaterials.includes(material)) {
          this.clonedPropMaterials.push(material);
        }
      });
    };

    if (assets.props.gothicStatue) {
      const statueSpecs: readonly { x: number; y: number; z: number; ry: number }[] = [
        { x: -5.8, y: 0, z: 2.5, ry: Math.PI * 0.42 },
        { x: -7.8, y: 0, z: -39, ry: Math.PI * 0.5 },
        { x: 7.8, y: 0, z: -50, ry: -Math.PI * 0.5 },
        { x: -7.2, y: 0, z: -96.5, ry: Math.PI * 0.22 },
        { x: 7.2, y: 0, z: -96.5, ry: -Math.PI * 0.22 },
      ];
      for (let i = 0; i < statueSpecs.length; i++) {
        const spec = statueSpecs[i];
        if (!spec) continue;
        const statue = cloneStaticProp(assets.props.gothicStatue, 3.1);
        statue.name = `GothicStatue_${i + 1}`;
        statue.position.set(spec.x, spec.y, spec.z);
        statue.rotation.y = spec.ry;
        this.group.add(statue);
        trackProp(statue);
      }
    }

    if (assets.props.brassCandleholders) {
      const candleSpecs: readonly { x: number; z: number; ry: number; phase: number }[] = [
        { x: -5.0, z: 2.4, ry: 0.35, phase: 9.4 },
        { x: -7.0, z: -39, ry: -0.4, phase: 10.7 },
        { x: 7.0, z: -50, ry: 0.5, phase: 12.1 },
      ];
      for (let i = 0; i < candleSpecs.length; i++) {
        const spec = candleSpecs[i];
        if (!spec) continue;
        const candles = cloneStaticProp(assets.props.brassCandleholders, 0.55);
        candles.name = `BrassCandleholders_${i + 1}`;
        candles.position.set(spec.x, 0, spec.z);
        candles.rotation.y = spec.ry;
        this.group.add(candles);
        trackProp(candles);

        // Small animated glowing flame tongues at the candle tops.
        const flameY = 0.5;
        this.addFlameTongue(
          candles,
          this.flameConeGeometry,
          this.flameMaterial,
          0,
          flameY,
          0,
          0.035,
          0.13,
          spec.phase,
          13.4,
        );
        this.addFlameTongue(
          candles,
          this.flameConeGeometry,
          this.flameCoreMaterial,
          0.09,
          flameY - 0.04,
          0.05,
          0.024,
          0.09,
          spec.phase + 1.1,
          14.3,
        );
        this.addFlameTongue(
          candles,
          this.flameConeGeometry,
          this.flameMaterial,
          -0.08,
          flameY - 0.02,
          -0.05,
          0.028,
          0.11,
          spec.phase + 2.2,
          12.6,
        );

        this.flameSources.push({
          position: { x: spec.x, y: 0.55, z: spec.z },
          baseIntensity: 4.5,
          phaseOffset: spec.phase,
        });
      }
    }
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

    // Summoner NPC seated to the left of the fog gate (-2.9, 0, -83.8).
    const summonerDx = px - -2.9;
    const summonerDz = pz - -83.8;
    const summonerDistSq = summonerDx * summonerDx + summonerDz * summonerDz;
    if (summonerDistSq <= 2.6 * 2.6 && summonerDistSq < bestDistSq) {
      bestDistSq = summonerDistSq;
      bestKind = 'summoner';
      bestLabel = 'Призвать фантома';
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

  /**
   * Push an entity circle out of every unbroken destructible crate or candelabra.
   * Once smashed (`prop.broken === true`), entities can walk freely over debris.
   */
  resolveDestructibleProps(pos: Vec3, radius: number): void {
    const safeRadius = Number.isFinite(radius) ? Math.max(0, radius) : 0;
    let x = Number.isFinite(pos.x) ? pos.x : 0;
    let z = Number.isFinite(pos.z) ? pos.z : 0;
    for (let i = 0; i < this.props.length; i++) {
      const prop = this.props[i];
      if (!prop || prop.broken) continue;
      const propRadius = prop.kind === 'crate' ? 0.56 : 0.32;
      const minDist = safeRadius + propRadius;
      const dx = x - prop.position.x;
      const dz = z - prop.position.z;
      const distSq = dx * dx + dz * dz;
      if (distSq >= minDist * minDist - 1e-12) continue;
      const dist = Math.sqrt(Math.max(0, distSq));
      if (dist > 1e-6) {
        x = prop.position.x + (dx / dist) * minDist;
        z = prop.position.z + (dz / dist) * minDist;
      } else {
        x = prop.position.x + minDist;
        z = prop.position.z;
      }
    }
    if (Number.isFinite(x)) pos.x = x;
    if (Number.isFinite(z)) pos.z = z;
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

    for (let i = 0; i < this.flameUniformMaterials.length; i++) {
      const mat = this.flameUniformMaterials[i];
      if (mat && mat.uniforms.uTime) {
        mat.uniforms.uTime.value = time;
      }
    }

    for (let i = 0; i < this.flameTongues.length; i++) {
      const tongue = this.flameTongues[i];
      if (!tongue) continue;
      const wobble = Math.sin(time * tongue.speed + tongue.phase);
      const wobble2 = Math.sin(time * tongue.speed * 1.65 + tongue.phase * 1.7);
      const width = tongue.baseScaleX * (0.92 + 0.08 * wobble2);
      tongue.mesh.scale.set(
        width,
        tongue.baseScaleY * (0.9 + 0.12 * wobble + 0.05 * wobble2),
        width,
      );
      tongue.mesh.position.y = tongue.baseY + 0.015 * wobble;
      tongue.mesh.rotation.y = tongue.phase * 0.8 + Math.sin(time * 0.45 + tongue.phase) * 0.18;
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
    for (let i = 0; i < this.ownedTextures.length; i++) {
      this.ownedTextures[i]?.dispose();
    }
    this.ownedTextures.length = 0;
    for (let i = 0; i < this.clonedPropGroups.length; i++) {
      this.clonedPropGroups[i]?.removeFromParent();
    }
    this.clonedPropGroups.length = 0;
    for (let i = 0; i < this.clonedPropMaterials.length; i++) {
      this.clonedPropMaterials[i]?.dispose();
    }
    this.clonedPropMaterials.length = 0;
    this.flameTongues.length = 0;
    this.flameUniformMaterials.length = 0;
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

  private buildFloorAndWalls(): void {
    const floorMaterial = this.materials.cobblestoneFloor;
    const wallMaterial = this.materials.ancientStone;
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
      const geometry = this.trackGeometry(
        createTiledBoxGeometry(spec.w, 0.5, spec.d),
      );
      this.addMesh(
        this.group,
        geometry,
        floorMaterial,
        spec.x,
        -0.25,
        spec.z,
        1,
        1,
        1,
        false,
        true,
      );
    }

    // Castle escarpment foundation grounding the plaza, lane and courtyard
    // as a rocky promontory rising above the misty valley.
    const foundationGeometry = this.trackGeometry(
      createTaperedBoxGeometry(32, 79, 21, 68.6, 17.7),
    );
    const foundation = this.addMesh(
      this.group,
      foundationGeometry,
      wallMaterial,
      0,
      -9.35,
      -24.7,
      1,
      1,
      1,
      false,
      true,
    );
    foundation.name = 'CastleCliffFoundation';

    // Wall blocks exactly follow the collision AABBs (inner faces match colliders).
    const aabbs = this.colliders.aabbs;
    for (let i = 0; i < aabbs.length; i++) {
      const box = aabbs[i];
      if (!box) continue;
      const width = box.maxX - box.minX;
      const depth = box.maxZ - box.minZ;
      if (width <= 0 || depth <= 0) continue;
      const isBridgeParapet =
        Math.abs(box.minZ + 88) < 0.01 && Math.abs(box.maxZ + 58) < 0.01;
      if (isBridgeParapet) continue;
      const height = this.wallHeightFor(box);
      const cx = (box.minX + box.maxX) * 0.5;
      const cz = (box.minZ + box.maxZ) * 0.5;
      const visualHeight = height + 0.5;
      const wallGeometry = this.trackGeometry(
        createTiledBoxGeometry(width, visualHeight, depth),
      );
      this.addMesh(
        this.group,
        wallGeometry,
        wallMaterial,
        cx,
        (height - 0.5) * 0.5,
        cz,
        1,
        1,
        1,
        true,
        true,
      );
      // Stacked cornice cap for authored silhouette.
      const capGeometry = this.trackGeometry(
        createTiledBoxGeometry(width + 0.12, 0.14, depth + 0.12),
      );
      this.addMesh(
        this.group,
        capGeometry,
        trimMaterial,
        cx,
        height + 0.06,
        cz,
        1,
        1,
        1,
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
    const arenaFloorUvScale = (ARENA_RADIUS * 2) / 2.6;
    scaleGeometryUv(floorGeometry, arenaFloorUvScale, arenaFloorUvScale);
    copyUvToUv1(floorGeometry);
    const floor = new THREE.Mesh(floorGeometry, this.materials.cobblestoneFloor);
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
    const wallRadius = ARENA_RADIUS + 0.16;
    const wallGeometry = this.trackGeometry(
      new THREE.CylinderGeometry(
        wallRadius,
        wallRadius,
        2.6,
        64,
        1,
        true,
        gapHalfAngle,
        thetaLength,
      ),
    );
    const wallArc = TAU * wallRadius * (thetaLength / TAU);
    scaleGeometryUv(wallGeometry, wallArc / 2.6, 2.6 / 2.6);
    copyUvToUv1(wallGeometry);
    const wall = new THREE.Mesh(wallGeometry, wallMaterial);
    wall.position.set(0, 1.3, ARENA_CENTER_Z);
    wall.castShadow = true;
    wall.receiveShadow = true;
    this.group.add(wall);

    const rimRadius = ARENA_RADIUS + 0.26;
    const rimGeometry = this.trackGeometry(
      new THREE.CylinderGeometry(
        rimRadius,
        rimRadius,
        0.22,
        64,
        1,
        true,
        gapHalfAngle,
        thetaLength,
      ),
    );
    const rimArc = TAU * rimRadius * (thetaLength / TAU);
    scaleGeometryUv(rimGeometry, rimArc / 2.6, 0.22 / 2.6);
    copyUvToUv1(rimGeometry);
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

  private createBalusterGeometry(): THREE.LatheGeometry {
    const profile: THREE.Vector2[] = [
      new THREE.Vector2(0, 0),
      new THREE.Vector2(0.12, 0),
      new THREE.Vector2(0.12, 0.045),
      new THREE.Vector2(0.085, 0.075),
      new THREE.Vector2(0.07, 0.12),
      new THREE.Vector2(0.105, 0.175),
      new THREE.Vector2(0.135, 0.245),
      new THREE.Vector2(0.115, 0.315),
      new THREE.Vector2(0.078, 0.365),
      new THREE.Vector2(0.095, 0.41),
      new THREE.Vector2(0.128, 0.455),
      new THREE.Vector2(0.115, 0.5),
      new THREE.Vector2(0.075, 0.525),
      new THREE.Vector2(0.075, 0.55),
      new THREE.Vector2(0, 0.55),
    ];
    return this.trackGeometry(new THREE.LatheGeometry(profile, 8));
  }

  private createBrokenColumnGeometry(
    base: THREE.BufferGeometry,
  ): THREE.BufferGeometry {
    const geometry = this.trackGeometry(base.clone());
    const position = geometry.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < position.count; i++) {
      const y = position.getY(i);
      if (y <= 3.05) continue;
      const x = position.getX(i);
      const z = position.getZ(i);
      const angle = Math.atan2(z, x);
      const jag =
        0.5 +
        0.32 * Math.sin(angle * 3 + 1.1) +
        0.18 * Math.sin(angle * 7 + 0.4);
      const clampedJag = Math.max(0.16, Math.min(1, jag));
      const topY = 3.05 + (y - 3.05) * (0.25 + clampedJag * 0.85);
      position.setY(i, topY);
      position.setX(i, x * (1 + 0.035 * clampedJag));
      position.setZ(i, z * (1 + 0.045 * (1 - clampedJag)));
    }
    position.needsUpdate = true;
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    return geometry;
  }

  private createButtressGeometry(): THREE.ExtrudeGeometry {
    // Local +X is projection away from the wall, local Z is wall-tangent width.
    const shape = new THREE.Shape();
    shape.moveTo(0, 0);
    shape.lineTo(1.05, 0);
    shape.lineTo(1.05, 0.72);
    shape.lineTo(0.82, 0.95);
    shape.lineTo(0.82, 1.92);
    shape.lineTo(0.58, 2.14);
    shape.lineTo(0.58, 2.82);
    shape.lineTo(0.34, 3.02);
    shape.lineTo(0.34, 3.38);
    shape.lineTo(0, 3.38);
    shape.closePath();
    const geometry = new THREE.ExtrudeGeometry(shape, {
      depth: 1.02,
      bevelEnabled: true,
      bevelThickness: 0.05,
      bevelSize: 0.05,
      bevelSegments: 1,
      curveSegments: 1,
    });
    geometry.translate(0, 0, -0.51);
    scaleGeometryUv(geometry, 1 / TILE_SIZE, 1 / TILE_SIZE);
    geometry.computeVertexNormals();
    return this.trackGeometry(geometry);
  }

  private createBannerGeometry(): THREE.ShapeGeometry {
    const shape = new THREE.Shape();
    shape.moveTo(-0.48, 0);
    shape.lineTo(0.48, 0);
    shape.lineTo(0.46, -1.72);
    shape.lineTo(0.31, -2.32);
    shape.lineTo(0.16, -1.84);
    shape.lineTo(0.0, -2.48);
    shape.lineTo(-0.17, -1.78);
    shape.lineTo(-0.33, -2.18);
    shape.lineTo(-0.47, -1.62);
    shape.closePath();
    const geometry = new THREE.ShapeGeometry(shape, 4);
    // Map UVs cleanly to [0..1] x [0..1] so heraldic gold trim & cross align perfectly.
    const pos = geometry.getAttribute('position') as THREE.BufferAttribute;
    const uv = geometry.getAttribute('uv') as THREE.BufferAttribute | undefined;
    if (uv) {
      for (let i = 0; i < pos.count; i++) {
        const px = pos.getX(i);
        const py = pos.getY(i);
        uv.setXY(i, (px + 0.48) / 0.96, 1 + py / 2.48);
        // Gentle vertical cloth wave so banners catch rim/firelight instead of looking flat.
        const droop = Math.max(0, -py / 2.48);
        pos.setZ(i, Math.sin(droop * Math.PI * 2.1 + px * 2.2) * 0.055 * droop);
      }
      pos.needsUpdate = true;
      uv.needsUpdate = true;
    }
    geometry.computeVertexNormals();
    return this.trackGeometry(geometry);
  }

  private createBannerRodGeometry(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    const bar = new THREE.CylinderGeometry(0.04, 0.04, 1.16, 8);
    bar.rotateZ(Math.PI / 2);
    parts.push(bar);
    const leftFinial = new THREE.ConeGeometry(0.068, 0.16, 6);
    leftFinial.rotateZ(Math.PI / 2);
    leftFinial.translate(-0.63, 0, 0);
    parts.push(leftFinial);
    const rightFinial = new THREE.ConeGeometry(0.068, 0.16, 6);
    rightFinial.rotateZ(-Math.PI / 2);
    rightFinial.translate(0.63, 0, 0);
    parts.push(rightFinial);
    const merged = mergeSimpleGeometries(parts);
    return this.trackGeometry(merged);
  }

  private createLancetArchGeometry(): THREE.ExtrudeGeometry {
    const shape = new THREE.Shape();
    shape.moveTo(-0.46, 0);
    shape.lineTo(0.46, 0);
    shape.lineTo(0.46, 1.55);
    shape.quadraticCurveTo(0.42, 2.08, 0, 2.48);
    shape.quadraticCurveTo(-0.42, 2.08, -0.46, 1.55);
    shape.closePath();
    const geometry = new THREE.ExtrudeGeometry(shape, {
      depth: 0.09,
      bevelEnabled: false,
      curveSegments: 6,
    });
    geometry.translate(0, 0, -0.045);
    scaleGeometryUv(geometry, 1 / TILE_SIZE, 1 / TILE_SIZE);
    geometry.computeVertexNormals();
    return this.trackGeometry(geometry);
  }

  private createViaductArchGeometry(): THREE.ExtrudeGeometry {
    // Inverted gothic arch frame spanning between viaduct piers.
    const shape = new THREE.Shape();
    shape.moveTo(-3.2, 0);
    shape.lineTo(-3.2, 7.2);
    shape.lineTo(3.2, 7.2);
    shape.lineTo(3.2, 0);
    shape.lineTo(2.55, 0);
    shape.lineTo(2.55, 2.75);
    shape.quadraticCurveTo(2.3, 4.75, 0, 5.72);
    shape.quadraticCurveTo(-2.3, 4.75, -2.55, 2.75);
    shape.lineTo(-2.55, 0);
    shape.closePath();
    const geometry = new THREE.ExtrudeGeometry(shape, {
      depth: 0.85,
      bevelEnabled: false,
      curveSegments: 8,
    });
    geometry.translate(0, 0, -0.425);
    scaleGeometryUv(geometry, 1 / TILE_SIZE, 1 / TILE_SIZE);
    geometry.computeVertexNormals();
    return this.trackGeometry(geometry);
  }

  private createArenaArchGeometry(): THREE.ExtrudeGeometry {
    // Ruined pointed arch lintel with a jagged broken upper profile.
    const shape = new THREE.Shape();
    shape.moveTo(-3.9, 0);
    shape.lineTo(-3.9, 2.32);
    shape.lineTo(-3.15, 2.58);
    shape.lineTo(-2.1, 2.36);
    shape.lineTo(-0.72, 2.6);
    shape.lineTo(0.88, 2.38);
    shape.lineTo(2.35, 2.56);
    shape.lineTo(3.9, 2.3);
    shape.lineTo(3.9, 0);
    shape.lineTo(3.0, 0);
    shape.lineTo(3.0, 0.55);
    shape.quadraticCurveTo(2.72, 1.62, 0, 2.06);
    shape.quadraticCurveTo(-2.72, 1.62, -3.0, 0.55);
    shape.lineTo(-3.0, 0);
    shape.closePath();
    const geometry = new THREE.ExtrudeGeometry(shape, {
      depth: 0.55,
      bevelEnabled: false,
      curveSegments: 8,
    });
    geometry.translate(0, 0, -0.275);
    scaleGeometryUv(geometry, 1 / TILE_SIZE, 1 / TILE_SIZE);
    geometry.computeVertexNormals();
    return this.trackGeometry(geometry);
  }

  private createPineGeometry(): THREE.BufferGeometry {
    const tiers: readonly { radius: number; height: number; y: number }[] = [
      { radius: 0.2, height: 1.4, y: 0 },
      { radius: 1.12, height: 2.35, y: 0.85 },
      { radius: 0.88, height: 2.15, y: 2.2 },
      { radius: 0.62, height: 1.95, y: 3.35 },
      { radius: 0.36, height: 1.55, y: 4.4 },
    ];
    const parts: THREE.ConeGeometry[] = [];
    for (let i = 0; i < tiers.length; i++) {
      const tier = tiers[i];
      if (!tier) continue;
      const cone = new THREE.ConeGeometry(tier.radius, tier.height, 7, 1, false);
      cone.translate(0, tier.y + tier.height * 0.5, 0);
      parts.push(cone);
    }
    return this.trackGeometry(mergeSimpleGeometries(parts));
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

    // --- Repeated columns: courtyard pillars, bridge pinnacles, arena ring ---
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
          x: side * 4.95,
          y: 0,
          z,
          sx: 0.6,
          sy: 0.98,
          sz: 0.6,
        });
      }
    }

    interface ArenaColumnInfo {
      angle: number;
      height: number;
    }
    const arenaColumnAngles: number[] = [];
    const arenaColumnInfo: ArenaColumnInfo[] = [];
    const arenaRuinFloors = new Set<number>([1, 5, 9, 13]);
    const arenaColumnCount = 14;
    const arenaGapAngle = 0.28;
    const arenaColumnRadius = 18.45;
    const brokenColumnTransforms: TransformSpec[] = [];
    const brokenColumnGeometry = this.createBrokenColumnGeometry(columnGeometry);
    for (let i = 0; i < arenaColumnCount; i++) {
      const angle =
        arenaGapAngle +
        (i / (arenaColumnCount - 1)) * (TAU - arenaGapAngle * 2);
      arenaColumnAngles.push(angle);
      const broken = arenaRuinFloors.has(i);
      const sy = broken ? 1.12 + rand() * 0.3 : 1.52 + rand() * 0.28;
      const transform: TransformSpec = {
        x: Math.sin(angle) * arenaColumnRadius,
        y: 0,
        z: ARENA_CENTER_Z + Math.cos(angle) * arenaColumnRadius,
        sx: 0.72,
        sy,
        sz: 0.72,
        ry: angle + (rand() - 0.5) * 0.2,
      };
      if (broken) {
        brokenColumnTransforms.push(transform);
        arenaColumnInfo.push({ angle, height: 3.85 * sy });
      } else {
        columnTransforms.push(transform);
        arenaColumnInfo.push({ angle, height: 4.3 * sy });
      }
    }

    const columnMesh = new THREE.InstancedMesh(
      columnGeometry,
      stoneMaterial,
      columnTransforms.length,
    );
    columnMesh.name = 'GothicColumns';
    this.setInstances(columnMesh, columnTransforms);

    const brokenColumnMesh = new THREE.InstancedMesh(
      brokenColumnGeometry,
      stoneMaterial,
      brokenColumnTransforms.length,
    );
    brokenColumnMesh.name = 'BrokenGothicColumns';
    this.setInstances(brokenColumnMesh, brokenColumnTransforms);

    // --- Broken stone arch lintels linking the surviving arena pillars ---
    const arenaArchGeometry = this.createArenaArchGeometry();
    const arenaArchTransforms: TransformSpec[] = [];
    for (let i = 0; i < arenaColumnInfo.length - 1; i++) {
      const left = arenaColumnInfo[i];
      const right = arenaColumnInfo[i + 1];
      if (!left || !right) continue;
      if (arenaRuinFloors.has(i) || arenaRuinFloors.has(i + 1)) continue;
      if ((i + 1) % 5 === 3) continue;
      const midAngle = (left.angle + right.angle) * 0.5;
      arenaArchTransforms.push({
        x: Math.sin(midAngle) * arenaColumnRadius,
        y: 4.72 + rand() * 0.34,
        z: ARENA_CENTER_Z + Math.cos(midAngle) * arenaColumnRadius,
        sx: 0.93,
        sy: 0.9 + rand() * 0.12,
        sz: 1,
        ry: midAngle,
      });
    }
    const arenaArchMesh = new THREE.InstancedMesh(
      arenaArchGeometry,
      trimMaterial,
      arenaArchTransforms.length,
    );
    arenaArchMesh.name = 'ArenaBrokenArchLintels';
    this.setInstances(arenaArchMesh, arenaArchTransforms);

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

    // --- Battlements along the plaza, lane and courtyard walls ---
    const merlonTransforms: TransformSpec[] = [];
    for (let z = -9.2; z <= 7.5; z += 1.78) {
      for (let side = -1; side <= 1; side += 2) {
        merlonTransforms.push({
          x: side * 7.5,
          y: 3.08,
          z,
          sx: 1.05,
          sy: 0.78,
          sz: 2.0,
        });
      }
    }
    for (let x = -7.15; x <= 7.15; x += 1.7) {
      merlonTransforms.push({
        x,
        y: 4.26,
        z: 8.5,
        sx: 2.0,
        sy: 0.82,
        sz: 1.05,
      });
    }
    for (let z = -29.1; z <= -11.1; z += 1.82) {
      for (let side = -1; side <= 1; side += 2) {
        merlonTransforms.push({
          x: side * 5.5,
          y: 3.08,
          z,
          sx: 1.05,
          sy: 0.78,
          sz: 2.0,
        });
      }
    }
    for (let z = -57.2; z <= -30.8; z += 1.78) {
      for (let side = -1; side <= 1; side += 2) {
        merlonTransforms.push({
          x: side * 9.5,
          y: 3.28,
          z,
          sx: 1.12,
          sy: 0.8,
          sz: 2.1,
        });
      }
    }

    // --- Repeated parapet merlons on the arena rim ---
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

  private buildBridgeViaduct(): void {
    const stone = this.materials.ancientStone;
    const trim = this.materials.stoneTrim;
    const railX = 4.65;
    const bridgeCenterZ = -73;
    const bridgeLength = 30;
    const plinthTop = 0.36;

    const plinthGeometry = this.trackGeometry(
      createTiledBoxGeometry(0.92, plinthTop, bridgeLength),
    );
    const plinthSkirtGeometry = this.trackGeometry(
      createTiledBoxGeometry(1.04, 0.16, bridgeLength),
    );
    const handrailGeometry = this.trackGeometry(
      createTiledBoxGeometry(0.68, 0.17, bridgeLength),
    );
    const handrailCapGeometry = this.trackGeometry(
      createTiledBoxGeometry(0.78, 0.06, bridgeLength),
    );
    const balusterGeometry = this.createBalusterGeometry();
    const newelGeometry = this.trackGeometry(
      createTiledBoxGeometry(0.46, 1.24, 0.46),
    );
    newelGeometry.translate(0, 0.62, 0);
    const newelCapGeometry = this.trackGeometry(
      new THREE.ConeGeometry(0.38, 0.34, 4),
    );
    newelCapGeometry.rotateY(Math.PI / 4);
    newelCapGeometry.translate(0, 0.17, 0);

    for (let side = -1; side <= 1; side += 2) {
      this.addMesh(
        this.group,
        plinthSkirtGeometry,
        stone,
        side * (railX + 0.07),
        0.08,
        bridgeCenterZ,
        1,
        1,
        1,
        true,
        true,
      );
      this.addMesh(
        this.group,
        plinthGeometry,
        stone,
        side * (railX + 0.07),
        plinthTop * 0.5,
        bridgeCenterZ,
        1,
        1,
        1,
        true,
        true,
      );
      this.addMesh(
        this.group,
        handrailGeometry,
        trim,
        side * railX,
        0.995,
        bridgeCenterZ,
        1,
        1,
        1,
        true,
        true,
      );
      this.addMesh(
        this.group,
        handrailCapGeometry,
        trim,
        side * railX,
        1.11,
        bridgeCenterZ,
        1,
        1,
        1,
        true,
        true,
      );
    }

    const newelPositions = [-59.0, -64.0, -69.0, -74.0, -79.0, -84.0, -87.35];
    const balusterTransforms: TransformSpec[] = [];
    for (let side = -1; side <= 1; side += 2) {
      for (let z = -58.45; z >= -87.55; z -= 0.58) {
        let nearNewel = false;
        for (let n = 0; n < newelPositions.length; n++) {
          const nz = newelPositions[n];
          if (nz !== undefined && Math.abs(z - nz) < 0.34) {
            nearNewel = true;
            break;
          }
        }
        if (nearNewel) continue;
        balusterTransforms.push({
          x: side * railX,
          y: plinthTop,
          z,
          sx: 1,
          sy: 1,
          sz: 1,
        });
      }
    }
    const balusterMesh = new THREE.InstancedMesh(
      balusterGeometry,
      trim,
      balusterTransforms.length,
    );
    balusterMesh.name = 'BridgeBalusters';
    this.setInstances(balusterMesh, balusterTransforms);

    const newelTransforms: TransformSpec[] = [];
    const newelCapTransforms: TransformSpec[] = [];
    for (let side = -1; side <= 1; side += 2) {
      for (let i = 0; i < newelPositions.length; i++) {
        const z = newelPositions[i];
        if (z === undefined) continue;
        newelTransforms.push({
          x: side * railX,
          y: 0,
          z,
          sx: 1,
          sy: 1,
          sz: 1,
        });
        newelCapTransforms.push({
          x: side * railX,
          y: 1.24,
          z,
          sx: 1,
          sy: 1,
          sz: 1,
        });
      }
    }
    const newelMesh = new THREE.InstancedMesh(
      newelGeometry,
      stone,
      newelTransforms.length,
    );
    newelMesh.name = 'BridgeNewelPosts';
    this.setInstances(newelMesh, newelTransforms);
    const newelCapMesh = new THREE.InstancedMesh(
      newelCapGeometry,
      trim,
      newelCapTransforms.length,
    );
    newelCapMesh.name = 'BridgeNewelCaps';
    this.setInstances(newelCapMesh, newelCapTransforms);

    // --- Under-deck viaduct: massive piers, gothic arches and deck beams ---
    const pierGeometry = this.trackGeometry(
      createTaperedBoxGeometry(2.7, 2.7, 1.45, 1.45, 17.6),
    );
    const pierBaseGeometry = this.trackGeometry(
      createTiledBoxGeometry(3.15, 1.4, 3.15),
    );
    const pierCapGeometry = this.trackGeometry(
      createTiledBoxGeometry(1.85, 0.55, 1.85),
    );
    const viaductArchGeometry = this.createViaductArchGeometry();
    const bridgeBeamGeometry = this.trackGeometry(
      createTiledBoxGeometry(1.02, 0.45, bridgeLength),
    );

    for (let side = -1; side <= 1; side += 2) {
      this.addMesh(
        this.group,
        bridgeBeamGeometry,
        stone,
        side * (railX + 0.07),
        -0.725,
        bridgeCenterZ,
        1,
        1,
        1,
        true,
        true,
      );
    }

    const pierZ = [-60, -67, -74, -81, -87.5];
    const pierTransforms: TransformSpec[] = [];
    const pierBaseTransforms: TransformSpec[] = [];
    const pierCapTransforms: TransformSpec[] = [];
    for (let i = 0; i < pierZ.length; i++) {
      const z = pierZ[i];
      if (z === undefined) continue;
      for (let side = -1; side <= 1; side += 2) {
        const x = side * 3.2;
        pierTransforms.push({ x, y: -9.35, z, sx: 1, sy: 1, sz: 1 });
        pierBaseTransforms.push({ x, y: -17.3, z, sx: 1, sy: 1, sz: 1 });
        pierCapTransforms.push({ x, y: -0.85, z, sx: 1, sy: 1, sz: 1 });
      }
    }
    const pierMesh = new THREE.InstancedMesh(
      pierGeometry,
      stone,
      pierTransforms.length,
    );
    pierMesh.name = 'ViaductPiers';
    this.setInstances(pierMesh, pierTransforms);
    const pierBaseMesh = new THREE.InstancedMesh(
      pierBaseGeometry,
      stone,
      pierBaseTransforms.length,
    );
    pierBaseMesh.name = 'ViaductPierFootings';
    this.setInstances(pierBaseMesh, pierBaseTransforms);
    const pierCapMesh = new THREE.InstancedMesh(
      pierCapGeometry,
      trim,
      pierCapTransforms.length,
    );
    pierCapMesh.name = 'ViaductPierCaps';
    this.setInstances(pierCapMesh, pierCapTransforms);

    const bayCenters = [-63.5, -70.5, -77.5, -84.25];
    const archTransforms: TransformSpec[] = [];
    for (let i = 0; i < bayCenters.length; i++) {
      const z = bayCenters[i];
      if (z === undefined) continue;
      const widthScale = i === bayCenters.length - 1 ? 0.95 : 1;
      for (let side = -1; side <= 1; side += 2) {
        archTransforms.push({
          x: side * 3.2,
          y: -8.15,
          z,
          sx: widthScale,
          sy: 1,
          sz: 1,
          ry: Math.PI / 2,
        });
      }
    }
    const archMesh = new THREE.InstancedMesh(
      viaductArchGeometry,
      stone,
      archTransforms.length,
    );
    archMesh.name = 'ViaductGothicArches';
    this.setInstances(archMesh, archTransforms);
  }

  private buildArchitecturalDetails(): void {
    const stone = this.materials.ancientStone;
    const trim = this.materials.stoneTrim;

    // --- Stepped tapered stone buttresses on outer wall faces ---
    const buttressGeometry = this.createButtressGeometry();
    const buttressTransforms: TransformSpec[] = [];
    const addButtresses = (
      side: number,
      faceX: number,
      zList: readonly number[],
      sy: number,
    ): void => {
      const ry = side > 0 ? 0 : Math.PI;
      for (let i = 0; i < zList.length; i++) {
        const z = zList[i];
        if (z === undefined) continue;
        buttressTransforms.push({
          x: faceX,
          y: 0,
          z,
          sx: 1,
          sy,
          sz: 1,
          ry,
        });
      }
    };
    addButtresses(1, 8, [-8.2, -3.4, 1.4, 6.2], 1.02);
    addButtresses(-1, -8, [-8.2, -3.4, 1.4, 6.2], 1.02);
    const backButtressX = [-6.2, -2.1, 2.1, 6.2];
    for (let i = 0; i < backButtressX.length; i++) {
      const x = backButtressX[i];
      if (x === undefined) continue;
      buttressTransforms.push({
        x,
        y: 0,
        z: 9,
        sx: 1,
        sy: 1.26,
        sz: 1,
        ry: -Math.PI / 2,
      });
    }
    addButtresses(1, 6, [-12.2, -16.6, -21, -25.4, -29], 0.95);
    addButtresses(-1, -6, [-12.2, -16.6, -21, -25.4, -29], 0.95);
    addButtresses(1, 10, [-31.4, -36.2, -41, -45.8, -50.6, -55.8], 1.02);
    addButtresses(-1, -10, [-31.4, -36.2, -41, -45.8, -50.6, -55.8], 1.02);
    const buttressMesh = new THREE.InstancedMesh(
      buttressGeometry,
      stone,
      buttressTransforms.length,
    );
    buttressMesh.name = 'WallButtresses';
    this.setInstances(buttressMesh, buttressTransforms);

    // --- Shallow stepped engaged buttresses on interior wall faces ---
    const interiorButtressTransforms: TransformSpec[] = [];
    const addInteriorButtresses = (
      faceX: number,
      inwardRy: number,
      zList: readonly number[],
      wallHeight: number,
    ): void => {
      const sy = wallHeight / 3.38;
      for (let i = 0; i < zList.length; i++) {
        const z = zList[i];
        if (z === undefined) continue;
        interiorButtressTransforms.push({
          x: faceX,
          y: 0,
          z,
          sx: 0.19,
          sy,
          sz: 0.74,
          ry: inwardRy,
        });
      }
    };
    addInteriorButtresses(7, Math.PI, [-7.5, -3, 1.5, 6], 3);
    addInteriorButtresses(-7, 0, [-7.5, -3, 1.5, 6], 3);
    addInteriorButtresses(5, Math.PI, [-12.5, -17, -21.5, -26, -28.8], 3);
    addInteriorButtresses(-5, 0, [-12.5, -17, -21.5, -26, -28.8], 3);
    addInteriorButtresses(9, Math.PI, [-32, -38.5, -45, -51.5, -56.5], 3.2);
    addInteriorButtresses(-9, 0, [-32, -38.5, -45, -51.5, -56.5], 3.2);
    const backInteriorX = [-6, -2, 2, 6];
    for (let i = 0; i < backInteriorX.length; i++) {
      const x = backInteriorX[i];
      if (x === undefined) continue;
      interiorButtressTransforms.push({
        x,
        y: 0,
        z: 8,
        sx: 0.19,
        sy: 4.2 / 3.38,
        sz: 0.78,
        ry: Math.PI / 2,
      });
    }
    const interiorButtressMesh = new THREE.InstancedMesh(
      buttressGeometry,
      trim,
      interiorButtressTransforms.length,
    );
    interiorButtressMesh.name = 'InteriorEngagedButtresses';
    this.setInstances(interiorButtressMesh, interiorButtressTransforms);

    // --- Tattered burgundy cloth banners on courtyard pillars and fog gate ---
    const bannerGeometry = this.createBannerGeometry();
    const bannerRodGeometry = this.createBannerRodGeometry();
    const bannerTransforms: TransformSpec[] = [];
    const rodTransforms: TransformSpec[] = [];
    const addBanner = (x: number, y: number, z: number, ry: number): void => {
      bannerTransforms.push({ x, y, z, sx: 1, sy: 1, sz: 1, ry });
      rodTransforms.push({ x, y, z, sx: 1, sy: 1, sz: 1, ry });
    };
    const courtyardPillarZ = [-35.5, -52.5];
    for (let i = 0; i < courtyardPillarZ.length; i++) {
      const z = courtyardPillarZ[i];
      if (z === undefined) continue;
      addBanner(-5.35, 4.15, z, Math.PI / 2);
      addBanner(5.35, 4.15, z, Math.PI / 2);
    }
    addBanner(-3.75, 4.85, -87.25, 0);
    addBanner(3.75, 4.85, -87.25, 0);
    const bannerMesh = new THREE.InstancedMesh(
      bannerGeometry,
      this.materials.bannerCloth ?? this.materials.cloakBurgundy,
      bannerTransforms.length,
    );
    bannerMesh.name = 'TatteredBanners';
    this.setInstances(bannerMesh, bannerTransforms);
    const rodMesh = new THREE.InstancedMesh(
      bannerRodGeometry,
      this.materials.darkSteel,
      rodTransforms.length,
    );
    rodMesh.name = 'BannerRods';
    this.setInstances(rodMesh, rodTransforms);

    // --- Twin gothic fog-gate gatehouse towers with slate spires ---
    const slateMaterial = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: 0x39414d,
        metalness: 0.12,
        roughness: 0.74,
        envMapIntensity: 0.4,
      }),
    );
    const recessMaterial = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: 0x0b0f15,
        metalness: 0,
        roughness: 0.96,
      }),
    );
    const towerFoundationGeometry = this.trackGeometry(
      createTaperedBoxGeometry(3.5, 3.7, 2.75, 2.95, 18.2),
    );
    const towerPlinthGeometry = this.trackGeometry(
      createTiledBoxGeometry(3.0, 1.0, 3.2),
    );
    const towerBodyGeometry = this.trackGeometry(
      createTiledBoxGeometry(2.5, 8.8, 2.7),
    );
    const towerBandGeometry = this.trackGeometry(
      createTiledBoxGeometry(2.92, 0.55, 3.12),
    );
    const towerUpperGeometry = this.trackGeometry(
      createTiledBoxGeometry(2.15, 2.55, 2.35),
    );
    const towerCorniceGeometry = this.trackGeometry(
      createTiledBoxGeometry(2.55, 0.3, 2.75),
    );
    const towerWingGeometry = this.trackGeometry(
      createTiledBoxGeometry(1.0, 5.4, 1.9),
    );
    const spireGeometry = this.trackGeometry(
      new THREE.ConeGeometry(1, 1, 4),
    );
    spireGeometry.rotateY(Math.PI / 4);
    spireGeometry.translate(0, 0.5, 0);
    const finialGeometry = this.trackGeometry(
      new THREE.ConeGeometry(0.12, 0.68, 5),
    );
    finialGeometry.translate(0, 0.34, 0);

    const towerX = [-5.6, 5.6];
    const towerZ = -88.4;
    const towerFoundationTransforms: TransformSpec[] = [];
    const towerPlinthTransforms: TransformSpec[] = [];
    const towerBodyTransforms: TransformSpec[] = [];
    const towerBandTransforms: TransformSpec[] = [];
    const towerUpperTransforms: TransformSpec[] = [];
    const towerCorniceTransforms: TransformSpec[] = [];
    const towerWingTransforms: TransformSpec[] = [];
    const spireTransforms: TransformSpec[] = [];
    const finialTransforms: TransformSpec[] = [];
    const gateCrenelTransforms: TransformSpec[] = [];
    const lancetFrameTransforms: TransformSpec[] = [];
    const lancetRecessTransforms: TransformSpec[] = [];

    for (let t = 0; t < towerX.length; t++) {
      const tx = towerX[t];
      if (tx === undefined) continue;
      towerFoundationTransforms.push({
        x: tx,
        y: -9.1,
        z: towerZ,
        sx: 1,
        sy: 1,
        sz: 1,
      });
      towerPlinthTransforms.push({
        x: tx,
        y: 0.5,
        z: towerZ,
        sx: 1,
        sy: 1,
        sz: 1,
      });
      towerBodyTransforms.push({
        x: tx,
        y: 5.4,
        z: towerZ,
        sx: 1,
        sy: 1,
        sz: 1,
      });
      towerBandTransforms.push({
        x: tx,
        y: 10.05,
        z: towerZ,
        sx: 1,
        sy: 1,
        sz: 1,
      });
      towerUpperTransforms.push({
        x: tx,
        y: 11.6,
        z: towerZ,
        sx: 1,
        sy: 1,
        sz: 1,
      });
      towerCorniceTransforms.push({
        x: tx,
        y: 13.025,
        z: towerZ,
        sx: 1,
        sy: 1,
        sz: 1,
      });
      towerWingTransforms.push({
        x: tx > 0 ? 4.05 : -4.05,
        y: 2.7,
        z: towerZ - 0.05,
        sx: 1,
        sy: 1,
        sz: 1,
      });
      spireTransforms.push({
        x: tx,
        y: 13.1,
        z: towerZ,
        sx: 1.92,
        sy: 4.9,
        sz: 1.92,
      });
      finialTransforms.push({
        x: tx,
        y: 17.92,
        z: towerZ,
        sx: 1,
        sy: 1,
        sz: 1,
      });

      const frontZ = towerZ + 1.35;
      for (let level = 0; level < 2; level++) {
        const ly = level === 0 ? 3.2 : 6.85;
        lancetFrameTransforms.push({
          x: tx,
          y: ly,
          z: frontZ + 0.04,
          sx: 1.12,
          sy: 1.13,
          sz: 1,
        });
        lancetRecessTransforms.push({
          x: tx,
          y: ly + 0.06,
          z: frontZ + 0.07,
          sx: 0.94,
          sy: 0.96,
          sz: 1,
        });
      }
      const innerDir = tx > 0 ? -1 : 1;
      const innerFaceX = tx + innerDir * 1.25;
      const innerRy = innerDir * (Math.PI / 2);
      lancetFrameTransforms.push({
        x: innerFaceX + innerDir * 0.04,
        y: 3.75,
        z: towerZ,
        sx: 1.1,
        sy: 1.1,
        sz: 1,
        ry: innerRy,
      });
      lancetRecessTransforms.push({
        x: innerFaceX + innerDir * 0.07,
        y: 3.81,
        z: towerZ,
        sx: 0.93,
        sy: 0.94,
        sz: 1,
        ry: innerRy,
      });

      const localX = [-0.82, -0.27, 0.28, 0.83];
      for (let i = 0; i < localX.length; i++) {
        const ox = localX[i];
        if (ox === undefined) continue;
        for (let side = -1; side <= 1; side += 2) {
          gateCrenelTransforms.push({
            x: tx + ox,
            y: 13.17,
            z: towerZ + side * 1.08,
            sx: 1,
            sy: 0.72,
            sz: 1,
          });
        }
      }
      const localZ = [-0.64, 0, 0.64];
      for (let i = 0; i < localZ.length; i++) {
        const oz = localZ[i];
        if (oz === undefined) continue;
        for (let side = -1; side <= 1; side += 2) {
          gateCrenelTransforms.push({
            x: tx + side * 0.94,
            y: 13.17,
            z: towerZ + oz,
            sx: 1,
            sy: 0.72,
            sz: 1,
          });
        }
      }
    }

    const towerFoundationMesh = new THREE.InstancedMesh(
      towerFoundationGeometry,
      stone,
      towerFoundationTransforms.length,
    );
    towerFoundationMesh.name = 'GatehouseTowerFoundations';
    this.setInstances(towerFoundationMesh, towerFoundationTransforms);
    const towerPlinthMesh = new THREE.InstancedMesh(
      towerPlinthGeometry,
      stone,
      towerPlinthTransforms.length,
    );
    towerPlinthMesh.name = 'GatehouseTowerPlinths';
    this.setInstances(towerPlinthMesh, towerPlinthTransforms);
    const towerBodyMesh = new THREE.InstancedMesh(
      towerBodyGeometry,
      stone,
      towerBodyTransforms.length,
    );
    towerBodyMesh.name = 'GatehouseTowerBodies';
    this.setInstances(towerBodyMesh, towerBodyTransforms);
    const towerBandMesh = new THREE.InstancedMesh(
      towerBandGeometry,
      trim,
      towerBandTransforms.length,
    );
    towerBandMesh.name = 'GatehouseTowerBands';
    this.setInstances(towerBandMesh, towerBandTransforms);
    const towerUpperMesh = new THREE.InstancedMesh(
      towerUpperGeometry,
      stone,
      towerUpperTransforms.length,
    );
    towerUpperMesh.name = 'GatehouseTowerBelfries';
    this.setInstances(towerUpperMesh, towerUpperTransforms);
    const towerCorniceMesh = new THREE.InstancedMesh(
      towerCorniceGeometry,
      trim,
      towerCorniceTransforms.length,
    );
    towerCorniceMesh.name = 'GatehouseTowerCornices';
    this.setInstances(towerCorniceMesh, towerCorniceTransforms);
    const towerWingMesh = new THREE.InstancedMesh(
      towerWingGeometry,
      stone,
      towerWingTransforms.length,
    );
    towerWingMesh.name = 'GatehouseWings';
    this.setInstances(towerWingMesh, towerWingTransforms);
    const slateSpireMesh = new THREE.InstancedMesh(
      spireGeometry,
      slateMaterial,
      spireTransforms.length,
    );
    slateSpireMesh.name = 'GatehouseSlateSpires';
    this.setInstances(slateSpireMesh, spireTransforms);
    const finialMesh = new THREE.InstancedMesh(
      finialGeometry,
      this.materials.darkSteel,
      finialTransforms.length,
    );
    finialMesh.name = 'GatehouseSpireFinials';
    this.setInstances(finialMesh, finialTransforms);

    const gateCrenelGeometry = this.trackGeometry(
      new THREE.CylinderGeometry(0.22, 0.3, 0.72, 4, 1),
    );
    gateCrenelGeometry.rotateY(Math.PI / 4);
    gateCrenelGeometry.translate(0, 0.36, 0);
    const gateCrenelMesh = new THREE.InstancedMesh(
      gateCrenelGeometry,
      stone,
      gateCrenelTransforms.length,
    );
    gateCrenelMesh.name = 'GatehouseCrenellations';
    this.setInstances(gateCrenelMesh, gateCrenelTransforms);

    const lancetGeometry = this.createLancetArchGeometry();
    const lancetFrameMesh = new THREE.InstancedMesh(
      lancetGeometry,
      trim,
      lancetFrameTransforms.length,
    );
    lancetFrameMesh.name = 'GatehouseLancetFrames';
    this.setInstances(lancetFrameMesh, lancetFrameTransforms);
    const lancetRecessMesh = new THREE.InstancedMesh(
      lancetGeometry,
      recessMaterial,
      lancetRecessTransforms.length,
    );
    lancetRecessMesh.name = 'GatehouseLancetRecesses';
    this.setInstances(lancetRecessMesh, lancetRecessTransforms);
  }

  private buildBackdrop(): void {
    const valleyGeometry = this.trackGeometry(
      new THREE.PlaneGeometry(380, 380, 44, 44),
    );
    valleyGeometry.rotateX(-Math.PI / 2);
    const valleyPos = valleyGeometry.getAttribute(
      'position',
    ) as THREE.BufferAttribute;
    for (let i = 0; i < valleyPos.count; i++) {
      const x = valleyPos.getX(i);
      const z = valleyPos.getZ(i);
      valleyPos.setY(
        i,
        0.22 * Math.sin(x * 0.085) +
          0.18 * Math.cos(z * 0.065) +
          0.1 * Math.sin((x + z) * 0.14),
      );
    }
    valleyPos.needsUpdate = true;
    valleyGeometry.computeVertexNormals();
    const valleyMaterial = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: 0x444e5c,
        metalness: 0,
        roughness: 1,
      }),
    );
    const valley = this.addMesh(
      this.group,
      valleyGeometry,
      valleyMaterial,
      0,
      VALLEY_Y,
      -78,
      1,
      1,
      1,
      false,
      false,
    );
    valley.name = 'MistValleyFloor';

    // --- Vertex-colored jagged mountain ridges surrounding the whole route ---
    const xMin = -152;
    const xMax = 152;
    const zMin = -238;
    const zMax = 32;
    const nx = 92;
    const nz = 84;
    const cols = nx + 1;
    const rows = nz + 1;
    const positions = new Float32Array(cols * rows * 3);
    const colors = new Float32Array(cols * rows * 3);
    const indices: number[] = [];
    const darkSlate = new THREE.Color(0x29313c);
    const midSlate = new THREE.Color(0x44505f);
    const highSlate = new THREE.Color(0x768494);
    const paleSlate = new THREE.Color(0xa4b0bf);
    const scratchColor = new THREE.Color();
    let p = 0;
    let c = 0;
    for (let row = 0; row < rows; row++) {
      const z = zMin + ((zMax - zMin) * row) / nz;
      for (let col = 0; col < cols; col++) {
        const x = xMin + ((xMax - xMin) * col) / nx;
        const mh = mountainHeightAt(x, z);
        positions[p++] = x;
        positions[p++] = terrainVisualHeightAt(x, z);
        positions[p++] = z;
        const variation =
          (valueNoise2D(x * 0.21, z * 0.19, 21.3) - 0.5) * 0.14;
        const hNorm = Math.min(
          1,
          Math.max(0, mh / 38 + variation),
        );
        if (hNorm < 0.48) {
          scratchColor.copy(darkSlate).lerp(midSlate, hNorm / 0.48);
        } else if (hNorm < 0.8) {
          scratchColor
            .copy(midSlate)
            .lerp(highSlate, (hNorm - 0.48) / 0.32);
        } else {
          scratchColor
            .copy(highSlate)
            .lerp(paleSlate, (hNorm - 0.8) / 0.2);
        }
        colors[c++] = scratchColor.r;
        colors[c++] = scratchColor.g;
        colors[c++] = scratchColor.b;
      }
    }
    for (let row = 0; row < nz; row++) {
      for (let col = 0; col < nx; col++) {
        const a = row * cols + col;
        const b = a + 1;
        const d = a + cols;
        const e = d + 1;
        indices.push(a, d, b, b, d, e);
      }
    }
    const mountainGeometry = this.trackGeometry(new THREE.BufferGeometry());
    mountainGeometry.setAttribute(
      'position',
      new THREE.BufferAttribute(positions, 3),
    );
    mountainGeometry.setAttribute(
      'color',
      new THREE.BufferAttribute(colors, 3),
    );
    mountainGeometry.setIndex(indices);
    mountainGeometry.computeVertexNormals();
    const mountainMaterial = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        vertexColors: true,
        metalness: 0,
        roughness: 0.96,
        flatShading: true,
      }),
    );
    const mountain = new THREE.Mesh(mountainGeometry, mountainMaterial);
    mountain.name = 'MountainRidges';
    mountain.castShadow = false;
    mountain.receiveShadow = false;
    this.group.add(mountain);

    // --- Distant pine forest across the valley and lower slopes (one draw call) ---
    const pineGeometry = this.createPineGeometry();
    const pineMaterial = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: 0x1f2a2c,
        metalness: 0,
        roughness: 0.94,
      }),
    );
    const pineTransforms: TransformSpec[] = [];
    const pineRand = mulberry32(0x71e5);
    let valleyPines = 0;
    let pineAttempts = 0;
    while (valleyPines < 70 && pineAttempts < 600) {
      pineAttempts++;
      const side = pineRand() < 0.5 ? -1 : 1;
      const x = side * (13 + pineRand() * 20);
      const z = 24 - pineRand() * 172;
      const dx = x;
      const dz = z - ARENA_CENTER_Z;
      if (dx * dx + dz * dz < 20.5 * 20.5) continue;
      const scale = 0.8 + pineRand() * 0.75;
      pineTransforms.push({
        x,
        y: VALLEY_Y - 0.2,
        z,
        sx: scale,
        sy: scale * (0.9 + pineRand() * 0.45),
        sz: scale,
        ry: pineRand() * TAU,
      });
      valleyPines++;
    }
    let slopePines = 0;
    let slopeAttempts = 0;
    while (slopePines < 150 && slopeAttempts < 4500) {
      slopeAttempts++;
      const side = pineRand() < 0.5 ? -1 : 1;
      const x = side * (38 + pineRand() * 74);
      const z = 28 - pineRand() * 240;
      const mh = mountainHeightAt(x, z);
      if (mh < 0.8 || mh > 21) continue;
      const scale = 0.85 + pineRand() * 0.95;
      pineTransforms.push({
        x,
        y: terrainVisualHeightAt(x, z) - 0.15,
        z,
        sx: scale,
        sy: scale * (0.9 + pineRand() * 0.5),
        sz: scale,
        ry: pineRand() * TAU,
      });
      slopePines++;
    }
    const pineMesh = new THREE.InstancedMesh(
      pineGeometry,
      pineMaterial,
      pineTransforms.length,
    );
    pineMesh.name = 'DistantPineForest';
    this.setInstances(pineMesh, pineTransforms);
    pineMesh.castShadow = false;
    pineMesh.receiveShadow = false;

    // --- Distant ruined gothic citadel silhouettes flanking the eclipse ---
    const citadelStone = this.materials.ancientStone.clone();
    citadelStone.color.setHex(0x667181);
    citadelStone.name = 'DistantCitadelStone';
    this.trackMaterial(citadelStone);
    const citadelSlate = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: 0x2f3743,
        metalness: 0.12,
        roughness: 0.82,
      }),
    );
    const citadelTowerGeometry = this.trackGeometry(
      createTiledBoxGeometry(3.2, 14, 3.2),
    );
    citadelTowerGeometry.translate(0, 7, 0);
    const citadelNaveGeometry = this.trackGeometry(
      createTiledBoxGeometry(6, 8, 18),
    );
    citadelNaveGeometry.translate(0, 4, 0);
    const citadelSpireGeometry = this.trackGeometry(
      new THREE.ConeGeometry(1, 1, 4),
    );
    citadelSpireGeometry.rotateY(Math.PI / 4);
    citadelSpireGeometry.translate(0, 0.5, 0);

    const citadelTowerTransforms: TransformSpec[] = [];
    const citadelNaveTransforms: TransformSpec[] = [];
    const citadelSpireTransforms: TransformSpec[] = [];
    const citadelSides = [-1, 1];
    for (let s = 0; s < citadelSides.length; s++) {
      const side = citadelSides[s];
      if (side === undefined) continue;
      const centerX = side * 52;
      const centerZ = -183;
      const baseY = terrainVisualHeightAt(centerX, centerZ) - 4.0;
      citadelNaveTransforms.push({
        x: side * 51,
        y: baseY,
        z: -184,
        sx: 1,
        sy: 1.05,
        sz: 1,
      });
      // Central crossing tower.
      const crossingHeight = 14 * 1.55;
      citadelTowerTransforms.push({
        x: side * 51,
        y: baseY,
        z: -183,
        sx: 1.02,
        sy: 1.55,
        sz: 1.02,
      });
      citadelSpireTransforms.push({
        x: side * 51,
        y: baseY + crossingHeight,
        z: -183,
        sx: 1.75,
        sy: 7.6,
        sz: 1.75,
      });
      // Twin facade towers with tall pitched spires.
      const facadeTowers: readonly (readonly [number, number])[] = [
        [45.5, 1.32],
        [56.5, 1.14],
      ];
      for (let f = 0; f < facadeTowers.length; f++) {
        const spec = facadeTowers[f];
        if (!spec) continue;
        const fx = side * spec[0];
        const sy = spec[1];
        citadelTowerTransforms.push({
          x: fx,
          y: baseY,
          z: -175,
          sx: 0.86,
          sy,
          sz: 0.86,
        });
        citadelSpireTransforms.push({
          x: fx,
          y: baseY + 14 * sy,
          z: -175,
          sx: 1.4,
          sy: 7.4 + f * 1.2,
          sz: 1.4,
        });
      }
      // Rear apse tower.
      citadelTowerTransforms.push({
        x: side * 51.5,
        y: baseY,
        z: -192,
        sx: 0.88,
        sy: 1.02,
        sz: 0.88,
      });
      citadelSpireTransforms.push({
        x: side * 51.5,
        y: baseY + 14 * 1.02,
        z: -192,
        sx: 1.18,
        sy: 5.4,
        sz: 1.18,
      });
      // Side chapel towers; one is left roofless as a ruin.
      citadelTowerTransforms.push({
        x: side * 40.5,
        y: baseY,
        z: -186,
        sx: 0.72,
        sy: 0.78,
        sz: 0.72,
      });
      citadelSpireTransforms.push({
        x: side * 40.5,
        y: baseY + 14 * 0.78,
        z: -186,
        sx: 1.0,
        sy: 4.1,
        sz: 1.0,
      });
      citadelTowerTransforms.push({
        x: side * 62,
        y: baseY,
        z: -187,
        sx: 0.68,
        sy: 0.7,
        sz: 0.68,
      });
      // Nave roof pinnacles.
      const pinnacleX = [side * 51 - 2.5, side * 51 + 2.5];
      const pinnacleZ = [-177, -190.5];
      for (let px = 0; px < pinnacleX.length; px++) {
        for (let pz = 0; pz < pinnacleZ.length; pz++) {
          const x = pinnacleX[px];
          const z = pinnacleZ[pz];
          if (x === undefined || z === undefined) continue;
          citadelSpireTransforms.push({
            x,
            y: baseY + 8 * 1.05 - 0.2,
            z,
            sx: 0.42,
            sy: 3.6 + ((px + pz) % 2) * 0.8,
            sz: 0.42,
          });
        }
      }
    }
    const citadelTowerMesh = new THREE.InstancedMesh(
      citadelTowerGeometry,
      citadelStone,
      citadelTowerTransforms.length,
    );
    citadelTowerMesh.name = 'DistantCitadelTowers';
    this.setInstances(citadelTowerMesh, citadelTowerTransforms);
    citadelTowerMesh.castShadow = false;
    citadelTowerMesh.receiveShadow = false;
    const citadelNaveMesh = new THREE.InstancedMesh(
      citadelNaveGeometry,
      citadelStone,
      citadelNaveTransforms.length,
    );
    citadelNaveMesh.name = 'DistantCitadelNaves';
    this.setInstances(citadelNaveMesh, citadelNaveTransforms);
    citadelNaveMesh.castShadow = false;
    citadelNaveMesh.receiveShadow = false;
    const citadelSpireMesh = new THREE.InstancedMesh(
      citadelSpireGeometry,
      citadelSlate,
      citadelSpireTransforms.length,
    );
    citadelSpireMesh.name = 'DistantCitadelSpires';
    this.setInstances(citadelSpireMesh, citadelSpireTransforms);
    citadelSpireMesh.castShadow = false;
    citadelSpireMesh.receiveShadow = false;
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

    // Sculpted rough volcanic ash mound + ring of jagged hearth stones + glowing coal bed.
    const moundGeo = this.trackGeometry(new THREE.SphereGeometry(0.95, 18, 10, 0, TAU, 0, Math.PI * 0.52));
    const mPos = moundGeo.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < mPos.count; i++) {
      const mx = mPos.getX(i);
      const my = mPos.getY(i);
      const mz = mPos.getZ(i);
      const bump = 1 + Math.sin(mx * 7.3 + mz * 5.1) * 0.08 + Math.cos(mz * 9.4 - mx * 3.8) * 0.06;
      mPos.setXYZ(i, mx * bump, my * 0.28 * bump, mz * bump);
    }
    mPos.needsUpdate = true;
    moundGeo.computeVertexNormals();
    this.addMesh(bonfire, moundGeo, ashPileMaterial, 0, -0.02, 0, 1, 1, 1, false, true);

    const ringStoneGeo = this.trackGeometry(new THREE.DodecahedronGeometry(0.18, 0));
    const stoneCount = 11;
    for (let i = 0; i < stoneCount; i++) {
      const ang = (i / stoneCount) * TAU + (i % 2) * 0.14;
      const rad = 0.72 + Math.sin(i * 2.7) * 0.08;
      const st = this.addMesh(
        bonfire,
        ringStoneGeo,
        this.materials.ancientStone,
        Math.cos(ang) * rad,
        0.07,
        Math.sin(ang) * rad,
        1.1 + (i % 3) * 0.18,
        0.65 + (i % 2) * 0.2,
        0.95,
        true,
        true,
      );
      st.rotation.set(i * 0.6, ang, i * 0.4);
    }

    const coalMat = this.materials.coalBed ?? this.materials.emberGlow;
    const emberBed = this.trackGeometry(new THREE.SphereGeometry(0.46, 14, 8, 0, TAU, 0, Math.PI * 0.52));
    this.addMesh(bonfire, emberBed, coalMat, 0, 0.08, 0, 1.0, 0.36, 1.0, false, false);

    // Scattered charred glowing coals.
    const emberOffsets: readonly (readonly [number, number, number])[] = [
      [0.28, 0.14, 0.16],
      [-0.24, 0.14, 0.22],
      [0.14, 0.15, -0.3],
      [-0.3, 0.13, -0.12],
      [0.02, 0.16, 0.24],
    ];
    for (let i = 0; i < emberOffsets.length; i++) {
      const offset = emberOffsets[i];
      if (!offset) continue;
      const ember = this.addMesh(
        bonfire,
        ringStoneGeo,
        coalMat,
        offset[0],
        offset[1],
        offset[2],
        0.48,
        0.34,
        0.42,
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

    // Volumetric shader flames (emissive + bloom; no lights created here).
    this.addFlameTongue(bonfire, flameCone, flameMaterial, 0, 0.16, 0, 0.42, 1.25, 0, 3.8);
    this.addFlameTongue(
      bonfire,
      flameCone,
      flameCoreMaterial,
      0.03,
      0.18,
      0.02,
      0.26,
      0.92,
      1.9,
      4.6,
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

    // Weathered oak rack frame with tiled PBR UVs & forged iron collars.
    const baseGeo = this.trackGeometry(createTiledBoxGeometry(1.74, 0.18, 0.62, 1.1));
    const postGeo = this.trackGeometry(createTiledBoxGeometry(0.14, 1.5, 0.14, 0.9));
    const topBarGeo = this.trackGeometry(createTiledBoxGeometry(1.76, 0.14, 0.18, 1.1));
    const midBarGeo = this.trackGeometry(createTiledBoxGeometry(1.52, 0.1, 0.12, 1.0));
    this.addMesh(rack, baseGeo, wood, 0, 0.09, 0, 1, 1, 1);
    this.addMesh(rack, postGeo, wood, -0.72, 0.82, 0, 1, 1, 1);
    this.addMesh(rack, postGeo, wood, 0.72, 0.82, 0, 1, 1, 1);
    this.addMesh(rack, topBarGeo, wood, 0, 1.58, 0, 1, 1, 1);
    this.addMesh(rack, midBarGeo, wood, 0, 0.56, 0.17, 1, 1, 1);
    // Forged dark-iron bracket collars reinforcing joints.
    this.addMesh(rack, unitBox, darkSteel, -0.72, 1.54, 0, 0.17, 0.06, 0.2);
    this.addMesh(rack, unitBox, darkSteel, 0.72, 1.54, 0, 0.17, 0.06, 0.2);
    this.addMesh(rack, unitBox, darkSteel, -0.72, 0.2, 0, 0.18, 0.06, 0.18);
    this.addMesh(rack, unitBox, darkSteel, 0.72, 0.2, 0, 0.18, 0.06, 0.18);
    this.addMesh(rack, unitBox, darkSteel, -0.72, 0.56, 0.17, 0.16, 0.12, 0.15);
    this.addMesh(rack, unitBox, darkSteel, 0.72, 0.56, 0.17, 0.16, 0.12, 0.15);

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
    const rimGeometry = this.trackGeometry(
      new THREE.TorusGeometry(0.47, 0.045, 6, 12),
    );
    rimGeometry.rotateX(Math.PI / 2);
    const brazierPositions: readonly (readonly [number, number, number])[] = [
      [-7.5, 0, -44],
      [3.6, 0, -72],
      [-3.8, 0, -86.2],
      [3.8, 0, -86.2],
      [-5.2, 0, -94.5],
      [5.2, 0, -94.5],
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
        rimGeometry,
        this.materials.darkSteel,
        0,
        1.42,
        0,
        1,
        1,
        1,
      );
      const coalMat = this.materials.coalBed ?? this.materials.emberGlow;
      const brazierCoalGeo = this.trackGeometry(
        new THREE.SphereGeometry(0.41, 12, 6, 0, TAU, 0, Math.PI * 0.5),
      );
      this.addMesh(
        brazier,
        brazierCoalGeo,
        coalMat,
        0,
        1.35,
        0,
        1,
        0.34,
        1,
        false,
        false,
      );

      const basePhase = i * 2.3 + 1.1;
      this.addFlameTongue(
        brazier,
        flameCone,
        flameMaterial,
        0,
        1.39,
        0,
        0.34,
        0.92,
        basePhase,
        4.1,
      );
      this.addFlameTongue(
        brazier,
        flameCone,
        flameCoreMaterial,
        0.02,
        1.41,
        -0.02,
        0.2,
        0.68,
        basePhase + 1.4,
        4.9,
      );
    }
  }

  private buildDestructibleProps(
    unitBox: THREE.BufferGeometry,
    _unitCylinder: THREE.BufferGeometry,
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

    const crateBodyGeo = this.trackGeometry(createTiledBoxGeometry(0.84, 0.84, 0.84, 0.92));
    const crateBraceGeo = this.trackGeometry(createTiledBoxGeometry(0.09, 1.0, 0.045, 0.92));
    const candelabraShaftGeo = this.trackGeometry(
      new THREE.LatheGeometry(
        [
          new THREE.Vector2(0.001, 0),
          new THREE.Vector2(0.28, 0),
          new THREE.Vector2(0.26, 0.06),
          new THREE.Vector2(0.18, 0.12),
          new THREE.Vector2(0.075, 0.2),
          new THREE.Vector2(0.048, 0.52),
          new THREE.Vector2(0.072, 0.62),
          new THREE.Vector2(0.046, 0.72),
          new THREE.Vector2(0.042, 1.18),
          new THREE.Vector2(0.068, 1.26),
          new THREE.Vector2(0.04, 1.34),
          new THREE.Vector2(0.044, 1.48),
          new THREE.Vector2(0.001, 1.48),
        ],
        12,
      ),
    );
    const candelabraArmGeo = this.trackGeometry(
      new THREE.TorusGeometry(0.26, 0.024, 6, 12, Math.PI),
    );
    candelabraArmGeo.rotateZ(Math.PI);
    const dripPanGeo = this.trackGeometry(
      new THREE.CylinderGeometry(0.095, 0.045, 0.04, 10),
    );
    const waxCandleGeo = this.trackGeometry(
      new THREE.CylinderGeometry(0.028, 0.033, 0.2, 8),
    );
    const waxMaterial = this.trackMaterial(
      new THREE.MeshStandardMaterial({
        color: 0xd9cbb0,
        roughness: 0.72,
        metalness: 0.0,
        envMapIntensity: 0.35,
      }),
    );

    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i];
      if (!spec) continue;
      const propGroup = new THREE.Group();
      propGroup.name = `Destructible_${spec.kind}_${i + 1}`;
      propGroup.position.set(spec.x, 0, spec.z);
      propGroup.rotation.y = spec.rotationY;
      this.group.add(propGroup);

      if (spec.kind === 'crate') {
        // Real oak-plank PBR crate reinforced with forged iron corner straps.
        this.addMesh(propGroup, crateBodyGeo, this.materials.woodProp, 0, 0.42, 0, 1, 1, 1);
        // Iron perimeter bands & vertical corner angle irons.
        this.addMesh(propGroup, unitBox, this.materials.darkSteel, 0, 0.1, 0, 0.89, 0.06, 0.89);
        this.addMesh(propGroup, unitBox, this.materials.darkSteel, 0, 0.74, 0, 0.89, 0.06, 0.89);
        for (let sx = -1; sx <= 1; sx += 2) {
          for (let sz = -1; sz <= 1; sz += 2) {
            this.addMesh(
              propGroup,
              unitBox,
              this.materials.darkSteel,
              sx * 0.425,
              0.42,
              sz * 0.425,
              0.055,
              0.87,
              0.055,
            );
          }
        }
        // Weathered diagonal timber braces.
        const braceFront = this.addMesh(
          propGroup,
          crateBraceGeo,
          this.materials.woodProp,
          0,
          0.42,
          0.435,
          1,
          1,
          1,
        );
        braceFront.rotation.z = 0.78;
        const braceBack = this.addMesh(
          propGroup,
          crateBraceGeo,
          this.materials.woodProp,
          0,
          0.42,
          -0.435,
          1,
          1,
          1,
        );
        braceBack.rotation.z = -0.78;
        const braceSideR = this.addMesh(
          propGroup,
          crateBraceGeo,
          this.materials.woodProp,
          0.435,
          0.42,
          0,
          1,
          1,
          1,
        );
        braceSideR.rotation.y = Math.PI / 2;
        braceSideR.rotation.z = 0.78;
        const braceSideL = this.addMesh(
          propGroup,
          crateBraceGeo,
          this.materials.woodProp,
          -0.435,
          0.42,
          0,
          1,
          1,
          1,
        );
        braceSideL.rotation.y = Math.PI / 2;
        braceSideL.rotation.z = -0.78;
      } else {
        // Sculpted gothic wrought-iron candelabra with turned shaft, curved arms, ivory wax candles & shader flames.
        this.addMesh(propGroup, candelabraShaftGeo, this.materials.darkSteel, 0, 0, 0, 1, 1, 1);
        this.addMesh(propGroup, candelabraArmGeo, this.materials.darkSteel, 0, 1.48, 0, 1, 1, 1);
        const cupX = [-0.26, 0, 0.26];
        for (let c = 0; c < cupX.length; c++) {
          const cx = cupX[c];
          if (cx === undefined) continue;
          const cupY = cx === 0 ? 1.5 : 1.48;
          this.addMesh(
            propGroup,
            dripPanGeo,
            this.materials.darkSteel,
            cx,
            cupY,
            0,
            1,
            1,
            1,
          );
          const candleH = cx === 0 ? 1.15 : 0.92;
          this.addMesh(
            propGroup,
            waxCandleGeo,
            waxMaterial,
            cx,
            cupY + 0.02 + 0.1 * candleH,
            0,
            1,
            candleH,
            1,
          );
          this.addFlameTongue(
            propGroup,
            flameCone,
            flameMaterial,
            cx,
            cupY + 0.02 + 0.2 * candleH,
            0,
            0.055,
            0.16,
            i * 1.7 + c * 1.3,
            4.8,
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

  private createAshTexture(): THREE.Texture | null {
    if (typeof document === 'undefined') return null;
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.clearRect(0, 0, 64, 64);
    const gradient = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
    gradient.addColorStop(0, 'rgba(255,255,255,1)');
    gradient.addColorStop(0.45, 'rgba(255,255,255,0.65)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 64, 64);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.needsUpdate = true;
    this.ownedTextures.push(texture);
    return texture;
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

    const ashMap = this.createAshTexture();
    const material = this.trackMaterial(
      new THREE.PointsMaterial({
        color: 0xb0b8c4,
        size: 0.16,
        sizeAttenuation: true,
        map: ashMap,
        alphaTest: 0.01,
        transparent: true,
        opacity: 0.48,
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
