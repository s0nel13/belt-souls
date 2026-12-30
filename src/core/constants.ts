import type { Vec2, WeaponConfig, WeaponId } from './types';

/**
 * Exact tuning values from SPEC.md / promt.md plus shared NaN-safe math helpers.
 * Pure TypeScript: no Three.js or DOM dependency.
 */

export const PLAYER_CONSTANTS = Object.freeze({
  MAX_HP: 100,
  MAX_STAMINA: 150,
  STAMINA_REGEN_PER_SEC: 28,
  STAMINA_REGEN_DELAY_SEC: 0.6,
  WALK_SPEED: 4.6,
  SPRINT_SPEED: 7.4,
  SPRINT_STAMINA_PER_SEC: 20,
  ROLL_SPEED: 9.4,
  ROLL_IFRAMES_SEC: 0.32,
  ROLL_TOTAL_SEC: 0.55,
  ROLL_STAMINA_COST: 22,
  ESTUS_MAX_CHARGES: 3,
  ESTUS_HEAL_AMOUNT: 45,
  ESTUS_DURATION_SEC: 1.15,
  ESTUS_HEAL_TRIGGER_SEC: 0.65,
  ESTUS_MOVE_SPEED_MULT: 0.3,
  INPUT_BUFFER_SEC: 0.15,
  RADIUS: 0.48,
  LOCK_ON_MAX_DIST: 24,
} as const);

export const WEAPON_CONFIGS: Readonly<Record<WeaponId, WeaponConfig>> = Object.freeze({
  sword: Object.freeze({
    id: 'sword',
    nameRu: 'Короткий меч',
    lightCombo: Object.freeze([
      Object.freeze({
        damage: 14,
        staminaCost: 14,
        reach: 2.3,
        arcDeg: 95,
        windupSec: 0.14,
        activeSec: 0.12,
        recoverySec: 0.26,
        poiseDamage: 12,
        guardBreaksShield: false,
        forwardImpulse: 0.55,
        hitstopMs: 45,
      }),
      Object.freeze({
        damage: 15,
        staminaCost: 14,
        reach: 2.3,
        arcDeg: 100,
        windupSec: 0.13,
        activeSec: 0.12,
        recoverySec: 0.27,
        poiseDamage: 12,
        guardBreaksShield: false,
        forwardImpulse: 0.55,
        hitstopMs: 45,
      }),
      Object.freeze({
        damage: 20,
        staminaCost: 14,
        reach: 2.3,
        arcDeg: 110,
        windupSec: 0.18,
        activeSec: 0.14,
        recoverySec: 0.38,
        poiseDamage: 18,
        guardBreaksShield: true,
        forwardImpulse: 0.85,
        hitstopMs: 55,
      }),
    ]),
    heavy: Object.freeze({
      damage: 28,
      staminaCost: 26,
      reach: 2.8,
      arcDeg: 60,
      windupSec: 0.28,
      activeSec: 0.16,
      recoverySec: 0.48,
      poiseDamage: 24,
      guardBreaksShield: true,
      forwardImpulse: 4.5,
      hitstopMs: 65,
    }),
    trailColorHex: 0xcfe4ff,
  }),
  hammer: Object.freeze({
    id: 'hammer',
    nameRu: 'Тяжёлый боевой молот',
    lightCombo: Object.freeze([
      Object.freeze({
        damage: 28,
        staminaCost: 26,
        reach: 3.0,
        arcDeg: 150,
        windupSec: 0.34,
        activeSec: 0.18,
        recoverySec: 0.52,
        poiseDamage: 26,
        guardBreaksShield: true,
        forwardImpulse: 0.45,
        hitstopMs: 65,
      }),
    ]),
    heavy: Object.freeze({
      damage: 46,
      staminaCost: 38,
      reach: 3.1,
      arcDeg: 80,
      windupSec: 0.52,
      activeSec: 0.2,
      recoverySec: 0.72,
      poiseDamage: 48,
      guardBreaksShield: true,
      forwardImpulse: 2.6,
      hitstopMs: 85,
    }),
    trailColorHex: 0xe8c27a,
  }),
});

export const LEVEL_CONSTANTS = Object.freeze({
  ROAD_LENGTH: 90,
  BONFIRE_POS: Object.freeze({ x: 0, y: 0, z: 4 } as const),
  WEAPON_RACK_POS: Object.freeze({ x: 3.4, y: 0, z: 4.5 } as const),
  PLAYER_SPAWN_POS: Object.freeze({ x: 0, y: 0, z: 0 } as const),
  FOG_GATE_Z: -88,
  ARENA_CENTER: Object.freeze({ x: 0, y: 0, z: -108 } as const),
  ARENA_RADIUS: 18,
  ATTACK_QUEUE_RADIUS: 10,
  ATTACK_QUEUE_MAX_TOKENS: 2,
} as const);

export const BOSS_CONSTANTS = Object.freeze({
  NAME_RU: 'Надзиратель',
  MAX_HP: 650,
  PHASE2_HP_RATIO: 0.5,
  MAX_POISE: 120,
  STAGGER_DURATION_SEC: 1.8,
  HEIGHT: 2.8,
  RADIUS: 0.95,
  BELT_SLAM: Object.freeze({
    WINDUP_SEC: 0.4,
    P1_HOLD_PRESETS: Object.freeze([0.55, 1.15, 1.75, 2.3] as const),
    P2_HOLD_PRESETS: Object.freeze([0.5, 1.25, 1.95, 2.65] as const),
    SNAP_TELL_SEC: 0.3,
    STRIKE_SEC: 0.15,
    RECOVERY_SEC: 1.2,
    P1_ARC_DEG: 360,
    P2_ARC_DEG: 360,
    RADIUS: 36,
    DAMAGE: 50,
    KNOCKBACK: 8.5,
    HITSTOP_MS: 65,
    P2_REVERSE_CHANCE: 0.4,
    P2_REVERSE_DELAY_SEC: 0.35,
    P2_REVERSE_STRIKE_SEC: 0.15,
    P2_REVERSE_DAMAGE: 38,
  }),
  HEAL_PUNISH: Object.freeze({
    CHANCE: 0.5,
    LUNGE_MAX_DIST: 9.0,
    WINDUP_SEC: 0.55,
    TRACKING_CUTOFF_SEC: 0.15,
    ACTIVE_SEC: 0.18,
    RECOVERY_SEC: 0.85,
    DAMAGE: 35,
  }),
  CLOSE_SWIPE: Object.freeze({
    DAMAGE: 20,
    RANGE: 3.6,
  }),
  DOUBLE_SLASH: Object.freeze({
    DAMAGE_1: 22,
    DAMAGE_2: 25,
    INTERVAL_SEC: 0.55,
    RANGE: 4.2,
  }),
  CLEAVER_FINISHER: Object.freeze({
    P1_CHANCE: 0.5,
    WINDUP_SEC: 0.52,
    ACTIVE_SEC: 0.16,
    RECOVERY_SEC: 0.85,
    DAMAGE: 32,
    RANGE: 4.5,
    ARC_DEG: 95,
    KNOCKBACK: 7.5,
    STEP_IN_DIST: 0.78,
  }),
  CLEAVER_STEP_IN_DIST: 0.68,
  GAP_CLOSER: Object.freeze({
    MIN_DIST: 10,
    DAMAGE: 30,
  }),
  BACKSTEP: Object.freeze({
    CHANCE_AFTER_MELEE: 0.45,
    MAX_TRIGGER_DIST: 4.8,
    DISTANCE: 4.6,
    DURATION_SEC: 0.42,
    LAND_SEC: 0.22,
  }),
  MAGIC_SPEARS: Object.freeze({
    COUNT: 3,
    CAST_SEC: 0.25,
    FIRE_INTERVAL_SEC: 0.25,
    RECOVERY_SEC: 0.45,
    DAMAGE: 22,
    SPEED: 22.0,
    HOMING_SEC: 0.42,
    HOMING_TURN_RATE: 2.8,
    HIT_RADIUS: 0.65,
    MAX_LIFE_SEC: 2.6,
  }),
  MAGIC_PILLARS: Object.freeze({
    COUNT: 3,
    CAST_SEC: 0.25,
    SPAWN_INTERVAL_SEC: 0.22,
    TELEGRAPH_SEC: 0.5,
    ERUPT_SEC: 0.36,
    RADIUS: 2.0,
    DAMAGE: 32,
    RECOVERY_SEC: 0.45,
  }),
  PHASE2_TRANSITION: Object.freeze({
    WINDUP_SEC: 0.68,
    BLAST_SEC: 0.16,
    RECOVERY_SEC: 0.46,
    RADIUS: 6.2,
    DAMAGE: 22,
    KNOCKBACK: 9.5,
  }),
} as const);

export const VISUAL_CONSTANTS = Object.freeze({
  MAX_DYNAMIC_LIGHTS: 4,
  TONE_MAPPING_EXPOSURE: 1.18,
  SHADOW_MAP_SIZE: 2048,
  SHADOW_BIAS: -0.0005,
  FOG_P1_COLOR: 0x1c212b,
  FOG_P1_DENSITY: 0.0165,
  FOG_P2_COLOR: 0x1f0b0e,
  FOG_P2_DENSITY: 0.022,
} as const);

const MAX_DELTA_SEC = 0.05;
const TAU = Math.PI * 2;
const NORMALIZE_EPSILON = 1e-8;

/** Clamp a raw frame delta to [0, 0.05], guarding NaN/negative/non-finite inputs. */
export function clampDelta(rawDt: number): number {
  if (!Number.isFinite(rawDt) || rawDt < 0) return 0;
  return Math.min(rawDt, MAX_DELTA_SEC);
}

/** Clamp value into [min, max] with NaN guard. */
export function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return Number.isFinite(min) ? min : 0;
  const lo = Number.isFinite(min) ? min : v;
  const hi = Number.isFinite(max) ? max : v;
  if (lo > hi) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

/** Linear interpolation, clamping t into [0, 1] and guarding NaN. */
export function lerp(a: number, b: number, t: number): number {
  if (!Number.isFinite(a)) return Number.isFinite(b) ? b : 0;
  if (!Number.isFinite(b)) return a;
  const k = clamp(t, 0, 1);
  return a + (b - a) * k;
}

/** Wrap an angle in radians into (-PI, PI]. */
export function normalizeAngle(rad: number): number {
  if (!Number.isFinite(rad)) return 0;
  let angle = rad % TAU;
  if (angle > Math.PI) angle -= TAU;
  else if (angle <= -Math.PI) angle += TAU;
  return angle;
}

/** Shortest signed angular delta from `from` to `to` in (-PI, PI]. */
export function angleDiff(from: number, to: number): number {
  if (!Number.isFinite(from) || !Number.isFinite(to)) return 0;
  return normalizeAngle(to - from);
}

/** Euclidean distance on the XZ plane. */
export function distXZ(a: Vec2, b: Vec2): number {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const d = Math.hypot(dx, dz);
  return Number.isFinite(d) ? d : 0;
}

/** Safe XZ normalization; returns zero vector for zero-length or non-finite input. */
export function safeNormalizeXZ(dx: number, dz: number): Vec2 {
  if (!Number.isFinite(dx) || !Number.isFinite(dz)) return { x: 0, z: 0 };
  const length = Math.hypot(dx, dz);
  if (!Number.isFinite(length) || length < NORMALIZE_EPSILON) return { x: 0, z: 0 };
  return { x: dx / length, z: dz / length };
}
