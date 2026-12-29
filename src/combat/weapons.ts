import { PLAYER_CONSTANTS, WEAPON_CONFIGS, angleDiff, clamp } from '../core/constants';
import type { AttackKind, Vec2, WeaponAttackDef, WeaponId } from '../core/types';

/**
 * Pure combat math for player stamina, dodge i-frames, Estus flask timing and
 * weapon hitboxes. Zero Three.js / DOM imports so Vitest runs in Node.
 */

export interface StaminaState {
  current: number;
  max: number;
  regenDelayTimer: number;
}

export function createStaminaState(): StaminaState {
  return {
    current: PLAYER_CONSTANTS.MAX_STAMINA,
    max: PLAYER_CONSTANTS.MAX_STAMINA,
    regenDelayTimer: 0,
  };
}

export function canSpendStamina(state: StaminaState, minRequired: number = 1): boolean {
  const required = Number.isFinite(minRequired) ? Math.max(0, minRequired) : 1;
  if (!Number.isFinite(state.current)) return false;
  return state.current + 1e-6 >= required;
}

export function consumeStamina(state: StaminaState, cost: number): boolean {
  if (!Number.isFinite(cost) || cost < 0) return false;
  if (cost === 0) return true;
  if (!canSpendStamina(state, cost)) return false;
  state.current = Math.max(0, clamp(state.current - cost, 0, state.max));
  state.regenDelayTimer = PLAYER_CONSTANTS.STAMINA_REGEN_DELAY_SEC;
  return true;
}

/**
 * Advance stamina regen/drain. `dt` may be any non-negative finite value; the
 * game loop passes frame-clamped deltas. Sprinting drains 20/s and restarts
 * the 0.6s regen delay; otherwise regen is 28/s after the delay expires.
 */
export function tickStamina(
  state: StaminaState,
  dt: number,
  isSprinting: boolean,
  isActionLocked: boolean,
): void {
  if (!Number.isFinite(dt) || dt <= 0) return;
  if (!Number.isFinite(state.current)) state.current = 0;
  if (!Number.isFinite(state.regenDelayTimer) || state.regenDelayTimer < 0) {
    state.regenDelayTimer = 0;
  }

  if (isActionLocked) {
    // Attacks, rolls, healing and stagger block regeneration while counting
    // down the pause timer.
    state.regenDelayTimer = Math.max(0, state.regenDelayTimer - dt);
    return;
  }

  if (isSprinting) {
    state.current = Math.max(0, state.current - PLAYER_CONSTANTS.SPRINT_STAMINA_PER_SEC * dt);
    state.regenDelayTimer = PLAYER_CONSTANTS.STAMINA_REGEN_DELAY_SEC;
    return;
  }

  let remaining = dt;
  if (state.regenDelayTimer > 0) {
    const consumed = Math.min(state.regenDelayTimer, remaining);
    state.regenDelayTimer -= consumed;
    remaining -= consumed;
    if (state.regenDelayTimer < 1e-9) state.regenDelayTimer = 0;
  }
  if (remaining <= 0) return;
  state.current = Math.min(
    state.max,
    state.current + PLAYER_CONSTANTS.STAMINA_REGEN_PER_SEC * remaining,
  );
}

/** Roll i-frames: strictly `[0, 0.32)` seconds into the 0.55s roll. */
export function isRollInvulnerable(rollElapsedSec: number): boolean {
  if (!Number.isFinite(rollElapsedSec)) return false;
  return rollElapsedSec >= 0 && rollElapsedSec < PLAYER_CONSTANTS.ROLL_IFRAMES_SEC;
}

export interface EstusState {
  charges: number;
  maxCharges: number;
  active: boolean;
  elapsedSec: number;
  healApplied: boolean;
}

export function createEstusState(): EstusState {
  return {
    charges: PLAYER_CONSTANTS.ESTUS_MAX_CHARGES,
    maxCharges: PLAYER_CONSTANTS.ESTUS_MAX_CHARGES,
    active: false,
    elapsedSec: 0,
    healApplied: false,
  };
}

export function startEstus(state: EstusState): boolean {
  if (state.active) return false;
  if (!Number.isFinite(state.charges) || state.charges <= 0) return false;
  state.charges -= 1;
  state.active = true;
  state.elapsedSec = 0;
  state.healApplied = false;
  return true;
}

/**
 * Advance an active Estus drink. Heals 45 HP exactly once when elapsed time
 * crosses 0.65s; the animation finishes at 1.15s.
 */
export function tickEstus(
  state: EstusState,
  dt: number,
): { healedAmount: number; finished: boolean } {
  if (!state.active) return { healedAmount: 0, finished: false };
  const step = Number.isFinite(dt) && dt > 0 ? dt : 0;
  state.elapsedSec += step;

  let healedAmount = 0;
  if (!state.healApplied && state.elapsedSec >= PLAYER_CONSTANTS.ESTUS_HEAL_TRIGGER_SEC) {
    state.healApplied = true;
    healedAmount = PLAYER_CONSTANTS.ESTUS_HEAL_AMOUNT;
  }

  let finished = false;
  if (state.elapsedSec >= PLAYER_CONSTANTS.ESTUS_DURATION_SEC) {
    state.active = false;
    finished = true;
  }
  return { healedAmount, finished };
}

export function getWeaponAttackDef(
  weaponId: WeaponId,
  kind: AttackKind,
  comboIndex: number,
): WeaponAttackDef {
  const config = WEAPON_CONFIGS[weaponId];
  if (kind === 'heavy') return config.heavy;
  const combo = config.lightCombo;
  if (combo.length === 0) return WEAPON_CONFIGS.sword.lightCombo[0];
  const index = Number.isFinite(comboIndex) ? Math.max(0, Math.floor(comboIndex)) : 0;
  const def = combo[index % combo.length];
  return def ?? WEAPON_CONFIGS.sword.lightCombo[0];
}

export const COMBO_CHAIN_WINDOW_SEC = 0.55;
export const COMBO_EARLY_CANCEL_RECOVERY_FRAC = 0.5;
export const ROLL_EARLY_CANCEL_RECOVERY_FRAC = 0.7;

export interface ComboChainState {
  nextIndex: number;
  windowTimer: number;
}

export function createComboChainState(): ComboChainState {
  return { nextIndex: 0, windowTimer: 0 };
}

export function tickComboChain(state: ComboChainState, dt: number): void {
  if (!Number.isFinite(state.nextIndex) || state.nextIndex < 0) {
    state.nextIndex = 0;
  }
  if (!Number.isFinite(state.windowTimer) || state.windowTimer < 0) {
    state.windowTimer = 0;
  }
  const step = Number.isFinite(dt) && dt > 0 ? dt : 0;
  state.windowTimer = Math.max(0, state.windowTimer - step);
  if (state.windowTimer <= 0) {
    state.nextIndex = 0;
  }
}

export function consumeNextComboIndex(
  state: ComboChainState,
  comboLength: number,
): number {
  if (!Number.isFinite(comboLength) || comboLength <= 1) return 0;
  const length = Math.max(1, Math.floor(comboLength));
  if (!Number.isFinite(state.nextIndex) || state.nextIndex < 0) {
    state.nextIndex = 0;
  }
  const idx = Math.floor(state.nextIndex) % length;
  if (idx >= length - 1) {
    state.nextIndex = 0;
    state.windowTimer = 0;
  } else {
    state.nextIndex = idx + 1;
    state.windowTimer = COMBO_CHAIN_WINDOW_SEC;
  }
  return idx;
}

export function resetComboChain(state: ComboChainState): void {
  state.nextIndex = 0;
  state.windowTimer = 0;
}

export function canEarlyCancelAttack(
  elapsedSec: number,
  def: WeaponAttackDef,
  action: 'ATTACK_LIGHT' | 'ATTACK_HEAVY' | 'ROLL',
  isFinisher: boolean,
): boolean {
  if (!Number.isFinite(elapsedSec) || !def) return false;
  if (
    !Number.isFinite(def.windupSec) ||
    !Number.isFinite(def.activeSec) ||
    !Number.isFinite(def.recoverySec)
  ) {
    return false;
  }
  const activeEnd = def.windupSec + def.activeSec;
  if (action === 'ROLL') {
    return elapsedSec >= activeEnd + def.recoverySec * ROLL_EARLY_CANCEL_RECOVERY_FRAC;
  }
  if (action === 'ATTACK_LIGHT' || action === 'ATTACK_HEAVY') {
    if (isFinisher) return false;
    return elapsedSec >= activeEnd + def.recoverySec * COMBO_EARLY_CANCEL_RECOVERY_FRAC;
  }
  return false;
}

const DEG_PER_RAD = 180 / Math.PI;

/**
 * Cone hit test on the XZ plane. Facing uses the same convention as Three.js
 * `rotation.y`: forward = `(+sin(yaw), +cos(yaw))`, so yaw 0 faces +Z.
 */
export function isTargetInAttackArc(
  attackerPos: Vec2,
  attackerYaw: number,
  targetPos: Vec2,
  targetRadius: number,
  reach: number,
  arcDeg: number,
): boolean {
  if (
    !Number.isFinite(attackerPos.x) ||
    !Number.isFinite(attackerPos.z) ||
    !Number.isFinite(targetPos.x) ||
    !Number.isFinite(targetPos.z) ||
    !Number.isFinite(attackerYaw)
  ) {
    return false;
  }
  const safeReach = Number.isFinite(reach) ? Math.max(0, reach) : 0;
  const safeRadius = Number.isFinite(targetRadius) ? Math.max(0, targetRadius) : 0;
  const safeArcDeg = Number.isFinite(arcDeg) ? clamp(arcDeg, 0, 360) : 0;
  if (safeArcDeg <= 0) return false;

  const dx = targetPos.x - attackerPos.x;
  const dz = targetPos.z - attackerPos.z;
  const dist = Math.hypot(dx, dz);
  if (!Number.isFinite(dist)) return false;

  if (dist <= safeRadius + 1e-6) return true;
  if (dist > safeReach + safeRadius) return false;
  if (safeArcDeg >= 360) return true;

  const targetYaw = Math.atan2(dx, dz);
  const diff = Math.abs(angleDiff(attackerYaw, targetYaw));
  const halfArcRad = (safeArcDeg * 0.5) / DEG_PER_RAD;
  return diff <= halfArcRad + 1e-6;
}
