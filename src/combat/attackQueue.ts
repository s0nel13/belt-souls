import { LEVEL_CONSTANTS, angleDiff, distXZ } from '../core/constants';
import type { Vec2 } from '../core/types';

/**
 * Pure-TypeScript local attack token queue and shield hit resolution.
 * Zero Three.js / DOM imports so Vitest runs in Node.
 */

export interface AttackQueueCandidate {
  readonly id: string;
  readonly position: Vec2;
  readonly isAlive: boolean;
}

export type ShieldHitOutcome = 'BLOCKED' | 'GUARD_BROKEN' | 'HIT';

const DEG_PER_RAD = 180 / Math.PI;
const SHIELD_CONE_DEG = 130;
const RANGE_EPSILON = 1e-6;

function hasFiniteXZ(point: Vec2 | null | undefined): point is Vec2 {
  return (
    point !== null &&
    point !== undefined &&
    Number.isFinite(point.x) &&
    Number.isFinite(point.z)
  );
}

/**
 * Limits simultaneous melee attackers to `maxTokens` (default 2) and strictly
 * only for enemies within `localRadius` (default 10 m) of the player.
 */
export class LocalAttackQueue {
  private readonly maxTokens: number;
  private readonly localRadius: number;
  private readonly holders = new Set<string>();

  constructor(
    maxTokens: number = LEVEL_CONSTANTS.ATTACK_QUEUE_MAX_TOKENS,
    localRadius: number = LEVEL_CONSTANTS.ATTACK_QUEUE_RADIUS,
  ) {
    this.maxTokens = Number.isFinite(maxTokens)
      ? Math.max(0, Math.floor(maxTokens))
      : LEVEL_CONSTANTS.ATTACK_QUEUE_MAX_TOKENS;
    this.localRadius = Number.isFinite(localRadius)
      ? Math.max(0, localRadius)
      : LEVEL_CONSTANTS.ATTACK_QUEUE_RADIUS;
  }

  getMaxTokens(): number {
    return this.maxTokens;
  }

  getLocalRadius(): number {
    return this.localRadius;
  }

  private isWithinRange(a: Vec2, b: Vec2): boolean {
    if (!hasFiniteXZ(a) || !hasFiniteXZ(b)) return false;
    return this.localRadius <= 0
      ? distXZ(a, b) <= RANGE_EPSILON
      : distXZ(a, b) <= this.localRadius + RANGE_EPSILON;
  }

  /**
   * Revoke tokens for any holder that is dead, missing from `candidates`, or
   * farther than `localRadius` from the player.
   */
  pruneOutOfRange(playerPos: Vec2, candidates: readonly AttackQueueCandidate[]): void {
    if (this.holders.size === 0) return;
    if (!hasFiniteXZ(playerPos)) {
      this.holders.clear();
      return;
    }

    for (const holderId of Array.from(this.holders)) {
      let candidate: AttackQueueCandidate | undefined;
      for (let i = 0; i < candidates.length; i++) {
        const entry = candidates[i];
        if (entry && entry.id === holderId) {
          candidate = entry;
          break;
        }
      }
      if (
        !candidate ||
        !candidate.isAlive ||
        !this.isWithinRange(candidate.position, playerPos)
      ) {
        this.holders.delete(holderId);
      }
    }
  }

  /**
   * Strictly rejects enemies beyond `localRadius`; grants if already held or
   * when a token is free.
   */
  requestToken(enemyId: string, enemyPos: Vec2, playerPos: Vec2): boolean {
    if (!enemyId) return false;
    if (!this.isWithinRange(enemyPos, playerPos)) {
      this.holders.delete(enemyId);
      return false;
    }
    if (this.holders.has(enemyId)) return true;
    if (this.maxTokens <= 0 || this.holders.size >= this.maxTokens) return false;
    this.holders.add(enemyId);
    return true;
  }

  releaseToken(enemyId: string): void {
    this.holders.delete(enemyId);
  }

  hasToken(enemyId: string): boolean {
    return this.holders.has(enemyId);
  }

  getActiveCount(): number {
    return this.holders.size;
  }

  clear(): void {
    this.holders.clear();
  }
}

/**
 * Resolve a player melee strike against a defending shield bearer.
 * Uses Three.js `rotation.y` facing: forward = `(+sin(yaw), +cos(yaw))`.
 * A raised shield covers a 130-degree frontal cone (+/- 65 degrees); attacks
 * from outside that cone bypass the shield entirely.
 */
export function resolveShieldHit(
  hasShield: boolean,
  shieldRaised: boolean,
  attackerPos: Vec2,
  defenderPos: Vec2,
  defenderYaw: number,
  guardBreaksShield: boolean,
): ShieldHitOutcome {
  if (!hasShield || !shieldRaised) return 'HIT';
  if (!hasFiniteXZ(attackerPos) || !hasFiniteXZ(defenderPos) || !Number.isFinite(defenderYaw)) {
    return 'HIT';
  }

  const dx = attackerPos.x - defenderPos.x;
  const dz = attackerPos.z - defenderPos.z;
  if (Math.hypot(dx, dz) < 1e-6) {
    return guardBreaksShield ? 'GUARD_BROKEN' : 'BLOCKED';
  }

  const angleToAttacker = Math.atan2(dx, dz);
  const angularDiff = Math.abs(angleDiff(defenderYaw, angleToAttacker));
  const halfConeRad = (SHIELD_CONE_DEG * 0.5) / DEG_PER_RAD;
  if (angularDiff <= halfConeRad + 1e-6) {
    return guardBreaksShield ? 'GUARD_BROKEN' : 'BLOCKED';
  }
  return 'HIT';
}
