import {
  BOSS_CONSTANTS,
  angleDiff,
  clamp,
  clampDelta,
  normalizeAngle,
} from '../core/constants';
import type {
  BeltSlamPhase,
  BossAIState,
  BossAttackId,
  BossTelemetry,
  HealPunishLogEntry,
  RngFn,
  Vec3,
} from '../core/types';

/**
 * Pure deterministic boss AI for «Надзиратель» (The Overseer).
 *
 * Zero Three.js / DOM dependencies: Vitest runs this module in plain Node.
 * All randomness goes through the injected `rng` so the 5-phase
 * BELT_AOE_SLAM, Phase 2 reverse whip and 50% HEAL_PUNISH are reproducible.
 */

export type AIBeltMode =
  | 'IDLE'
  | 'WINDUP'
  | 'RANDOM_HOLD'
  | 'SNAP_TELL'
  | 'STRIKE'
  | 'REVERSE_STRIKE'
  | 'LUNGE'
  | 'SWIPE'
  | 'RECOVERY';

export type AITelegraphMode = 'NONE' | 'WINDUP' | 'HOLD' | 'SNAP' | 'STRIKE';

export interface BossActiveHit {
  readonly attackId: number;
  readonly attack: BossAttackId;
  readonly damage: number;
  readonly knockback: number;
  readonly hitstopMs: number;
  readonly isHeavy: boolean;
  readonly origin: Vec3;
  readonly yaw: number;
  readonly reach: number;
  readonly arcDeg: number;
}

export interface BossAIStepResult {
  activeHit: BossActiveHit | null;
  beltMode: AIBeltMode;
  telegraphMode: AITelegraphMode;
  telegraphArcDeg: number;
  phaseProgress: number;
  moveVelX: number;
  moveVelZ: number;
  enteredPhase2: boolean;
  beltHoldStartedSec: number | null;
  beltSnapTellTriggered: boolean;
  beltStrikeTriggered: { readonly isReverse: boolean } | null;
  healPunishTriggered: HealPunishLogEntry | null;
  staggeredThisStep: boolean;
  backstepTriggered: boolean;
  fistSwingTriggered: { readonly isHeavy: boolean } | null;
  cleaverGroundSlamTriggered: boolean;
  magicCastTriggered: 'spears' | 'pillars' | null;
  magicSpearFireIndex: number | null;
  magicPillarSpawnTriggered: boolean;
  phase2BlastTriggered: boolean;
}

export interface BossDamageResult {
  readonly hp: number;
  readonly killed: boolean;
  readonly staggered: boolean;
  readonly enteredPhase2: boolean;
}

type SimplePhase = 'NONE' | 'WINDUP' | 'ACTIVE' | 'RECOVERY';

const EPS = 1e-9;

// Neutral repositioning cycle (IDLE -> CHASE -> STRAFE) before next action.
const NEUTRAL_WINDOW_SEC = 0.55;
const NEUTRAL_IDLE_END_SEC = 0.12;
const NEUTRAL_CHASE_END_SEC = 0.3;
const NEUTRAL_TURN_RATE = 5;
const NEUTRAL_CHASE_SPEED = 3.2;
const NEUTRAL_STRAFE_SPEED = 2.2;
const NEUTRAL_CHASE_MIN_DIST = 3.2;

// Attack selection weights: favor LeftHand cleaver strongly up close (78% sword / 22% belt),
// while BELT_AOE_SLAM dominates mid/long range and is forced after 2 sword attacks.
const BELT_SELECTION_WEIGHT = 2;
const SWIPE_SELECTION_WEIGHT = 3.5;
const DOUBLE_SELECTION_WEIGHT = 3.5;
const MELEE_PICK_RANGE = 5.5;
const BELT_FORCE_DIST = 8.5;
const BELT_FORCE_ACTIONS = 2;

const BACKSTEP_CHANCE = BOSS_CONSTANTS.BACKSTEP.CHANCE_AFTER_MELEE;
const BACKSTEP_MAX_TRIGGER_DIST = BOSS_CONSTANTS.BACKSTEP.MAX_TRIGGER_DIST;
const BACKSTEP_DISTANCE = BOSS_CONSTANTS.BACKSTEP.DISTANCE;
const BACKSTEP_DURATION_SEC = BOSS_CONSTANTS.BACKSTEP.DURATION_SEC;
const BACKSTEP_LAND_SEC = BOSS_CONSTANTS.BACKSTEP.LAND_SEC;

const SPEARS_COUNT = BOSS_CONSTANTS.MAGIC_SPEARS.COUNT;
const SPEARS_CAST_SEC = BOSS_CONSTANTS.MAGIC_SPEARS.CAST_SEC;
const SPEARS_FIRE_INTERVAL_SEC = BOSS_CONSTANTS.MAGIC_SPEARS.FIRE_INTERVAL_SEC;
const SPEARS_RECOVERY_SEC = BOSS_CONSTANTS.MAGIC_SPEARS.RECOVERY_SEC;

const PILLARS_COUNT = BOSS_CONSTANTS.MAGIC_PILLARS.COUNT;
const PILLARS_CAST_SEC = BOSS_CONSTANTS.MAGIC_PILLARS.CAST_SEC;
const PILLARS_SPAWN_INTERVAL_SEC = BOSS_CONSTANTS.MAGIC_PILLARS.SPAWN_INTERVAL_SEC;
const PILLARS_RECOVERY_SEC = BOSS_CONSTANTS.MAGIC_PILLARS.RECOVERY_SEC;

const FINISHER_P1_CHANCE = BOSS_CONSTANTS.CLEAVER_FINISHER.P1_CHANCE;
const FINISHER_WINDUP_SEC = BOSS_CONSTANTS.CLEAVER_FINISHER.WINDUP_SEC;
const FINISHER_ACTIVE_SEC = BOSS_CONSTANTS.CLEAVER_FINISHER.ACTIVE_SEC;
const FINISHER_RECOVERY_SEC = BOSS_CONSTANTS.CLEAVER_FINISHER.RECOVERY_SEC;
const FINISHER_DAMAGE = BOSS_CONSTANTS.CLEAVER_FINISHER.DAMAGE;
const FINISHER_RANGE = BOSS_CONSTANTS.CLEAVER_FINISHER.RANGE;
const FINISHER_ARC_DEG = BOSS_CONSTANTS.CLEAVER_FINISHER.ARC_DEG;
const FINISHER_KNOCKBACK = BOSS_CONSTANTS.CLEAVER_FINISHER.KNOCKBACK;
const FINISHER_STEP_IN = BOSS_CONSTANTS.CLEAVER_FINISHER.STEP_IN_DIST;
const CLEAVER_STEP_IN = BOSS_CONSTANTS.CLEAVER_STEP_IN_DIST;

const P2_TRANS_WINDUP_SEC = BOSS_CONSTANTS.PHASE2_TRANSITION.WINDUP_SEC;
const P2_TRANS_BLAST_SEC = BOSS_CONSTANTS.PHASE2_TRANSITION.BLAST_SEC;
const P2_TRANS_RECOVERY_SEC = BOSS_CONSTANTS.PHASE2_TRANSITION.RECOVERY_SEC;
const P2_TRANS_RADIUS = BOSS_CONSTANTS.PHASE2_TRANSITION.RADIUS;
const P2_TRANS_DAMAGE = BOSS_CONSTANTS.PHASE2_TRANSITION.DAMAGE;
const P2_TRANS_KNOCKBACK = BOSS_CONSTANTS.PHASE2_TRANSITION.KNOCKBACK;

// BELT_AOE_SLAM tuning mirrors.
const BELT_WINDUP_SEC = BOSS_CONSTANTS.BELT_SLAM.WINDUP_SEC;
const BELT_SNAP_TELL_SEC = BOSS_CONSTANTS.BELT_SLAM.SNAP_TELL_SEC;
const BELT_STRIKE_SEC = BOSS_CONSTANTS.BELT_SLAM.STRIKE_SEC;
const BELT_REVERSE_WINDUP_SEC = BOSS_CONSTANTS.BELT_SLAM.P2_REVERSE_DELAY_SEC;
const BELT_REVERSE_STRIKE_SEC = BOSS_CONSTANTS.BELT_SLAM.P2_REVERSE_STRIKE_SEC;
const BELT_RECOVERY_SEC = BOSS_CONSTANTS.BELT_SLAM.RECOVERY_SEC;
const BELT_RADIUS = BOSS_CONSTANTS.BELT_SLAM.RADIUS;
const BELT_DAMAGE = BOSS_CONSTANTS.BELT_SLAM.DAMAGE;
const BELT_KNOCKBACK = BOSS_CONSTANTS.BELT_SLAM.KNOCKBACK;
const BELT_HITSTOP_MS = BOSS_CONSTANTS.BELT_SLAM.HITSTOP_MS;
const BELT_P2_REVERSE_CHANCE = BOSS_CONSTANTS.BELT_SLAM.P2_REVERSE_CHANCE;
const BELT_P2_REVERSE_DAMAGE = BOSS_CONSTANTS.BELT_SLAM.P2_REVERSE_DAMAGE;
const BELT_P1_HOLD_PRESETS = BOSS_CONSTANTS.BELT_SLAM.P1_HOLD_PRESETS;
const BELT_P2_HOLD_PRESETS = BOSS_CONSTANTS.BELT_SLAM.P2_HOLD_PRESETS;

const BELT_TRACK_RATE = 3.6;
const BELT_REVERSE_TRACK_RATE = 12;
const REVERSE_KNOCKBACK = 7;
const REVERSE_HITSTOP_MS = 55;

// HEAL_PUNISH -> PUNISH_WHIP_LUNGE.
const HEAL_CHANCE = BOSS_CONSTANTS.HEAL_PUNISH.CHANCE;
const LUNGE_WINDUP_SEC = BOSS_CONSTANTS.HEAL_PUNISH.WINDUP_SEC;
const LUNGE_TRACK_CUTOFF_SEC = BOSS_CONSTANTS.HEAL_PUNISH.TRACKING_CUTOFF_SEC;
const LUNGE_ACTIVE_SEC = BOSS_CONSTANTS.HEAL_PUNISH.ACTIVE_SEC;
const LUNGE_RECOVERY_SEC = BOSS_CONSTANTS.HEAL_PUNISH.RECOVERY_SEC;
const LUNGE_DAMAGE = BOSS_CONSTANTS.HEAL_PUNISH.DAMAGE;
const LUNGE_MAX_DIST = BOSS_CONSTANTS.HEAL_PUNISH.LUNGE_MAX_DIST;
const LUNGE_STOP_DIST = 1.4;
const LUNGE_TRACK_RATE = 11;
const LUNGE_REACH = 4.8;
const LUNGE_ARC_DEG = 120;
const LUNGE_KNOCKBACK = 7;
const LUNGE_HITSTOP_MS = 55;
const PUNISH_FLASH_DECAY_SEC = 0.9;

// CLOSE_SWIPE.
const SWIPE_WINDUP_SEC = 0.36;
const SWIPE_ACTIVE_SEC = 0.14;
const SWIPE_RECOVERY_SEC = 0.55;
const SWIPE_TRACK_CUTOFF_SEC = 0.1;
const SWIPE_TRACK_RATE = 10;
const SWIPE_DAMAGE = BOSS_CONSTANTS.CLOSE_SWIPE.DAMAGE;
const SWIPE_RANGE = BOSS_CONSTANTS.CLOSE_SWIPE.RANGE;
const SWIPE_ARC_DEG = 150;
const SWIPE_KNOCKBACK = 4.5;
const SWIPE_HITSTOP_MS = 40;
const SWIPE_TOTAL_SEC = SWIPE_WINDUP_SEC + SWIPE_ACTIVE_SEC + SWIPE_RECOVERY_SEC;

// DOUBLE_SLASH.
const DOUBLE_WINDUP_SEC = 0.45;
const DOUBLE_ACTIVE_SEC = 0.14;
const DOUBLE_INTERVAL_SEC = BOSS_CONSTANTS.DOUBLE_SLASH.INTERVAL_SEC;
const DOUBLE_RECOVERY_SEC = 0.7;
const DOUBLE_HIT1_START = DOUBLE_WINDUP_SEC;
const DOUBLE_HIT1_END = DOUBLE_HIT1_START + DOUBLE_ACTIVE_SEC;
const DOUBLE_HIT2_START = DOUBLE_HIT1_START + DOUBLE_INTERVAL_SEC;
const DOUBLE_HIT2_END = DOUBLE_HIT2_START + DOUBLE_ACTIVE_SEC;
const DOUBLE_TOTAL_SEC = DOUBLE_HIT2_END + DOUBLE_RECOVERY_SEC;
const DOUBLE_TRACK_CUTOFF_SEC = 0.08;
const DOUBLE_TRACK_RATE = 8;
const DOUBLE_RANGE = BOSS_CONSTANTS.DOUBLE_SLASH.RANGE;
const DOUBLE_DAMAGE_1 = BOSS_CONSTANTS.DOUBLE_SLASH.DAMAGE_1;
const DOUBLE_DAMAGE_2 = BOSS_CONSTANTS.DOUBLE_SLASH.DAMAGE_2;
const DOUBLE_ARC_DEG = 150;
const DOUBLE_KNOCKBACK_1 = 4.5;
const DOUBLE_KNOCKBACK_2 = 5;
const DOUBLE_HITSTOP_MS = 45;

// GAP_CLOSER.
const GAP_CLOSER_RANGE = BOSS_CONSTANTS.GAP_CLOSER.MIN_DIST;
const GAP_CLOSER_DAMAGE = BOSS_CONSTANTS.GAP_CLOSER.DAMAGE;
const GAP_CLOSER_WINDUP_SEC = 0.45;
const GAP_CLOSER_ACTIVE_SEC = 0.16;
const GAP_CLOSER_RECOVERY_SEC = 0.65;
const GAP_CLOSER_TOTAL_SEC =
  GAP_CLOSER_WINDUP_SEC + GAP_CLOSER_ACTIVE_SEC + GAP_CLOSER_RECOVERY_SEC;
const GAP_CLOSER_TRACK_CUTOFF_SEC = 0.12;
const GAP_CLOSER_TRACK_RATE = 12;
const GAP_CLOSER_STOP_DIST = 1.8;
const GAP_CLOSER_MAX_SPEED = 32;
const GAP_CLOSER_MAX_DISTANCE = 16;
const GAP_CLOSER_REACH = 3.9;
const GAP_CLOSER_ARC_DEG = 120;
const GAP_CLOSER_KNOCKBACK = 6;
const GAP_CLOSER_HITSTOP_MS = 50;

function sanitizeCoord(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function sanitizeUnit(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return clamp(raw, 0, 0.9999999);
}

function pickPresetIndex(raw: number, count: number): number {
  const safeCount = Math.max(1, Math.floor(count));
  return Math.min(safeCount - 1, Math.floor(sanitizeUnit(raw) * safeCount));
}

export class BossAI {
  readonly maxHp = BOSS_CONSTANTS.MAX_HP;
  hp: number = BOSS_CONSTANTS.MAX_HP;
  phase: 1 | 2 = 1;

  readonly maxPoise = BOSS_CONSTANTS.MAX_POISE;
  poise: number = BOSS_CONSTANTS.MAX_POISE;
  readonly staggerDuration = BOSS_CONSTANTS.STAGGER_DURATION_SEC;

  readonly position: Vec3;
  yaw = 0;

  state: BossAIState = 'DORMANT';
  activeAttack: BossAttackId | null = null;
  beltPhase: BeltSlamPhase = 'NONE';
  currentHoldSec = 0;
  holdElapsedSec = 0;
  staggerElapsed = 0;

  private readonly spawnPos: Vec3;
  private readonly rng: RngFn;

  private phaseElapsed = 0;
  private attackElapsed = 0;
  private neutralTimer = 0;
  private simplePhase: SimplePhase = 'NONE';

  private actionsSinceBeltSlam = 0;
  private attackIdCounter = 0;
  lastHealPunish: HealPunishLogEntry | null = null;
  private healPunishFlash = 0;

  private neutralWindowCount = 0;
  private strafeSign = 1;

  private lungeDistance = 0;
  private lungeTraveled = 0;
  private gapLeapDistance = 0;
  private gapLeapTraveled = 0;
  private gapLeapSpeed = 0;
  private doubleHit1Created = false;
  private doubleHit2Created = false;
  private magicActionIndex = 0;
  private magicEventTimer = 0;
  private overlaySpearsRemaining = 0;
  private overlaySpearsTimer = 0;
  private overlaySpearIndex = 0;
  private overlayPillarsRemaining = 0;
  private overlayPillarsTimer = 0;
  private backstepDirX = 0;
  private backstepDirZ = -1;
  private backstepTraveled = 0;
  private meleeStepTraveled = 0;
  private phase2TransitionDone = false;

  private hasActiveHit = false;
  private activeHitSnapshot: BossActiveHit | null = null;

  // Pending events produced outside step() (applyDamage / onPlayerHealStart).
  private pendingPhase2 = false;
  private pendingPhase2Transition = false;
  private pendingStagger = false;
  private pendingHealPunish: HealPunishLogEntry | null = null;

  // Transient outputs for the current step.
  private stepMoveVelX = 0;
  private stepMoveVelZ = 0;
  private stepBeltHoldStartedSec: number | null = null;
  private stepBeltSnapTellTriggered = false;
  private stepBeltStrikeTriggered: { readonly isReverse: boolean } | null = null;
  private stepBackstepTriggered = false;
  private stepFistSwingTriggered: { readonly isHeavy: boolean } | null = null;
  private stepCleaverGroundSlamTriggered = false;
  private stepMagicCastTriggered: 'spears' | 'pillars' | null = null;
  private stepMagicSpearFireIndex: number | null = null;
  private stepMagicPillarSpawnTriggered = false;
  private stepPhase2BlastTriggered = false;

  constructor(spawnPos: Vec3, rng: RngFn = Math.random) {
    const sx = sanitizeCoord(spawnPos.x, 0);
    const sy = sanitizeCoord(spawnPos.y, 0);
    const sz = sanitizeCoord(spawnPos.z, 0);
    this.spawnPos = { x: sx, y: sy, z: sz };
    this.position = { x: sx, y: sy, z: sz };
    this.rng = typeof rng === 'function' ? rng : Math.random;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  activate(): void {
    if (this.state !== 'DORMANT') return;
    if (this.hp <= 0) return;
    this.state = 'IDLE';
    this.neutralTimer = 0;
    this.activeAttack = null;
    this.beltPhase = 'NONE';
    this.simplePhase = 'NONE';
    this.hasActiveHit = false;
    this.activeHitSnapshot = null;
  }

  reset(spawnPos: Vec3): void {
    this.position.x = sanitizeCoord(spawnPos.x, this.spawnPos.x);
    this.position.y = sanitizeCoord(spawnPos.y, this.spawnPos.y);
    this.position.z = sanitizeCoord(spawnPos.z, this.spawnPos.z);
    this.yaw = 0;

    this.hp = this.maxHp;
    this.phase = 1;
    this.poise = this.maxPoise;

    this.state = 'DORMANT';
    this.activeAttack = null;
    this.beltPhase = 'NONE';
    this.simplePhase = 'NONE';
    this.currentHoldSec = 0;
    this.holdElapsedSec = 0;
    this.staggerElapsed = 0;
    this.phaseElapsed = 0;
    this.attackElapsed = 0;
    this.neutralTimer = 0;
    this.actionsSinceBeltSlam = 0;
    this.lastHealPunish = null;
    this.healPunishFlash = 0;
    this.neutralWindowCount = 0;
    this.strafeSign = 1;
    this.lungeDistance = 0;
    this.lungeTraveled = 0;
    this.gapLeapDistance = 0;
    this.gapLeapTraveled = 0;
    this.gapLeapSpeed = 0;
    this.doubleHit1Created = false;
    this.doubleHit2Created = false;
    this.magicActionIndex = 0;
    this.magicEventTimer = 0;
    this.overlaySpearsRemaining = 0;
    this.overlaySpearsTimer = 0;
    this.overlaySpearIndex = 0;
    this.overlayPillarsRemaining = 0;
    this.overlayPillarsTimer = 0;
    this.backstepDirX = 0;
    this.backstepDirZ = -1;
    this.backstepTraveled = 0;
    this.meleeStepTraveled = 0;
    this.phase2TransitionDone = false;
    this.hasActiveHit = false;
    this.activeHitSnapshot = null;
    this.pendingPhase2 = false;
    this.pendingPhase2Transition = false;
    this.pendingStagger = false;
    this.pendingHealPunish = null;
    this.stepMoveVelX = 0;
    this.stepMoveVelZ = 0;
    this.stepBeltHoldStartedSec = null;
    this.stepBeltSnapTellTriggered = false;
    this.stepBeltStrikeTriggered = null;
    this.stepBackstepTriggered = false;
    this.stepFistSwingTriggered = null;
    this.stepCleaverGroundSlamTriggered = false;
    this.stepMagicCastTriggered = null;
    this.stepMagicSpearFireIndex = null;
    this.stepMagicPillarSpawnTriggered = false;
    this.stepPhase2BlastTriggered = false;
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  getTelemetry(): BossTelemetry {
    return {
      hp: this.hp,
      maxHp: this.maxHp,
      phase: this.phase,
      state: this.state,
      activeAttack: this.activeAttack,
      beltPhase: this.beltPhase,
      currentHoldSec: this.currentHoldSec,
      holdElapsedSec: this.holdElapsedSec,
      lastHealPunish: this.lastHealPunish,
      poise: this.poise,
      maxPoise: this.maxPoise,
    };
  }

  getHealPunishFlash(): number {
    if (!Number.isFinite(this.healPunishFlash)) return 0;
    return clamp(this.healPunishFlash, 0, 1);
  }

  // ---------------------------------------------------------------------------
  // HEAL_PUNISH
  // ---------------------------------------------------------------------------

  onPlayerHealStart(_playerPos: Vec3, elapsedSec: number): HealPunishLogEntry | null {
    const neutral =
      this.state === 'IDLE' || this.state === 'CHASE' || this.state === 'STRAFE';
    if (!neutral) return null;

    const rawRoll = this.rng();
    const roll = Number.isFinite(rawRoll) ? clamp(rawRoll, 0, 1) : 0;
    const triggered = roll < HEAL_CHANCE;
    const time = Number.isFinite(elapsedSec) ? Math.max(0, elapsedSec) : 0;
    const formatted = 'Roll: ' + roll.toFixed(2) + (triggered ? ' -> TRIGGERED' : ' -> SKIPPED');
    const entry: HealPunishLogEntry = {
      roll,
      triggered,
      formatted,
      timestampSec: time,
    };
    this.lastHealPunish = entry;

    if (triggered) {
      this.healPunishFlash = 1;
      this.pendingHealPunish = entry;
      // No awkward sprint lunge: punish Estus directly with a sharp belt slam
      // (and an instant Phase 2 spear volley overlay!).
      this.startBeltSlam();
      if (this.phase === 2) {
        this.queueOverlaySpears(0.05);
      }
    }

    return entry;
  }

  // ---------------------------------------------------------------------------
  // Damage / poise / phase
  // ---------------------------------------------------------------------------

  applyDamage(amount: number, poiseDamage: number): BossDamageResult {
    if (this.state === 'DORMANT' || this.state === 'DEAD') {
      return {
        hp: this.hp,
        killed: this.state === 'DEAD',
        staggered: false,
        enteredPhase2: false,
      };
    }

    const dmg = Number.isFinite(amount) ? Math.max(0, amount) : 0;
    const poiseDmg = Number.isFinite(poiseDamage) ? Math.max(0, poiseDamage) : 0;

    this.hp = clamp(this.hp - dmg, 0, this.maxHp);

    if (this.hp <= 0) {
      this.hp = 0;
      this.enterDead();
      return { hp: 0, killed: true, staggered: false, enteredPhase2: false };
    }

    let enteredPhase2 = false;
    if (this.phase === 1 && this.hp <= this.maxHp * BOSS_CONSTANTS.PHASE2_HP_RATIO) {
      this.phase = 2;
      this.pendingPhase2 = true;
      this.pendingPhase2Transition = true;
      enteredPhase2 = true;
    }

    if (poiseDmg > 0) {
      this.poise = Math.max(0, this.poise - poiseDmg);
    }

    let staggered = false;
    if (this.poise <= 1e-6) {
      this.poise = this.maxPoise;
      this.enterStaggered();
      staggered = true;
    }

    return { hp: this.hp, killed: false, staggered, enteredPhase2 };
  }

  private enterDead(): void {
    this.state = 'DEAD';
    this.activeAttack = null;
    this.beltPhase = 'NONE';
    this.simplePhase = 'NONE';
    this.phaseElapsed = 0;
    this.attackElapsed = 0;
    this.hasActiveHit = false;
    this.activeHitSnapshot = null;
    this.lungeDistance = 0;
    this.lungeTraveled = 0;
    this.gapLeapDistance = 0;
    this.gapLeapTraveled = 0;
    this.gapLeapSpeed = 0;
    this.doubleHit1Created = false;
    this.doubleHit2Created = false;
    this.overlaySpearsRemaining = 0;
    this.overlayPillarsRemaining = 0;
    this.pendingStagger = false;
    this.pendingHealPunish = null;
  }

  private enterStaggered(): void {
    this.state = 'STAGGERED';
    this.staggerElapsed = 0;
    this.activeAttack = null;
    this.beltPhase = 'NONE';
    this.simplePhase = 'NONE';
    this.phaseElapsed = 0;
    this.attackElapsed = 0;
    this.hasActiveHit = false;
    this.activeHitSnapshot = null;
    this.lungeDistance = 0;
    this.lungeTraveled = 0;
    this.gapLeapDistance = 0;
    this.gapLeapTraveled = 0;
    this.gapLeapSpeed = 0;
    this.doubleHit1Created = false;
    this.doubleHit2Created = false;
    this.overlaySpearsRemaining = 0;
    this.overlayPillarsRemaining = 0;
    this.pendingStagger = true;
    this.pendingHealPunish = null;
  }

  // ---------------------------------------------------------------------------
  // Simulation
  // ---------------------------------------------------------------------------

  step(rawDt: number, playerPos: Vec3, playerAlive: boolean): BossAIStepResult {
    const dt = clampDelta(rawDt);

    this.stepMoveVelX = 0;
    this.stepMoveVelZ = 0;
    this.stepBeltHoldStartedSec = null;
    this.stepBeltSnapTellTriggered = false;
    this.stepBeltStrikeTriggered = null;
    this.stepBackstepTriggered = false;
    this.stepFistSwingTriggered = null;
    this.stepCleaverGroundSlamTriggered = false;
    this.stepMagicCastTriggered = null;
    this.stepMagicSpearFireIndex = null;
    this.stepMagicPillarSpawnTriggered = false;
    this.stepPhase2BlastTriggered = false;

    const enteredPhase2 = this.pendingPhase2;
    this.pendingPhase2 = false;
    const staggeredThisStep = this.pendingStagger;
    this.pendingStagger = false;
    const healPunishTriggered = this.pendingHealPunish;
    this.pendingHealPunish = null;

    if (this.healPunishFlash > 0 && dt > 0) {
      this.healPunishFlash = Math.max(
        0,
        this.healPunishFlash - dt / PUNISH_FLASH_DECAY_SEC,
      );
    }

    const pValid =
      playerAlive === true &&
      Number.isFinite(playerPos.x) &&
      Number.isFinite(playerPos.z);

    if (this.state === 'DORMANT' || this.state === 'DEAD') {
      return this.makeResult(enteredPhase2, staggeredThisStep, healPunishTriggered);
    }

    if (this.state === 'STAGGERED') {
      if (dt > 0) {
        this.staggerElapsed += dt;
        if (this.staggerElapsed >= this.staggerDuration - EPS) {
          this.enterNeutral();
        }
      }
      return this.makeResult(enteredPhase2, staggeredThisStep, healPunishTriggered);
    }

    if (!pValid) {
      if (this.state === 'ATTACK') {
        this.enterNeutral();
      } else {
        this.state = 'IDLE';
      }
      return this.makeResult(enteredPhase2, staggeredThisStep, healPunishTriggered);
    }

    if (
      this.pendingPhase2Transition &&
      !this.phase2TransitionDone &&
      this.activeAttack !== 'PHASE2_TRANSITION'
    ) {
      this.pendingPhase2Transition = false;
      this.phase2TransitionDone = true;
      this.startPhase2Transition();
    }

    if (this.state === 'IDLE' || this.state === 'CHASE' || this.state === 'STRAFE') {
      this.updateNeutral(dt, playerPos);
    } else if (this.state === 'ATTACK') {
      this.updateAttack(dt, playerPos);
    }

    // Advance concurrent Phase 2 magic overlays (spears / pillars woven into attacks).
    this.updateOverlayMagic(dt);

    return this.makeResult(enteredPhase2, staggeredThisStep, healPunishTriggered);
  }

  private updateNeutral(dt: number, playerPos: Vec3): void {
    this.neutralTimer += dt;

    const dx = playerPos.x - this.position.x;
    const dz = playerPos.z - this.position.z;
    const rawDist = Math.hypot(dx, dz);
    const dist = Number.isFinite(rawDist) ? rawDist : 0;

    if (dist > GAP_CLOSER_RANGE) {
      // No awkward sprint lunge: punish long distance with the full-arena belt slam.
      this.startBeltSlam();
      return;
    }

    if (this.neutralTimer >= NEUTRAL_WINDOW_SEC - EPS) {
      this.selectAndStartAttack(dist);
      return;
    }

    if (this.neutralTimer < NEUTRAL_IDLE_END_SEC) {
      this.state = 'IDLE';
    } else if (this.neutralTimer < NEUTRAL_CHASE_END_SEC) {
      this.state = 'CHASE';
    } else {
      this.state = 'STRAFE';
    }

    if (dist > 1e-4) {
      this.faceYaw(Math.atan2(dx, dz), dt, NEUTRAL_TURN_RATE);
    }

    if (this.state === 'CHASE') {
      if (dist > NEUTRAL_CHASE_MIN_DIST) {
        const vx = (dx / dist) * NEUTRAL_CHASE_SPEED;
        const vz = (dz / dist) * NEUTRAL_CHASE_SPEED;
        this.applyVelocity(vx, vz, dt);
      }
    } else if (this.state === 'STRAFE') {
      if (dist > 1e-4) {
        const tx = (dz / dist) * this.strafeSign;
        const tz = (-dx / dist) * this.strafeSign;
        this.applyVelocity(tx * NEUTRAL_STRAFE_SPEED, tz * NEUTRAL_STRAFE_SPEED, dt);
      }
    }
  }

  private selectAndStartAttack(dist: number): void {
    if (dist > GAP_CLOSER_RANGE) {
      this.startBeltSlam();
      return;
    }

    if (dist <= BELT_FORCE_DIST && this.actionsSinceBeltSlam >= BELT_FORCE_ACTIONS) {
      this.startBeltSlam();
      return;
    }

    const canSwipe = dist <= MELEE_PICK_RANGE;
    const canDouble = dist <= MELEE_PICK_RANGE;
    if (!canSwipe && !canDouble) {
      this.startBeltSlam();
      return;
    }

    const total =
      BELT_SELECTION_WEIGHT +
      (canSwipe ? SWIPE_SELECTION_WEIGHT : 0) +
      (canDouble ? DOUBLE_SELECTION_WEIGHT : 0);
    const rawRoll = this.rng();
    const roll = sanitizeUnit(rawRoll) * total;

    if (roll < BELT_SELECTION_WEIGHT) {
      this.startBeltSlam();
      return;
    }
    const swipeEnd = BELT_SELECTION_WEIGHT + (canSwipe ? SWIPE_SELECTION_WEIGHT : 0);
    if (canSwipe && roll < swipeEnd) {
      this.startSimpleAttack('CLOSE_SWIPE', dist);
      return;
    }
    if (canDouble) {
      this.startSimpleAttack('DOUBLE_SLASH', dist);
      return;
    }
    this.startBeltSlam();
  }

  // ---------------------------------------------------------------------------
  // Attack starters
  // ---------------------------------------------------------------------------

  private startBeltSlam(): void {
    this.state = 'ATTACK';
    this.activeAttack = 'BELT_AOE_SLAM';
    this.actionsSinceBeltSlam = 0;
    this.neutralTimer = 0;
    this.simplePhase = 'NONE';
    this.attackElapsed = 0;
    this.hasActiveHit = false;
    this.activeHitSnapshot = null;
    this.currentHoldSec = 0;
    this.holdElapsedSec = 0;
    this.lungeDistance = 0;
    this.lungeTraveled = 0;
    this.gapLeapDistance = 0;
    this.gapLeapTraveled = 0;
    this.gapLeapSpeed = 0;
    this.doubleHit1Created = false;
    this.doubleHit2Created = false;
    this.meleeStepTraveled = 0;
    this.beltPhase = 'NONE';
    this.enterBeltPhase('WINDUP');
  }

  private startSimpleAttack(attack: BossAttackId, dist: number): void {
    this.state = 'ATTACK';
    this.activeAttack = attack;
    this.actionsSinceBeltSlam = Math.min(99, this.actionsSinceBeltSlam + 1);
    this.neutralTimer = 0;
    this.phaseElapsed = 0;
    this.attackElapsed = 0;
    this.hasActiveHit = false;
    this.activeHitSnapshot = null;
    this.lungeDistance = 0;
    this.lungeTraveled = 0;
    this.gapLeapDistance = 0;
    this.gapLeapTraveled = 0;
    this.gapLeapSpeed = 0;
    this.doubleHit1Created = false;
    this.doubleHit2Created = false;
    this.meleeStepTraveled = 0;
    this.beltPhase = 'NONE';
    this.simplePhase = 'WINDUP';

    if (attack === 'PUNISH_WHIP_LUNGE') {
      this.lungeDistance = clamp(dist - LUNGE_STOP_DIST, 0, LUNGE_MAX_DIST);
      this.beltPhase = 'WINDUP';
    } else if (attack === 'GAP_CLOSER') {
      const d = clamp(dist - GAP_CLOSER_STOP_DIST, 0, GAP_CLOSER_MAX_DISTANCE);
      this.gapLeapDistance = d;
      this.gapLeapSpeed =
        GAP_CLOSER_WINDUP_SEC > 0
          ? Math.min(GAP_CLOSER_MAX_SPEED, d / GAP_CLOSER_WINDUP_SEC)
          : 0;
    } else if (attack === 'DOUBLE_SLASH') {
      this.simplePhase = 'NONE';
    }
  }

  private startBackstep(playerPos: Vec3): void {
    this.state = 'ATTACK';
    this.activeAttack = 'BACKSTEP_RETREAT';
    this.neutralTimer = 0;
    this.phaseElapsed = 0;
    this.attackElapsed = 0;
    this.simplePhase = 'ACTIVE';
    this.beltPhase = 'NONE';
    this.hasActiveHit = false;
    this.activeHitSnapshot = null;
    this.backstepTraveled = 0;

    const dx = this.position.x - sanitizeCoord(playerPos.x, this.position.x);
    const dz = this.position.z - sanitizeCoord(playerPos.z, this.position.z);
    const len = Math.hypot(dx, dz);
    if (len > 1e-4 && Number.isFinite(len)) {
      this.backstepDirX = dx / len;
      this.backstepDirZ = dz / len;
    } else {
      this.backstepDirX = -Math.sin(this.yaw);
      this.backstepDirZ = -Math.cos(this.yaw);
    }
    this.stepBackstepTriggered = true;
    // In Phase 2, fire a chasing spear volley while leaping back.
    if (this.phase === 2) {
      this.queueOverlaySpears(0.08);
    }
  }

  private queueOverlaySpears(initialDelaySec: number): void {
    this.overlaySpearsRemaining = SPEARS_COUNT;
    this.overlaySpearIndex = 0;
    this.overlaySpearsTimer = Math.max(0, initialDelaySec);
    this.stepMagicCastTriggered = 'spears';
  }

  private queueOverlayPillars(initialDelaySec: number): void {
    this.overlayPillarsRemaining = PILLARS_COUNT;
    this.overlayPillarsTimer = Math.max(0, initialDelaySec);
    this.stepMagicCastTriggered = 'pillars';
  }

  private updateOverlayMagic(dt: number): void {
    if (this.overlaySpearsRemaining > 0) {
      this.overlaySpearsTimer -= dt;
      if (this.overlaySpearsTimer <= EPS) {
        this.stepMagicSpearFireIndex = this.overlaySpearIndex;
        this.overlaySpearIndex += 1;
        this.overlaySpearsRemaining -= 1;
        this.overlaySpearsTimer = SPEARS_FIRE_INTERVAL_SEC;
      }
    }
    if (this.overlayPillarsRemaining > 0) {
      this.overlayPillarsTimer -= dt;
      if (this.overlayPillarsTimer <= EPS) {
        this.stepMagicPillarSpawnTriggered = true;
        this.overlayPillarsRemaining -= 1;
        this.overlayPillarsTimer = PILLARS_SPAWN_INTERVAL_SEC;
      }
    }
  }

  private startPhase2Transition(): void {
    this.state = 'ATTACK';
    this.activeAttack = 'PHASE2_TRANSITION';
    this.neutralTimer = 0;
    this.phaseElapsed = 0;
    this.attackElapsed = 0;
    this.simplePhase = 'WINDUP';
    this.beltPhase = 'NONE';
    this.hasActiveHit = false;
    this.activeHitSnapshot = null;
    this.lungeDistance = 0;
    this.lungeTraveled = 0;
    this.gapLeapDistance = 0;
    this.gapLeapTraveled = 0;
    this.gapLeapSpeed = 0;
    this.doubleHit1Created = false;
    this.doubleHit2Created = false;
  }

  private enterBeltPhase(next: BeltSlamPhase): void {
    this.beltPhase = next;
    this.phaseElapsed = 0;
    this.hasActiveHit = false;

    if (next === 'RANDOM_HOLD') {
      const presets = this.phase === 2 ? BELT_P2_HOLD_PRESETS : BELT_P1_HOLD_PRESETS;
      const raw = this.rng();
      const idx = pickPresetIndex(raw, presets.length);
      const chosen = presets[idx] ?? presets[0] ?? 0.55;
      this.currentHoldSec = chosen;
      this.holdElapsedSec = 0;
      this.stepBeltHoldStartedSec = chosen;
      // In Phase 2, weave spears straight into the charged belt hold!
      if (this.phase === 2) {
        this.queueOverlaySpears(0.18);
      }
    } else if (next === 'SNAP_TELL') {
      // Facing is hard-locked immediately; no yaw mutation until STRIKE ends.
      this.stepBeltSnapTellTriggered = true;
    } else if (next === 'STRIKE') {
      this.spawnActiveHit(
        'BELT_AOE_SLAM',
        BELT_DAMAGE,
        BELT_KNOCKBACK,
        BELT_HITSTOP_MS,
        true,
        BELT_RADIUS,
        this.phase === 2
          ? BOSS_CONSTANTS.BELT_SLAM.P2_ARC_DEG
          : BOSS_CONSTANTS.BELT_SLAM.P1_ARC_DEG,
      );
      this.stepBeltStrikeTriggered = { isReverse: false };
      // In Phase 2, erupt ground pillars beneath the player on belt impact!
      if (this.phase === 2) {
        this.queueOverlayPillars(0.05);
      }
    } else if (next === 'REVERSE_STRIKE') {
      this.spawnActiveHit(
        'BELT_AOE_SLAM',
        BELT_P2_REVERSE_DAMAGE,
        REVERSE_KNOCKBACK,
        REVERSE_HITSTOP_MS,
        true,
        BELT_RADIUS,
        BOSS_CONSTANTS.BELT_SLAM.P2_ARC_DEG,
      );
      this.stepBeltStrikeTriggered = { isReverse: true };
      if (this.phase === 2) {
        this.queueOverlayPillars(0.05);
      }
    } else if (next === 'RECOVERY' || next === 'REVERSE_WINDUP') {
      this.activeHitSnapshot = null;
      this.hasActiveHit = false;
    }
  }

  private spawnActiveHit(
    attack: BossAttackId,
    damage: number,
    knockback: number,
    hitstopMs: number,
    isHeavy: boolean,
    reach: number,
    arcDeg: number,
  ): void {
    this.attackIdCounter += 1;
    this.activeHitSnapshot = {
      attackId: this.attackIdCounter,
      attack,
      damage,
      knockback,
      hitstopMs,
      isHeavy,
      origin: {
        x: this.position.x,
        y: this.position.y,
        z: this.position.z,
      },
      yaw: this.yaw,
      reach,
      arcDeg,
    };
    this.hasActiveHit = true;
  }

  // ---------------------------------------------------------------------------
  // Attack updates
  // ---------------------------------------------------------------------------

  private updateAttack(dt: number, playerPos: Vec3): void {
    switch (this.activeAttack) {
      case 'BELT_AOE_SLAM':
        this.updateBeltSlam(dt, playerPos);
        break;
      case 'PUNISH_WHIP_LUNGE':
        this.updatePunishLunge(dt, playerPos);
        break;
      case 'CLOSE_SWIPE':
        this.updateCloseSwipe(dt, playerPos);
        break;
      case 'DOUBLE_SLASH':
        this.updateDoubleSlash(dt, playerPos);
        break;
      case 'CLEAVER_FINISHER':
        this.updateCleaverFinisher(dt, playerPos);
        break;
      case 'GAP_CLOSER':
        this.updateGapCloser(dt, playerPos);
        break;
      case 'BACKSTEP_RETREAT':
        this.updateBackstep(dt, playerPos);
        break;
      case 'MAGIC_SPEARS':
        this.updateMagicSpears(dt, playerPos);
        break;
      case 'MAGIC_PILLARS':
        this.updateMagicPillars(dt, playerPos);
        break;
      case 'PHASE2_TRANSITION':
        this.updatePhase2Transition(dt);
        break;
      default:
        this.enterNeutral();
        break;
    }
  }

  private updateBeltSlam(dt: number, playerPos: Vec3): void {
    switch (this.beltPhase) {
      case 'WINDUP': {
        this.faceTarget(playerPos, dt, BELT_TRACK_RATE);
        this.phaseElapsed += dt;
        if (this.phaseElapsed >= BELT_WINDUP_SEC - EPS) {
          const overflow = Math.max(0, this.phaseElapsed - BELT_WINDUP_SEC);
          this.enterBeltPhase('RANDOM_HOLD');
          this.phaseElapsed = overflow;
          this.holdElapsedSec = Math.min(overflow, this.currentHoldSec);
        }
        break;
      }

      case 'RANDOM_HOLD': {
        this.faceTarget(playerPos, dt, BELT_TRACK_RATE);
        this.phaseElapsed += dt;
        if (this.phaseElapsed >= this.currentHoldSec - EPS) {
          const overflow = Math.max(0, this.phaseElapsed - this.currentHoldSec);
          this.holdElapsedSec = this.currentHoldSec;
          this.enterBeltPhase('SNAP_TELL');
          this.phaseElapsed = overflow;
        } else {
          this.holdElapsedSec = Math.max(0, this.phaseElapsed);
        }
        break;
      }

      case 'SNAP_TELL': {
        // Hard facing lock: no faceTarget call in SNAP_TELL.
        this.phaseElapsed += dt;
        if (this.phaseElapsed >= BELT_SNAP_TELL_SEC - EPS) {
          const overflow = Math.max(0, this.phaseElapsed - BELT_SNAP_TELL_SEC);
          this.enterBeltPhase('STRIKE');
          this.phaseElapsed = overflow;
        }
        break;
      }

      case 'STRIKE': {
        this.phaseElapsed += dt;
        if (this.phaseElapsed >= BELT_STRIKE_SEC - EPS) {
          const overflow = Math.max(0, this.phaseElapsed - BELT_STRIKE_SEC);
          if (this.phase === 2) {
            const roll = this.rng();
            const reverse = Number.isFinite(roll) && roll < BELT_P2_REVERSE_CHANCE;
            this.enterBeltPhase(reverse ? 'REVERSE_WINDUP' : 'RECOVERY');
          } else {
            this.enterBeltPhase('RECOVERY');
          }
          this.phaseElapsed = overflow;
        }
        break;
      }

      case 'REVERSE_WINDUP': {
        this.faceTarget(playerPos, dt, BELT_REVERSE_TRACK_RATE);
        this.phaseElapsed += dt;
        if (this.phaseElapsed >= BELT_REVERSE_WINDUP_SEC - EPS) {
          const overflow = Math.max(0, this.phaseElapsed - BELT_REVERSE_WINDUP_SEC);
          this.enterBeltPhase('REVERSE_STRIKE');
          this.phaseElapsed = overflow;
        }
        break;
      }

      case 'REVERSE_STRIKE': {
        // Facing stays locked through the reverse whip as well.
        this.phaseElapsed += dt;
        if (this.phaseElapsed >= BELT_REVERSE_STRIKE_SEC - EPS) {
          const overflow = Math.max(0, this.phaseElapsed - BELT_REVERSE_STRIKE_SEC);
          this.enterBeltPhase('RECOVERY');
          this.phaseElapsed = overflow;
        }
        break;
      }

      case 'RECOVERY': {
        this.phaseElapsed += dt;
        if (this.phaseElapsed >= BELT_RECOVERY_SEC - EPS) {
          this.enterNeutral();
        }
        break;
      }

      default:
        this.enterNeutral();
        break;
    }
  }

  private updatePunishLunge(dt: number, playerPos: Vec3): void {
    if (this.simplePhase === 'WINDUP') {
      const trackingCutoff = LUNGE_WINDUP_SEC - LUNGE_TRACK_CUTOFF_SEC;
      if (this.phaseElapsed < trackingCutoff) {
        this.faceTarget(playerPos, dt, LUNGE_TRACK_RATE);
      }

      if (this.lungeTraveled < this.lungeDistance && dt > 0) {
        const speed = this.lungeDistance / LUNGE_WINDUP_SEC;
        const remaining = this.lungeDistance - this.lungeTraveled;
        const moveDist = Math.min(remaining, speed * dt);
        if (moveDist > 0) {
          const dirX = Math.sin(this.yaw);
          const dirZ = Math.cos(this.yaw);
          const vx = (moveDist / dt) * dirX;
          const vz = (moveDist / dt) * dirZ;
          this.applyVelocity(vx, vz, dt);
          this.lungeTraveled += moveDist;
        }
      }

      this.phaseElapsed += dt;
      if (this.phaseElapsed >= LUNGE_WINDUP_SEC - EPS) {
        const overflow = Math.max(0, this.phaseElapsed - LUNGE_WINDUP_SEC);
        this.simplePhase = 'ACTIVE';
        this.beltPhase = 'STRIKE';
        this.phaseElapsed = overflow;
        this.spawnActiveHit(
          'PUNISH_WHIP_LUNGE',
          LUNGE_DAMAGE,
          LUNGE_KNOCKBACK,
          LUNGE_HITSTOP_MS,
          true,
          LUNGE_REACH,
          LUNGE_ARC_DEG,
        );
      }
      return;
    }

    if (this.simplePhase === 'ACTIVE') {
      this.phaseElapsed += dt;
      if (this.phaseElapsed >= LUNGE_ACTIVE_SEC - EPS) {
        const overflow = Math.max(0, this.phaseElapsed - LUNGE_ACTIVE_SEC);
        this.simplePhase = 'RECOVERY';
        this.beltPhase = 'RECOVERY';
        this.phaseElapsed = overflow;
        this.hasActiveHit = false;
        this.activeHitSnapshot = null;
      }
      return;
    }

    if (this.simplePhase === 'RECOVERY') {
      this.phaseElapsed += dt;
      if (this.phaseElapsed >= LUNGE_RECOVERY_SEC - EPS) {
        this.enterNeutral();
      }
    }
  }

  private updateCloseSwipe(dt: number, playerPos: Vec3): void {
    if (this.simplePhase === 'WINDUP') {
      if (this.phaseElapsed < SWIPE_WINDUP_SEC - SWIPE_TRACK_CUTOFF_SEC) {
        this.faceTarget(playerPos, dt, SWIPE_TRACK_RATE);
      }
      this.applyMeleeStepIn(dt, CLEAVER_STEP_IN, SWIPE_WINDUP_SEC);
      this.phaseElapsed += dt;
      if (this.phaseElapsed >= SWIPE_WINDUP_SEC - EPS) {
        const overflow = Math.max(0, this.phaseElapsed - SWIPE_WINDUP_SEC);
        this.simplePhase = 'ACTIVE';
        this.phaseElapsed = overflow;
        this.stepFistSwingTriggered = { isHeavy: true };
        this.spawnActiveHit(
          'CLOSE_SWIPE',
          SWIPE_DAMAGE,
          SWIPE_KNOCKBACK,
          SWIPE_HITSTOP_MS,
          false,
          SWIPE_RANGE,
          SWIPE_ARC_DEG,
        );
      }
      return;
    }

    if (this.simplePhase === 'ACTIVE') {
      this.phaseElapsed += dt;
      if (this.phaseElapsed >= SWIPE_ACTIVE_SEC - EPS) {
        const overflow = Math.max(0, this.phaseElapsed - SWIPE_ACTIVE_SEC);
        this.simplePhase = 'RECOVERY';
        this.phaseElapsed = overflow;
        this.hasActiveHit = false;
        this.activeHitSnapshot = null;
      }
      return;
    }

    if (this.simplePhase === 'RECOVERY') {
      this.phaseElapsed += dt;
      if (this.phaseElapsed >= SWIPE_RECOVERY_SEC - EPS) {
        this.finishMeleeOrBackstep(playerPos);
      }
    }
  }

  private updateDoubleSlash(dt: number, playerPos: Vec3): void {
    const prev = this.attackElapsed;
    const next = prev + dt;
    this.attackElapsed = next;

    // Track during windup and between the two swings, never inside an active window.
    if (next < DOUBLE_HIT1_START - DOUBLE_TRACK_CUTOFF_SEC) {
      this.faceTarget(playerPos, dt, DOUBLE_TRACK_RATE);
    } else if (prev >= DOUBLE_HIT1_END && next < DOUBLE_HIT2_START - DOUBLE_TRACK_CUTOFF_SEC) {
      this.faceTarget(playerPos, dt, DOUBLE_TRACK_RATE);
    }

    // Small heavy step-in during each cleaver swing windup.
    if (next < DOUBLE_HIT1_START) {
      this.applyMeleeStepIn(dt, CLEAVER_STEP_IN, DOUBLE_HIT1_START);
    } else if (prev < DOUBLE_HIT1_END && next >= DOUBLE_HIT1_END) {
      this.meleeStepTraveled = 0;
    } else if (next >= DOUBLE_HIT1_END && next < DOUBLE_HIT2_START) {
      this.applyMeleeStepIn(dt, CLEAVER_STEP_IN, DOUBLE_HIT2_START - DOUBLE_HIT1_END);
    }

    if (!this.doubleHit1Created && next >= DOUBLE_HIT1_START - EPS) {
      this.doubleHit1Created = true;
      this.stepFistSwingTriggered = { isHeavy: false };
      this.spawnActiveHit(
        'DOUBLE_SLASH',
        DOUBLE_DAMAGE_1,
        DOUBLE_KNOCKBACK_1,
        DOUBLE_HITSTOP_MS,
        false,
        DOUBLE_RANGE,
        DOUBLE_ARC_DEG,
      );
    }

    if (!this.doubleHit2Created && next >= DOUBLE_HIT2_START - EPS) {
      this.doubleHit2Created = true;
      this.stepFistSwingTriggered = { isHeavy: true };
      this.spawnActiveHit(
        'DOUBLE_SLASH',
        DOUBLE_DAMAGE_2,
        DOUBLE_KNOCKBACK_2,
        DOUBLE_HITSTOP_MS,
        false,
        DOUBLE_RANGE,
        DOUBLE_ARC_DEG,
      );
    }

    const inActive1 = next >= DOUBLE_HIT1_START - EPS && next < DOUBLE_HIT1_END - EPS;
    const inActive2 = next >= DOUBLE_HIT2_START - EPS && next < DOUBLE_HIT2_END - EPS;
    if (!inActive1 && !inActive2) {
      this.hasActiveHit = false;
      this.activeHitSnapshot = null;
    }

    if (next >= DOUBLE_TOTAL_SEC - EPS) {
      // Chain into heavy overhead 3rd-hit executioner finisher (always in Phase 2, 50% in Phase 1).
      const finisherRoll = this.phase === 2 ? 0 : this.rng();
      const shouldFinish =
        this.phase === 2 || (Number.isFinite(finisherRoll) && finisherRoll < FINISHER_P1_CHANCE);
      if (shouldFinish) {
        this.startCleaverFinisher();
        return;
      }
      this.finishMeleeOrBackstep(playerPos);
    }
  }

  private updateGapCloser(dt: number, playerPos: Vec3): void {
    if (this.simplePhase === 'WINDUP') {
      if (this.phaseElapsed < GAP_CLOSER_WINDUP_SEC - GAP_CLOSER_TRACK_CUTOFF_SEC) {
        this.faceTarget(playerPos, dt, GAP_CLOSER_TRACK_RATE);
      }

      if (
        this.gapLeapTraveled < this.gapLeapDistance - EPS &&
        this.gapLeapSpeed > 0 &&
        dt > 0
      ) {
        const remaining = this.gapLeapDistance - this.gapLeapTraveled;
        const moveDist = Math.min(remaining, this.gapLeapSpeed * dt);
        if (moveDist > 0) {
          const dirX = Math.sin(this.yaw);
          const dirZ = Math.cos(this.yaw);
          this.applyVelocity((moveDist / dt) * dirX, (moveDist / dt) * dirZ, dt);
          this.gapLeapTraveled += moveDist;
        }
      }

      this.phaseElapsed += dt;
      if (this.phaseElapsed >= GAP_CLOSER_WINDUP_SEC - EPS) {
        const overflow = Math.max(0, this.phaseElapsed - GAP_CLOSER_WINDUP_SEC);
        this.simplePhase = 'ACTIVE';
        this.phaseElapsed = overflow;
        this.spawnActiveHit(
          'GAP_CLOSER',
          GAP_CLOSER_DAMAGE,
          GAP_CLOSER_KNOCKBACK,
          GAP_CLOSER_HITSTOP_MS,
          true,
          GAP_CLOSER_REACH,
          GAP_CLOSER_ARC_DEG,
        );
      }
      return;
    }

    if (this.simplePhase === 'ACTIVE') {
      this.phaseElapsed += dt;
      if (this.phaseElapsed >= GAP_CLOSER_ACTIVE_SEC - EPS) {
        const overflow = Math.max(0, this.phaseElapsed - GAP_CLOSER_ACTIVE_SEC);
        this.simplePhase = 'RECOVERY';
        this.phaseElapsed = overflow;
        this.hasActiveHit = false;
        this.activeHitSnapshot = null;
      }
      return;
    }

    if (this.simplePhase === 'RECOVERY') {
      this.phaseElapsed += dt;
      if (this.phaseElapsed >= GAP_CLOSER_RECOVERY_SEC - EPS) {
        this.enterNeutral();
      }
    }
  }

  private startCleaverFinisher(): void {
    this.state = 'ATTACK';
    this.activeAttack = 'CLEAVER_FINISHER';
    this.neutralTimer = 0;
    this.phaseElapsed = 0;
    this.attackElapsed = 0;
    this.simplePhase = 'WINDUP';
    this.beltPhase = 'NONE';
    this.hasActiveHit = false;
    this.activeHitSnapshot = null;
    this.meleeStepTraveled = 0;
  }

  private updateCleaverFinisher(dt: number, playerPos: Vec3): void {
    if (this.simplePhase === 'WINDUP') {
      if (this.phaseElapsed < FINISHER_WINDUP_SEC - 0.14) {
        this.faceTarget(playerPos, dt, 9);
      }
      this.applyMeleeStepIn(dt, FINISHER_STEP_IN, FINISHER_WINDUP_SEC);
      this.phaseElapsed += dt;
      if (this.phaseElapsed >= FINISHER_WINDUP_SEC - EPS) {
        const overflow = Math.max(0, this.phaseElapsed - FINISHER_WINDUP_SEC);
        this.simplePhase = 'ACTIVE';
        this.phaseElapsed = overflow;
        this.stepCleaverGroundSlamTriggered = true;
        this.spawnActiveHit(
          'CLEAVER_FINISHER',
          FINISHER_DAMAGE,
          FINISHER_KNOCKBACK,
          60,
          true,
          FINISHER_RANGE,
          FINISHER_ARC_DEG,
        );
      }
      return;
    }

    if (this.simplePhase === 'ACTIVE') {
      this.phaseElapsed += dt;
      if (this.phaseElapsed >= FINISHER_ACTIVE_SEC - EPS) {
        const overflow = Math.max(0, this.phaseElapsed - FINISHER_ACTIVE_SEC);
        this.simplePhase = 'RECOVERY';
        this.phaseElapsed = overflow;
        this.hasActiveHit = false;
        this.activeHitSnapshot = null;
      }
      return;
    }

    if (this.simplePhase === 'RECOVERY') {
      this.phaseElapsed += dt;
      if (this.phaseElapsed >= FINISHER_RECOVERY_SEC - EPS) {
        this.finishMeleeOrBackstep(playerPos);
      }
    }
  }

  private applyMeleeStepIn(dt: number, totalDist: number, durationSec: number): void {
    if (dt <= 0 || durationSec <= 0 || totalDist <= 0) return;
    if (this.meleeStepTraveled >= totalDist - EPS) return;
    const speed = totalDist / durationSec;
    const stepDist = Math.min(totalDist - this.meleeStepTraveled, speed * dt);
    if (stepDist > 0) {
      this.applyVelocity((stepDist / dt) * Math.sin(this.yaw), (stepDist / dt) * Math.cos(this.yaw), dt);
      this.meleeStepTraveled += stepDist;
    }
  }

  private finishMeleeOrBackstep(playerPos: Vec3): void {
    const dist = Math.hypot(playerPos.x - this.position.x, playerPos.z - this.position.z);
    if (Number.isFinite(dist) && dist <= BACKSTEP_MAX_TRIGGER_DIST) {
      const roll = this.rng();
      if (Number.isFinite(roll) && roll < BACKSTEP_CHANCE) {
        this.startBackstep(playerPos);
        return;
      }
    }
    this.enterNeutral();
  }

  private updateBackstep(dt: number, playerPos: Vec3): void {
    this.faceTarget(playerPos, dt, 10);
    if (this.simplePhase === 'ACTIVE') {
      const speed = BACKSTEP_DISTANCE / Math.max(0.05, BACKSTEP_DURATION_SEC);
      const remaining = Math.max(0, BACKSTEP_DISTANCE - this.backstepTraveled);
      const dist = Math.min(remaining, speed * dt);
      if (dist > 0 && dt > 0) {
        this.applyVelocity((dist / dt) * this.backstepDirX, (dist / dt) * this.backstepDirZ, dt);
        this.backstepTraveled += dist;
      }
      this.phaseElapsed += dt;
      if (this.phaseElapsed >= BACKSTEP_DURATION_SEC - EPS) {
        this.simplePhase = 'RECOVERY';
        this.phaseElapsed = 0;
      }
      return;
    }
    this.phaseElapsed += dt;
    if (this.phaseElapsed >= BACKSTEP_LAND_SEC - EPS) {
      this.enterNeutral();
    }
  }

  private updateMagicSpears(dt: number, playerPos: Vec3): void {
    this.faceTarget(playerPos, dt, 6);
    if (this.simplePhase === 'WINDUP') {
      this.phaseElapsed += dt;
      if (this.phaseElapsed >= SPEARS_CAST_SEC - EPS) {
        this.simplePhase = 'ACTIVE';
        this.phaseElapsed = 0;
        this.magicActionIndex = 0;
        this.magicEventTimer = 0;
      }
      return;
    }
    if (this.simplePhase === 'ACTIVE') {
      this.magicEventTimer -= dt;
      if (this.magicEventTimer <= EPS && this.magicActionIndex < SPEARS_COUNT) {
        this.stepMagicSpearFireIndex = this.magicActionIndex;
        this.magicActionIndex += 1;
        this.magicEventTimer = SPEARS_FIRE_INTERVAL_SEC;
      }
      this.phaseElapsed += dt;
      const activeDur = (SPEARS_COUNT - 1) * SPEARS_FIRE_INTERVAL_SEC + 0.16;
      if (this.phaseElapsed >= activeDur - EPS) {
        this.simplePhase = 'RECOVERY';
        this.phaseElapsed = 0;
      }
      return;
    }
    this.phaseElapsed += dt;
    if (this.phaseElapsed >= SPEARS_RECOVERY_SEC - EPS) {
      this.enterNeutral();
    }
  }

  private updateMagicPillars(dt: number, playerPos: Vec3): void {
    this.faceTarget(playerPos, dt, 5);
    if (this.simplePhase === 'WINDUP') {
      this.phaseElapsed += dt;
      if (this.phaseElapsed >= PILLARS_CAST_SEC - EPS) {
        this.simplePhase = 'ACTIVE';
        this.phaseElapsed = 0;
        this.magicActionIndex = 0;
        this.magicEventTimer = 0;
      }
      return;
    }
    if (this.simplePhase === 'ACTIVE') {
      this.magicEventTimer -= dt;
      if (this.magicEventTimer <= EPS && this.magicActionIndex < PILLARS_COUNT) {
        this.stepMagicPillarSpawnTriggered = true;
        this.magicActionIndex += 1;
        this.magicEventTimer = PILLARS_SPAWN_INTERVAL_SEC;
      }
      this.phaseElapsed += dt;
      const activeDur = (PILLARS_COUNT - 1) * PILLARS_SPAWN_INTERVAL_SEC + 0.14;
      if (this.phaseElapsed >= activeDur - EPS) {
        this.simplePhase = 'RECOVERY';
        this.phaseElapsed = 0;
      }
      return;
    }
    this.phaseElapsed += dt;
    if (this.phaseElapsed >= PILLARS_RECOVERY_SEC - EPS) {
      this.enterNeutral();
    }
  }

  private updatePhase2Transition(dt: number): void {
    if (this.simplePhase === 'WINDUP') {
      this.phaseElapsed += dt;
      if (this.phaseElapsed >= P2_TRANS_WINDUP_SEC - EPS) {
        this.simplePhase = 'ACTIVE';
        this.phaseElapsed = 0;
        this.stepPhase2BlastTriggered = true;
        this.spawnActiveHit(
          'PHASE2_TRANSITION',
          P2_TRANS_DAMAGE,
          P2_TRANS_KNOCKBACK,
          65,
          true,
          P2_TRANS_RADIUS,
          360,
        );
      }
      return;
    }
    if (this.simplePhase === 'ACTIVE') {
      this.phaseElapsed += dt;
      if (this.phaseElapsed >= P2_TRANS_BLAST_SEC - EPS) {
        this.simplePhase = 'RECOVERY';
        this.phaseElapsed = 0;
        this.hasActiveHit = false;
        this.activeHitSnapshot = null;
      }
      return;
    }
    this.phaseElapsed += dt;
    if (this.phaseElapsed >= P2_TRANS_RECOVERY_SEC - EPS) {
      this.enterNeutral();
    }
  }

  private enterNeutral(): void {
    this.state = 'IDLE';
    this.activeAttack = null;
    this.beltPhase = 'NONE';
    this.simplePhase = 'NONE';
    this.phaseElapsed = 0;
    this.attackElapsed = 0;
    this.hasActiveHit = false;
    this.activeHitSnapshot = null;
    this.neutralTimer = 0;
    this.lungeDistance = 0;
    this.lungeTraveled = 0;
    this.gapLeapDistance = 0;
    this.gapLeapTraveled = 0;
    this.gapLeapSpeed = 0;
    this.doubleHit1Created = false;
    this.doubleHit2Created = false;
    this.neutralWindowCount += 1;
    this.strafeSign = this.neutralWindowCount % 2 === 1 ? 1 : -1;
  }

  // ---------------------------------------------------------------------------
  // Helpers / result assembly
  // ---------------------------------------------------------------------------

  private applyVelocity(velX: number, velZ: number, dt: number): void {
    if (
      !Number.isFinite(velX) ||
      !Number.isFinite(velZ) ||
      !Number.isFinite(dt) ||
      dt <= 0
    ) {
      return;
    }
    this.stepMoveVelX = velX;
    this.stepMoveVelZ = velZ;
    const nx = this.position.x + velX * dt;
    const nz = this.position.z + velZ * dt;
    if (Number.isFinite(nx) && Number.isFinite(nz)) {
      this.position.x = nx;
      this.position.z = nz;
    }
  }

  private faceTarget(playerPos: Vec3, dt: number, rate: number): void {
    const dx = playerPos.x - this.position.x;
    const dz = playerPos.z - this.position.z;
    const len = Math.hypot(dx, dz);
    if (!Number.isFinite(len) || len < 1e-4) return;
    const target = Math.atan2(dx, dz);
    if (!Number.isFinite(target)) return;
    if (dt <= 0 || rate <= 0) {
      this.yaw = normalizeAngle(target);
      return;
    }
    const factor = 1 - Math.exp(-rate * dt);
    const delta = angleDiff(this.yaw, target);
    if (!Number.isFinite(factor) || !Number.isFinite(delta)) return;
    this.yaw = normalizeAngle(this.yaw + delta * factor);
  }

  private faceYaw(targetYaw: number, dt: number, rate: number): void {
    if (!Number.isFinite(targetYaw)) return;
    if (dt <= 0 || rate <= 0) {
      this.yaw = normalizeAngle(targetYaw);
      return;
    }
    const factor = 1 - Math.exp(-rate * dt);
    if (!Number.isFinite(factor)) return;
    this.yaw = normalizeAngle(this.yaw + angleDiff(this.yaw, targetYaw) * factor);
  }

  private beltPhaseDuration(): number {
    switch (this.beltPhase) {
      case 'WINDUP':
        return BELT_WINDUP_SEC;
      case 'RANDOM_HOLD':
        return Math.max(1e-4, this.currentHoldSec);
      case 'SNAP_TELL':
        return BELT_SNAP_TELL_SEC;
      case 'STRIKE':
        return BELT_STRIKE_SEC;
      case 'REVERSE_WINDUP':
        return BELT_REVERSE_WINDUP_SEC;
      case 'REVERSE_STRIKE':
        return BELT_REVERSE_STRIKE_SEC;
      case 'RECOVERY':
        return BELT_RECOVERY_SEC;
      default:
        return 1;
    }
  }

  private simpleAttackElapsed(): number {
    if (this.activeAttack === 'PUNISH_WHIP_LUNGE') {
      if (this.simplePhase === 'WINDUP') return this.phaseElapsed;
      if (this.simplePhase === 'ACTIVE') return LUNGE_WINDUP_SEC + this.phaseElapsed;
      return LUNGE_WINDUP_SEC + LUNGE_ACTIVE_SEC + this.phaseElapsed;
    }
    if (this.activeAttack === 'CLOSE_SWIPE') {
      if (this.simplePhase === 'WINDUP') return this.phaseElapsed;
      if (this.simplePhase === 'ACTIVE') return SWIPE_WINDUP_SEC + this.phaseElapsed;
      return SWIPE_WINDUP_SEC + SWIPE_ACTIVE_SEC + this.phaseElapsed;
    }
    if (this.activeAttack === 'GAP_CLOSER') {
      if (this.simplePhase === 'WINDUP') return this.phaseElapsed;
      if (this.simplePhase === 'ACTIVE') return GAP_CLOSER_WINDUP_SEC + this.phaseElapsed;
      return GAP_CLOSER_WINDUP_SEC + GAP_CLOSER_ACTIVE_SEC + this.phaseElapsed;
    }
    return this.attackElapsed;
  }

  private computePhaseProgress(): number {
    if (this.state === 'DORMANT' || this.state === 'DEAD') return 0;
    if (this.state === 'STAGGERED') {
      return clamp(this.staggerElapsed / Math.max(1e-4, this.staggerDuration), 0, 1);
    }
    if (this.state !== 'ATTACK' || this.activeAttack === null) {
      return clamp(this.neutralTimer / NEUTRAL_WINDOW_SEC, 0, 1);
    }
    if (this.activeAttack === 'BELT_AOE_SLAM') {
      return clamp(this.phaseElapsed / this.beltPhaseDuration(), 0, 1);
    }
    if (this.activeAttack === 'PUNISH_WHIP_LUNGE') {
      const dur =
        this.simplePhase === 'WINDUP'
          ? LUNGE_WINDUP_SEC
          : this.simplePhase === 'ACTIVE'
            ? LUNGE_ACTIVE_SEC
            : LUNGE_RECOVERY_SEC;
      return clamp(this.phaseElapsed / Math.max(1e-4, dur), 0, 1);
    }
    if (this.activeAttack === 'CLOSE_SWIPE') {
      return clamp(this.simpleAttackElapsed() / SWIPE_TOTAL_SEC, 0, 1);
    }
    if (this.activeAttack === 'GAP_CLOSER') {
      return clamp(this.simpleAttackElapsed() / GAP_CLOSER_TOTAL_SEC, 0, 1);
    }
    if (this.activeAttack === 'DOUBLE_SLASH') {
      return clamp(this.attackElapsed / DOUBLE_TOTAL_SEC, 0, 1);
    }
    if (this.activeAttack === 'CLEAVER_FINISHER') {
      const total = FINISHER_WINDUP_SEC + FINISHER_ACTIVE_SEC + FINISHER_RECOVERY_SEC;
      const elapsed =
        this.simplePhase === 'WINDUP'
          ? this.phaseElapsed
          : this.simplePhase === 'ACTIVE'
            ? FINISHER_WINDUP_SEC + this.phaseElapsed
            : FINISHER_WINDUP_SEC + FINISHER_ACTIVE_SEC + this.phaseElapsed;
      return clamp(elapsed / Math.max(1e-4, total), 0, 1);
    }
    if (this.activeAttack === 'BACKSTEP_RETREAT') {
      const dur = this.simplePhase === 'ACTIVE' ? BACKSTEP_DURATION_SEC : BACKSTEP_LAND_SEC;
      return clamp(this.phaseElapsed / Math.max(1e-4, dur), 0, 1);
    }
    if (this.activeAttack === 'MAGIC_SPEARS') {
      const dur =
        this.simplePhase === 'WINDUP'
          ? SPEARS_CAST_SEC
          : this.simplePhase === 'ACTIVE'
            ? (SPEARS_COUNT - 1) * SPEARS_FIRE_INTERVAL_SEC + 0.16
            : SPEARS_RECOVERY_SEC;
      return clamp(this.phaseElapsed / Math.max(1e-4, dur), 0, 1);
    }
    if (this.activeAttack === 'MAGIC_PILLARS') {
      const dur =
        this.simplePhase === 'WINDUP'
          ? PILLARS_CAST_SEC
          : this.simplePhase === 'ACTIVE'
            ? (PILLARS_COUNT - 1) * PILLARS_SPAWN_INTERVAL_SEC + 0.14
            : PILLARS_RECOVERY_SEC;
      return clamp(this.phaseElapsed / Math.max(1e-4, dur), 0, 1);
    }
    if (this.activeAttack === 'PHASE2_TRANSITION') {
      const dur =
        this.simplePhase === 'WINDUP'
          ? P2_TRANS_WINDUP_SEC
          : this.simplePhase === 'ACTIVE'
            ? P2_TRANS_BLAST_SEC
            : P2_TRANS_RECOVERY_SEC;
      return clamp(this.phaseElapsed / Math.max(1e-4, dur), 0, 1);
    }
    return 0;
  }

  private computeBeltMode(): AIBeltMode {
    if (this.state !== 'ATTACK' || this.activeAttack === null) return 'IDLE';

    if (this.activeAttack === 'BELT_AOE_SLAM') {
      switch (this.beltPhase) {
        case 'WINDUP':
          return 'WINDUP';
        case 'RANDOM_HOLD':
          return 'RANDOM_HOLD';
        case 'SNAP_TELL':
          return 'SNAP_TELL';
        case 'STRIKE':
          return 'STRIKE';
        case 'REVERSE_WINDUP':
          return 'WINDUP';
        case 'REVERSE_STRIKE':
          return 'REVERSE_STRIKE';
        case 'RECOVERY':
          return 'RECOVERY';
        default:
          return 'IDLE';
      }
    }

    if (this.activeAttack === 'PUNISH_WHIP_LUNGE' || this.activeAttack === 'GAP_CLOSER') {
      if (this.simplePhase === 'RECOVERY') return 'RECOVERY';
      return 'LUNGE';
    }

    if (
      this.activeAttack === 'CLOSE_SWIPE' ||
      this.activeAttack === 'DOUBLE_SLASH' ||
      this.activeAttack === 'CLEAVER_FINISHER'
    ) {
      // Close-range attacks use the LeftHand executioner cleaver; the belt hangs slack.
      return 'IDLE';
    }

    if (
      this.activeAttack === 'BACKSTEP_RETREAT' ||
      this.activeAttack === 'MAGIC_SPEARS' ||
      this.activeAttack === 'MAGIC_PILLARS' ||
      this.activeAttack === 'PHASE2_TRANSITION'
    ) {
      return 'IDLE';
    }

    return 'IDLE';
  }

  private computeTelegraphMode(): AITelegraphMode {
    if (this.state !== 'ATTACK' || this.activeAttack !== 'BELT_AOE_SLAM') {
      return 'NONE';
    }
    switch (this.beltPhase) {
      case 'WINDUP':
      case 'REVERSE_WINDUP':
        return 'WINDUP';
      case 'RANDOM_HOLD':
        return 'HOLD';
      case 'SNAP_TELL':
        return 'SNAP';
      case 'STRIKE':
      case 'REVERSE_STRIKE':
        return 'STRIKE';
      default:
        return 'NONE';
    }
  }

  private makeResult(
    enteredPhase2: boolean,
    staggeredThisStep: boolean,
    healPunishTriggered: HealPunishLogEntry | null,
  ): BossAIStepResult {
    return {
      activeHit: this.hasActiveHit ? this.activeHitSnapshot : null,
      beltMode: this.computeBeltMode(),
      telegraphMode: this.computeTelegraphMode(),
      telegraphArcDeg:
        this.phase === 2
          ? BOSS_CONSTANTS.BELT_SLAM.P2_ARC_DEG
          : BOSS_CONSTANTS.BELT_SLAM.P1_ARC_DEG,
      phaseProgress: this.computePhaseProgress(),
      moveVelX: Number.isFinite(this.stepMoveVelX) ? this.stepMoveVelX : 0,
      moveVelZ: Number.isFinite(this.stepMoveVelZ) ? this.stepMoveVelZ : 0,
      enteredPhase2,
      beltHoldStartedSec: this.stepBeltHoldStartedSec,
      beltSnapTellTriggered: this.stepBeltSnapTellTriggered,
      beltStrikeTriggered: this.stepBeltStrikeTriggered,
      healPunishTriggered,
      staggeredThisStep,
      backstepTriggered: this.stepBackstepTriggered,
      fistSwingTriggered: this.stepFistSwingTriggered,
      cleaverGroundSlamTriggered: this.stepCleaverGroundSlamTriggered,
      magicCastTriggered: this.stepMagicCastTriggered,
      magicSpearFireIndex: this.stepMagicSpearFireIndex,
      magicPillarSpawnTriggered: this.stepMagicPillarSpawnTriggered,
      phase2BlastTriggered: this.stepPhase2BlastTriggered,
    };
  }
}
