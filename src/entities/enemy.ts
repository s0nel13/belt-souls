import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { angleDiff, clamp, clampDelta, normalizeAngle } from '../core/constants';
import type {
  DamagePayload,
  EnemyArchetype,
  EnemyFSMState,
  Vec2,
  Vec3,
} from '../core/types';
import type { EventBus } from '../core/events';
import type { LockOnTarget } from '../core/camera';
import type { MaterialLibrary } from '../graphics/materials';
import type { MoveResolveFn } from './player';
import { EnemyMeshRig } from './enemyMesh';
import type { LocalAttackQueue } from '../combat/attackQueue';
import { resolveShieldHit } from '../combat/attackQueue';
import type { AttackQueueCandidate, ShieldHitOutcome } from '../combat/attackQueue';

/**
 * Road enemy archetypes and full melee FSM:
 * IDLE -> AGGRO -> CHASE -> WINDUP -> ACTIVE -> RECOVERY -> STAGGERED -> DEAD.
 * Attacks are gated by the local 10 m token queue; shield bearers block light
 * frontal attacks and are guard-broken by heavy attacks.
 */

export interface EnemyArchetypeConfig {
  readonly hp: number;
  readonly speed: number;
  readonly aggroRange: number;
  readonly attackRange: number;
  readonly windupSec: number;
  readonly activeSec: number;
  readonly recoverySec: number;
  readonly damage: number;
  readonly knockback: number;
  readonly souls: number;
  readonly hasShield: boolean;
  readonly height: number;
  readonly radius: number;
}

export const ENEMY_ARCHETYPES: Readonly<Record<EnemyArchetype, EnemyArchetypeConfig>> =
  Object.freeze({
    guard: Object.freeze({
      hp: 65,
      speed: 3.2,
      aggroRange: 11,
      attackRange: 2.3,
      windupSec: 0.55,
      activeSec: 0.16,
      recoverySec: 0.75,
      damage: 16,
      knockback: 4.5,
      souls: 80,
      hasShield: false,
      height: 1.8,
      radius: 0.5,
    }),
    fast: Object.freeze({
      hp: 50,
      speed: 4.8,
      aggroRange: 13,
      attackRange: 2.1,
      windupSec: 0.36,
      activeSec: 0.14,
      recoverySec: 0.55,
      damage: 14,
      knockback: 3.5,
      souls: 100,
      hasShield: false,
      height: 1.7,
      radius: 0.44,
    }),
    shield: Object.freeze({
      hp: 95,
      speed: 2.7,
      aggroRange: 13,
      attackRange: 2.5,
      windupSec: 0.65,
      activeSec: 0.18,
      recoverySec: 0.85,
      damage: 22,
      knockback: 6.0,
      souls: 150,
      hasShield: true,
      height: 1.9,
      radius: 0.56,
    }),
    elite: Object.freeze({
      hp: 140,
      speed: 3.1,
      aggroRange: 13.5,
      attackRange: 3.1,
      windupSec: 1.15,
      activeSec: 0.18,
      recoverySec: 1.0,
      damage: 34,
      knockback: 7.5,
      souls: 250,
      hasShield: false,
      height: 2.15,
      radius: 0.62,
    }),
  });

export interface ActiveEnemyAttack {
  readonly attackId: number;
  readonly enemyId: string;
  readonly damage: number;
  readonly knockback: number;
  readonly isHeavy: boolean;
  readonly origin: Vec3;
  readonly yaw: number;
  readonly reach: number;
  readonly arcDeg: number;
}

interface AttackShape {
  readonly reachBonus: number;
  readonly arcDeg: number;
}

interface PoiseConfig {
  readonly maxPoise: number;
  readonly regenPerSec: number;
}

const ATTACK_SHAPES: Readonly<Record<EnemyArchetype, AttackShape>> = Object.freeze({
  guard: Object.freeze({ reachBonus: 0.35, arcDeg: 100 }),
  fast: Object.freeze({ reachBonus: 0.25, arcDeg: 80 }),
  shield: Object.freeze({ reachBonus: 0.45, arcDeg: 95 }),
  elite: Object.freeze({ reachBonus: 0.55, arcDeg: 140 }),
});

const POISE_CONFIG: Readonly<Record<EnemyArchetype, PoiseConfig>> = Object.freeze({
  guard: Object.freeze({ maxPoise: 40, regenPerSec: 14 }),
  fast: Object.freeze({ maxPoise: 28, regenPerSec: 18 }),
  shield: Object.freeze({ maxPoise: 70, regenPerSec: 18 }),
  elite: Object.freeze({ maxPoise: 95, regenPerSec: 12 }),
});

const TURN_RATES: Readonly<Record<EnemyArchetype, number>> = Object.freeze({
  guard: 8,
  fast: 11,
  shield: 5,
  elite: 4.5,
});

const WINDUP_TURN_RATES: Readonly<Record<EnemyArchetype, number>> = Object.freeze({
  guard: 6,
  fast: 8,
  shield: 4,
  elite: 3.2,
});

const AGGRO_ANNOUNCE_SEC = 0.32;
const GUARD_BREAK_STAGGER_SEC = 1.3;
const HEAVY_STAGGER_SEC = 0.85;
const POISE_STAGGER_SEC = 0.7;
const POISE_REGEN_DELAY_SEC = 2.5;
const DEATH_ANIM_SEC = 0.65;
const WINDUP_TRACK_CUTOFF_SEC = 0.12;
const TAU = Math.PI * 2;

let nextEnemyAttackId = 1;

interface MutableAttackSnapshot {
  attackId: number;
  enemyId: string;
  damage: number;
  knockback: number;
  isHeavy: boolean;
  origin: Vec3;
  yaw: number;
  reach: number;
  arcDeg: number;
}

export class Enemy {
  readonly id: string;
  readonly archetype: EnemyArchetype;
  readonly config: EnemyArchetypeConfig;
  readonly group = new THREE.Group();
  readonly position: Vec3;

  yaw: number;
  hp: number;
  maxHp: number;
  state: EnemyFSMState = 'IDLE';
  stateElapsed = 0;
  stateDuration = 0;
  poise: number;
  maxPoise: number;

  private readonly spawnPos: Vec3;
  private readonly spawnYaw: number;
  private readonly events: EventBus;
  private readonly rig: EnemyMeshRig;
  private readonly poiseRegenPerSec: number;
  private readonly attackReach: number;
  private readonly attackArcDeg: number;

  private tokenHeld = false;
  private activeQueue: LocalAttackQueue | null = null;
  private attackHasActive = false;
  private walkPhase = 0;
  private poiseRegenTimer = 0;
  private knockbackDirX = 0;
  private knockbackDirZ = 0;
  private knockbackSpeed = 0;
  private lastPlayerAttackId = -1;
  private lastShieldOutcome: ShieldHitOutcome = 'HIT';

  private readonly activeAttackSnapshot: MutableAttackSnapshot = {
    attackId: 0,
    enemyId: '',
    damage: 0,
    knockback: 0,
    isHeavy: false,
    origin: { x: 0, y: 0, z: 0 },
    yaw: 0,
    reach: 0,
    arcDeg: 0,
  };

  private readonly lockOnTarget: { id: string; position: Vec3; height: number; isAlive: boolean };
  private readonly queueCandidate: { id: string; position: Vec2; isAlive: boolean };

  // Reused scratch buffers (zero per-frame allocations).
  private readonly scratchDesired: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchResolved: Vec3 = { x: 0, y: 0, z: 0 };

  constructor(
    id: string,
    archetype: EnemyArchetype,
    spawnPos: Vec3,
    spawnYaw: number,
    materials: MaterialLibrary,
    events: EventBus,
  ) {
    this.id = id;
    this.archetype = archetype;
    this.config = ENEMY_ARCHETYPES[archetype];
    this.events = events;

    const sx = Number.isFinite(spawnPos.x) ? spawnPos.x : 0;
    const sy = Number.isFinite(spawnPos.y) ? spawnPos.y : 0;
    const sz = Number.isFinite(spawnPos.z) ? spawnPos.z : 0;
    this.spawnPos = { x: sx, y: sy, z: sz };
    this.spawnYaw = normalizeAngle(Number.isFinite(spawnYaw) ? spawnYaw : 0);

    this.position = { x: sx, y: sy, z: sz };
    this.yaw = this.spawnYaw;

    this.hp = this.config.hp;
    this.maxHp = this.config.hp;
    const poiseConfig = POISE_CONFIG[archetype];
    this.poise = poiseConfig.maxPoise;
    this.maxPoise = poiseConfig.maxPoise;
    this.poiseRegenPerSec = poiseConfig.regenPerSec;
    const shape = ATTACK_SHAPES[archetype];
    this.attackReach = this.config.attackRange + shape.reachBonus;
    this.attackArcDeg = shape.arcDeg;

    this.rig = new EnemyMeshRig(archetype, materials, this.config.height);
    this.group.name = `Enemy_${id}`;
    this.group.add(this.rig.group);
    this.group.position.set(sx, sy, sz);
    this.group.rotation.y = this.yaw;

    this.lockOnTarget = {
      id,
      position: this.position,
      height: this.config.height,
      isAlive: true,
    };
    this.queueCandidate = {
      id,
      position: { x: sx, z: sz },
      isAlive: true,
    };

    this.activeAttackSnapshot.enemyId = id;
    this.rig.updatePose('IDLE', 0, 0, 0, this.config.hasShield, 0);
  }

  // ---------------------------------------------------------------------------
  // Public queries
  // ---------------------------------------------------------------------------
  isAlive(): boolean {
    return this.state !== 'DEAD' && this.hp > 0;
  }

  getLockOnTarget(): LockOnTarget {
    this.lockOnTarget.isAlive = this.isAlive();
    return this.lockOnTarget;
  }

  getActiveAttack(): ActiveEnemyAttack | null {
    if (!this.attackHasActive || this.state !== 'ACTIVE') return null;
    return this.activeAttackSnapshot;
  }

  getQueueCandidate(): AttackQueueCandidate {
    this.queueCandidate.position.x = this.position.x;
    this.queueCandidate.position.z = this.position.z;
    this.queueCandidate.isAlive = this.isAlive();
    return this.queueCandidate;
  }

  attachGltfModel(gltf: GLTF, shieldGltf?: GLTF | null): void {
    this.rig.attachGltfModel(gltf, shieldGltf);
  }

  // ---------------------------------------------------------------------------
  // Player attack resolution
  // ---------------------------------------------------------------------------
  receivePlayerAttack(attackId: number, payload: DamagePayload): ShieldHitOutcome {
    if (!this.isAlive()) return 'HIT';
    if (attackId === this.lastPlayerAttackId) return this.lastShieldOutcome;
    this.lastPlayerAttackId = attackId;

    const outcome = resolveShieldHit(
      this.config.hasShield,
      this.isShieldRaised(),
      payload.sourcePos,
      this.position,
      this.yaw,
      payload.guardBreaksShield,
    );
    this.lastShieldOutcome = outcome;

    if (outcome === 'BLOCKED') {
      const amount = Number.isFinite(payload.amount) ? Math.max(0, payload.amount) : 0;
      this.events.emit('SHIELD_BLOCKED', {
        position: this.snapshotPosition(),
        blockedDamage: amount,
      });
      return 'BLOCKED';
    }

    if (outcome === 'GUARD_BROKEN') {
      this.events.emit('SHIELD_BROKEN', { position: this.snapshotPosition() });
      this.rig.triggerHitFlash();
      const killed = this.applyDamage(payload);
      if (killed) return 'GUARD_BROKEN';
      this.poise = this.maxPoise;
      this.poiseRegenTimer = 0;
      this.enterStaggered(GUARD_BREAK_STAGGER_SEC, payload);
      return 'GUARD_BROKEN';
    }

    this.rig.triggerHitFlash();
    const poiseDamage = Number.isFinite(payload.poiseDamage)
      ? Math.max(0, payload.poiseDamage)
      : 0;
    this.poise = Math.max(0, this.poise - poiseDamage);
    this.poiseRegenTimer = POISE_REGEN_DELAY_SEC;

    const killed = this.applyDamage(payload);
    if (killed) return 'HIT';

    const poiseBroken = this.poise <= 1e-6;
    if (payload.isHeavy || poiseBroken) {
      if (poiseBroken) this.poise = this.maxPoise;
      this.enterStaggered(
        payload.isHeavy ? HEAVY_STAGGER_SEC : POISE_STAGGER_SEC,
        payload,
      );
    }
    return 'HIT';
  }

  // ---------------------------------------------------------------------------
  // Reset / lifecycle
  // ---------------------------------------------------------------------------
  resetToSpawn(): void {
    this.releaseToken();
    this.activeQueue = null;

    this.position.x = this.spawnPos.x;
    this.position.y = this.spawnPos.y;
    this.position.z = this.spawnPos.z;
    this.yaw = this.spawnYaw;

    this.hp = this.maxHp;
    this.state = 'IDLE';
    this.stateElapsed = 0;
    this.stateDuration = 0;
    this.poise = this.maxPoise;
    this.poiseRegenTimer = 0;
    this.knockbackDirX = 0;
    this.knockbackDirZ = 0;
    this.knockbackSpeed = 0;
    this.walkPhase = 0;
    this.attackHasActive = false;
    this.lastPlayerAttackId = -1;
    this.lastShieldOutcome = 'HIT';

    const snap = this.activeAttackSnapshot;
    snap.attackId = 0;
    snap.enemyId = this.id;
    snap.damage = 0;
    snap.knockback = 0;
    snap.isHeavy = false;
    snap.origin.x = this.position.x;
    snap.origin.y = this.position.y;
    snap.origin.z = this.position.z;
    snap.yaw = this.yaw;
    snap.reach = this.attackReach;
    snap.arcDeg = this.attackArcDeg;

    this.group.position.set(this.position.x, this.position.y, this.position.z);
    this.group.rotation.y = this.yaw;
    this.rig.clearHitFlash();
    this.rig.updatePose('IDLE', 0, 0, 0, this.config.hasShield, 0);
  }

  dispose(): void {
    this.releaseToken();
    this.activeQueue = null;
    this.rig.dispose();
    if (this.group.parent) this.group.parent.remove(this.group);
  }

  // ---------------------------------------------------------------------------
  // Simulation
  // ---------------------------------------------------------------------------
  update(
    dt: number,
    playerPos: Vec3,
    playerAlive: boolean,
    queue: LocalAttackQueue,
    resolveMove?: MoveResolveFn | null,
  ): void {
    const step = clampDelta(dt);
    this.activeQueue = queue;

    if (this.state === 'DEAD') {
      this.stateElapsed += step;
      this.updatePresentation(step);
      return;
    }

    const posFinite = Number.isFinite(playerPos.x) && Number.isFinite(playerPos.z);
    const playerValid = playerAlive && posFinite;
    if (!playerValid) {
      if (this.state !== 'IDLE') this.enterState('IDLE', 0);
      this.knockbackSpeed = 0;
      this.stateElapsed += step;
      this.updatePresentation(step);
      return;
    }

    const dx = playerPos.x - this.position.x;
    const dz = playerPos.z - this.position.z;
    const dist = Math.hypot(dx, dz);
    const localRadius = queue.getLocalRadius();

    // Revoke an attack if the token disappeared or the player left the 10 m bubble.
    if (this.tokenHeld && (dist > localRadius + 1e-6 || !queue.hasToken(this.id))) {
      this.releaseToken();
      if (this.state === 'WINDUP' || this.state === 'ACTIVE') {
        this.enterState('CHASE', 0);
      }
    }

    switch (this.state) {
      case 'IDLE': {
        this.stateElapsed += step;
        this.faceYaw(this.spawnYaw, step, 2.5);
        if (dist <= this.config.aggroRange) {
          this.enterState('AGGRO', AGGRO_ANNOUNCE_SEC);
        }
        break;
      }

      case 'AGGRO': {
        this.stateElapsed += step;
        if (dist > this.config.aggroRange * 1.7) {
          this.enterState('IDLE', 0);
          break;
        }
        if (dist > 1e-4) this.faceYaw(Math.atan2(dx, dz), step, 10);
        if (this.stateElapsed >= this.stateDuration) {
          this.enterState('CHASE', 0);
        }
        break;
      }

      case 'CHASE': {
        this.stateElapsed += step;
        if (dist > this.config.aggroRange * 1.7) {
          this.enterState('IDLE', 0);
          break;
        }
        if (dist > this.config.attackRange) {
          if (dist > 1e-4) this.faceYaw(Math.atan2(dx, dz), step, TURN_RATES[this.archetype]);
          const moveDist = Math.min(
            this.config.speed * step,
            Math.max(0, dist - this.config.attackRange * 0.85),
          );
          if (step > 0 && moveDist > 1e-5 && dist > 1e-4) {
            const dirX = dx / dist;
            const dirZ = dz / dist;
            this.applyDisplacement(dirX * moveDist, dirZ * moveDist, resolveMove);
            this.walkPhase =
              (this.walkPhase + step * Math.max(4, this.config.speed * 2.1)) % TAU;
          }
        } else {
          if (dist > 1e-4) this.faceYaw(Math.atan2(dx, dz), step, 9);
          if (this.requestToken(queue, playerPos)) {
            this.enterState('WINDUP', this.config.windupSec);
          }
        }
        break;
      }

      case 'WINDUP': {
        this.stateElapsed += step;
        const remaining = this.config.windupSec - this.stateElapsed;
        if (remaining > WINDUP_TRACK_CUTOFF_SEC && dist > 1e-4) {
          this.faceYaw(
            Math.atan2(dx, dz),
            step,
            WINDUP_TURN_RATES[this.archetype],
          );
        }
        if (this.stateElapsed >= this.config.windupSec) {
          this.beginActiveAttack();
        }
        break;
      }

      case 'ACTIVE': {
        this.stateElapsed += step;
        if (this.stateElapsed >= this.config.activeSec) {
          this.attackHasActive = false;
          this.enterState('RECOVERY', this.config.recoverySec);
        }
        break;
      }

      case 'RECOVERY': {
        this.stateElapsed += step;
        if (dist > 1e-4) this.faceYaw(Math.atan2(dx, dz), step, 2.5);
        if (this.stateElapsed >= this.config.recoverySec) {
          this.enterState('CHASE', 0);
        }
        break;
      }

      case 'STAGGERED': {
        this.stateElapsed += step;
        if (this.knockbackSpeed > 0.05 && step > 0) {
          this.applyDisplacement(
            this.knockbackDirX * this.knockbackSpeed * step,
            this.knockbackDirZ * this.knockbackSpeed * step,
            resolveMove,
          );
          this.knockbackSpeed *= Math.exp(-6 * step);
        } else {
          this.knockbackSpeed = 0;
        }
        if (this.stateElapsed >= this.stateDuration) {
          this.knockbackSpeed = 0;
          const stillAggro = dist <= this.config.aggroRange * 1.7;
          this.enterState(stillAggro ? 'CHASE' : 'IDLE', 0);
        }
        break;
      }

      default:
        break;
    }

    if (this.poiseRegenTimer > 0) {
      this.poiseRegenTimer = Math.max(0, this.poiseRegenTimer - step);
    } else if (step > 0 && this.poise < this.maxPoise) {
      this.poise = Math.min(this.maxPoise, this.poise + this.poiseRegenPerSec * step);
    }

    this.updatePresentation(step);
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------
  private isShieldRaised(): boolean {
    return (
      this.config.hasShield &&
      this.isAlive() &&
      (this.state === 'IDLE' || this.state === 'AGGRO' || this.state === 'CHASE')
    );
  }

  private snapshotPosition(): Vec3 {
    return { x: this.position.x, y: this.position.y, z: this.position.z };
  }

  private applyDamage(payload: DamagePayload): boolean {
    const amount = Number.isFinite(payload.amount) ? Math.max(0, payload.amount) : 0;
    this.hp = clamp(this.hp - amount, 0, this.maxHp);
    const killed = this.hp <= 0;
    this.events.emit('HIT_LANDED', { payload, killed });
    if (!killed) return false;

    this.hp = 0;
    this.attackHasActive = false;
    this.enterState('DEAD', DEATH_ANIM_SEC);
    this.events.emit('ENEMY_KILLED', {
      archetype: this.archetype,
      position: this.snapshotPosition(),
      soulsAwarded: this.config.souls,
    });
    return true;
  }

  private enterStaggered(durationSec: number, payload: DamagePayload): void {
    this.enterState('STAGGERED', durationSec);

    const sx = Number.isFinite(payload.sourcePos.x) ? payload.sourcePos.x : this.position.x;
    const sz = Number.isFinite(payload.sourcePos.z) ? payload.sourcePos.z : this.position.z;
    let dirX = this.position.x - sx;
    let dirZ = this.position.z - sz;
    const length = Math.hypot(dirX, dirZ);
    if (Number.isFinite(length) && length > 1e-4) {
      dirX /= length;
      dirZ /= length;
    } else {
      dirX = -Math.sin(this.yaw);
      dirZ = -Math.cos(this.yaw);
    }
    this.knockbackDirX = dirX;
    this.knockbackDirZ = dirZ;
    const knockback = Number.isFinite(payload.knockback)
      ? clamp(payload.knockback, 0, 20)
      : 0;
    this.knockbackSpeed = knockback * 0.55;
  }

  private enterState(next: EnemyFSMState, durationSec = 0): void {
    this.state = next;
    this.stateElapsed = 0;
    this.stateDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
    if (next !== 'WINDUP' && next !== 'ACTIVE' && this.tokenHeld) {
      this.releaseToken();
    }
    if (next === 'DEAD' || next === 'STAGGERED' || next === 'RECOVERY') {
      this.attackHasActive = false;
    }
  }

  private requestToken(queue: LocalAttackQueue, playerPos: Vec3): boolean {
    this.activeQueue = queue;
    if (this.tokenHeld) {
      if (queue.hasToken(this.id)) return true;
      this.tokenHeld = false;
    }
    const granted = queue.requestToken(this.id, this.position, playerPos);
    this.tokenHeld = granted;
    return granted;
  }

  private releaseToken(): void {
    if (!this.tokenHeld) return;
    this.tokenHeld = false;
    if (this.activeQueue) this.activeQueue.releaseToken(this.id);
  }

  private beginActiveAttack(): void {
    const snap = this.activeAttackSnapshot;
    snap.attackId = nextEnemyAttackId;
    nextEnemyAttackId += 1;
    snap.enemyId = this.id;
    snap.damage = this.config.damage;
    snap.knockback = this.config.knockback;
    snap.isHeavy = this.archetype === 'elite';
    snap.origin.x = this.position.x;
    snap.origin.y = this.position.y;
    snap.origin.z = this.position.z;
    snap.yaw = this.yaw;
    snap.reach = this.attackReach;
    snap.arcDeg = this.attackArcDeg;

    this.enterState('ACTIVE', this.config.activeSec);
    this.attackHasActive = true;
  }

  private faceYaw(targetYaw: number, step: number, rate: number): void {
    if (!Number.isFinite(targetYaw)) return;
    if (step <= 0 || rate <= 0) {
      this.yaw = normalizeAngle(targetYaw);
      return;
    }
    const factor = 1 - Math.exp(-rate * step);
    this.yaw = normalizeAngle(this.yaw + angleDiff(this.yaw, targetYaw) * factor);
  }

  private applyDisplacement(dx: number, dz: number, resolveMove?: MoveResolveFn | null): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dz)) return;
    const cur = this.position;
    const desired = this.scratchDesired;
    desired.x = cur.x + dx;
    desired.y = cur.y;
    desired.z = cur.z + dz;

    let nextX = desired.x;
    let nextY = desired.y;
    let nextZ = desired.z;
    if (resolveMove) {
      const out = this.scratchResolved;
      out.x = desired.x;
      out.y = desired.y;
      out.z = desired.z;
      resolveMove(cur, desired, this.config.radius, out);
      if (Number.isFinite(out.x) && Number.isFinite(out.y) && Number.isFinite(out.z)) {
        nextX = out.x;
        nextY = out.y;
        nextZ = out.z;
      }
    }

    cur.x = nextX;
    cur.y = nextY;
    cur.z = nextZ;
  }

  private updatePresentation(step: number): void {
    this.group.position.set(this.position.x, this.position.y, this.position.z);
    this.group.rotation.y = this.yaw;
    this.rig.updatePose(
      this.state,
      this.stateElapsed,
      this.stateDuration,
      this.walkPhase,
      this.isShieldRaised(),
      step,
    );
  }
}
