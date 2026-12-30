/**
 * Session-scoped boss fog-gate / mob-clear progression.
 *
 * Pure TypeScript (no Three.js / DOM / storage) so it runs in Node Vitest.
 * All state lives strictly in memory: a page reload starts locked again.
 */

export interface BossGateProgressionState {
  bossGateUnlocked: boolean;
  consecutiveMobDeathsAfterUnlock: number;
  consecutiveFullClearsAfterUnlock: number;
  pendingSkipHintOnRespawn: boolean;
}

export interface MobKilledProgressionResult {
  readonly justUnlockedFirstClear: boolean;
  readonly showSkipMobsHint: boolean;
}

function sanitizeAlive(aliveRoadMobs: number): number {
  return Number.isFinite(aliveRoadMobs) ? Math.max(0, Math.round(aliveRoadMobs)) : 0;
}

export function createBossGateProgression(): BossGateProgressionState {
  return {
    bossGateUnlocked: false,
    consecutiveMobDeathsAfterUnlock: 0,
    consecutiveFullClearsAfterUnlock: 0,
    pendingSkipHintOnRespawn: false,
  };
}

export function canEnterBossFogGate(
  state: Readonly<BossGateProgressionState>,
  aliveRoadMobs: number,
  devBypass: boolean,
): boolean {
  const alive = sanitizeAlive(aliveRoadMobs);
  return devBypass || state.bossGateUnlocked || alive === 0;
}

export function getFogGatePromptLabel(
  state: Readonly<BossGateProgressionState>,
  aliveRoadMobs: number,
  devBypass: boolean,
): string {
  if (canEnterBossFogGate(state, aliveRoadMobs, devBypass)) {
    return 'Войти в туман';
  }
  const alive = Math.max(1, Math.round(aliveRoadMobs));
  return `Туман запечатан — убейте стражей (осталось: ${alive})`;
}

export function onBossFogGateEntered(
  state: BossGateProgressionState,
  aliveRoadMobs: number,
  _devBypass: boolean,
): void {
  const alive = sanitizeAlive(aliveRoadMobs);
  if (alive === 0) {
    if (!state.bossGateUnlocked) {
      state.bossGateUnlocked = true;
      // Count the initial unlock run as full clear #1 so clearing all mobs a
      // second time in a row immediately shows the skip-mobs hint.
      state.consecutiveFullClearsAfterUnlock = 1;
      state.consecutiveMobDeathsAfterUnlock = 0;
    }
    return;
  }
  // Player skipped the road mobs; reset the consecutive full-clear streak.
  state.consecutiveFullClearsAfterUnlock = 0;
}

export function onRoadMobKilled(
  state: BossGateProgressionState,
  aliveRoadMobs: number,
): MobKilledProgressionResult {
  const alive = sanitizeAlive(aliveRoadMobs);
  if (!state.bossGateUnlocked) {
    return {
      justUnlockedFirstClear: alive === 0,
      showSkipMobsHint: false,
    };
  }

  if (alive === 0) {
    state.consecutiveFullClearsAfterUnlock += 1;
    if (state.consecutiveFullClearsAfterUnlock >= 2) {
      state.consecutiveFullClearsAfterUnlock = 0;
      return {
        justUnlockedFirstClear: false,
        showSkipMobsHint: true,
      };
    }
  }

  return {
    justUnlockedFirstClear: false,
    showSkipMobsHint: false,
  };
}

/**
 * Record a death to road mobs. After the boss gate has already been unlocked
 * once, every 2 consecutive deaths to road mobs queue the skip-mobs hint
 * to display right after the player respawns at the bonfire.
 */
export function onPlayerDiedToMob(state: BossGateProgressionState): void {
  if (!state.bossGateUnlocked) return;
  state.consecutiveFullClearsAfterUnlock = 0;
  state.consecutiveMobDeathsAfterUnlock += 1;
  if (state.consecutiveMobDeathsAfterUnlock >= 2) {
    state.pendingSkipHintOnRespawn = true;
  }
}

/** Dying to the boss breaks the consecutive road-mob death streak. */
export function onPlayerDiedToBoss(state: BossGateProgressionState): void {
  if (!state.bossGateUnlocked) return;
  state.consecutiveMobDeathsAfterUnlock = 0;
}

export function consumeRespawnSkipHint(state: BossGateProgressionState): boolean {
  if (state.pendingSkipHintOnRespawn) {
    state.pendingSkipHintOnRespawn = false;
    state.consecutiveMobDeathsAfterUnlock = 0;
    return true;
  }
  return false;
}
