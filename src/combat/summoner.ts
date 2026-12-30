import { clampDelta } from '../core/constants';

/**
 * Pure TypeScript state machine for the «Summoner & Boss Execution» trap.
 * Zero Three.js / DOM dependencies so Vitest runs it directly in Node.
 */

export const SUMMONER_POS = Object.freeze({ x: -2.9, y: 0, z: -83.8 } as const);
export const SUMMONER_INTERACT_RADIUS = 2.6;
export const SUMMONER_RITUAL_SEC = 1.05;

export const EXECUTION_TIMINGS = Object.freeze({
  PAUSE_MATERIALIZE_SEC: 1.65,
  BOSS_DASH_SEC: 0.42,
  BOSS_GRAB_HOLD_SEC: 0.82,
  BOSS_CLEAVE_SEC: 0.5,
  PHANTOM_FADE_IN_SEC: 1.25,
  PHANTOM_FADE_OUT_SEC: 0.55,
  PHANTOM_OFFSET_DIST: 1.65,
} as const);

export type ExecutionPhase =
  | 'IDLE'
  | 'PAUSE_MATERIALIZE'
  | 'BOSS_DASH'
  | 'BOSS_GRAB_HOLD'
  | 'BOSS_CLEAVE'
  | 'DONE';

export interface SummonerTrapState {
  phantomSummoned: boolean;
  ritualRemainingSec: number;
  executionPhase: ExecutionPhase;
  phaseElapsedSec: number;
  executionTriggered: boolean;
  killApplied: boolean;
}

export interface ExecutionStepResult {
  readonly active: boolean;
  readonly phase: ExecutionPhase;
  readonly phaseProgress: number;
  readonly phantomAppearTriggered: boolean;
  readonly grabTriggered: boolean;
  readonly cleaveTriggered: boolean;
  readonly killPlayerTriggered: boolean;
  readonly finished: boolean;
}

export function createSummonerTrapState(): SummonerTrapState {
  return {
    phantomSummoned: false,
    ritualRemainingSec: 0,
    executionPhase: 'IDLE',
    phaseElapsedSec: 0,
    executionTriggered: false,
    killApplied: false,
  };
}

/**
 * Trigger the NPC summon ritual. Returns true if newly activated, false if
 * the phantom was already summoned on this attempt or execution is running.
 */
export function trySummonPhantom(state: SummonerTrapState): boolean {
  if (state.phantomSummoned) return false;
  if (state.executionPhase !== 'IDLE' && state.executionPhase !== 'DONE') return false;
  state.phantomSummoned = true;
  state.ritualRemainingSec = SUMMONER_RITUAL_SEC;
  return true;
}

export function tickSummonerRitual(state: SummonerTrapState, rawDt: number): void {
  const dt = clampDelta(rawDt);
  if (state.ritualRemainingSec > 0 && dt > 0) {
    state.ritualRemainingSec = Math.max(0, state.ritualRemainingSec - dt);
  }
}

/**
 * Called right after fog-gate traversal completes. If the player carries the
 * summon mark, consumes the flag and begins the guaranteed execution cutscene;
 * otherwise returns false so the normal boss fight proceeds unchanged.
 */
export function tryStartExecutionOnArenaEntry(state: SummonerTrapState): boolean {
  if (!state.phantomSummoned) return false;
  if (state.executionPhase !== 'IDLE') return false;
  state.phantomSummoned = false;
  state.executionTriggered = true;
  state.killApplied = false;
  state.executionPhase = 'PAUSE_MATERIALIZE';
  state.phaseElapsedSec = 0;
  return true;
}

export function stepExecutionCutscene(
  state: SummonerTrapState,
  rawDt: number,
): ExecutionStepResult {
  const dt = clampDelta(rawDt);
  let phantomAppearTriggered = false;
  let grabTriggered = false;
  let cleaveTriggered = false;
  let killPlayerTriggered = false;
  let finished = false;

  if (state.executionPhase === 'IDLE' || state.executionPhase === 'DONE') {
    return {
      active: false,
      phase: state.executionPhase,
      phaseProgress: 1,
      phantomAppearTriggered,
      grabTriggered,
      cleaveTriggered,
      killPlayerTriggered,
      finished: state.executionPhase === 'DONE',
    };
  }

  state.phaseElapsedSec += dt;

  switch (state.executionPhase) {
    case 'PAUSE_MATERIALIZE': {
      if (state.phaseElapsedSec >= EXECUTION_TIMINGS.PAUSE_MATERIALIZE_SEC) {
        state.executionPhase = 'BOSS_DASH';
        state.phaseElapsedSec = 0;
      }
      break;
    }
    case 'BOSS_DASH': {
      if (state.phaseElapsedSec >= EXECUTION_TIMINGS.BOSS_DASH_SEC) {
        state.executionPhase = 'BOSS_GRAB_HOLD';
        state.phaseElapsedSec = 0;
        grabTriggered = true;
      }
      break;
    }
    case 'BOSS_GRAB_HOLD': {
      if (state.phaseElapsedSec >= EXECUTION_TIMINGS.BOSS_GRAB_HOLD_SEC) {
        state.executionPhase = 'BOSS_CLEAVE';
        state.phaseElapsedSec = 0;
        cleaveTriggered = true;
      }
      break;
    }
    case 'BOSS_CLEAVE': {
      if (!state.killApplied && state.phaseElapsedSec >= EXECUTION_TIMINGS.BOSS_CLEAVE_SEC * 0.42) {
        state.killApplied = true;
        killPlayerTriggered = true;
      }
      if (state.phaseElapsedSec >= EXECUTION_TIMINGS.BOSS_CLEAVE_SEC) {
        state.executionPhase = 'DONE';
        state.phaseElapsedSec = 0;
        finished = true;
      }
      break;
    }
    default:
      break;
  }

  let dur = 1;
  switch (state.executionPhase) {
    case 'PAUSE_MATERIALIZE':
      dur = EXECUTION_TIMINGS.PAUSE_MATERIALIZE_SEC;
      break;
    case 'BOSS_DASH':
      dur = EXECUTION_TIMINGS.BOSS_DASH_SEC;
      break;
    case 'BOSS_GRAB_HOLD':
      dur = EXECUTION_TIMINGS.BOSS_GRAB_HOLD_SEC;
      break;
    case 'BOSS_CLEAVE':
      dur = EXECUTION_TIMINGS.BOSS_CLEAVE_SEC;
      break;
    default:
      dur = 1;
      break;
  }

  return {
    active: state.executionPhase !== 'DONE',
    phase: state.executionPhase,
    phaseProgress: dur > 0 ? Math.min(1, Math.max(0, state.phaseElapsedSec / dur)) : 1,
    phantomAppearTriggered,
    grabTriggered,
    cleaveTriggered,
    killPlayerTriggered,
    finished,
  };
}

export function resetSummonerTrap(state: SummonerTrapState): void {
  state.phantomSummoned = false;
  state.ritualRemainingSec = 0;
  state.executionPhase = 'IDLE';
  state.phaseElapsedSec = 0;
  state.executionTriggered = false;
  state.killApplied = false;
}
