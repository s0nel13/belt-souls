import { describe, expect, it } from 'vitest';
import { BOSS_CONSTANTS, LEVEL_CONSTANTS, PLAYER_CONSTANTS } from '../src/core/constants';
import { isTargetInAttackArc } from '../src/combat/weapons';
import type { Vec3 } from '../src/core/types';
import { BossAI, type BossAIStepResult } from '../src/entities/bossAI';

const DT = 0.05;
const FRONT_PLAYER: Vec3 = { x: 0, y: 0, z: 2 };

interface TestRng {
  readonly fn: () => number;
  readonly calls: number;
}

function createRng(values: readonly number[], fallback = 0): TestRng {
  let index = 0;
  let calls = 0;
  const fn = (): number => {
    calls += 1;
    const value = index < values.length ? values[index] : fallback;
    index += 1;
    return value ?? fallback;
  };
  return {
    fn,
    get calls(): number {
      return calls;
    },
  };
}

function runUntil(
  ai: BossAI,
  player: Vec3,
  startTime: number,
  predicate: (result: BossAIStepResult) => boolean,
  maxSteps = 4000,
  dt = DT,
): { result: BossAIStepResult; time: number; steps: number } {
  let time = startTime;
  for (let i = 0; i < maxSteps; i++) {
    const result = ai.step(dt, player, true);
    time += dt;
    if (predicate(result)) {
      return { result, time, steps: i + 1 };
    }
  }
  throw new Error('runUntil exceeded maxSteps');
}

function angleDistance(a: number, b: number): number {
  let delta = (b - a) % (Math.PI * 2);
  if (delta > Math.PI) delta -= Math.PI * 2;
  if (delta <= -Math.PI) delta += Math.PI * 2;
  return Math.abs(delta);
}

function startBeltSlam(
  rngValues: readonly number[],
  phase: 1 | 2 = 1,
  player: Vec3 = FRONT_PLAYER,
): { ai: BossAI; rng: TestRng; time: number; result: BossAIStepResult } {
  const rng = createRng(rngValues, 0);
  const ai = new BossAI({ x: 0, y: 0, z: 0 }, rng.fn);
  ai.activate();
  if (phase === 2) {
    ai.applyDamage(325, 0);
  }
  const started = runUntil(ai, player, 0, (r) => r.beltMode === 'WINDUP', 200);
  return { ai, rng, time: started.time, result: started.result };
}

describe('BELT_AOE_SLAM 5-phase state machine', () => {
  it('walks WINDUP -> RANDOM_HOLD -> SNAP_TELL -> STRIKE -> RECOVERY with exact timings (Phase 1)', () => {
    const rng = createRng([0.0, 0.625], 0); // select belt slam; preset index 2 -> 1.75s
    const ai = new BossAI({ x: 0, y: 0, z: 0 }, rng.fn);
    ai.activate();
    const player = FRONT_PLAYER;

    const started = runUntil(ai, player, 0, (r) => r.beltMode === 'WINDUP', 200);
    let time = started.time;
    expect(ai.state).toBe('ATTACK');
    expect(ai.activeAttack).toBe('BELT_AOE_SLAM');
    expect(ai.getTelemetry().beltPhase).toBe('WINDUP');
    expect(started.result.telegraphMode).toBe('WINDUP');
    expect(started.result.telegraphArcDeg).toBe(360);
    expect(started.result.beltHoldStartedSec).toBeNull();
    const windupStart = time;

    const hold = runUntil(ai, player, time, (r) => r.beltMode === 'RANDOM_HOLD', 500);
    expect(hold.time - windupStart).toBeCloseTo(0.4, 6);
    expect(hold.result.beltHoldStartedSec).toBeCloseTo(1.75, 6);
    expect(hold.result.telegraphMode).toBe('HOLD');
    expect(hold.result.telegraphArcDeg).toBe(360);
    expect(ai.currentHoldSec).toBeCloseTo(1.75, 6);
    expect(ai.getTelemetry().state).toBe('ATTACK');
    expect(ai.getTelemetry().activeAttack).toBe('BELT_AOE_SLAM');
    expect(ai.getTelemetry().beltPhase).toBe('RANDOM_HOLD');
    const holdStart = hold.time;
    time = hold.time;

    // Mid-hold telemetry progress.
    const mid = ai.step(DT, player, true);
    time += DT;
    expect(mid.beltMode).toBe('RANDOM_HOLD');
    expect(mid.telegraphMode).toBe('HOLD');
    expect(mid.phaseProgress).toBeCloseTo(0.05 / 1.75, 5);
    expect(ai.getTelemetry().holdElapsedSec).toBeCloseTo(0.05, 5);

    const snap = runUntil(ai, player, time, (r) => r.beltMode === 'SNAP_TELL', 500);
    expect(snap.time - holdStart).toBeCloseTo(1.75, 5);
    expect(snap.result.beltHoldStartedSec).toBeNull();
    expect(snap.result.beltSnapTellTriggered).toBe(true);
    expect(snap.result.telegraphMode).toBe('SNAP');
    expect(ai.getTelemetry().beltPhase).toBe('SNAP_TELL');
    const snapStart = snap.time;
    time = snap.time;

    const strike = runUntil(ai, player, time, (r) => r.beltMode === 'STRIKE', 500);
    expect(strike.time - snapStart).toBeCloseTo(0.3, 5);
    expect(strike.result.beltSnapTellTriggered).toBe(false);
    expect(strike.result.beltStrikeTriggered).toEqual({ isReverse: false });
    expect(strike.result.telegraphMode).toBe('STRIKE');
    const hit = strike.result.activeHit;
    expect(hit).not.toBeNull();
    expect(hit?.attack).toBe('BELT_AOE_SLAM');
    expect(hit?.damage).toBe(50);
    expect(hit?.knockback).toBe(8.5);
    expect(hit?.hitstopMs).toBe(65);
    expect(hit?.isHeavy).toBe(true);
    expect(hit?.reach).toBe(36);
    expect(hit?.reach).toBe(BOSS_CONSTANTS.BELT_SLAM.RADIUS);
    expect(hit?.arcDeg).toBe(360);
    expect(hit?.attackId).toBeGreaterThan(0);
    expect(hit?.origin.x).toBeCloseTo(ai.position.x, 6);
    expect(hit?.origin.y).toBeCloseTo(ai.position.y, 6);
    expect(hit?.origin.z).toBeCloseTo(ai.position.z, 6);
    expect(hit?.yaw).toBeCloseTo(ai.yaw, 6);
    // A player at the far opposite edge of the 18 m arena is still hit.
    if (hit) {
      const farEdgePlayer = {
        x: hit.origin.x + LEVEL_CONSTANTS.ARENA_RADIUS * 2,
        z: hit.origin.z,
      };
      expect(
        Math.hypot(farEdgePlayer.x - hit.origin.x, farEdgePlayer.z - hit.origin.z),
      ).toBeLessThanOrEqual(hit.reach);
      expect(
        isTargetInAttackArc(
          hit.origin,
          hit.yaw,
          farEdgePlayer,
          PLAYER_CONSTANTS.RADIUS,
          hit.reach,
          hit.arcDeg,
        ),
      ).toBe(true);
    }
    const strikeStart = strike.time;
    time = strike.time;

    // Active hit is exposed across the strike window.
    const strikeMid = ai.step(DT, player, true);
    time += DT;
    expect(strikeMid.beltMode).toBe('STRIKE');
    expect(strikeMid.activeHit?.attackId).toBe(hit?.attackId);

    const recovery = runUntil(ai, player, time, (r) => r.beltMode === 'RECOVERY', 500);
    expect(recovery.time - strikeStart).toBeCloseTo(0.15, 5);
    expect(recovery.result.beltStrikeTriggered).toBeNull();
    expect(recovery.result.activeHit).toBeNull();
    expect(recovery.result.telegraphMode).toBe('NONE');
    expect(ai.getTelemetry().beltPhase).toBe('RECOVERY');
    const recoveryStart = recovery.time;
    time = recovery.time;

    const neutral = runUntil(ai, player, time, (r) => r.beltMode === 'IDLE', 500);
    expect(neutral.time - recoveryStart).toBeCloseTo(1.2, 5);
    expect(ai.state).not.toBe('ATTACK');
    expect(ai.activeAttack).toBeNull();
    expect(ai.getTelemetry().beltPhase).toBe('NONE');
    expect(neutral.result.activeHit).toBeNull();
    expect(neutral.result.telegraphMode).toBe('NONE');

    // Phase 1 never rolls the reverse-whip chance: only selection + hold preset.
    expect(rng.calls).toBe(2);
  });

  it('exposes 360-degree telegraph and strike arc in Phase 2', () => {
    const setup = startBeltSlam([0.0, 0.125], 2); // preset 0 = 0.50s
    const { ai, rng } = setup;
    const player = FRONT_PLAYER;
    let time = setup.time;
    expect(setup.result.telegraphArcDeg).toBe(360);
    expect(ai.phase).toBe(2);

    const hold = runUntil(ai, player, time, (r) => r.beltMode === 'RANDOM_HOLD', 200);
    expect(hold.result.beltHoldStartedSec).toBeCloseTo(0.5, 6);
    expect(hold.result.telegraphArcDeg).toBe(360);
    time = hold.time;

    const snap = runUntil(ai, player, time, (r) => r.beltMode === 'SNAP_TELL', 200);
    expect(snap.result.telegraphArcDeg).toBe(360);
    time = snap.time;

    const strike = runUntil(ai, player, time, (r) => r.beltMode === 'STRIKE', 200);
    expect(strike.result.telegraphArcDeg).toBe(360);
    expect(strike.result.activeHit?.arcDeg).toBe(360);
    expect(strike.result.activeHit?.damage).toBe(50);
    expect(strike.result.activeHit?.reach).toBe(36);
    expect(strike.result.activeHit?.hitstopMs).toBe(65);
    const p2Hit = strike.result.activeHit;
    if (p2Hit) {
      const farEdgePlayer = {
        x: p2Hit.origin.x + LEVEL_CONSTANTS.ARENA_RADIUS * 2,
        z: p2Hit.origin.z,
      };
      expect(
        isTargetInAttackArc(
          p2Hit.origin,
          p2Hit.yaw,
          farEdgePlayer,
          PLAYER_CONSTANTS.RADIUS,
          p2Hit.reach,
          p2Hit.arcDeg,
        ),
      ).toBe(true);
    }
    expect(rng.calls).toBe(2);
  });

  it('selects each Phase 1 and Phase 2 RANDOM_HOLD preset deterministically', () => {
    const p1Presets = [0.55, 1.15, 1.75, 2.3];
    const p2Presets = [0.5, 1.25, 1.95, 2.65];

    for (let i = 0; i < 4; i++) {
      const expected = p1Presets[i] ?? 0;
      const setup = startBeltSlam([0.0, (i + 0.5) / 4], 1);
      const player = FRONT_PLAYER;
      let time = setup.time;
      const hold = runUntil(setup.ai, player, time, (r) => r.beltMode === 'RANDOM_HOLD', 200);
      expect(hold.result.beltHoldStartedSec).toBeCloseTo(expected, 6);
      expect(setup.ai.getTelemetry().currentHoldSec).toBeCloseTo(expected, 6);
      time = hold.time;
      const snap = runUntil(setup.ai, player, time, (r) => r.beltMode === 'SNAP_TELL', 300);
      expect(snap.time - hold.time).toBeCloseTo(expected, 5);
    }

    for (let i = 0; i < 4; i++) {
      const expected = p2Presets[i] ?? 0;
      const setup = startBeltSlam([0.0, (i + 0.5) / 4], 2);
      const player = FRONT_PLAYER;
      let time = setup.time;
      const hold = runUntil(setup.ai, player, time, (r) => r.beltMode === 'RANDOM_HOLD', 200);
      expect(hold.result.beltHoldStartedSec).toBeCloseTo(expected, 6);
      expect(setup.ai.getTelemetry().currentHoldSec).toBeCloseTo(expected, 6);
      time = hold.time;
      const snap = runUntil(setup.ai, player, time, (r) => r.beltMode === 'SNAP_TELL', 300);
      expect(snap.time - hold.time).toBeCloseTo(expected, 5);
    }
  });

  it('tracks the player during RANDOM_HOLD and hard-locks yaw through SNAP_TELL and STRIKE', () => {
    const setup = startBeltSlam([0.0, 0.125]); // hold preset 0 = 0.55s
    const { ai } = setup;
    let player: Vec3 = { x: 0, y: 0, z: 2 };
    let time = setup.time;

    const hold = runUntil(ai, player, time, (r) => r.beltMode === 'RANDOM_HOLD', 200);
    time = hold.time;

    const yawAtHoldStart = ai.yaw;
    player = { x: -2, y: 0, z: -2 };
    const targetYaw = Math.atan2(player.x - ai.position.x, player.z - ai.position.z);

    for (let i = 0; i < 6; i++) {
      const r = ai.step(DT, player, true);
      time += DT;
      expect(r.beltMode).toBe('RANDOM_HOLD');
    }
    const yawAfterHoldTurns = ai.yaw;
    const initialError = angleDistance(yawAtHoldStart, targetYaw);
    const trackedError = angleDistance(yawAfterHoldTurns, targetYaw);
    expect(initialError).toBeGreaterThan(1.0);
    expect(trackedError).toBeLessThan(initialError - 0.5);

    // Finish the hold and enter SNAP_TELL.
    const snap = runUntil(ai, player, time, (r) => r.beltMode === 'SNAP_TELL', 200);
    time = snap.time;
    expect(snap.result.beltSnapTellTriggered).toBe(true);
    const lockedYaw = ai.yaw;

    // Move the player to the opposite side; yaw must stay strictly locked.
    let strikeResult: BossAIStepResult | null = null;
    let strikeTime = time;
    let currentPlayer: Vec3 = { x: 2.5, y: 0, z: 2.5 };
    for (let i = 0; i < 100; i++) {
      const r = ai.step(DT, currentPlayer, true);
      time += DT;
      currentPlayer = {
        x: i % 2 === 0 ? -2.5 : 2.5,
        y: 0,
        z: 2.5,
      };
      expect(ai.yaw).toBe(lockedYaw);
      if (r.beltMode === 'STRIKE') {
        strikeResult = r;
        strikeTime = time;
        break;
      }
      expect(r.beltMode).toBe('SNAP_TELL');
      expect(r.telegraphMode).toBe('SNAP');
    }
    expect(strikeResult).not.toBeNull();
    expect(strikeTime - snap.time).toBeCloseTo(0.3, 5);
    expect(strikeResult?.telegraphMode).toBe('STRIKE');
    expect(strikeResult?.activeHit?.yaw).toBe(lockedYaw);
    expect(strikeResult?.activeHit?.origin.x).toBeCloseTo(ai.position.x, 6);
    expect(strikeResult?.activeHit?.origin.z).toBeCloseTo(ai.position.z, 6);

    // Continue through the entire STRIKE window: yaw remains locked.
    let recoveryTime = strikeTime;
    let sawRecovery = false;
    for (let i = 0; i < 100; i++) {
      currentPlayer = { x: i % 2 === 0 ? 2.5 : -2.5, y: 0, z: 2.5 };
      const r = ai.step(DT, currentPlayer, true);
      time += DT;
      expect(ai.yaw).toBe(lockedYaw);
      if (r.beltMode === 'RECOVERY') {
        recoveryTime = time;
        sawRecovery = true;
        break;
      }
      expect(r.beltMode).toBe('STRIKE');
      expect(r.activeHit?.yaw).toBe(lockedYaw);
    }
    expect(sawRecovery).toBe(true);
    expect(recoveryTime - strikeTime).toBeCloseTo(0.15, 5);
  });
});

describe('Phase 2 transition and reverse whip', () => {
  it('enters Phase 2 at HP <= 325 and stays Phase 1 at 326', () => {
    const ai = new BossAI({ x: 0, y: 0, z: 0 }, createRng([], 0).fn);
    ai.activate();
    expect(ai.maxHp).toBe(650);
    expect(ai.hp).toBe(650);
    expect(ai.phase).toBe(1);
    expect(ai.maxPoise).toBe(120);
    expect(ai.poise).toBe(120);
    expect(ai.staggerDuration).toBeCloseTo(1.8, 6);

    const first = ai.applyDamage(324, 0);
    expect(ai.hp).toBe(326);
    expect(ai.phase).toBe(1);
    expect(first.enteredPhase2).toBe(false);
    let step = ai.step(DT, FRONT_PLAYER, true);
    expect(step.enteredPhase2).toBe(false);

    const second = ai.applyDamage(1, 0);
    expect(ai.hp).toBe(325);
    expect(ai.phase).toBe(2);
    expect(second.enteredPhase2).toBe(true);
    expect(ai.getTelemetry().phase).toBe(2);

    step = ai.step(DT, FRONT_PLAYER, true);
    expect(step.enteredPhase2).toBe(true);
    step = ai.step(DT, FRONT_PLAYER, true);
    expect(step.enteredPhase2).toBe(false);
  });

  it('triggers the 40% reverse whip after 0.35s with a new attackId when rng < 0.40', () => {
    const rng = createRng([0.0, 0.125, 0.39], 0);
    const ai = new BossAI({ x: 0, y: 0, z: 0 }, rng.fn);
    ai.activate();
    ai.applyDamage(325, 0);
    let player: Vec3 = { x: 0, y: 0, z: 2 };
    let time = 0;

    const started = runUntil(ai, player, time, (r) => r.beltMode === 'WINDUP', 200);
    time = started.time;

    const strike = runUntil(ai, player, time, (r) => r.beltMode === 'STRIKE', 500);
    time = strike.time;
    const firstHit = strike.result.activeHit;
    expect(firstHit).not.toBeNull();
    expect(firstHit?.attack).toBe('BELT_AOE_SLAM');
    expect(firstHit?.damage).toBe(50);
    expect(firstHit?.arcDeg).toBe(360);
    expect(strike.result.beltStrikeTriggered).toEqual({ isReverse: false });
    const firstAttackId = firstHit?.attackId ?? -1;

    // After 0.15s STRIKE, Phase 2 rolls reverse and enters REVERSE_WINDUP.
    const reverseWindup = runUntil(
      ai,
      player,
      time,
      () => ai.getTelemetry().beltPhase === 'REVERSE_WINDUP',
      200,
    );
    expect(reverseWindup.time - strike.time).toBeCloseTo(0.15, 5);
    expect(reverseWindup.result.beltMode).toBe('WINDUP');
    expect(reverseWindup.result.telegraphMode).toBe('WINDUP');
    expect(reverseWindup.result.beltStrikeTriggered).toBeNull();
    expect(ai.activeAttack).toBe('BELT_AOE_SLAM');
    time = reverseWindup.time;

    const yawBeforeReaim = ai.yaw;
    player = { x: 2, y: 0, z: -2 };

    let reverseStrike: BossAIStepResult | null = null;
    let reverseStrikeTime = time;
    for (let i = 0; i < 100; i++) {
      const r = ai.step(DT, player, true);
      time += DT;
      if (ai.getTelemetry().beltPhase === 'REVERSE_STRIKE') {
        reverseStrike = r;
        reverseStrikeTime = time;
        break;
      }
    }
    expect(reverseStrike).not.toBeNull();
    expect(reverseStrikeTime - reverseWindup.time).toBeCloseTo(0.35, 5);

    // Quick re-aim turns toward the moved player, then locks for reverse strike.
    const targetYaw = Math.atan2(
      player.x - ai.position.x,
      player.z - ai.position.z,
    );
    expect(angleDistance(yawBeforeReaim, targetYaw)).toBeGreaterThan(1.5);
    expect(angleDistance(ai.yaw, targetYaw)).toBeLessThan(0.2);

    expect(reverseStrike?.beltMode).toBe('REVERSE_STRIKE');
    expect(reverseStrike?.telegraphMode).toBe('STRIKE');
    expect(reverseStrike?.beltStrikeTriggered).toEqual({ isReverse: true });
    const secondHit = reverseStrike?.activeHit;
    expect(secondHit).not.toBeNull();
    expect(secondHit?.attack).toBe('BELT_AOE_SLAM');
    expect(secondHit?.attackId).not.toBe(firstAttackId);
    expect(secondHit?.attackId).toBeGreaterThan(firstAttackId);
    expect(secondHit?.damage).toBe(38);
    expect(secondHit?.reach).toBe(36);
    expect(secondHit?.arcDeg).toBe(360);

    const lockedReverseYaw = ai.yaw;
    let recoveryTime = time;
    let sawRecovery = false;
    for (let i = 0; i < 100; i++) {
      player = { x: -2, y: 0, z: 2 };
      const r = ai.step(DT, player, true);
      time += DT;
      expect(ai.yaw).toBe(lockedReverseYaw);
      if (r.beltMode === 'RECOVERY') {
        recoveryTime = time;
        sawRecovery = true;
        break;
      }
      expect(r.beltMode).toBe('REVERSE_STRIKE');
      expect(r.activeHit?.yaw).toBe(lockedReverseYaw);
    }
    expect(sawRecovery).toBe(true);
    expect(recoveryTime - reverseStrikeTime).toBeCloseTo(0.15, 5);
    expect(ai.getTelemetry().beltPhase).toBe('RECOVERY');
    expect(rng.calls).toBe(3);
  });

  it('skips straight to RECOVERY when the Phase 2 reverse roll is >= 0.40', () => {
    const rng = createRng([0.0, 0.125, 0.4], 0);
    const ai = new BossAI({ x: 0, y: 0, z: 0 }, rng.fn);
    ai.activate();
    ai.applyDamage(325, 0);
    const player = FRONT_PLAYER;
    let time = 0;

    const started = runUntil(ai, player, time, (r) => r.beltMode === 'WINDUP', 200);
    time = started.time;
    const strike = runUntil(ai, player, time, (r) => r.beltMode === 'STRIKE', 500);
    time = strike.time;
    expect(strike.result.activeHit?.arcDeg).toBe(360);

    const next = runUntil(ai, player, time, (r) => r.beltMode !== 'STRIKE', 100);
    expect(next.time - strike.time).toBeCloseTo(0.15, 5);
    expect(next.result.beltMode).toBe('RECOVERY');
    expect(ai.getTelemetry().beltPhase).toBe('RECOVERY');
    expect(next.result.beltStrikeTriggered).toBeNull();
    expect(next.result.activeHit).toBeNull();
    expect(rng.calls).toBe(3);

    time = next.time;
    for (let i = 0; i < 30; i++) {
      const r = ai.step(DT, player, true);
      time += DT;
      const phase = ai.getTelemetry().beltPhase;
      expect(phase).not.toBe('REVERSE_WINDUP');
      expect(phase).not.toBe('REVERSE_STRIKE');
      if (r.beltMode === 'IDLE') break;
    }
  });
});

describe('HEAL_PUNISH', () => {
  it('triggers PUNISH_WHIP_LUNGE from IDLE with 0.55s windup and 35 damage on rng 0.34', () => {
    const rng = createRng([0.34], 0);
    const ai = new BossAI({ x: 0, y: 0, z: 0 }, rng.fn);
    ai.activate();
    expect(ai.state).toBe('IDLE');

    const player: Vec3 = { x: 0, y: 0, z: 12 };
    const log = ai.onPlayerHealStart(player, 12.5);
    expect(log).toEqual({
      roll: 0.34,
      triggered: true,
      formatted: 'Roll: 0.34 -> TRIGGERED',
      timestampSec: 12.5,
    });
    expect(ai.getTelemetry().lastHealPunish).toEqual(log);
    expect(ai.state).toBe('ATTACK');
    expect(ai.activeAttack).toBe('PUNISH_WHIP_LUNGE');
    expect(ai.getHealPunishFlash()).toBe(1);
    expect(rng.calls).toBe(1);

    let time = 0;
    let activeStep: BossAIStepResult | null = null;
    let hitTime = 0;
    for (let i = 0; i < 100; i++) {
      const r = ai.step(DT, player, true);
      time += DT;
      if (i === 0) {
        expect(r.healPunishTriggered).toEqual(log);
        expect(r.beltMode).toBe('LUNGE');
        expect(r.telegraphMode).toBe('NONE');
        expect(ai.getHealPunishFlash()).toBeLessThan(1);
      } else {
        expect(r.healPunishTriggered).toBeNull();
      }
      if (r.activeHit) {
        activeStep = r;
        hitTime = time;
        break;
      }
    }

    expect(activeStep).not.toBeNull();
    expect(hitTime).toBeCloseTo(0.55, 5);
    const hit = activeStep?.activeHit ?? null;
    expect(hit).not.toBeNull();
    expect(hit?.attack).toBe('PUNISH_WHIP_LUNGE');
    expect(hit?.damage).toBe(35);
    expect(hit?.reach).toBeCloseTo(4.8, 6);
    expect(hit?.arcDeg).toBe(120);
    // Lunge closes up to 9.0 m from z=0 toward player at z=12.
    expect(ai.position.z).toBeCloseTo(9, 4);
    expect(hit?.origin.z).toBeCloseTo(ai.position.z, 6);
    expect(activeStep?.beltMode).toBe('LUNGE');

    let recoveryTime = 0;
    let neutralTime = 0;
    let sawRecovery = false;
    for (let i = 0; i < 100; i++) {
      const r = ai.step(DT, player, true);
      time += DT;
      if (!sawRecovery && r.beltMode === 'RECOVERY') {
        sawRecovery = true;
        recoveryTime = time;
      }
      if (sawRecovery && r.beltMode === 'IDLE') {
        neutralTime = time;
        break;
      }
    }
    expect(sawRecovery).toBe(true);
    expect(neutralTime - recoveryTime).toBeCloseTo(0.85, 5);
    expect(ai.state).not.toBe('ATTACK');
  });

  it('records a skipped roll on rng 0.78 without starting an attack', () => {
    const rng = createRng([0.78], 0);
    const ai = new BossAI({ x: 0, y: 0, z: 0 }, rng.fn);
    ai.activate();

    const log = ai.onPlayerHealStart({ x: 0, y: 0, z: 3 }, 3.2);
    expect(log).toEqual({
      roll: 0.78,
      triggered: false,
      formatted: 'Roll: 0.78 -> SKIPPED',
      timestampSec: 3.2,
    });
    expect(ai.getTelemetry().lastHealPunish).toEqual(log);
    expect(ai.state).toBe('IDLE');
    expect(ai.activeAttack).toBeNull();
    expect(ai.getHealPunishFlash()).toBe(0);
    expect(rng.calls).toBe(1);

    const r = ai.step(DT, { x: 0, y: 0, z: 3 }, true);
    expect(r.healPunishTriggered).toBeNull();
    expect(r.beltMode).toBe('IDLE');
  });

  it('also triggers from CHASE and STRAFE neutral states', () => {
    {
      const rng = createRng([0.34], 0);
      const ai = new BossAI({ x: 0, y: 0, z: 0 }, rng.fn);
      ai.activate();
      let reached = false;
      for (let i = 0; i < 10; i++) {
        ai.step(DT, FRONT_PLAYER, true);
        if (ai.state === 'CHASE') {
          reached = true;
          break;
        }
      }
      expect(reached).toBe(true);
      expect(rng.calls).toBe(0);
      const log = ai.onPlayerHealStart(FRONT_PLAYER, 1);
      expect(log?.triggered).toBe(true);
      expect(ai.state).toBe('ATTACK');
      expect(ai.activeAttack).toBe('PUNISH_WHIP_LUNGE');
      expect(rng.calls).toBe(1);
    }
    {
      const rng = createRng([0.34], 0);
      const ai = new BossAI({ x: 0, y: 0, z: 0 }, rng.fn);
      ai.activate();
      let reached = false;
      for (let i = 0; i < 12; i++) {
        ai.step(DT, FRONT_PLAYER, true);
        if (ai.state === 'STRAFE') {
          reached = true;
          break;
        }
      }
      expect(reached).toBe(true);
      expect(rng.calls).toBe(0);
      const log = ai.onPlayerHealStart(FRONT_PLAYER, 1);
      expect(log?.triggered).toBe(true);
      expect(ai.state).toBe('ATTACK');
      expect(ai.activeAttack).toBe('PUNISH_WHIP_LUNGE');
      expect(rng.calls).toBe(1);
    }
  });

  it('refuses to roll while DORMANT, STAGGERED, or in ATTACK including RECOVERY', () => {
    // DORMANT
    {
      const rng = createRng([0.34], 0);
      const ai = new BossAI({ x: 0, y: 0, z: 0 }, rng.fn);
      expect(ai.state).toBe('DORMANT');
      expect(ai.onPlayerHealStart(FRONT_PLAYER, 1)).toBeNull();
      expect(rng.calls).toBe(0);
      expect(ai.getTelemetry().lastHealPunish).toBeNull();
      expect(rng.calls).toBe(0);
    }

    // ATTACK (WINDUP, RANDOM_HOLD, RECOVERY)
    {
      const setup = startBeltSlam([0.0, 0.125]);
      const { ai, rng } = setup;
      const player = FRONT_PLAYER;
      let time = setup.time;
      expect(rng.calls).toBe(1); // selection only
      expect(time).toBeGreaterThan(0);
      expect(ai.state).toBe('ATTACK');
      expect(ai.activeAttack).toBe('BELT_AOE_SLAM');

      expect(ai.onPlayerHealStart(player, 2)).toBeNull();
      expect(rng.calls).toBe(1);
      expect(ai.getTelemetry().lastHealPunish).toBeNull();

      const hold = runUntil(ai, player, time, (r) => r.beltMode === 'RANDOM_HOLD', 200);
      time = hold.time;
      expect(rng.calls).toBe(2); // hold preset roll
      expect(ai.onPlayerHealStart(player, 2.1)).toBeNull();
      expect(rng.calls).toBe(2);
      expect(ai.getTelemetry().lastHealPunish).toBeNull();

      const recovery = runUntil(ai, player, time, (r) => r.beltMode === 'RECOVERY', 500);
      time = recovery.time;
      expect(ai.state).toBe('ATTACK');
      expect(ai.getTelemetry().beltPhase).toBe('RECOVERY');
      expect(ai.onPlayerHealStart(player, 2.2)).toBeNull();
      expect(rng.calls).toBe(2);
      expect(ai.activeAttack).toBe('BELT_AOE_SLAM');
      expect(ai.getTelemetry().lastHealPunish).toBeNull();
    }

    // STAGGERED
    {
      const rng = createRng([0.34], 0);
      const ai = new BossAI({ x: 0, y: 0, z: 0 }, rng.fn);
      ai.activate();
      const dmg = ai.applyDamage(10, 120);
      expect(dmg.staggered).toBe(true);
      expect(ai.state).toBe('STAGGERED');
      expect(ai.onPlayerHealStart(FRONT_PLAYER, 3)).toBeNull();
      expect(rng.calls).toBe(0);
      expect(ai.getTelemetry().lastHealPunish).toBeNull();
    }
  });
});

describe('Moveset, cadence, gap closer, poise and death', () => {
  it('guarantees BELT_AOE_SLAM at least once every 2-3 actions at close range', () => {
    const rng = createRng([], 0.99); // weighted rolls always pick DOUBLE_SLASH
    const ai = new BossAI({ x: 0, y: 0, z: 0 }, rng.fn);
    ai.activate();
    const player = FRONT_PLAYER;
    const actions: string[] = [];

    for (let i = 0; i < 6000 && actions.length < 6; i++) {
      const wasAttacking = ai.state === 'ATTACK';
      ai.step(DT, player, true);
      if (!wasAttacking && ai.state === 'ATTACK' && ai.activeAttack !== null) {
        actions.push(ai.activeAttack);
      }
    }

    expect(actions.slice(0, 3)).toEqual([
      'DOUBLE_SLASH',
      'DOUBLE_SLASH',
      'BELT_AOE_SLAM',
    ]);
    for (let i = 2; i < actions.length; i++) {
      const window = actions.slice(i - 2, i + 1);
      expect(window).toContain('BELT_AOE_SLAM');
    }
  });

  it('uses DOUBLE_SLASH with 22 + 25 damage hits separated by 0.55s and CLOSE_SWIPE with 20 damage', () => {
    // DOUBLE_SLASH: force selection with rng 0.99 at 2m.
    {
      const rng = createRng([0.99], 0.99);
      const ai = new BossAI({ x: 0, y: 0, z: 0 }, rng.fn);
      ai.activate();
      const player = FRONT_PLAYER;
      let time = 0;
      const started = runUntil(ai, player, time, () => ai.state === 'ATTACK', 200);
      time = started.time;
      expect(ai.activeAttack).toBe('DOUBLE_SLASH');

      let firstHit: BossAIStepResult | null = null;
      let firstTime = 0;
      let secondHit: BossAIStepResult | null = null;
      let secondTime = 0;
      for (let i = 0; i < 200; i++) {
        const r = ai.step(DT, player, true);
        time += DT;
        if (r.activeHit && !firstHit) {
          firstHit = r;
          firstTime = time;
        } else if (
          r.activeHit &&
          firstHit &&
          r.activeHit.attackId !== firstHit.activeHit?.attackId
        ) {
          secondHit = r;
          secondTime = time;
          break;
        }
      }
      expect(firstHit?.activeHit?.attack).toBe('DOUBLE_SLASH');
      expect(firstHit?.activeHit?.damage).toBe(22);
      expect(secondHit?.activeHit?.attack).toBe('DOUBLE_SLASH');
      expect(secondHit?.activeHit?.damage).toBe(25);
      expect(secondHit?.activeHit?.attackId).not.toBe(firstHit?.activeHit?.attackId);
      expect(secondTime - firstTime).toBeCloseTo(0.55, 5);
    }

    // CLOSE_SWIPE: weighted roll 0.6 * 9 = 5.4 -> swipe bucket [5,7).
    {
      const rng = createRng([0.6], 0);
      const ai = new BossAI({ x: 0, y: 0, z: 0 }, rng.fn);
      ai.activate();
      const player = FRONT_PLAYER;
      let time = 0;
      const started = runUntil(ai, player, time, () => ai.state === 'ATTACK', 200);
      time = started.time;
      expect(ai.activeAttack).toBe('CLOSE_SWIPE');
      const hitStep = runUntil(ai, player, time, (r) => r.activeHit !== null, 200, 0.02);
      expect(hitStep.time - started.time).toBeCloseTo(0.36, 5);
      expect(hitStep.result.activeHit?.attack).toBe('CLOSE_SWIPE');
      expect(hitStep.result.activeHit?.damage).toBe(20);
      expect(hitStep.result.activeHit?.reach).toBeCloseTo(3.6, 6);
    }
  });

  it('selects GAP_CLOSER beyond 10 m (not at exactly 10 m) and closes the distance', () => {
    const rng = createRng([], 0.5);
    const ai = new BossAI({ x: 0, y: 0, z: 0 }, rng.fn);
    ai.activate();
    const player: Vec3 = { x: 0, y: 0, z: 12 };

    const first = ai.step(DT, player, true);
    expect(first.beltMode).toBe('LUNGE');
    expect(ai.state).toBe('ATTACK');
    expect(ai.activeAttack).toBe('GAP_CLOSER');
    expect(rng.calls).toBe(0);

    let time = DT;
    let activeStep: BossAIStepResult | null = null;
    let hitTime = 0;
    for (let i = 0; i < 100; i++) {
      const r = ai.step(DT, player, true);
      time += DT;
      if (r.activeHit) {
        activeStep = r;
        hitTime = time;
        break;
      }
    }
    expect(activeStep).not.toBeNull();
    expect(hitTime - DT).toBeCloseTo(0.45, 5);
    const hit = activeStep?.activeHit ?? null;
    expect(hit).not.toBeNull();
    expect(hit?.attack).toBe('GAP_CLOSER');
    expect(hit?.damage).toBe(30);
    expect(ai.position.z).toBeCloseTo(10.2, 4);
    expect(hit?.origin.z).toBeCloseTo(ai.position.z, 6);

    // Exactly 10 m is not "> 10 m": no GAP_CLOSER and no RNG selection needed
    // because only BELT_AOE_SLAM is in range.
    const rngEdge = createRng([], 0.5);
    const aiEdge = new BossAI({ x: 0, y: 0, z: 0 }, rngEdge.fn);
    aiEdge.activate();
    const edgePlayer: Vec3 = { x: 0, y: 0, z: 10 };
    let sawGap = false;
    for (let i = 0; i < 20; i++) {
      const r = aiEdge.step(DT, edgePlayer, true);
      if (aiEdge.activeAttack === 'GAP_CLOSER') sawGap = true;
      if (r.beltMode === 'WINDUP') break;
    }
    expect(sawGap).toBe(false);
    expect(aiEdge.activeAttack).toBe('BELT_AOE_SLAM');
    expect(rngEdge.calls).toBe(0);
  });

  it('breaks poise into a 1.8s STAGGERED state that cancels an active belt slam', () => {
    const ai = new BossAI({ x: 0, y: 0, z: 0 }, createRng([], 0).fn);
    ai.activate();
    expect(ai.maxPoise).toBe(120);
    expect(ai.poise).toBe(120);

    let dmg = ai.applyDamage(10, 60);
    expect(dmg).toEqual({
      hp: 640,
      killed: false,
      staggered: false,
      enteredPhase2: false,
    });
    expect(ai.poise).toBe(60);
    expect(ai.state).not.toBe('STAGGERED');

    dmg = ai.applyDamage(10, 59);
    expect(ai.poise).toBe(1);
    expect(dmg.staggered).toBe(false);

    dmg = ai.applyDamage(10, 1);
    expect(dmg.staggered).toBe(true);
    expect(dmg.killed).toBe(false);
    expect(ai.poise).toBe(120);
    expect(ai.state).toBe('STAGGERED');

    let time = 0;
    const first = ai.step(DT, FRONT_PLAYER, true);
    time += DT;
    expect(first.staggeredThisStep).toBe(true);
    expect(first.beltMode).toBe('IDLE');
    expect(first.telegraphMode).toBe('NONE');

    let neutralTime = -1;
    for (let i = 0; i < 100; i++) {
      const r = ai.step(DT, FRONT_PLAYER, true);
      time += DT;
      expect(r.staggeredThisStep).toBe(false);
      if (r.beltMode === 'IDLE' && ai.state !== 'STAGGERED') {
        neutralTime = time;
        break;
      }
    }
    expect(neutralTime).toBeCloseTo(1.8, 5);

    // Poise break during RANDOM_HOLD cancels the slam and telegraph.
    const setup = startBeltSlam([0.0, 0.375]);
    const { ai: ai2 } = setup;
    const hold = runUntil(
      ai2,
      FRONT_PLAYER,
      setup.time,
      (r) => r.beltMode === 'RANDOM_HOLD',
      200,
    );
    expect(hold.result.beltHoldStartedSec).toBeCloseTo(1.15, 6);
    expect(ai2.activeAttack).toBe('BELT_AOE_SLAM');

    const breakHit = ai2.applyDamage(1, 120);
    expect(breakHit.staggered).toBe(true);
    expect(ai2.state).toBe('STAGGERED');
    expect(ai2.activeAttack).toBeNull();
    expect(ai2.getTelemetry().beltPhase).toBe('NONE');

    const after = ai2.step(DT, FRONT_PLAYER, true);
    expect(after.staggeredThisStep).toBe(true);
    expect(after.beltMode).toBe('IDLE');
    expect(after.telegraphMode).toBe('NONE');
    expect(after.activeHit).toBeNull();
  });

  it('dies at 0 HP, ignores further damage, and resets to DORMANT at spawn', () => {
    const ai = new BossAI({ x: 3, y: 0, z: -108 }, createRng([], 0).fn);
    ai.activate();
    ai.onPlayerHealStart(FRONT_PLAYER, 2);
    expect(ai.getTelemetry().lastHealPunish).not.toBeNull();

    const kill = ai.applyDamage(1000, 0);
    expect(kill.killed).toBe(true);
    expect(kill.staggered).toBe(false);
    expect(ai.state).toBe('DEAD');
    expect(ai.hp).toBe(0);
    const deadStep = ai.step(DT, FRONT_PLAYER, true);
    expect(deadStep.activeHit).toBeNull();
    expect(deadStep.beltMode).toBe('IDLE');
    expect(deadStep.telegraphMode).toBe('NONE');
    expect(ai.applyDamage(10, 0).killed).toBe(true);
    expect(ai.hp).toBe(0);

    ai.reset({ x: 0, y: 0, z: -108 });
    expect(ai.state).toBe('DORMANT');
    expect(ai.hp).toBe(650);
    expect(ai.phase).toBe(1);
    expect(ai.poise).toBe(120);
    expect(ai.position.x).toBe(0);
    expect(ai.position.z).toBe(-108);
    expect(ai.getTelemetry().lastHealPunish).toBeNull();
    expect(ai.getHealPunishFlash()).toBe(0);
    expect(ai.applyDamage(10, 0).hp).toBe(650); // dormant ignores damage
  });
});

describe('Boss moveset v2: fist backstep, Phase 2 magic, and transition blast', () => {
  it('chains CLOSE_SWIPE into BACKSTEP_RETREAT when close and rng < 0.45', () => {
    const rng = createRng([0.6, 0.2], 0.9); // select CLOSE_SWIPE, then trigger backstep
    const ai = new BossAI({ x: 0, y: 0, z: 0 }, rng.fn);
    ai.activate();
    const player: Vec3 = { x: 0, y: 0, z: 2 };

    const swipe = runUntil(ai, player, 0, () => ai.activeAttack === 'CLOSE_SWIPE', 200);
    expect(swipe.result.beltMode).toBe('IDLE'); // belt hangs slack during armored fist hook

    const backstep = runUntil(ai, player, swipe.time, (r) => r.backstepTriggered, 200);
    expect(ai.activeAttack).toBe('BACKSTEP_RETREAT');
    expect(backstep.result.beltMode).toBe('IDLE');
    const startZ = ai.position.z;

    runUntil(ai, player, backstep.time, () => ai.state !== 'ATTACK', 200);
    expect(startZ - ai.position.z).toBeGreaterThan(3.8);
  });

  it('triggers PHASE2_TRANSITION once at HP <= 325 with a 360-degree shockwave blast', () => {
    const ai = new BossAI({ x: 0, y: 0, z: 0 }, createRng([], 0).fn);
    ai.activate();
    ai.applyDamage(325, 0);

    const blast = runUntil(ai, FRONT_PLAYER, 0, (r) => r.phase2BlastTriggered, 100);
    expect(ai.activeAttack).toBe('PHASE2_TRANSITION');
    expect(blast.result.activeHit?.reach).toBeCloseTo(BOSS_CONSTANTS.PHASE2_TRANSITION.RADIUS, 5);
    expect(blast.result.activeHit?.arcDeg).toBe(360);
    expect(blast.result.activeHit?.damage).toBe(BOSS_CONSTANTS.PHASE2_TRANSITION.DAMAGE);

    // Returns to neutral and never triggers transition blast again.
    const done = runUntil(ai, FRONT_PLAYER, blast.time, () => ai.state !== 'ATTACK', 100);
    expect(done.result.phase2BlastTriggered).toBe(false);
    ai.applyDamage(50, 0);
    const after = ai.step(DT, FRONT_PLAYER, true);
    expect(after.phase2BlastTriggered).toBe(false);
  });

  it('casts MAGIC_SPEARS in Phase 2 and fires 3 spears in sequence', () => {
    // At 6 m (mid-range): weights = belt 5, spears 2.6, pillars 2.6 (total 10.2) -> 0.65 picks spears.
    const rng = createRng([0.65], 0);
    const ai = new BossAI({ x: 0, y: 0, z: 0 }, rng.fn);
    ai.activate();
    ai.applyDamage(325, 0);
    const player: Vec3 = { x: 0, y: 0, z: 6 };

    const cast = runUntil(ai, player, 0, (r) => r.magicCastTriggered === 'spears', 200);
    expect(ai.activeAttack).toBe('MAGIC_SPEARS');
    expect(cast.result.beltMode).toBe('IDLE');

    const fired: number[] = [];
    for (let i = 0; i < 120; i++) {
      const r = ai.step(DT, player, true);
      if (r.magicSpearFireIndex !== null) fired.push(r.magicSpearFireIndex);
      if (ai.state !== 'ATTACK') break;
    }
    expect(fired).toEqual([0, 1, 2]);
  });

  it('casts MAGIC_PILLARS in Phase 2 and spawns 3 staggered ground pillars', () => {
    // At 6 m (mid-range): roll 0.9 picks MAGIC_PILLARS.
    const rng = createRng([0.9], 0);
    const ai = new BossAI({ x: 0, y: 0, z: 0 }, rng.fn);
    ai.activate();
    ai.applyDamage(325, 0);
    const player: Vec3 = { x: 0, y: 0, z: 6 };

    const cast = runUntil(ai, player, 0, (r) => r.magicCastTriggered === 'pillars', 200);
    expect(ai.activeAttack).toBe('MAGIC_PILLARS');
    expect(cast.result.beltMode).toBe('IDLE');

    let spawned = 0;
    for (let i = 0; i < 120; i++) {
      const r = ai.step(DT, player, true);
      if (r.magicPillarSpawnTriggered) spawned += 1;
      if (ai.state !== 'ATTACK') break;
    }
    expect(spawned).toBe(3);
  });
});
