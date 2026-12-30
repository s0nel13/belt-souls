import { describe, expect, it } from 'vitest';
import {
  canEnterBossFogGate,
  consumeRespawnSkipHint,
  createBossGateProgression,
  getFogGatePromptLabel,
  onBossFogGateEntered,
  onPlayerDiedToBoss,
  onPlayerDiedToMob,
  onRoadMobKilled,
} from '../src/combat/progression';

describe('boss fog gate mob-clear progression', () => {
  it('starts locked with safe default state', () => {
    const state = createBossGateProgression();
    expect(state).toEqual({
      bossGateUnlocked: false,
      consecutiveMobDeathsAfterUnlock: 0,
      consecutiveFullClearsAfterUnlock: 0,
      pendingSkipHintOnRespawn: false,
    });
    expect(canEnterBossFogGate(state, 4, false)).toBe(false);
  });

  it('stays locked while road mobs remain alive and reports the exact count', () => {
    const state = createBossGateProgression();
    for (const alive of [4, 3, 2, 1]) {
      expect(canEnterBossFogGate(state, alive, false)).toBe(false);
      expect(getFogGatePromptLabel(state, alive, false)).toBe(
        `Туман запечатан — убейте стражей (осталось: ${alive})`,
      );
    }
  });

  it('unlocks immediately when no road mobs are alive', () => {
    const state = createBossGateProgression();
    expect(canEnterBossFogGate(state, 0, false)).toBe(true);
    expect(getFogGatePromptLabel(state, 0, false)).toBe('Войти в туман');
  });

  it('guards NaN and negative alive counts', () => {
    const state = createBossGateProgression();
    expect(canEnterBossFogGate(state, Number.NaN, false)).toBe(true);
    expect(canEnterBossFogGate(state, -3, false)).toBe(true);
    expect(getFogGatePromptLabel(state, Number.NaN, false)).toBe('Войти в туман');
    expect(getFogGatePromptLabel(state, -3, false)).toBe('Войти в туман');
  });

  it('first-clear mob kill (alive = 0) reports justUnlockedFirstClear true', () => {
    const state = createBossGateProgression();
    expect(onRoadMobKilled(state, 0)).toEqual({
      justUnlockedFirstClear: true,
      showSkipMobsHint: false,
    });
    expect(onRoadMobKilled(state, 2)).toEqual({
      justUnlockedFirstClear: false,
      showSkipMobsHint: false,
    });
  });

  it('entering the fog gate with alive = 0 permanently sets bossGateUnlocked even after mobs respawn', () => {
    const state = createBossGateProgression();
    onBossFogGateEntered(state, 0, false);
    expect(state.bossGateUnlocked).toBe(true);

    // Mobs respawn after death/bonfire; lock stays open.
    expect(canEnterBossFogGate(state, 4, false)).toBe(true);
    expect(getFogGatePromptLabel(state, 4, false)).toBe('Войти в туман');
  });

  it('dev bypass allows entry with mobs alive without permanently unlocking', () => {
    const state = createBossGateProgression();
    expect(canEnterBossFogGate(state, 4, true)).toBe(true);
    expect(getFogGatePromptLabel(state, 4, true)).toBe('Войти в туман');

    onBossFogGateEntered(state, 4, true);
    expect(state.bossGateUnlocked).toBe(false);

    // Turning bypass off restores the seal.
    expect(canEnterBossFogGate(state, 4, false)).toBe(false);
    expect(getFogGatePromptLabel(state, 4, false)).toBe(
      'Туман запечатан — убейте стражей (осталось: 4)',
    );
  });

  describe('repeatable skip-mobs hint', () => {
    it('shows on respawn after every 2 consecutive mob deaths post-unlock', () => {
      const state = createBossGateProgression();
      onBossFogGateEntered(state, 0, false);

      // Cycle 1: 2 consecutive mob deaths -> hint on respawn, streak resets.
      onPlayerDiedToMob(state);
      expect(consumeRespawnSkipHint(state)).toBe(false);
      onPlayerDiedToMob(state);
      expect(state.pendingSkipHintOnRespawn).toBe(true);
      expect(consumeRespawnSkipHint(state)).toBe(true);
      expect(state.consecutiveMobDeathsAfterUnlock).toBe(0);
      expect(consumeRespawnSkipHint(state)).toBe(false);

      // Cycle 2: 2 more consecutive mob deaths -> hint fires again!
      onPlayerDiedToMob(state);
      expect(consumeRespawnSkipHint(state)).toBe(false);
      onPlayerDiedToMob(state);
      expect(state.pendingSkipHintOnRespawn).toBe(true);
      expect(consumeRespawnSkipHint(state)).toBe(true);
      expect(state.consecutiveMobDeathsAfterUnlock).toBe(0);
    });

    it('shows for skilled players on the 2nd consecutive full clear (counting unlock run as #1) and repeats every 2 clears', () => {
      const state = createBossGateProgression();
      // Unlock run itself counts as full clear #1.
      onBossFogGateEntered(state, 0, false);
      expect(state.consecutiveFullClearsAfterUnlock).toBe(1);

      // Partial kills do not advance the full-clear streak.
      expect(onRoadMobKilled(state, 2).showSkipMobsHint).toBe(false);
      expect(state.consecutiveFullClearsAfterUnlock).toBe(1);

      // Boss death preserves the full-clear streak.
      onPlayerDiedToBoss(state);

      // 2nd consecutive full clear -> hint fires immediately and resets streak to 0!
      expect(onRoadMobKilled(state, 0).showSkipMobsHint).toBe(true);
      expect(state.consecutiveFullClearsAfterUnlock).toBe(0);

      // Repeatability: next 2 consecutive full clears trigger it again.
      expect(onRoadMobKilled(state, 0).showSkipMobsHint).toBe(false);
      expect(state.consecutiveFullClearsAfterUnlock).toBe(1);
      onBossFogGateEntered(state, 0, false);
      onPlayerDiedToBoss(state);
      expect(onRoadMobKilled(state, 0).showSkipMobsHint).toBe(true);
      expect(state.consecutiveFullClearsAfterUnlock).toBe(0);

      // Skipping mobs resets the full-clear streak.
      expect(onRoadMobKilled(state, 0).showSkipMobsHint).toBe(false);
      expect(state.consecutiveFullClearsAfterUnlock).toBe(1);
      onBossFogGateEntered(state, 4, false);
      expect(state.consecutiveFullClearsAfterUnlock).toBe(0);
    });

    it('never triggers from boss deaths and resets the mob-death streak on a boss death', () => {
      const state = createBossGateProgression();
      onBossFogGateEntered(state, 0, false);

      onPlayerDiedToBoss(state);
      onPlayerDiedToBoss(state);
      expect(state.pendingSkipHintOnRespawn).toBe(false);
      expect(consumeRespawnSkipHint(state)).toBe(false);

      // 1 mob death, interrupted by a boss death -> streak resets to 0.
      onPlayerDiedToMob(state);
      expect(state.consecutiveMobDeathsAfterUnlock).toBe(1);
      onPlayerDiedToBoss(state);
      expect(state.consecutiveMobDeathsAfterUnlock).toBe(0);

      // Next single mob death is #1 again (no hint yet).
      onPlayerDiedToMob(state);
      expect(state.consecutiveMobDeathsAfterUnlock).toBe(1);
      expect(state.pendingSkipHintOnRespawn).toBe(false);

      // 2nd consecutive mob death now queues the hint.
      onPlayerDiedToMob(state);
      expect(state.pendingSkipHintOnRespawn).toBe(true);
      expect(consumeRespawnSkipHint(state)).toBe(true);
    });

    it('resets the full-clear streak when killed by a road mob', () => {
      const state = createBossGateProgression();
      onBossFogGateEntered(state, 0, false);
      expect(state.consecutiveFullClearsAfterUnlock).toBe(1);

      onPlayerDiedToMob(state);
      expect(state.consecutiveFullClearsAfterUnlock).toBe(0);
      expect(state.consecutiveMobDeathsAfterUnlock).toBe(1);
    });

    it('ignores mob and boss deaths before the boss gate has been unlocked', () => {
      const state = createBossGateProgression();
      onPlayerDiedToMob(state);
      onPlayerDiedToMob(state);
      onPlayerDiedToMob(state);
      onPlayerDiedToBoss(state);
      expect(state.consecutiveMobDeathsAfterUnlock).toBe(0);
      expect(state.consecutiveFullClearsAfterUnlock).toBe(0);
      expect(state.pendingSkipHintOnRespawn).toBe(false);
      expect(consumeRespawnSkipHint(state)).toBe(false);
    });
  });

  it('fresh state after reload (F5) starts locked again', () => {
    const previous = createBossGateProgression();
    onBossFogGateEntered(previous, 0, false);
    onPlayerDiedToMob(previous);
    onPlayerDiedToMob(previous);
    expect(previous.bossGateUnlocked).toBe(true);

    const reloaded = createBossGateProgression();
    expect(reloaded.bossGateUnlocked).toBe(false);
    expect(reloaded.consecutiveMobDeathsAfterUnlock).toBe(0);
    expect(reloaded.consecutiveFullClearsAfterUnlock).toBe(0);
    expect(reloaded.pendingSkipHintOnRespawn).toBe(false);
    expect(canEnterBossFogGate(reloaded, 4, false)).toBe(false);
  });
});
