import { describe, expect, it } from 'vitest';
import {
  LEVEL_CONSTANTS,
  PLAYER_CONSTANTS,
  WEAPON_CONFIGS,
} from '../src/core/constants';
import { InputBuffer } from '../src/core/input';
import {
  COMBO_CHAIN_WINDOW_SEC,
  COMBO_EARLY_CANCEL_RECOVERY_FRAC,
  ROLL_EARLY_CANCEL_RECOVERY_FRAC,
  canEarlyCancelAttack,
  consumeNextComboIndex,
  consumeStamina,
  createComboChainState,
  createEstusState,
  createStaminaState,
  getWeaponAttackDef,
  isRollInvulnerable,
  isTargetInAttackArc,
  resetComboChain,
  startEstus,
  tickComboChain,
  tickEstus,
  tickStamina,
} from '../src/combat/weapons';
import {
  clampCameraToWorld,
  createRoadWorldColliders,
  isInsideBossArena,
  resolveCircleMovement,
} from '../src/level/colliders';
import type { Vec3 } from '../src/core/types';

describe('InputBuffer', () => {
  it('buffers actions within 0.15s and expires them afterwards', () => {
    const buffer = new InputBuffer();
    expect(buffer.windowSec).toBeCloseTo(0.15, 6);

    buffer.push('ROLL');
    buffer.update(0.1);
    expect(buffer.peek()).toBe('ROLL');
    expect(buffer.consume(['ROLL'])).toBe('ROLL');
    expect(buffer.peek()).toBeNull();

    buffer.push('HEAL');
    buffer.update(0.14);
    expect(buffer.peek()).toBe('HEAL');
    buffer.update(0.02);
    expect(buffer.peek()).toBeNull();
    expect(buffer.consume(['HEAL'])).toBeNull();
  });

  it('consumes only allowed actions and preserves the rest', () => {
    const buffer = new InputBuffer();
    buffer.push('ROLL');
    buffer.push('ATTACK_LIGHT');

    expect(buffer.consume(['ATTACK_HEAVY'])).toBeNull();
    expect(buffer.peek()).toBe('ROLL');

    expect(buffer.consume(['ATTACK_LIGHT'])).toBe('ATTACK_LIGHT');
    expect(buffer.peek()).toBe('ROLL');
    expect(buffer.consume(['ROLL'])).toBe('ROLL');
    expect(buffer.consume(['ROLL', 'HEAL'])).toBeNull();
  });

  it('caps buffering window at exactly 0.15s of simulated time', () => {
    const buffer = new InputBuffer();
    buffer.push('ROLL');
    buffer.update(0.15);
    expect(buffer.consume(['ROLL'])).toBeNull();
  });
});

describe('StaminaState', () => {
  it('consumes stamina and starts the 0.6s regeneration pause', () => {
    const state = createStaminaState();
    expect(PLAYER_CONSTANTS.MAX_STAMINA).toBe(150);
    expect(state.current).toBe(PLAYER_CONSTANTS.MAX_STAMINA);

    expect(consumeStamina(state, 22)).toBe(true);
    expect(state.current).toBeCloseTo(128, 6);
    expect(state.regenDelayTimer).toBeCloseTo(0.6, 6);

    expect(consumeStamina(state, 150)).toBe(false);
    expect(state.current).toBeCloseTo(128, 6);
  });

  it('honors the 0.6s regen pause and then regenerates at 28/s', () => {
    const state = createStaminaState();
    expect(consumeStamina(state, 40)).toBe(true);
    expect(state.current).toBeCloseTo(110, 6);

    tickStamina(state, 0.3, false, false);
    expect(state.current).toBeCloseTo(110, 6);
    expect(state.regenDelayTimer).toBeCloseTo(0.3, 6);

    tickStamina(state, 0.3, false, false);
    expect(state.current).toBeCloseTo(110, 6);

    tickStamina(state, 0.5, false, false);
    expect(state.current).toBeCloseTo(110 + PLAYER_CONSTANTS.STAMINA_REGEN_PER_SEC * 0.5, 6);
  });

  it('drains 20/s while sprinting and clamps at zero', () => {
    const state = createStaminaState();
    tickStamina(state, 1.0, true, false);
    expect(state.current).toBeCloseTo(
      PLAYER_CONSTANTS.MAX_STAMINA - PLAYER_CONSTANTS.SPRINT_STAMINA_PER_SEC,
      6,
    );
    expect(state.regenDelayTimer).toBeCloseTo(0.6, 6);

    tickStamina(state, 10.0, true, false);
    expect(state.current).toBe(0);
  });

  it('blocks regeneration while an action is locked', () => {
    const state = createStaminaState();
    consumeStamina(state, 30);
    tickStamina(state, 0.2, false, true);
    expect(state.current).toBeCloseTo(120, 6);
    expect(state.regenDelayTimer).toBeCloseTo(0.4, 6);

    tickStamina(state, 0.9, false, true);
    expect(state.current).toBeCloseTo(120, 6);
    expect(state.regenDelayTimer).toBe(0);

    tickStamina(state, 0.5, false, false);
    expect(state.current).toBeCloseTo(120 + 28 * 0.5, 6);
  });
});

describe('Roll i-frames', () => {
  it('is invulnerable for [0, 0.32) and vulnerable afterwards', () => {
    expect(PLAYER_CONSTANTS.ROLL_IFRAMES_SEC).toBeCloseTo(0.32, 6);
    expect(isRollInvulnerable(0)).toBe(true);
    expect(isRollInvulnerable(0.1)).toBe(true);
    expect(isRollInvulnerable(0.319999)).toBe(true);

    expect(isRollInvulnerable(0.32)).toBe(false);
    expect(isRollInvulnerable(0.4)).toBe(false);
    expect(isRollInvulnerable(0.55)).toBe(false);
    expect(isRollInvulnerable(-0.01)).toBe(false);
    expect(isRollInvulnerable(Number.NaN)).toBe(false);
  });
});

describe('EstusState', () => {
  it('starts with 3 charges and heals 45 once at 0.65s of 1.15s', () => {
    const estus = createEstusState();
    expect(estus.charges).toBe(3);
    expect(estus.maxCharges).toBe(3);

    expect(startEstus(estus)).toBe(true);
    expect(estus.charges).toBe(2);
    expect(estus.active).toBe(true);
    expect(startEstus(estus)).toBe(false);

    let result = tickEstus(estus, 0.6);
    expect(result.healedAmount).toBe(0);
    expect(result.finished).toBe(false);

    result = tickEstus(estus, 0.05);
    expect(result.healedAmount).toBe(45);
    expect(result.finished).toBe(false);
    expect(estus.healApplied).toBe(true);

    result = tickEstus(estus, 0.2);
    expect(result.healedAmount).toBe(0);
    expect(result.finished).toBe(false);

    result = tickEstus(estus, 0.3);
    expect(result.healedAmount).toBe(0);
    expect(result.finished).toBe(true);
    expect(estus.active).toBe(false);
  });

  it('blocks drinking when no charges remain', () => {
    const estus = createEstusState();
    estus.charges = 0;
    expect(startEstus(estus)).toBe(false);
    expect(estus.active).toBe(false);
    expect(estus.charges).toBe(0);

    // Full drain lifecycle with real tickEstus completions.
    const drained = createEstusState();
    for (let i = 0; i < 3; i++) {
      expect(startEstus(drained)).toBe(true);
      const result = tickEstus(drained, 1.15);
      expect(result.finished).toBe(true);
    }
    expect(drained.charges).toBe(0);
    expect(startEstus(drained)).toBe(false);
  });
});

describe('Weapons and attack arcs', () => {
  it('defines sword 3-hit light combo 14/15/20 with 2.3m reach', () => {
    const sword = WEAPON_CONFIGS.sword;
    expect(sword.lightCombo).toHaveLength(3);
    expect(sword.lightCombo.map((def) => def.damage)).toEqual([14, 15, 20]);
    for (let i = 0; i < 3; i++) {
      const def = getWeaponAttackDef('sword', 'light', i);
      expect(def.reach).toBeCloseTo(2.3, 6);
      expect(def.damage).toBe([14, 15, 20][i]);
    }
    expect(getWeaponAttackDef('sword', 'light', 3).damage).toBe(14);
  });

  it('defines hammer heavy 46 damage that guard-breaks shields', () => {
    const heavy = getWeaponAttackDef('hammer', 'heavy', 0);
    expect(heavy.damage).toBe(46);
    expect(heavy.guardBreaksShield).toBe(true);
    expect(heavy.poiseDamage).toBeGreaterThan(
      getWeaponAttackDef('sword', 'heavy', 0).poiseDamage,
    );
  });

  it('tests cone hit/miss on the XZ plane', () => {
    const attacker = { x: 0, z: 0 };
    const swordLight = getWeaponAttackDef('sword', 'light', 0);
    const swordHeavy = getWeaponAttackDef('sword', 'heavy', 0);
    const hammerHeavy = getWeaponAttackDef('hammer', 'heavy', 0);

    // Directly ahead within reach.
    expect(
      isTargetInAttackArc(attacker, 0, { x: 0, z: 2 }, 0.5, swordLight.reach, swordLight.arcDeg),
    ).toBe(true);
    // Out of reach.
    expect(
      isTargetInAttackArc(attacker, 0, { x: 0, z: 3 }, 0.5, swordLight.reach, swordLight.arcDeg),
    ).toBe(false);
    // Outside the 95-degree cone to the right.
    expect(
      isTargetInAttackArc(attacker, 0, { x: 1.5, z: 0.2 }, 0.5, swordLight.reach, swordLight.arcDeg),
    ).toBe(false);
    // Behind the attacker.
    expect(
      isTargetInAttackArc(attacker, 0, { x: 0, z: -1.8 }, 0.5, swordLight.reach, swordHeavy.arcDeg),
    ).toBe(false);
    // Wide hammer heavy connects on a diagonal target inside 80-degree cone.
    expect(
      isTargetInAttackArc(attacker, 0, { x: 1.2, z: 2.1 }, 0.5, hammerHeavy.reach, hammerHeavy.arcDeg),
    ).toBe(true);
    // 360-degree arc hits behind within reach.
    expect(isTargetInAttackArc(attacker, 0, { x: 0, z: -2 }, 0.5, 3.0, 360)).toBe(true);
  });
});

describe('Elden Ring 3-hit combo chain', () => {
  it('advances 0 -> 1 -> 2 -> 0 sequentially', () => {
    const state = createComboChainState();
    expect(state).toEqual({ nextIndex: 0, windowTimer: 0 });
    expect(consumeNextComboIndex(state, 3)).toBe(0);
    expect(state.nextIndex).toBe(1);
    expect(consumeNextComboIndex(state, 3)).toBe(1);
    expect(state.nextIndex).toBe(2);
    expect(consumeNextComboIndex(state, 3)).toBe(2);
    expect(state.nextIndex).toBe(0);
    expect(state.windowTimer).toBe(0);
    expect(consumeNextComboIndex(state, 3)).toBe(0);
  });

  it('continues within the 0.55s window and resets after waiting >= 0.55s', () => {
    expect(COMBO_CHAIN_WINDOW_SEC).toBeCloseTo(0.55, 6);
    const state = createComboChainState();
    expect(consumeNextComboIndex(state, 3)).toBe(0);
    expect(state.windowTimer).toBeCloseTo(COMBO_CHAIN_WINDOW_SEC, 6);

    tickComboChain(state, 0.54);
    expect(state.nextIndex).toBe(1);
    expect(state.windowTimer).toBeGreaterThan(0);
    expect(consumeNextComboIndex(state, 3)).toBe(1);

    tickComboChain(state, COMBO_CHAIN_WINDOW_SEC);
    expect(state.nextIndex).toBe(0);
    expect(state.windowTimer).toBe(0);
    expect(consumeNextComboIndex(state, 3)).toBe(0);
  });

  it('resets back to 0 via resetComboChain and guards single-hit combos', () => {
    const state = createComboChainState();
    expect(consumeNextComboIndex(state, 3)).toBe(0);
    expect(consumeNextComboIndex(state, 3)).toBe(1);
    expect(state.nextIndex).toBe(2);
    resetComboChain(state);
    expect(state).toEqual({ nextIndex: 0, windowTimer: 0 });
    expect(consumeNextComboIndex(state, 3)).toBe(0);

    const singleHit = createComboChainState();
    expect(consumeNextComboIndex(singleHit, 1)).toBe(0);
    expect(consumeNextComboIndex(singleHit, 0)).toBe(0);
    expect(singleHit).toEqual({ nextIndex: 0, windowTimer: 0 });
  });

  it('allows early combo cancel at 50% recovery for Hits 1 & 2 but not Hit 3 finisher', () => {
    expect(COMBO_EARLY_CANCEL_RECOVERY_FRAC).toBeCloseTo(0.5, 6);
    const hit1 = getWeaponAttackDef('sword', 'light', 0);
    const hit2 = getWeaponAttackDef('sword', 'light', 1);
    const hit3 = getWeaponAttackDef('sword', 'light', 2);

    const activeEnd1 = hit1.windupSec + hit1.activeSec;
    const cancel1 = activeEnd1 + hit1.recoverySec * COMBO_EARLY_CANCEL_RECOVERY_FRAC;
    expect(canEarlyCancelAttack(cancel1 - 0.01, hit1, 'ATTACK_LIGHT', false)).toBe(false);
    expect(canEarlyCancelAttack(cancel1, hit1, 'ATTACK_LIGHT', false)).toBe(true);
    expect(canEarlyCancelAttack(cancel1, hit1, 'ATTACK_HEAVY', false)).toBe(true);

    const activeEnd2 = hit2.windupSec + hit2.activeSec;
    const cancel2 = activeEnd2 + hit2.recoverySec * COMBO_EARLY_CANCEL_RECOVERY_FRAC;
    expect(canEarlyCancelAttack(cancel2 - 0.01, hit2, 'ATTACK_LIGHT', false)).toBe(false);
    expect(canEarlyCancelAttack(cancel2, hit2, 'ATTACK_LIGHT', false)).toBe(true);

    const hit3Total = hit3.windupSec + hit3.activeSec + hit3.recoverySec;
    expect(canEarlyCancelAttack(hit3Total, hit3, 'ATTACK_LIGHT', true)).toBe(false);
    expect(canEarlyCancelAttack(hit3Total, hit3, 'ATTACK_HEAVY', true)).toBe(false);
    expect(canEarlyCancelAttack(Number.NaN, hit1, 'ATTACK_LIGHT', false)).toBe(false);
    expect(canEarlyCancelAttack(Number.POSITIVE_INFINITY, hit1, 'ROLL', false)).toBe(false);
  });

  it('allows roll cancel at 70% recovery including the finisher', () => {
    expect(ROLL_EARLY_CANCEL_RECOVERY_FRAC).toBeCloseTo(0.7, 6);
    const hit1 = getWeaponAttackDef('sword', 'light', 0);
    const hit3 = getWeaponAttackDef('sword', 'light', 2);

    const activeEnd1 = hit1.windupSec + hit1.activeSec;
    const rollCancel1 = activeEnd1 + hit1.recoverySec * ROLL_EARLY_CANCEL_RECOVERY_FRAC;
    expect(canEarlyCancelAttack(rollCancel1 - 0.01, hit1, 'ROLL', false)).toBe(false);
    expect(canEarlyCancelAttack(rollCancel1, hit1, 'ROLL', false)).toBe(true);

    const activeEnd3 = hit3.windupSec + hit3.activeSec;
    const rollCancel3 = activeEnd3 + hit3.recoverySec * ROLL_EARLY_CANCEL_RECOVERY_FRAC;
    expect(canEarlyCancelAttack(rollCancel3 - 0.01, hit3, 'ROLL', true)).toBe(false);
    expect(canEarlyCancelAttack(rollCancel3, hit3, 'ROLL', true)).toBe(true);
    expect(canEarlyCancelAttack(rollCancel3, hit3, 'ATTACK_LIGHT', true)).toBe(false);
  });
});

describe('World colliders', () => {
  it('tracks the circular boss arena helper accurately', () => {
    const colliders = createRoadWorldColliders();
    expect(isInsideBossArena({ x: 0, z: -108 }, colliders.arena)).toBe(true);
    expect(isInsideBossArena({ x: 18, z: -108 }, colliders.arena)).toBe(true);
    expect(isInsideBossArena({ x: 18.1, z: -108 }, colliders.arena)).toBe(false);
    expect(isInsideBossArena({ x: Number.NaN, z: -108 }, colliders.arena)).toBe(false);
  });

  it('prevents crossing a road wall AABB while preserving y', () => {
    const colliders = createRoadWorldColliders();
    const current: Vec3 = { x: 6.0, y: 0, z: 0 };
    const desired: Vec3 = { x: 9.0, y: 0.35, z: 0 };
    const out: Vec3 = { x: 0, y: 0, z: 0 };
    resolveCircleMovement(current, desired, PLAYER_CONSTANTS.RADIUS, colliders, out);

    // Plaza right wall occupies x [7, 8]; center stops at 7 - radius.
    expect(out.x).toBeLessThanOrEqual(7 - PLAYER_CONSTANTS.RADIUS + 1e-3);
    expect(out.x).toBeGreaterThan(6.4);
    expect(out.y).toBeCloseTo(0.35, 6);
    expect(Number.isFinite(out.z)).toBe(true);
  });

  it('blocks the closed fog gate and allows the open doorway into the vestibule', () => {
    const closed = createRoadWorldColliders();
    closed.fogGateClosed = true;
    const out: Vec3 = { x: 0, y: 0, z: 0 };
    resolveCircleMovement(
      { x: 0, y: 0, z: -86.5 },
      { x: 0, y: 0, z: -90 },
      PLAYER_CONSTANTS.RADIUS,
      closed,
      out,
    );
    expect(out.z).toBeGreaterThan(LEVEL_CONSTANTS.FOG_GATE_Z);
    expect(out.z).toBeCloseTo(
      LEVEL_CONSTANTS.FOG_GATE_Z + 0.35 + PLAYER_CONSTANTS.RADIUS,
      2,
    );
    expect(out.x).toBeCloseTo(0, 4);

    const open = createRoadWorldColliders();
    open.fogGateClosed = false;
    resolveCircleMovement(
      { x: 0, y: 0, z: -86.5 },
      { x: 0, y: 0, z: -89.8 },
      PLAYER_CONSTANTS.RADIUS,
      open,
      out,
    );
    expect(out.z).toBeCloseTo(-89.8, 2);
    expect(out.z).toBeLessThan(LEVEL_CONSTANTS.FOG_GATE_Z);

    // Can also continue through the doorway into the boss arena when open.
    resolveCircleMovement(
      { x: 0, y: 0, z: -89.8 },
      { x: 0, y: 0, z: -93 },
      PLAYER_CONSTANTS.RADIUS,
      open,
      out,
    );
    expect(out.z).toBeCloseTo(-93, 2);
  });

  it('blocks movement through a courtyard cylinder pillar', () => {
    const colliders = createRoadWorldColliders();
    const pillar = colliders.cylinders[0];
    expect(pillar).toBeDefined();
    if (!pillar) return;

    const out: Vec3 = { x: 0, y: 0, z: 0 };
    resolveCircleMovement(
      { x: pillar.x + 1.6, y: 0, z: pillar.z },
      { x: pillar.x - 1.7, y: 0, z: pillar.z },
      PLAYER_CONSTANTS.RADIUS,
      colliders,
      out,
    );
    const dist = Math.hypot(out.x - pillar.x, out.z - pillar.z);
    expect(dist).toBeGreaterThanOrEqual(pillar.radius + PLAYER_CONSTANTS.RADIUS - 1e-3);
    expect(out.x).toBeGreaterThan(pillar.x);
  });

  it('blocks movement through gothic statues, gravestones, and courtyard arch piers', () => {
    const colliders = createRoadWorldColliders();
    const out: Vec3 = { x: 0, y: 0, z: 0 };

    // Gothic statue at (-5.8, 2.5).
    resolveCircleMovement(
      { x: -3.8, y: 0, z: 2.5 },
      { x: -5.8, y: 0, z: 2.5 },
      PLAYER_CONSTANTS.RADIUS,
      colliders,
      out,
    );
    expect(Math.hypot(out.x - -5.8, out.z - 2.5)).toBeGreaterThanOrEqual(
      0.78 + PLAYER_CONSTANTS.RADIUS - 1e-3,
    );

    // Roadside gravestone at (-6.0, -4.2).
    resolveCircleMovement(
      { x: -4.8, y: 0, z: -4.2 },
      { x: -6.0, y: 0, z: -4.2 },
      PLAYER_CONSTANTS.RADIUS,
      colliders,
      out,
    );
    expect(Math.hypot(out.x - -6.0, out.z - -4.2)).toBeGreaterThanOrEqual(
      0.36 + PLAYER_CONSTANTS.RADIUS - 1e-3,
    );

    // Courtyard gothic arch pier at x [-9.06, -7.77], z [-32.02, -31.18].
    resolveCircleMovement(
      { x: -8.4, y: 0, z: -29.8 },
      { x: -8.4, y: 0, z: -32.2 },
      PLAYER_CONSTANTS.RADIUS,
      colliders,
      out,
    );
    expect(out.z).toBeGreaterThanOrEqual(-31.18 + PLAYER_CONSTANTS.RADIUS - 1e-3);
  });

  it('keeps a player inside the circular 18m arena wall and guards NaN', () => {
    const colliders = createRoadWorldColliders();
    colliders.fogGateClosed = true;
    const out: Vec3 = { x: 0, y: 0, z: 0 };
    resolveCircleMovement(
      { x: 0, y: 0, z: -100 },
      { x: 0, y: 0, z: -84 },
      PLAYER_CONSTANTS.RADIUS,
      colliders,
      out,
    );
    const dist = Math.hypot(out.x - colliders.arena.centerX, out.z - colliders.arena.centerZ);
    expect(dist).toBeLessThanOrEqual(
      colliders.arena.radius - PLAYER_CONSTANTS.RADIUS + 1e-3,
    );
    expect(out.z).toBeGreaterThan(-91);

    // Sideways push also clamps to the circle.
    resolveCircleMovement(
      { x: 0, y: 0, z: -104 },
      { x: 30, y: 0, z: -104 },
      PLAYER_CONSTANTS.RADIUS,
      colliders,
      out,
    );
    const sideDist = Math.hypot(
      out.x - colliders.arena.centerX,
      out.z - colliders.arena.centerZ,
    );
    expect(sideDist).toBeLessThanOrEqual(
      colliders.arena.radius - PLAYER_CONSTANTS.RADIUS + 1e-3,
    );

    // NaN input never produces NaN output.
    resolveCircleMovement(
      { x: 0, y: 0, z: 0 },
      { x: Number.NaN, y: Number.NaN, z: Number.NaN },
      PLAYER_CONSTANTS.RADIUS,
      colliders,
      out,
    );
    expect(Number.isFinite(out.x)).toBe(true);
    expect(Number.isFinite(out.y)).toBe(true);
    expect(Number.isFinite(out.z)).toBe(true);
  });

  it('clamps the camera inside the arena circle, wall AABBs, and closed fog gate', () => {
    const colliders = createRoadWorldColliders();
    const out: Vec3 = { x: 0, y: 0, z: 0 };

    // Arena perimeter (radius - 0.6).
    clampCameraToWorld(
      { x: 0, y: 2, z: -108 },
      { x: 0, y: 2, z: -84 },
      colliders,
      out,
    );
    const arenaDist = Math.hypot(out.x, out.z - colliders.arena.centerZ);
    expect(arenaDist).toBeLessThanOrEqual(colliders.arena.radius - 0.6 + 1e-3);
    expect(arenaDist).toBeGreaterThan(colliders.arena.radius - 0.6 - 0.05);
    expect(out.y).toBeCloseTo(2, 4);

    // Road wall AABB (zone 1 right wall x [5, 6]).
    clampCameraToWorld(
      { x: 2, y: 2, z: -20 },
      { x: 10, y: 2, z: -20 },
      colliders,
      out,
    );
    expect(out.x).toBeLessThan(5);
    expect(out.x).toBeGreaterThan(4.5);
    expect(out.z).toBeCloseTo(-20, 4);

    // Closed fog gate keeps the camera on the arena side.
    colliders.fogGateClosed = true;
    clampCameraToWorld(
      { x: 0, y: 2, z: -89.5 },
      { x: 0, y: 2, z: -84 },
      colliders,
      out,
    );
    expect(out.z).toBeLessThanOrEqual(LEVEL_CONSTANTS.FOG_GATE_Z);
    expect(out.z).toBeGreaterThanOrEqual(-89.5);
    expect(out.x).toBeCloseTo(0, 4);

    // NaN-safe fallback.
    clampCameraToWorld(
      { x: Number.NaN, y: Number.NaN, z: Number.NaN },
      { x: Number.NaN, y: Number.NaN, z: Number.NaN },
      colliders,
      out,
    );
    expect(Number.isFinite(out.x)).toBe(true);
    expect(Number.isFinite(out.y)).toBe(true);
    expect(Number.isFinite(out.z)).toBe(true);
  });
});
