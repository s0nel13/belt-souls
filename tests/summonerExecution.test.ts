import { describe, expect, it } from 'vitest';
import {
  EXECUTION_TIMINGS,
  SUMMONER_POS,
  SUMMONER_RITUAL_SEC,
  createSummonerTrapState,
  resetSummonerTrap,
  stepExecutionCutscene,
  tickSummonerRitual,
  tryStartExecutionOnArenaEntry,
  trySummonPhantom,
} from '../src/combat/summoner';
import { createRoadWorldColliders, resolveCircleMovement } from '../src/level/colliders';
import { PLAYER_CONSTANTS } from '../src/core/constants';

describe('Summoner trap state machine', () => {
  it('starts unsummoned, sets flag on first ritual, and ignores repeated spam', () => {
    const state = createSummonerTrapState();
    expect(state.phantomSummoned).toBe(false);
    expect(state.executionPhase).toBe('IDLE');

    expect(trySummonPhantom(state)).toBe(true);
    expect(state.phantomSummoned).toBe(true);
    expect(state.ritualRemainingSec).toBeCloseTo(SUMMONER_RITUAL_SEC, 6);

    // Spamming E does not re-trigger the ritual while already summoned.
    expect(trySummonPhantom(state)).toBe(false);

    tickSummonerRitual(state, 0.05);
    expect(state.ritualRemainingSec).toBeCloseTo(SUMMONER_RITUAL_SEC - 0.05, 6);
  });

  it('does NOT trigger execution when entering boss arena without summon flag', () => {
    const state = createSummonerTrapState();
    expect(tryStartExecutionOnArenaEntry(state)).toBe(false);
    expect(state.executionPhase).toBe('IDLE');
    expect(state.executionTriggered).toBe(false);

    const step = stepExecutionCutscene(state, 0.05);
    expect(step.active).toBe(false);
    expect(step.killPlayerTriggered).toBe(false);
  });

  it('runs the full execution sequence and fires guaranteed kill exactly once', () => {
    const state = createSummonerTrapState();
    expect(trySummonPhantom(state)).toBe(true);
    expect(tryStartExecutionOnArenaEntry(state)).toBe(true);
    // Flag is consumed immediately upon starting execution.
    expect(state.phantomSummoned).toBe(false);
    expect(state.executionPhase).toBe('PAUSE_MATERIALIZE');

    const phasesSeen = new Set<string>([state.executionPhase]);
    let grabs = 0;
    let cleaves = 0;
    let kills = 0;
    let finishedCount = 0;

    for (let i = 0; i < 120; i++) {
      const r = stepExecutionCutscene(state, 0.05);
      phasesSeen.add(r.phase);
      if (r.grabTriggered) grabs += 1;
      if (r.cleaveTriggered) cleaves += 1;
      if (r.killPlayerTriggered) kills += 1;
      if (r.finished) {
        finishedCount += 1;
        break;
      }
    }

    expect(phasesSeen.has('PAUSE_MATERIALIZE')).toBe(true);
    expect(phasesSeen.has('BOSS_DASH')).toBe(true);
    expect(phasesSeen.has('BOSS_GRAB_HOLD')).toBe(true);
    expect(phasesSeen.has('BOSS_CLEAVE')).toBe(true);
    expect(phasesSeen.has('DONE')).toBe(true);
    expect(grabs).toBe(1);
    expect(cleaves).toBe(1);
    expect(kills).toBe(1);
    expect(finishedCount).toBe(1);
  });

  it('resets cleanly on respawn and repeats identically on the next attempt', () => {
    const state = createSummonerTrapState();
    expect(trySummonPhantom(state)).toBe(true);
    expect(tryStartExecutionOnArenaEntry(state)).toBe(true);
    stepExecutionCutscene(state, 0.05);

    resetSummonerTrap(state);
    expect(state.phantomSummoned).toBe(false);
    expect(state.executionPhase).toBe('IDLE');
    expect(state.executionTriggered).toBe(false);
    expect(state.killApplied).toBe(false);

    // Second attempt works identically.
    expect(trySummonPhantom(state)).toBe(true);
    expect(tryStartExecutionOnArenaEntry(state)).toBe(true);
    expect(state.executionPhase).toBe('PAUSE_MATERIALIZE');
    expect(EXECUTION_TIMINGS.PAUSE_MATERIALIZE_SEC).toBeGreaterThanOrEqual(1.0);
  });

  it('places solid stone-seat collision at the seated summoner NPC coordinates', () => {
    const colliders = createRoadWorldColliders();
    const out = { x: 0, y: 0, z: 0 };
    resolveCircleMovement(
      { x: SUMMONER_POS.x + 1.5, y: 0, z: SUMMONER_POS.z },
      { x: SUMMONER_POS.x, y: 0, z: SUMMONER_POS.z },
      PLAYER_CONSTANTS.RADIUS,
      colliders,
      out,
    );
    const distFromSeat = Math.hypot(out.x - SUMMONER_POS.x, out.z - SUMMONER_POS.z);
    expect(distFromSeat).toBeGreaterThanOrEqual(PLAYER_CONSTANTS.RADIUS + 0.55);
  });
});
