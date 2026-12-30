import * as THREE from 'three';
import {
  BOSS_CONSTANTS,
  PLAYER_CONSTANTS,
  clamp,
  clampDelta,
} from '../core/constants';
import type { DamagePayload, Vec3 } from '../core/types';
import type { EventBus } from '../core/events';
import type { VfxPools } from '../graphics/pools';

/**
 * Phase 2 crimson-eclipse magic system for «Надзиратель».
 *
 * Manages two pooled effects with zero dynamic THREE.Light instances:
 *  - 3 hovering crystalline crimson spears (gentle early homing)
 *  - 3 compact ground-fissure runes erupting into volumetric flame pillars
 *
 * All custom GLSL shaders are strictly NaN-safe (ascending smoothstep edges,
 * clamped pow bases, fog: false).
 */

const SPEAR_COUNT = BOSS_CONSTANTS.MAGIC_SPEARS.COUNT;
const SPEAR_SPEED = BOSS_CONSTANTS.MAGIC_SPEARS.SPEED;
const SPEAR_DAMAGE = BOSS_CONSTANTS.MAGIC_SPEARS.DAMAGE;
const SPEAR_HOMING_SEC = BOSS_CONSTANTS.MAGIC_SPEARS.HOMING_SEC;
const SPEAR_TURN_RATE = BOSS_CONSTANTS.MAGIC_SPEARS.HOMING_TURN_RATE;
const SPEAR_HIT_RADIUS = BOSS_CONSTANTS.MAGIC_SPEARS.HIT_RADIUS + PLAYER_CONSTANTS.RADIUS;
const SPEAR_MAX_LIFE = BOSS_CONSTANTS.MAGIC_SPEARS.MAX_LIFE_SEC;

const PILLAR_COUNT = BOSS_CONSTANTS.MAGIC_PILLARS.COUNT * 2; // pool supports STRIKE + REVERSE_STRIKE overlap
const PILLAR_TELEGRAPH_SEC = BOSS_CONSTANTS.MAGIC_PILLARS.TELEGRAPH_SEC;
const PILLAR_ERUPT_SEC = BOSS_CONSTANTS.MAGIC_PILLARS.ERUPT_SEC;
const PILLAR_RADIUS = BOSS_CONSTANTS.MAGIC_PILLARS.RADIUS;
const PILLAR_DAMAGE = BOSS_CONSTANTS.MAGIC_PILLARS.DAMAGE;
const BLAST_RADIUS = BOSS_CONSTANTS.PHASE2_TRANSITION.RADIUS;
const BLAST_DURATION_SEC = 0.62;

const SPEAR_SHOULDER_OFFSETS: readonly Vec3[] = [
  { x: -1.15, y: 3.15, z: 0.25 },
  { x: 0.0, y: 3.65, z: -0.05 },
  { x: 1.15, y: 3.15, z: 0.25 },
];

type SpearState = 'IDLE' | 'HOVER' | 'FLYING';
type PillarState = 'IDLE' | 'TELEGRAPH' | 'ERUPT';

interface SpearSlot {
  readonly mesh: THREE.Group;
  state: SpearState;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  life: number;
  sparkTimer: number;
}

interface PillarSlot {
  readonly runeMesh: THREE.Mesh;
  readonly runeMat: THREE.ShaderMaterial;
  readonly columnMesh: THREE.Mesh;
  readonly columnMat: THREE.ShaderMaterial;
  state: PillarState;
  x: number;
  z: number;
  elapsed: number;
  hitApplied: boolean;
  sparkTimer: number;
}

const RUNE_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const RUNE_FRAG = /* glsl */ `
uniform float uProgress;
uniform float uTime;
varying vec2 vUv;

void main() {
  vec2 centered = (vUv - 0.5) * 2.0;
  float r = length(centered);
  float angle = atan(centered.y, centered.x);

  float p = clamp(uProgress, 0.0, 1.0);
  float outerClip = 1.0 - smoothstep(0.92, 1.0, r);

  // Outer crimson ring + contracting inner warning ring.
  float outerRing = smoothstep(0.76, 0.85, r) * (1.0 - smoothstep(0.88, 0.96, r));
  float innerTarget = mix(0.86, 0.14, p);
  float innerRing = smoothstep(innerTarget - 0.08, innerTarget, r) *
                    (1.0 - smoothstep(innerTarget, innerTarget + 0.09, r));

  // Jagged radial cracks pulsing outward as eruption nears.
  float crackWave = abs(sin(angle * 5.0 + sin(r * 7.0 + uTime * 3.0) * 0.45));
  float cracks = (1.0 - smoothstep(0.0, 0.24, crackWave)) * (1.0 - smoothstep(0.15, 0.92, r));
  float core = 1.0 - smoothstep(0.0, 0.42, r);

  float intensity = (outerRing * 0.75 + innerRing * 1.15 + cracks * (0.45 + 0.75 * p) + core * (0.2 + 0.85 * p));
  float alpha = clamp(intensity * outerClip * (0.35 + 0.65 * p), 0.0, 0.95);
  if (alpha < 0.01) discard;

  vec3 darkCrimson = vec3(0.42, 0.03, 0.04);
  vec3 hotCore = vec3(1.45, 0.36, 0.12);
  vec3 col = mix(darkCrimson, hotCore, clamp(core * p + innerRing * 0.65 + cracks * 0.4, 0.0, 1.0));
  gl_FragColor = vec4(col, alpha);
}
`;

const PILLAR_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const PILLAR_FRAG = /* glsl */ `
uniform float uProgress;
uniform float uTime;
varying vec2 vUv;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

void main() {
  float p = clamp(uProgress, 0.0, 1.0);
  float rise = smoothstep(0.0, 0.16, p);
  float fade = 1.0 - smoothstep(0.42, 1.0, p);
  float heightClip = 1.0 - smoothstep(0.15, 0.98, vUv.y);
  float baseSoft = smoothstep(0.0, 0.08, vUv.y);

  float n1 = noise(vec2(vUv.x * 7.0, vUv.y * 5.0 - uTime * 9.5));
  float n2 = noise(vec2(vUv.x * 13.0 + 3.1, vUv.y * 10.0 - uTime * 15.0));
  float streaks = n1 * 0.62 + n2 * 0.38;

  float energy = pow(max(streaks * heightClip + (1.0 - vUv.y) * 0.35, 0.0001), 1.35);
  float alpha = clamp(energy * rise * fade * baseSoft * 1.45, 0.0, 1.0);
  if (alpha < 0.01) discard;

  vec3 ashRed = vec3(0.45, 0.03, 0.04);
  vec3 crimson = vec3(1.25, 0.16, 0.08);
  vec3 coreGold = vec3(1.75, 0.72, 0.25);
  vec3 col = mix(ashRed, crimson, clamp(energy * 1.15, 0.0, 1.0));
  col = mix(col, coreGold, smoothstep(0.68, 1.0, energy * (1.0 - vUv.y * 0.65)));
  gl_FragColor = vec4(col, alpha);
}
`;

const BLAST_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const BLAST_FRAG = /* glsl */ `
uniform float uProgress;
varying vec2 vUv;

void main() {
  float p = clamp(uProgress, 0.0, 1.0);
  float r = length((vUv - 0.5) * 2.0);
  float waveR = mix(0.08, 1.0, p);
  float band = smoothstep(waveR - 0.2, waveR, r) * (1.0 - smoothstep(waveR, waveR + 0.06, r));
  float innerGlow = (1.0 - smoothstep(0.0, waveR, r)) * (1.0 - p) * 0.45;
  float alpha = clamp((band * 1.15 + innerGlow) * (1.0 - smoothstep(0.35, 1.0, p)), 0.0, 1.0);
  if (alpha < 0.01) discard;
  vec3 col = mix(vec3(0.75, 0.06, 0.08), vec3(1.8, 0.48, 0.16), band);
  gl_FragColor = vec4(col, alpha);
}
`;

export class BossMagicSystem {
  readonly group = new THREE.Group();

  private readonly events: EventBus;
  private readonly pools: VfxPools;
  private readonly spears: SpearSlot[] = [];
  private readonly pillars: PillarSlot[] = [];
  private readonly blastMesh: THREE.Mesh;
  private readonly blastMat: THREE.ShaderMaterial;
  private blastActive = false;
  private blastElapsed = 0;
  private readonly ownedGeometries: THREE.BufferGeometry[] = [];
  private readonly ownedMaterials: THREE.Material[] = [];

  private readonly scratchForward = new THREE.Vector3();
  private readonly scratchDesired = new THREE.Vector3();
  private readonly scratchTarget = new THREE.Vector3();
  private readonly scratchVfx = new THREE.Vector3();
  private readonly scratchAxisZ = new THREE.Vector3(0, 0, 1);
  private readonly scratchQuat = new THREE.Quaternion();
  private readonly hitPayloadScratch: {
    amount: number;
    poiseDamage: number;
    guardBreaksShield: boolean;
    knockback: number;
    hitstopMs: number;
    sourcePos: Vec3;
    targetPos: Vec3;
    weaponId: undefined;
    isHeavy: boolean;
  } = {
    amount: 0,
    poiseDamage: 0,
    guardBreaksShield: false,
    knockback: 0,
    hitstopMs: 45,
    sourcePos: { x: 0, y: 0, z: 0 },
    targetPos: { x: 0, y: 0, z: 0 },
    weaponId: undefined,
    isHeavy: false,
  };

  private elapsedSec = 0;

  constructor(events: EventBus, pools: VfxPools) {
    this.events = events;
    this.pools = pools;
    this.group.name = 'BossMagicSystem';

    // Shared geometries/materials for spears.
    const coreGeo = new THREE.ConeGeometry(0.11, 1.15, 6);
    coreGeo.rotateX(Math.PI / 2);
    const haloGeo = new THREE.OctahedronGeometry(0.19, 0);
    haloGeo.scale(0.9, 0.9, 2.2);
    const coreMat = new THREE.MeshBasicMaterial({
      color: 0xffc878,
    });
    const haloMat = new THREE.MeshBasicMaterial({
      color: 0xc81822,
      transparent: true,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.ownedGeometries.push(coreGeo, haloGeo);
    this.ownedMaterials.push(coreMat, haloMat);

    for (let i = 0; i < SPEAR_COUNT; i++) {
      const spearGroup = new THREE.Group();
      spearGroup.name = `BossMagicSpear_${i}`;
      spearGroup.visible = false;
      spearGroup.add(new THREE.Mesh(coreGeo, coreMat), new THREE.Mesh(haloGeo, haloMat));
      this.group.add(spearGroup);
      this.spears.push({
        mesh: spearGroup,
        state: 'IDLE',
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        life: 0,
        sparkTimer: 0,
      });
    }

    // Shared geometries for pillars; unique ShaderMaterials per slot so phases stay independent.
    const runeGeo = new THREE.PlaneGeometry(PILLAR_RADIUS * 2, PILLAR_RADIUS * 2);
    runeGeo.rotateX(-Math.PI / 2);
    const columnGeo = new THREE.CylinderGeometry(
      PILLAR_RADIUS * 0.62,
      PILLAR_RADIUS * 0.88,
      6.0,
      14,
      1,
      true,
    );
    columnGeo.translate(0, 3.0, 0);
    this.ownedGeometries.push(runeGeo, columnGeo);

    for (let i = 0; i < PILLAR_COUNT; i++) {
      const runeMat = new THREE.ShaderMaterial({
        vertexShader: RUNE_VERT,
        fragmentShader: RUNE_FRAG,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        fog: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
        uniforms: {
          uProgress: { value: 0 },
          uTime: { value: 0 },
        },
      });
      const columnMat = new THREE.ShaderMaterial({
        vertexShader: PILLAR_VERT,
        fragmentShader: PILLAR_FRAG,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        fog: false,
        uniforms: {
          uProgress: { value: 0 },
          uTime: { value: 0 },
        },
      });
      this.ownedMaterials.push(runeMat, columnMat);

      const runeMesh = new THREE.Mesh(runeGeo, runeMat);
      runeMesh.visible = false;
      runeMesh.position.y = 0.045;
      runeMesh.renderOrder = 2;

      const columnMesh = new THREE.Mesh(columnGeo, columnMat);
      columnMesh.visible = false;
      columnMesh.renderOrder = 3;

      this.group.add(runeMesh, columnMesh);
      this.pillars.push({
        runeMesh,
        runeMat,
        columnMesh,
        columnMat,
        state: 'IDLE',
        x: 0,
        z: 0,
        elapsed: 0,
        hitApplied: false,
        sparkTimer: 0,
      });
    }

    const blastGeo = new THREE.PlaneGeometry(BLAST_RADIUS * 2, BLAST_RADIUS * 2);
    blastGeo.rotateX(-Math.PI / 2);
    this.blastMat = new THREE.ShaderMaterial({
      vertexShader: BLAST_VERT,
      fragmentShader: BLAST_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      fog: false,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
      uniforms: { uProgress: { value: 0 } },
    });
    this.blastMesh = new THREE.Mesh(blastGeo, this.blastMat);
    this.blastMesh.visible = false;
    this.blastMesh.position.y = 0.06;
    this.blastMesh.renderOrder = 4;
    this.ownedGeometries.push(blastGeo);
    this.ownedMaterials.push(this.blastMat);
    this.group.add(this.blastMesh);
  }

  /** Trigger the crimson eclipse shockwave blast on entering Phase 2. */
  triggerPhase2Blast(bossPos: Vec3): void {
    this.blastActive = true;
    this.blastElapsed = 0;
    this.blastMesh.position.set(bossPos.x, 0.06, bossPos.z);
    this.blastMesh.visible = true;
    this.blastMat.uniforms['uProgress']!.value = 0;

    this.scratchVfx.set(bossPos.x, 0.25, bossPos.z);
    this.pools.spawnDust(this.scratchVfx, 28, 3.2);
    this.pools.spawnSparks(this.scratchVfx, 34, 0xff421e);
    this.pools.spawnEmbers(this.scratchVfx, 26);

    const ringCount = 14;
    for (let i = 0; i < ringCount; i++) {
      const a = (i / ringCount) * Math.PI * 2;
      this.scratchVfx.set(
        bossPos.x + Math.sin(a) * 2.2,
        0.12,
        bossPos.z + Math.cos(a) * 2.2,
      );
      this.pools.spawnDust(this.scratchVfx, 2, 1.4);
      this.pools.spawnSparks(this.scratchVfx, 2, 0xff6a2a);
    }

    this.events.emit('BOSS_PHASE_2_BLAST', {
      position: { x: bossPos.x, y: bossPos.y, z: bossPos.z },
      radius: BLAST_RADIUS,
    });
  }

  /** Summon all 3 spears hovering above the boss's shoulders during cast windup. */
  summonSpears(bossPos: Vec3, bossYaw: number): void {
    const sinY = Math.sin(bossYaw);
    const cosY = Math.cos(bossYaw);
    for (let i = 0; i < this.spears.length; i++) {
      const slot = this.spears[i];
      const off = SPEAR_SHOULDER_OFFSETS[i] ?? { x: 0, y: 3.4, z: 0 };
      if (!slot || slot.state === 'FLYING') continue;
      slot.state = 'HOVER';
      slot.life = 0;
      slot.sparkTimer = 0;
      slot.pos.set(
        bossPos.x + cosY * off.x + sinY * off.z,
        bossPos.y + off.y,
        bossPos.z - sinY * off.x + cosY * off.z,
      );
      slot.mesh.position.copy(slot.pos);
      slot.mesh.visible = true;
      this.pools.spawnSparks(slot.pos, 6, 0xff5a22);
    }
  }

  /** Fire one hovering spear toward the player's torso with gentle initial homing. */
  fireSpear(index: number, bossPos: Vec3, bossYaw: number, playerPos: Vec3): void {
    const slot = this.spears[index];
    if (!slot) return;
    if (slot.state === 'IDLE') {
      const off = SPEAR_SHOULDER_OFFSETS[index] ?? { x: 0, y: 3.4, z: 0 };
      const sinY = Math.sin(bossYaw);
      const cosY = Math.cos(bossYaw);
      slot.pos.set(
        bossPos.x + cosY * off.x + sinY * off.z,
        bossPos.y + off.y,
        bossPos.z - sinY * off.x + cosY * off.z,
      );
    }
    slot.state = 'FLYING';
    slot.life = 0;
    slot.sparkTimer = 0;
    slot.mesh.visible = true;

    this.scratchTarget.set(playerPos.x, playerPos.y + 1.15, playerPos.z);
    this.scratchDesired.subVectors(this.scratchTarget, slot.pos);
    if (this.scratchDesired.lengthSq() < 1e-4) {
      this.scratchDesired.set(Math.sin(bossYaw), 0, Math.cos(bossYaw));
    } else {
      this.scratchDesired.normalize();
    }
    slot.vel.copy(this.scratchDesired).multiplyScalar(SPEAR_SPEED);
    this.events.emit('BOSS_MAGIC_SPEAR_FIRE', {
      position: { x: slot.pos.x, y: slot.pos.y, z: slot.pos.z },
      index,
    });
  }

  /** Spawn a compact ground fissure rune under the player that erupts after 0.85s. */
  spawnPillar(targetPos: Vec3): void {
    let slot: PillarSlot | null = null;
    for (let i = 0; i < this.pillars.length; i++) {
      const candidate = this.pillars[i];
      if (candidate && candidate.state === 'IDLE') {
        slot = candidate;
        break;
      }
    }
    if (!slot) return;

    slot.state = 'TELEGRAPH';
    slot.x = Number.isFinite(targetPos.x) ? targetPos.x : 0;
    slot.z = Number.isFinite(targetPos.z) ? targetPos.z : 0;
    slot.elapsed = 0;
    slot.hitApplied = false;
    slot.sparkTimer = 0;

    slot.runeMesh.position.set(slot.x, 0.045, slot.z);
    slot.runeMesh.visible = true;
    slot.runeMat.uniforms['uProgress']!.value = 0;
    slot.columnMesh.position.set(slot.x, 0, slot.z);
    slot.columnMesh.visible = false;

    this.scratchVfx.set(slot.x, 0.1, slot.z);
    this.pools.spawnEmbers(this.scratchVfx, 6);
  }

  update(
    rawDt: number,
    bossPos: Vec3,
    bossYaw: number,
    playerPos: Vec3,
    playerAlive: boolean,
    onHitPlayer: ((payload: DamagePayload) => void) | null,
  ): void {
    const dt = clampDelta(rawDt);
    this.elapsedSec += dt;
    const sinY = Math.sin(bossYaw);
    const cosY = Math.cos(bossYaw);

    // Update spears.
    for (let i = 0; i < this.spears.length; i++) {
      const slot = this.spears[i];
      if (!slot || slot.state === 'IDLE') continue;

      if (slot.state === 'HOVER') {
        const off = SPEAR_SHOULDER_OFFSETS[i] ?? { x: 0, y: 3.4, z: 0 };
        const bob = Math.sin(this.elapsedSec * 4.2 + i * 1.4) * 0.08;
        slot.pos.set(
          bossPos.x + cosY * off.x + sinY * off.z,
          bossPos.y + off.y + bob,
          bossPos.z - sinY * off.x + cosY * off.z,
        );
        slot.mesh.position.copy(slot.pos);
        this.scratchTarget.set(playerPos.x, playerPos.y + 1.15, playerPos.z);
        this.scratchDesired.subVectors(this.scratchTarget, slot.pos);
        if (this.scratchDesired.lengthSq() > 1e-4) {
          this.scratchDesired.normalize();
          this.scratchQuat.setFromUnitVectors(this.scratchAxisZ, this.scratchDesired);
          slot.mesh.quaternion.copy(this.scratchQuat);
        }
        continue;
      }

      slot.life += dt;
      if (slot.life <= SPEAR_HOMING_SEC && playerAlive) {
        this.scratchTarget.set(playerPos.x, playerPos.y + 1.1, playerPos.z);
        this.scratchDesired.subVectors(this.scratchTarget, slot.pos);
        if (this.scratchDesired.lengthSq() > 1e-4) {
          this.scratchDesired.normalize();
          this.scratchForward.copy(slot.vel).normalize();
          const blend = 1 - Math.exp(-SPEAR_TURN_RATE * dt);
          this.scratchForward.lerp(this.scratchDesired, blend).normalize();
          slot.vel.copy(this.scratchForward).multiplyScalar(SPEAR_SPEED);
        }
      }

      slot.pos.addScaledVector(slot.vel, dt);
      slot.mesh.position.copy(slot.pos);
      if (slot.vel.lengthSq() > 1e-4) {
        this.scratchForward.copy(slot.vel).normalize();
        this.scratchQuat.setFromUnitVectors(this.scratchAxisZ, this.scratchForward);
        slot.mesh.quaternion.copy(this.scratchQuat);
      }

      slot.sparkTimer -= dt;
      if (slot.sparkTimer <= 0) {
        slot.sparkTimer = 0.045;
        this.pools.spawnEmbers(slot.pos, 1);
      }

      const distXZPlayer = Math.hypot(playerPos.x - slot.pos.x, playerPos.z - slot.pos.z);
      const hitPlayer = playerAlive && distXZPlayer <= SPEAR_HIT_RADIUS && slot.pos.y <= 2.3;
      const hitGround = slot.pos.y <= 0.1;
      if (hitPlayer) {
        this.pools.spawnSparks(slot.pos, 14, 0xff5a22);
        this.pools.spawnEmbers(slot.pos, 8);
        if (onHitPlayer) {
          const p = this.hitPayloadScratch;
          p.amount = SPEAR_DAMAGE;
          p.poiseDamage = 15;
          p.guardBreaksShield = false;
          p.knockback = 5.5;
          p.hitstopMs = 40;
          p.sourcePos = { x: slot.pos.x, y: slot.pos.y, z: slot.pos.z };
          p.targetPos = { x: playerPos.x, y: playerPos.y, z: playerPos.z };
          p.isHeavy = false;
          onHitPlayer(p);
        }
        slot.state = 'IDLE';
        slot.mesh.visible = false;
      } else if (hitGround || slot.life >= SPEAR_MAX_LIFE) {
        this.pools.spawnSparks(slot.pos, 8, 0xff4822);
        slot.state = 'IDLE';
        slot.mesh.visible = false;
      }
    }

    // Update pillars.
    for (let i = 0; i < this.pillars.length; i++) {
      const slot = this.pillars[i];
      if (!slot || slot.state === 'IDLE') continue;

      slot.elapsed += dt;
      if (slot.state === 'TELEGRAPH') {
        const p = clamp(slot.elapsed / PILLAR_TELEGRAPH_SEC, 0, 1);
        slot.runeMat.uniforms['uProgress']!.value = p;
        slot.runeMat.uniforms['uTime']!.value = this.elapsedSec;

        slot.sparkTimer -= dt;
        if (slot.sparkTimer <= 0) {
          slot.sparkTimer = 0.14 - 0.08 * p;
          const a = this.elapsedSec * 6.5 + i * 2.1;
          const r = (1 - p * 0.65) * PILLAR_RADIUS * 0.7;
          this.scratchVfx.set(slot.x + Math.sin(a) * r, 0.08, slot.z + Math.cos(a) * r);
          this.pools.spawnEmbers(this.scratchVfx, 2);
        }

        if (slot.elapsed >= PILLAR_TELEGRAPH_SEC) {
          slot.state = 'ERUPT';
          slot.elapsed = 0;
          slot.columnMesh.visible = true;
          slot.columnMat.uniforms['uProgress']!.value = 0;
          this.scratchVfx.set(slot.x, 0.15, slot.z);
          this.pools.spawnDust(this.scratchVfx, 14, 1.8);
          this.pools.spawnSparks(this.scratchVfx, 18, 0xff5a22);
          this.pools.spawnEmbers(this.scratchVfx, 16);
          this.events.emit('BOSS_MAGIC_PILLAR_ERUPT', {
            position: { x: slot.x, y: 0, z: slot.z },
          });
        }
        continue;
      }

      const p = clamp(slot.elapsed / PILLAR_ERUPT_SEC, 0, 1);
      slot.columnMat.uniforms['uProgress']!.value = p;
      slot.columnMat.uniforms['uTime']!.value = this.elapsedSec;
      slot.runeMat.uniforms['uProgress']!.value = 1 - p;

      if (!slot.hitApplied && slot.elapsed <= 0.18 && playerAlive) {
        const dist = Math.hypot(playerPos.x - slot.x, playerPos.z - slot.z);
        if (dist <= PILLAR_RADIUS) {
          slot.hitApplied = true;
          if (onHitPlayer) {
            const payload = this.hitPayloadScratch;
            payload.amount = PILLAR_DAMAGE;
            payload.poiseDamage = 26;
            payload.guardBreaksShield = false;
            payload.knockback = 7.2;
            payload.hitstopMs = 50;
            payload.sourcePos = { x: slot.x, y: 0, z: slot.z };
            payload.targetPos = { x: playerPos.x, y: playerPos.y, z: playerPos.z };
            payload.isHeavy = true;
            onHitPlayer(payload);
          }
        }
      }

      if (slot.elapsed >= PILLAR_ERUPT_SEC) {
        slot.state = 'IDLE';
        slot.runeMesh.visible = false;
        slot.columnMesh.visible = false;
      }
    }

    if (this.blastActive) {
      this.blastElapsed += dt;
      const p = clamp(this.blastElapsed / BLAST_DURATION_SEC, 0, 1);
      this.blastMat.uniforms['uProgress']!.value = p;
      if (this.blastElapsed >= BLAST_DURATION_SEC) {
        this.blastActive = false;
        this.blastMesh.visible = false;
      }
    }
  }

  reset(): void {
    this.blastActive = false;
    this.blastElapsed = 0;
    this.blastMesh.visible = false;
    for (const slot of this.spears) {
      slot.state = 'IDLE';
      slot.mesh.visible = false;
    }
    for (const slot of this.pillars) {
      slot.state = 'IDLE';
      slot.runeMesh.visible = false;
      slot.columnMesh.visible = false;
    }
  }

  dispose(): void {
    this.reset();
    for (const g of this.ownedGeometries) g.dispose();
    for (const m of this.ownedMaterials) m.dispose();
    this.ownedGeometries.length = 0;
    this.ownedMaterials.length = 0;
    this.group.removeFromParent();
  }
}
