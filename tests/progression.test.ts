import { describe, expect, it } from 'vitest';
import {
  canEnterBossFogGate,
  consumeRespawnSkipHint,
  createBossGateProgression,
  getFogGatePromptLabel,
  onBossFogGateEntered,
  onPlayerDiedToBoss,
  onRoadMobKilled,
} from '../src/combat/progression';

describe('boss fog gate mob-clear progression', () => {
  it('starts locked with safe default state', () => {
    const state = createBossGateProgression();
    expect(state).toEqual({
      bossGateUnlocked: false,
      bossDeathsAfterUnlock: 0,
      killedMobsAfterUnlock: false,
      skipMobsHintShown: false,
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

    const locked = createBossGateProgression();
    locked.bossGateUnlocked = false;
    // NaN sanitizes to 0 (treated as cleared); negative clamps to 0.
    expect(canEnterBossFogGate(locked, Number.NaN, false)).toBe(true);
  });

  it('first-clear mob kill (alive = 0) reports justUnlockedFirstClear true', () => {
    const state = createBossGateProgression();
    const result = onRoadMobKilled(state, 0);
    expect(result).toEqual({ justUnlockedFirstClear: true, showSkipMobsHint: false });

    // Remaining mobs alive does not report a first clear.
    const more = onRoadMobKilled(state, 2);
    expect(more).toEqual({ justUnlockedFirstClear: false, showSkipMobsHint: false });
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

  describe('smart skip-mobs hint', () => {
    it('Path A: die #1 -> re-kill mobs -> die #2 -> respawn hint appears once', () => {
      const state = createBossGateProgression();
      onBossFogGateEntered(state, 0, false);
      expect(state.bossGateUnlocked).toBe(true);

      onPlayerDiedToBoss(state);
      expect(state.bossDeathsAfterUnlock).toBe(1);

      onRoadMobKilled(state, 0);
      expect(state.killedMobsAfterUnlock).toBe(true);

      onPlayerDiedToBoss(state);
      expect(state.bossDeathsAfterUnlock).toBe(2);
      expect(state.pendingSkipHintOnRespawn).toBe(true);

      expect(consumeRespawnSkipHint(state)).toBe(true);
      expect(state.skipMobsHintShown).toBe(true);
      expect(state.pendingSkipHintOnRespawn).toBe(false);

      // Never spams a second time.
      expect(consumeRespawnSkipHint(state)).toBe(false);
      onPlayerDiedToBoss(state);
      expect(consumeRespawnSkipHint(state)).toBe(false);
      const killAgain = onRoadMobKilled(state, 0);
      expect(killAgain.showSkipMobsHint).toBe(false);
    });

    it('Path B: die #1 -> die #2 -> kill mob -> showSkipMobsHint true once', () => {
      const state = createBossGateProgression();
      onBossFogGateEntered(state, 0, false);

      onPlayerDiedToBoss(state);
      onPlayerDiedToBoss(state);
      expect(state.bossDeathsAfterUnlock).toBe(2);
      expect(state.pendingSkipHintOnRespawn).toBe(false);

      const killResult = onRoadMobKilled(state, 0);
      expect(killResult).toEqual({ justUnlockedFirstClear: false, showSkipMobsHint: true });
      expect(state.skipMobsHintShown).toBe(true);
      expect(state.pendingSkipHintOnRespawn).toBe(false);
      expect(consumeRespawnSkipHint(state)).toBe(false);

      // Never spams again.
      const secondKill = onRoadMobKilled(state, 0);
      expect(secondKill.showSkipMobsHint).toBe(false);
      onPlayerDiedToBoss(state);
      expect(consumeRespawnSkipHint(state)).toBe(false);
    });

    it('does not trigger after only one boss death', () => {
      const state = createBossGateProgression();
      onBossFogGateEntered(state, 0, false);
      onPlayerDiedToBoss(state);
      const result = onRoadMobKilled(state, 0);
      expect(result.showSkipMobsHint).toBe(false);
      expect(state.pendingSkipHintOnRespawn).toBe(false);
      expect(consumeRespawnSkipHint(state)).toBe(false);
    });

    it('ignores boss deaths before the gate has been unlocked', () => {
      const state = createBossGateProgression();
      onPlayerDiedToBoss(state);
      onPlayerDiedToBoss(state);
      onPlayerDiedToBoss(state);
      expect(state.bossDeathsAfterUnlock).toBe(0);
      expect(state.pendingSkipHintOnRespawn).toBe(false);
    });
  });

  it('fresh state after reload (F5) starts locked again', () => {
    const previous = createBossGateProgression();
    onBossFogGateEntered(previous, 0, false);
    onPlayerDiedToBoss(previous);
    onPlayerDiedToBoss(previous);
    expect(previous.bossGateUnlocked).toBe(true);

    const reloaded = createBossGateProgression();
    expect(reloaded.bossGateUnlocked).toBe(false);
    expect(reloaded.bossDeathsAfterUnlock).toBe(0);
    expect(reloaded.killedMobsAfterUnlock).toBe(false);
    expect(reloaded.skipMobsHintShown).toBe(false);
    expect(reloaded.pendingSkipHintOnRespawn).toBe(false);
    expect(canEnterBossFogGate(reloaded, 4, false)).toBe(false);
  });
});
