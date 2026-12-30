import type {
  AttackKind,
  BossAttackId,
  DamagePayload,
  EnemyArchetype,
  HealPunishLogEntry,
  Vec3,
  WeaponId,
} from './types';

/**
 * Strongly-typed game event map covering combat, audio, level, boss, and UI hooks.
 * Payloads are readonly snapshots so subscribers cannot mutate game state.
 */
export interface GameEventMap {
  HEAL_START: { readonly chargesRemaining: number; readonly position: Vec3 };
  HEAL_APPLIED: { readonly amount: number; readonly hpAfter: number };
  PLAYER_SWING: { readonly weaponId: WeaponId; readonly kind: AttackKind; readonly comboIndex: number };
  PLAYER_ROLL: { readonly position: Vec3; readonly direction: Vec3 };
  PLAYER_FOOTSTEP: { readonly position: Vec3; readonly sprinting: boolean };
  HIT_LANDED: { readonly payload: DamagePayload; readonly killed: boolean };
  PLAYER_DAMAGED: DamagePayload;
  SHIELD_BLOCKED: { readonly position: Vec3; readonly blockedDamage: number };
  SHIELD_BROKEN: { readonly position: Vec3 };
  ENEMY_KILLED: {
    readonly archetype: EnemyArchetype;
    readonly position: Vec3;
    readonly soulsAwarded: number;
  };
  BOSS_PHASE_2: { readonly hp: number; readonly maxHp: number };
  BOSS_PHASE_2_BLAST: { readonly position: Vec3; readonly radius: number };
  BOSS_MAGIC_CAST: { readonly kind: 'spears' | 'pillars'; readonly position: Vec3 };
  BOSS_MAGIC_SPEAR_FIRE: { readonly position: Vec3; readonly index: number };
  BOSS_MAGIC_PILLAR_ERUPT: { readonly position: Vec3 };
  BOSS_FIST_SWING: { readonly isHeavy: boolean; readonly position: Vec3 };
  BOSS_CLEAVER_SLAM: { readonly position: Vec3 };
  BOSS_BACKSTEP: { readonly position: Vec3 };
  BOSS_BELT_HOLD_START: { readonly holdSec: number; readonly phase: 1 | 2 };
  BOSS_BELT_SNAP_TELL: { readonly phase: 1 | 2 };
  BOSS_BELT_STRIKE: { readonly phase: 1 | 2; readonly isReverse: boolean };
  BOSS_HEAL_PUNISH_TRIGGERED: {
    readonly attack: BossAttackId;
    readonly log: HealPunishLogEntry;
  };
  BOSS_STAGGERED: { readonly durationSec: number; readonly sourcePos: Vec3 };
  BOSS_DEFEATED: { readonly position: Vec3; readonly soulsAwarded: number };
  PLAYER_DIED: { readonly position: Vec3 };
  BONFIRE_REST: { readonly position: Vec3 };
  FOG_ENTERED: { readonly sealed: boolean };
  WEAPON_SWAPPED: { readonly weaponId: WeaponId };
  WORLD_RESET: { readonly reason: 'bonfire' | 'death' | 'restart' };
  PROP_DESTROYED: { readonly position: Vec3; readonly kind: string };
  SUMMONER_RITUAL: { readonly position: Vec3 };
  PHANTOM_APPEAR: { readonly position: Vec3 };
  EXECUTION_DASH_GRAB: { readonly position: Vec3 };
  EXECUTION_CLEAVE: { readonly position: Vec3 };
}

export type GameEventName = keyof GameEventMap;

type AnyListener = (payload: unknown) => void;

/**
 * Typed pub/sub event bus. `on` returns an unsubscribe function.
 */
export class EventBus {
  private readonly listeners = new Map<GameEventName, Set<AnyListener>>();

  on<K extends GameEventName>(event: K, handler: (payload: GameEventMap[K]) => void): () => void {
    let handlers = this.listeners.get(event);
    if (!handlers) {
      handlers = new Set<AnyListener>();
      this.listeners.set(event, handlers);
    }
    handlers.add(handler as AnyListener);
    return () => {
      this.off(event, handler);
    };
  }

  off<K extends GameEventName>(event: K, handler: (payload: GameEventMap[K]) => void): void {
    const handlers = this.listeners.get(event);
    if (!handlers) return;
    handlers.delete(handler as AnyListener);
    if (handlers.size === 0) {
      this.listeners.delete(event);
    }
  }

  once<K extends GameEventName>(event: K, handler: (payload: GameEventMap[K]) => void): () => void {
    const wrapped = (payload: GameEventMap[K]): void => {
      this.off(event, wrapped);
      handler(payload);
    };
    return this.on(event, wrapped);
  }

  emit<K extends GameEventName>(event: K, payload: GameEventMap[K]): void {
    const handlers = this.listeners.get(event);
    if (!handlers || handlers.size === 0) return;
    // Snapshot so handlers can unsubscribe or subscribe safely during dispatch.
    for (const handler of Array.from(handlers)) {
      (handler as (data: GameEventMap[K]) => void)(payload);
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}
