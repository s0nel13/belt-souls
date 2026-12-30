/**
 * Session-scoped boss fog-gate / mob-clear progression.
 *
 * Pure TypeScript (no Three.js / DOM / storage) so it runs in Node Vitest.
 * All state lives strictly in memory: a page reload starts locked again.
 */

export interface BossGateProgressionState {
  bossGateUnlocked: boolean;
  consecutiveMobDeathsAfterUnlock: number;
  skipMobsHintShown: boolean;
  pendingSkipHintOnRespawn: boolean;
}

export interface MobKilledProgressionResult {
  readonly justUnlockedFirstClear: boolean;
}

function sanitizeAlive(aliveRoadMobs: number): number {
  return Number.isFinite(aliveRoadMobs) ? Math.max(0, Math.round(aliveRoadMobs)) : 0;
}

export function createBossGateProgression(): BossGateProgressionState {
  return {
    bossGateUnlocked: false,
    consecutiveMobDeathsAfterUnlock: 0,
    skipMobsHintShown: false,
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
    state.bossGateUnlocked = true;
  }
}

export function onRoadMobKilled(
  state: BossGateProgressionState,
  aliveRoadMobs: number,
): MobKilledProgressionResult {
  const alive = sanitizeAlive(aliveRoadMobs);
  if (!state.bossGateUnlocked) {
    return { justUnlockedFirstClear: alive === 0 };
  }
  return { justUnlockedFirstClear: false };
}

/**
 * Record a death to road mobs. After the boss gate has already been unlocked
 * once, 2 consecutive deaths to road mobs queue the one-time skip-mobs hint
 * to display right after the player respawns at the bonfire.
 */
export function onPlayerDiedToMob(state: BossGateProgressionState): void {
  if (!state.bossGateUnlocked) return;
  state.consecutiveMobDeathsAfterUnlock += 1;
  if (state.consecutiveMobDeathsAfterUnlock >= 2 && !state.skipMobsHintShown) {
    state.pendingSkipHintOnRespawn = true;
  }
}

/** Dying to the boss breaks the consecutive road-mob death streak. */
export function onPlayerDiedToBoss(state: BossGateProgressionState): void {
  if (!state.bossGateUnlocked) return;
  state.consecutiveMobDeathsAfterUnlock = 0;
}

export function consumeRespawnSkipHint(state: BossGateProgressionState): boolean {
  if (state.pendingSkipHintOnRespawn && !state.skipMobsHintShown) {
    state.pendingSkipHintOnRespawn = false;
    state.skipMobsHintShown = true;
    return true;
  }
  return false;
}
