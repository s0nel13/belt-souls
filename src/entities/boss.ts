import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  BOSS_CONSTANTS,
  LEVEL_CONSTANTS,
  clamp,
  clampDelta,
  normalizeAngle,
} from '../core/constants';
import type {
  Vec3,
  DamagePayload,
  HealPunishLogEntry,
  BossTelemetry,
  RngFn,
} from '../core/types';
import type { EventBus } from '../core/events';
import type { LockOnTarget } from '../core/camera';
import type { MaterialLibrary } from '../graphics/materials';
import type { VfxPools } from '../graphics/pools';
import type { MoveResolveFn } from './player';
import { BossAI, type BossActiveHit, type BossAIStepResult } from './bossAI';
import { BossMeshRig, type BossVisualPose } from './bossMesh';
import { BossBelt } from './bossBelt';
import { FloorTelegraph } from '../graphics/telegraphShader';

/**
 * Scene actor binding the pure BossAI state machine to the procedural
 * 2.8 m «Надзиратель» rig, Catmull-Rom leather belt, floor telegraph shader,
 * event bus and pooled VFX.
 *
 * `group` is a world-identity container (so the world-space belt group and
 * telegraph mesh stay untransformed); the rig sub-group carries boss
 * position/yaw.
 */

type MutableBossPose = { -readonly [K in keyof BossVisualPose]: BossVisualPose[K] };

const BOSS_SOULS_AWARDED = 1500;
const PHASE2_VISUAL_SEC = 2.2;
const BELT_SPARK_INTERVAL_SEC = 0.16;
const BELT_IMPACT_PROGRESS = 0.52;
const TWO_PI = Math.PI * 2;
const LOCK_ON_ID = 'boss_overlook';

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

export class Boss {
  readonly group = new THREE.Group();
  readonly ai: BossAI;

  private readonly rig: BossMeshRig;
  private readonly belt: BossBelt;
  private readonly telegraph: FloorTelegraph;
  private readonly events: EventBus;
  private readonly pools: VfxPools;
  private readonly spawnPos: Vec3;

  private readonly lockOnTarget: {
    id: string;
    position: Vec3;
    height: number;
    isAlive: boolean;
  };

  private readonly poseScratch: MutableBossPose;
  private readonly scratchHand = new THREE.Vector3();
  private readonly scratchBuckle = new THREE.Vector3();
  private readonly scratchVfxPos = new THREE.Vector3();
  private readonly scratchPrevPos: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchDesired: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchResolved: Vec3 = { x: 0, y: 0, z: 0 };

  private lastActiveHit: BossActiveHit | null = null;
  private lastPlayerAttackId = -1;
  private phase2VisualFactor = 0;
  private walkPhase = 0;
  private internalElapsed = 0;
  private buckleSparkTimer = 0;
  private pendingBeltImpact = false;
  private pendingBeltImpactReverse = false;

  constructor(
    spawnPos: Vec3,
    materials: MaterialLibrary,
    events: EventBus,
    pools: VfxPools,
    rng: RngFn = Math.random,
  ) {
    const sx = finiteOr(spawnPos.x, 0);
    const sy = finiteOr(spawnPos.y, 0);
    const sz = finiteOr(spawnPos.z, 0);
    this.spawnPos = { x: sx, y: sy, z: sz };
    this.events = events;
    this.pools = pools;

    this.ai = new BossAI(this.spawnPos, rng);

    this.rig = new BossMeshRig(materials);
    this.belt = new BossBelt(materials);
    this.telegraph = new FloorTelegraph();

    this.group.name = 'Boss_Overlook';
    this.group.add(this.rig.group, this.belt.group, this.telegraph.mesh);

    this.lockOnTarget = {
      id: LOCK_ON_ID,
      position: this.ai.position,
      height: BOSS_CONSTANTS.HEIGHT,
      isAlive: false,
    };

    this.poseScratch = {
      state: 'DORMANT',
      activeAttack: null,
      beltPhase: 'NONE',
      phaseProgress: 0,
      phase: 1,
      holdElapsedSec: 0,
      walkPhase: 0,
      healPunishFlash: 0,
    };

    this.telegraph.setVisible(true);
    this.syncRigTransform();
    this.rig.updatePose(this.poseScratch, 0);
    this.rig.group.updateMatrixWorld(true);
    this.rig.getRightHandWorldPos(this.scratchHand);
    this.belt.update(0, this.scratchHand, this.ai.yaw, 'IDLE', 0, 1, 0, 0);
    this.updateTelegraph(null, 0);
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------
  get position(): Vec3 {
    return this.ai.position;
  }

  get yaw(): number {
    return this.ai.yaw;
  }

  set yaw(value: number) {
    if (Number.isFinite(value)) {
      this.ai.yaw = normalizeAngle(value);
    }
  }

  isAlive(): boolean {
    return this.ai.state !== 'DEAD' && this.ai.hp > 0;
  }

  isActive(): boolean {
    return this.ai.state !== 'DORMANT' && this.isAlive();
  }

  getPhase2VisualFactor(): number {
    return clamp(this.phase2VisualFactor, 0, 1);
  }

  getTelemetry(): BossTelemetry {
    return this.ai.getTelemetry();
  }

  getActiveHit(): BossActiveHit | null {
    return this.lastActiveHit;
  }

  getLockOnTarget(): LockOnTarget {
    this.lockOnTarget.isAlive = this.isAlive();
    return this.lockOnTarget;
  }

  attachGltfModel(gltf: GLTF): void {
    this.rig.attachGltfModel(gltf);
  }

  // ---------------------------------------------------------------------------
  // Combat entry points
  // ---------------------------------------------------------------------------
  activate(): void {
    this.ai.activate();
  }

  onPlayerHealStart(playerPos: Vec3, elapsedSec: number): HealPunishLogEntry | null {
    const log = this.ai.onPlayerHealStart(playerPos, elapsedSec);
    if (log && log.triggered) {
      this.events.emit('BOSS_HEAL_PUNISH_TRIGGERED', {
        attack: this.ai.activeAttack ?? 'PUNISH_WHIP_LUNGE',
        log,
      });
    }
    return log;
  }

  receivePlayerAttack(attackId: number, payload: DamagePayload): boolean {
    if (!this.isAlive() || this.ai.state === 'DORMANT') return false;
    if (attackId === this.lastPlayerAttackId) return false;
    this.lastPlayerAttackId = attackId;

    this.rig.triggerHitFlash();
    const outcome = this.ai.applyDamage(payload.amount, payload.poiseDamage);

    this.events.emit('HIT_LANDED', { payload, killed: outcome.killed });

    if (outcome.enteredPhase2) {
      this.events.emit('BOSS_PHASE_2', {
        hp: this.ai.hp,
        maxHp: this.ai.maxHp,
      });
    }

    if (outcome.staggered) {
      const sx = finiteOr(payload.sourcePos.x, this.ai.position.x);
      const sy = finiteOr(payload.sourcePos.y, this.ai.position.y);
      const sz = finiteOr(payload.sourcePos.z, this.ai.position.z);
      this.events.emit('BOSS_STAGGERED', {
        durationSec: this.ai.staggerDuration,
        sourcePos: { x: sx, y: sy, z: sz },
      });
    }

    if (outcome.killed) {
      this.lastActiveHit = null;
      this.events.emit('BOSS_DEFEATED', {
        position: {
          x: this.ai.position.x,
          y: this.ai.position.y,
          z: this.ai.position.z,
        },
        soulsAwarded: BOSS_SOULS_AWARDED,
      });
    }

    return true;
  }

  reset(): void {
    this.ai.reset(this.spawnPos);
    this.lastActiveHit = null;
    this.lastPlayerAttackId = -1;
    this.phase2VisualFactor = 0;
    this.walkPhase = 0;
    this.internalElapsed = 0;
    this.buckleSparkTimer = 0;
    this.pendingBeltImpact = false;
    this.pendingBeltImpactReverse = false;

    this.rig.clearHitFlash();
    this.belt.clearTrail();

    const pose = this.poseScratch;
    pose.state = this.ai.state;
    pose.activeAttack = this.ai.activeAttack;
    pose.beltPhase = this.ai.beltPhase;
    pose.phaseProgress = 0;
    pose.phase = this.ai.phase;
    pose.holdElapsedSec = 0;
    pose.walkPhase = 0;
    pose.healPunishFlash = 0;

    this.syncRigTransform();
    this.rig.updatePose(pose, 0);
    this.rig.group.updateMatrixWorld(true);
    this.rig.getRightHandWorldPos(this.scratchHand);
    this.belt.update(0, this.scratchHand, this.ai.yaw, 'IDLE', 0, 1, 0, 0);
    this.updateTelegraph(null, 0);
  }

  dispose(): void {
    this.rig.dispose();
    this.belt.dispose();
    this.telegraph.dispose();
    this.group.clear();
    if (this.group.parent) {
      this.group.parent.remove(this.group);
    }
  }

  // ---------------------------------------------------------------------------
  // Per-frame update
  // ---------------------------------------------------------------------------
  update(
    dt: number,
    playerPos: Vec3,
    playerAlive: boolean,
    elapsedSec: number,
    resolveMove?: MoveResolveFn | null,
  ): void {
    const step = clampDelta(dt);
    this.internalElapsed += step;
    const safeElapsed = Number.isFinite(elapsedSec)
      ? Math.max(0, elapsedSec)
      : this.internalElapsed;

    const prev = this.scratchPrevPos;
    prev.x = this.ai.position.x;
    prev.y = this.ai.position.y;
    prev.z = this.ai.position.z;

    const result = this.ai.step(step, playerPos, playerAlive);

    if (resolveMove) {
      const desired = this.scratchDesired;
      desired.x = this.ai.position.x;
      desired.y = this.ai.position.y;
      desired.z = this.ai.position.z;
      const out = this.scratchResolved;
      out.x = desired.x;
      out.y = desired.y;
      out.z = desired.z;
      resolveMove(prev, desired, BOSS_CONSTANTS.RADIUS, out);
      if (Number.isFinite(out.x) && Number.isFinite(out.y) && Number.isFinite(out.z)) {
        this.ai.position.x = out.x;
        this.ai.position.y = out.y;
        this.ai.position.z = out.z;
      } else {
        this.ai.position.x = prev.x;
        this.ai.position.y = prev.y;
        this.ai.position.z = prev.z;
      }
    }

    this.lastActiveHit = result.activeHit;

    if (this.ai.phase === 2) {
      this.phase2VisualFactor = clamp(
        this.phase2VisualFactor + step / PHASE2_VISUAL_SEC,
        0,
        1,
      );
    }

    const speed = Math.hypot(result.moveVelX, result.moveVelZ);
    if (step > 0 && Number.isFinite(speed) && speed > 0.1) {
      this.walkPhase = (this.walkPhase + step * (2.6 + speed * 0.9)) % TWO_PI;
    }

    this.syncRigTransform();

    const pose = this.poseScratch;
    pose.state = this.ai.state;
    pose.activeAttack = this.ai.activeAttack;
    pose.beltPhase = this.ai.beltPhase;
    pose.phaseProgress = result.phaseProgress;
    pose.phase = this.ai.phase;
    pose.holdElapsedSec = this.ai.holdElapsedSec;
    pose.walkPhase = this.walkPhase;
    pose.healPunishFlash = this.ai.getHealPunishFlash();

    this.rig.updatePose(pose, step);
    this.rig.group.updateMatrixWorld(true);
    this.rig.getRightHandWorldPos(this.scratchHand);

    this.belt.update(
      step,
      this.scratchHand,
      this.ai.yaw,
      result.beltMode,
      result.phaseProgress,
      this.ai.phase,
      safeElapsed,
      this.ai.getHealPunishFlash(),
    );

    this.updateTelegraph(result, safeElapsed);
    this.updateVfx(result, step);
    this.emitStepEvents(result);
  }

  // ---------------------------------------------------------------------------
  // Presentation helpers
  // ---------------------------------------------------------------------------
  private syncRigTransform(): void {
    const p = this.ai.position;
    this.rig.group.position.set(
      finiteOr(p.x, 0),
      finiteOr(p.y, 0),
      finiteOr(p.z, 0),
    );
    this.rig.group.rotation.y = finiteOr(this.ai.yaw, 0);
  }

  private phaseArcDeg(): number {
    return this.ai.phase === 2
      ? BOSS_CONSTANTS.BELT_SLAM.P2_ARC_DEG
      : BOSS_CONSTANTS.BELT_SLAM.P1_ARC_DEG;
  }

  private updateTelegraph(result: BossAIStepResult | null, elapsedSec: number): void {
    this.telegraph.setTransform(
      LEVEL_CONSTANTS.ARENA_CENTER,
      0,
      LEVEL_CONSTANTS.ARENA_RADIUS,
    );
    if (!result) {
      this.telegraph.setState(this.phaseArcDeg(), 'NONE', 0, 0, elapsedSec);
      return;
    }

    let intensity = 0;
    switch (result.telegraphMode) {
      case 'WINDUP':
        intensity = this.ai.phase === 2 ? 1.15 : 1.0;
        break;
      case 'HOLD':
        intensity = 1.1 + 0.4 * result.phaseProgress;
        break;
      case 'SNAP':
        intensity = 1.7;
        break;
      case 'STRIKE':
        intensity = 1.9;
        break;
      default:
        intensity = 0;
        break;
    }

    this.telegraph.setState(
      result.telegraphArcDeg,
      result.telegraphMode,
      intensity,
      result.phaseProgress,
      elapsedSec,
    );
  }

  private updateVfx(result: BossAIStepResult, step: number): void {
    this.belt.getBuckleWorldPos(this.scratchBuckle);

    if (result.beltMode === 'RANDOM_HOLD') {
      this.buckleSparkTimer -= step;
      if (this.buckleSparkTimer <= 0) {
        this.buckleSparkTimer = BELT_SPARK_INTERVAL_SEC;
        this.pools.spawnSparks(this.scratchBuckle, 3, 0xffb347);
      }
    } else {
      this.buckleSparkTimer = 0;
    }

    if (result.beltSnapTellTriggered) {
      this.pools.spawnSparks(this.scratchBuckle, 18, 0xfff2c2);
    }

    if (result.beltStrikeTriggered) {
      this.pendingBeltImpact = true;
      this.pendingBeltImpactReverse = result.beltStrikeTriggered.isReverse;
    }

    if (this.pendingBeltImpact) {
      const striking =
        result.beltMode === 'STRIKE' || result.beltMode === 'REVERSE_STRIKE';
      if (!striking || result.phaseProgress >= BELT_IMPACT_PROGRESS) {
        this.spawnBeltStrikeVfx(this.pendingBeltImpactReverse);
        this.pendingBeltImpact = false;
      }
    }

    if (result.healPunishTriggered) {
      this.pools.spawnSparks(this.scratchBuckle, 10, 0xff1e22);
    }
  }

  private spawnBeltStrikeVfx(isReverse: boolean): void {
    const bx = Number.isFinite(this.scratchBuckle.x)
      ? this.scratchBuckle.x
      : this.ai.position.x;
    const bz = Number.isFinite(this.scratchBuckle.z)
      ? this.scratchBuckle.z
      : this.ai.position.z;

    // Ground impact point (buckle clamped onto the cobblestones at y = 0.08).
    this.scratchVfxPos.set(bx, 0.08, bz);
    this.pools.spawnDust(this.scratchVfxPos, 22, 2.8);
    this.pools.spawnSparks(this.scratchVfxPos, 28, isReverse ? 0xff6a2a : 0xffb54a);
    this.pools.spawnEmbers(this.scratchVfxPos, 18);

    // Radial dust shockwave ring expanding outward across the floor.
    const ringCount = 12;
    for (let i = 0; i < ringCount; i++) {
      const angle = (i / ringCount) * TWO_PI;
      const radius = 1.6 + (i % 2) * 0.35;
      this.scratchVfxPos.set(
        bx + Math.sin(angle) * radius,
        0.07,
        bz + Math.cos(angle) * radius,
      );
      this.pools.spawnDust(this.scratchVfxPos, 2, 0.9);
      this.pools.spawnSparks(this.scratchVfxPos, 1, isReverse ? 0xff5a22 : 0xff8a3a);
    }

    for (let i = 0; i < 8; i++) {
      const angle = (i / 8) * TWO_PI + 0.39;
      const radius = 2.8;
      this.scratchVfxPos.set(
        bx + Math.sin(angle) * radius,
        0.07,
        bz + Math.cos(angle) * radius,
      );
      this.pools.spawnDust(this.scratchVfxPos, 2, 1.2);
    }
  }

  private emitStepEvents(result: BossAIStepResult): void {
    if (result.beltHoldStartedSec !== null) {
      this.events.emit('BOSS_BELT_HOLD_START', {
        holdSec: result.beltHoldStartedSec,
        phase: this.ai.phase,
      });
    }
    if (result.beltSnapTellTriggered) {
      this.events.emit('BOSS_BELT_SNAP_TELL', {
        phase: this.ai.phase,
      });
    }
    if (result.beltStrikeTriggered) {
      this.events.emit('BOSS_BELT_STRIKE', {
        phase: this.ai.phase,
        isReverse: result.beltStrikeTriggered.isReverse,
      });
    }
  }
}
