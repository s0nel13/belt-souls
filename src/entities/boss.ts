import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  BOSS_CONSTANTS,
  angleDiff,
  clamp,
  clampDelta,
  distXZ,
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
import { BossMagicSystem } from './bossMagic';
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
const BELT_IMPACT_PROGRESS = 0.0;
const INTRO_WAIT_BREAK_DIST = 12.5;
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
  private readonly magic: BossMagicSystem;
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
  private chargeDustTimer = 0;
  private reverseWindupVfxDone = false;
  private pendingBeltImpact = false;
  private pendingBeltImpactReverse = false;
  private introWaitRemainingSec = 0;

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
    this.magic = new BossMagicSystem(events, pools);
    this.telegraph = new FloorTelegraph();

    this.group.name = 'Boss_Overlook';
    // Floor telegraph kept hidden so the boss's main belt slam reads purely via body/belt tell.
    this.telegraph.setVisible(false);
    this.group.add(this.rig.group, this.belt.group, this.magic.group);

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

  /**
   * Brief Souls-style standoff right after the player emerges from the fog gate:
   * boss stays active (HP bar & lock-on ready) and faces the player menacingly
   * without immediately lunging until the timer expires, the player closes in,
   * or the player attacks.
   */
  startIntroWait(durationSec = 2.4): void {
    this.introWaitRemainingSec =
      Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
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
    this.introWaitRemainingSec = 0;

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
    this.chargeDustTimer = 0;
    this.reverseWindupVfxDone = false;
    this.pendingBeltImpact = false;
    this.pendingBeltImpactReverse = false;
    this.introWaitRemainingSec = 0;

    this.rig.clearHitFlash();
    this.belt.clearTrail();
    this.magic.reset();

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
    this.magic.dispose();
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
    onMagicHitPlayer?: ((payload: DamagePayload) => void) | null,
  ): void {
    const step = clampDelta(dt);
    this.internalElapsed += step;
    const safeElapsed = Number.isFinite(elapsedSec)
      ? Math.max(0, elapsedSec)
      : this.internalElapsed;

    // Souls standoff right after fog entry: boss holds its ground and watches
    // the player enter before launching into combat.
    if (this.introWaitRemainingSec > 0 && this.isActive() && this.isAlive()) {
      this.introWaitRemainingSec = Math.max(0, this.introWaitRemainingSec - step);
      const dist = distXZ(this.ai.position, playerPos);
      if (dist <= INTRO_WAIT_BREAK_DIST) {
        this.introWaitRemainingSec = 0;
      } else {
        this.lastActiveHit = null;
        const dx = playerPos.x - this.ai.position.x;
        const dz = playerPos.z - this.ai.position.z;
        if (Math.hypot(dx, dz) > 1e-4) {
          const targetYaw = Math.atan2(dx, dz);
          const factor = 1 - Math.exp(-3.2 * step);
          this.ai.yaw = normalizeAngle(
            this.ai.yaw + angleDiff(this.ai.yaw, targetYaw) * factor,
          );
        }
        this.syncRigTransform();
        const pose = this.poseScratch;
        pose.state = 'IDLE';
        pose.activeAttack = null;
        pose.beltPhase = 'NONE';
        pose.phaseProgress = 0;
        pose.phase = this.ai.phase;
        pose.holdElapsedSec = 0;
        pose.walkPhase = this.walkPhase;
        pose.healPunishFlash = 0;
        this.rig.updatePose(pose, step);
        this.rig.group.updateMatrixWorld(true);
        this.rig.getRightHandWorldPos(this.scratchHand);
        this.belt.update(step, this.scratchHand, this.ai.yaw, 'IDLE', 0, this.ai.phase, safeElapsed, 0);
        return;
      }
    }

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
      this.ai.beltPhase === 'REVERSE_WINDUP',
    );

    this.updateTelegraph(result, safeElapsed);
    this.updateVfx(result, step);
    this.emitStepEvents(result);

    if (result.magicCastTriggered === 'spears') {
      this.magic.summonSpears(this.ai.position, this.ai.yaw);
    }
    if (result.magicSpearFireIndex !== null) {
      this.magic.fireSpear(
        result.magicSpearFireIndex,
        this.ai.position,
        this.ai.yaw,
        playerPos,
      );
    }
    if (result.magicPillarSpawnTriggered) {
      this.magic.spawnPillar(playerPos);
    }
    if (result.phase2BlastTriggered) {
      this.magic.triggerPhase2Blast(this.ai.position);
    }
    this.magic.update(
      step,
      this.ai.position,
      this.ai.yaw,
      playerPos,
      playerAlive,
      onMagicHitPlayer ?? null,
    );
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

  private updateTelegraph(_result: BossAIStepResult | null, elapsedSec: number): void {
    this.telegraph.setVisible(false);
    this.telegraph.setState(this.phaseArcDeg(), 'NONE', 0, 0, elapsedSec);
  }

  private updateVfx(result: BossAIStepResult, step: number): void {
    this.belt.getBuckleWorldPos(this.scratchBuckle);

    if (result.beltMode === 'RANDOM_HOLD') {
      const p = clamp(result.phaseProgress, 0, 1);
      // Smoothly ramp buckle sparks & amber heat as the boss draws deeper.
      this.buckleSparkTimer -= step;
      if (this.buckleSparkTimer <= 0) {
        this.buckleSparkTimer = 0.24 - 0.16 * p;
        const count = p > 0.68 ? 5 : p > 0.35 ? 3 : 2;
        this.pools.spawnSparks(this.scratchBuckle, count, p > 0.6 ? 0xffde88 : 0xffb347);
      }

      // Subtle rising floor dust & embers around boss feet (pressure cue, no red circle).
      if (p > 0.22) {
        this.chargeDustTimer -= step;
        if (this.chargeDustTimer <= 0) {
          this.chargeDustTimer = 0.26 - 0.12 * p;
          const angle = this.internalElapsed * 2.7;
          const radius = 1.05 + (1 - p) * 0.45;
          this.scratchVfxPos.set(
            this.ai.position.x + Math.sin(angle) * radius,
            0.08,
            this.ai.position.z + Math.cos(angle) * radius,
          );
          this.pools.spawnDust(this.scratchVfxPos, 2, 0.55);
          if (p > 0.5) {
            this.pools.spawnEmbers(this.scratchVfxPos, 2);
          }
        }
      }
    } else {
      this.buckleSparkTimer = 0;
      this.chargeDustTimer = 0;
    }

    if (this.ai.beltPhase === 'REVERSE_WINDUP') {
      if (!this.reverseWindupVfxDone) {
        this.reverseWindupVfxDone = true;
        this.pools.spawnSparks(this.scratchBuckle, 10, 0xff8a3a);
      }
    } else {
      this.reverseWindupVfxDone = false;
    }

    if (result.beltSnapTellTriggered) {
      this.pools.spawnSparks(this.scratchBuckle, 24, 0xfff2c2);
      this.scratchVfxPos.set(this.ai.position.x, 0.08, this.ai.position.z);
      this.pools.spawnDust(this.scratchVfxPos, 8, 1.35);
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
    if (result.cleaverGroundSlamTriggered) {
      const fx = this.ai.position.x + Math.sin(this.ai.yaw) * 2.6;
      const fz = this.ai.position.z + Math.cos(this.ai.yaw) * 2.6;
      this.scratchVfxPos.set(fx, 0.08, fz);
      this.pools.spawnDust(this.scratchVfxPos, 16, 2.0);
      this.pools.spawnSparks(this.scratchVfxPos, 22, 0xffaa48);
      this.events.emit('BOSS_CLEAVER_SLAM', {
        position: { x: fx, y: 0, z: fz },
      });
    }
    if (result.fistSwingTriggered) {
      this.events.emit('BOSS_FIST_SWING', {
        isHeavy: result.fistSwingTriggered.isHeavy,
        position: { x: this.ai.position.x, y: this.ai.position.y, z: this.ai.position.z },
      });
    }
    if (result.backstepTriggered) {
      this.events.emit('BOSS_BACKSTEP', {
        position: { x: this.ai.position.x, y: this.ai.position.y, z: this.ai.position.z },
      });
    }
    if (result.magicCastTriggered) {
      this.events.emit('BOSS_MAGIC_CAST', {
        kind: result.magicCastTriggered,
        position: { x: this.ai.position.x, y: this.ai.position.y, z: this.ai.position.z },
      });
    }
  }
}
