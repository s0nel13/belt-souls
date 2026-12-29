import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { LEVEL_CONSTANTS } from '../src/core/constants';
import type { DamagePayload, Vec2, Vec3 } from '../src/core/types';
import { EventBus } from '../src/core/events';
import type { MaterialLibrary } from '../src/graphics/materials';
import {
  LocalAttackQueue,
  resolveShieldHit,
  type AttackQueueCandidate,
} from '../src/combat/attackQueue';
import { Enemy } from '../src/entities/enemy';

function candidate(id: string, x: number, z: number, isAlive = true): AttackQueueCandidate {
  return { id, position: { x, z }, isAlive };
}

function createMaterialStub(): MaterialLibrary {
  const make = (): THREE.MeshStandardMaterial =>
    new THREE.MeshStandardMaterial({ color: 0x444444, metalness: 0.5, roughness: 0.5 });
  return {
    wornSteel: make(),
    darkSteel: make(),
    ancientStone: make(),
    stoneTrim: make(),
    cloakBurgundy: make(),
    cloakCharcoal: make(),
    agedLeather: make(),
    woodProp: make(),
    emberGlow: make(),
    eyeGlow: make(),
    buckleGlow: make(),
  } as unknown as MaterialLibrary;
}

function makePayload(overrides: Partial<DamagePayload> = {}): DamagePayload {
  return {
    amount: 14,
    poiseDamage: 12,
    guardBreaksShield: false,
    knockback: 4,
    hitstopMs: 45,
    sourcePos: { x: 0, y: 0, z: 2 },
    targetPos: { x: 0, y: 0, z: 0 },
    weaponId: 'sword',
    isHeavy: false,
    ...overrides,
  };
}

describe('LocalAttackQueue', () => {
  it('defaults to 2 tokens and 10 m local radius', () => {
    const queue = new LocalAttackQueue();
    expect(queue.getMaxTokens()).toBe(LEVEL_CONSTANTS.ATTACK_QUEUE_MAX_TOKENS);
    expect(queue.getLocalRadius()).toBe(LEVEL_CONSTANTS.ATTACK_QUEUE_RADIUS);
  });

  it('enforces maxTokens = 2 within 10 m', () => {
    const queue = new LocalAttackQueue();
    const player: Vec2 = { x: 0, z: 0 };

    expect(queue.requestToken('e1', { x: 1, z: 0 }, player)).toBe(true);
    expect(queue.requestToken('e2', { x: 2, z: 0 }, player)).toBe(true);
    expect(queue.getActiveCount()).toBe(2);
    expect(queue.requestToken('e3', { x: 3, z: 0 }, player)).toBe(false);
    expect(queue.getActiveCount()).toBe(2);

    // Re-requesting an existing holder is idempotent.
    expect(queue.requestToken('e1', { x: 1, z: 0 }, player)).toBe(true);
    expect(queue.getActiveCount()).toBe(2);

    queue.releaseToken('e1');
    expect(queue.hasToken('e1')).toBe(false);
    expect(queue.getActiveCount()).toBe(1);
    expect(queue.requestToken('e3', { x: 3, z: 0 }, player)).toBe(true);
    expect(queue.hasToken('e3')).toBe(true);
  });

  it('supports a configurable maxTokens = 1', () => {
    const queue = new LocalAttackQueue(1);
    const player: Vec2 = { x: 0, z: 0 };

    expect(queue.requestToken('a', { x: 2, z: 0 }, player)).toBe(true);
    expect(queue.requestToken('b', { x: 2, z: 2 }, player)).toBe(false);
    expect(queue.getActiveCount()).toBe(1);

    queue.releaseToken('a');
    expect(queue.requestToken('b', { x: 2, z: 2 }, player)).toBe(true);
  });

  it('strictly rejects requests beyond 10 m and never lets distant enemies block local ones', () => {
    const queue = new LocalAttackQueue();
    const player: Vec2 = { x: 0, z: 0 };

    expect(queue.requestToken('far-a', { x: 10.01, z: 0 }, player)).toBe(false);
    expect(queue.requestToken('far-b', { x: 0, z: -30 }, player)).toBe(false);
    expect(queue.getActiveCount()).toBe(0);

    // Boundary at exactly 10 m is still local and allowed.
    expect(queue.requestToken('edge', { x: 10, z: 0 }, player)).toBe(true);
    expect(queue.requestToken('local-2', { x: 5, z: 3 }, player)).toBe(true);
    expect(queue.getActiveCount()).toBe(2);

    // Another distant enemy cannot steal/block, and a third local enemy is blocked.
    expect(queue.requestToken('far-c', { x: 40, z: 0 }, player)).toBe(false);
    expect(queue.requestToken('local-3', { x: 1, z: 1 }, player)).toBe(false);
    expect(queue.getActiveCount()).toBe(2);
  });

  it('pruneOutOfRange frees tokens for dead, missing, and out-of-range holders', () => {
    const queue = new LocalAttackQueue();
    const player: Vec2 = { x: 0, z: 0 };

    expect(queue.requestToken('alive', { x: 1, z: 0 }, player)).toBe(true);
    expect(queue.requestToken('dead', { x: 2, z: 0 }, player)).toBe(true);
    queue.pruneOutOfRange(player, [
      candidate('alive', 1, 0, true),
      candidate('dead', 2, 0, false),
    ]);
    expect(queue.hasToken('alive')).toBe(true);
    expect(queue.hasToken('dead')).toBe(false);
    expect(queue.getActiveCount()).toBe(1);

    // Missing candidate is revoked even if its previous position was nearby.
    expect(queue.requestToken('ghost', { x: 3, z: 0 }, player)).toBe(true);
    expect(queue.getActiveCount()).toBe(2);
    queue.pruneOutOfRange(player, [candidate('alive', 1, 0, true)]);
    expect(queue.hasToken('ghost')).toBe(false);
    expect(queue.getActiveCount()).toBe(1);

    // Out-of-range live enemy loses its token immediately.
    expect(queue.requestToken('runner', { x: 4, z: 0 }, player)).toBe(true);
    expect(queue.getActiveCount()).toBe(2);
    queue.pruneOutOfRange(player, [
      candidate('alive', 1, 0, true),
      candidate('runner', 12, 0, true),
    ]);
    expect(queue.hasToken('runner')).toBe(false);
    expect(queue.getActiveCount()).toBe(1);

    // A stale held token is also rejected/revoked on re-request from > 10 m.
    expect(queue.requestToken('runner', { x: 11, z: 0 }, player)).toBe(false);
    expect(queue.getActiveCount()).toBe(1);

    queue.clear();
    expect(queue.getActiveCount()).toBe(0);
  });
});

describe('resolveShieldHit', () => {
  const defender: Vec2 = { x: 0, z: 0 };

  it('blocks frontal light hits inside the 130-degree cone', () => {
    expect(resolveShieldHit(true, true, { x: 0, z: 2 }, defender, 0, false)).toBe('BLOCKED');
    // 60 degrees off centre is inside the +/- 65 degree cone.
    const inner = { x: Math.sin(Math.PI / 3) * 2, z: Math.cos(Math.PI / 3) * 2 };
    expect(resolveShieldHit(true, true, inner, defender, 0, false)).toBe('BLOCKED');
  });

  it('guard-breaks frontal heavy hits', () => {
    expect(resolveShieldHit(true, true, { x: 0, z: 2 }, defender, 0, true)).toBe(
      'GUARD_BROKEN',
    );
  });

  it('lets attacks from behind or outside the cone bypass the shield', () => {
    expect(resolveShieldHit(true, true, { x: 0, z: -2 }, defender, 0, false)).toBe('HIT');
    expect(resolveShieldHit(true, true, { x: 0, z: -2 }, defender, 0, true)).toBe('HIT');
    // 70 degrees off centre is outside the cone.
    const outer = { x: Math.sin((70 * Math.PI) / 180) * 2, z: Math.cos((70 * Math.PI) / 180) * 2 };
    expect(resolveShieldHit(true, true, outer, defender, 0, false)).toBe('HIT');

    // Rotated defender (yaw = PI/2 faces +X): front is +X, side (+Z) bypasses.
    expect(resolveShieldHit(true, true, { x: 2, z: 0 }, defender, Math.PI / 2, false)).toBe(
      'BLOCKED',
    );
    expect(resolveShieldHit(true, true, { x: 0, z: 2 }, defender, Math.PI / 2, false)).toBe('HIT');
  });

  it('returns HIT when the shield is lowered or the defender has no shield', () => {
    expect(resolveShieldHit(true, false, { x: 0, z: 2 }, defender, 0, false)).toBe('HIT');
    expect(resolveShieldHit(true, false, { x: 0, z: 2 }, defender, 0, true)).toBe('HIT');
    expect(resolveShieldHit(false, true, { x: 0, z: 2 }, defender, 0, false)).toBe('HIT');
  });
});

describe('Enemy shield and token integration', () => {
  it('blocks light attacks with SHIELD_BLOCKED and guard-breaks on heavy attacks', () => {
    const materials = createMaterialStub();
    const events = new EventBus();
    const enemy = new Enemy(
      'shield-test',
      'shield',
      { x: 0, y: 0, z: 0 },
      0,
      materials,
      events,
    );

    let blocked = 0;
    let broken = 0;
    events.on('SHIELD_BLOCKED', () => {
      blocked += 1;
    });
    events.on('SHIELD_BROKEN', () => {
      broken += 1;
    });

    const frontSource: Vec3 = { x: 0, y: 0, z: 2 };
    const light = makePayload({ sourcePos: frontSource });
    expect(enemy.receivePlayerAttack(10, light)).toBe('BLOCKED');
    expect(enemy.hp).toBe(95);
    expect(blocked).toBe(1);
    expect(broken).toBe(0);

    // Duplicate attack id is ignored (no extra event or damage).
    expect(enemy.receivePlayerAttack(10, light)).toBe('BLOCKED');
    expect(blocked).toBe(1);

    const heavy = makePayload({
      amount: 46,
      poiseDamage: 48,
      guardBreaksShield: true,
      isHeavy: true,
      weaponId: 'hammer',
      sourcePos: frontSource,
    });
    expect(enemy.receivePlayerAttack(11, heavy)).toBe('GUARD_BROKEN');
    expect(enemy.hp).toBe(49);
    expect(broken).toBe(1);
    expect(enemy.state).toBe('STAGGERED');

    // Attack from behind bypasses the raised shield after stagger ends.
    enemy.resetToSpawn();
    const rear = makePayload({ amount: 20, sourcePos: { x: 0, y: 0, z: -2 } });
    expect(enemy.receivePlayerAttack(12, rear)).toBe('HIT');
    expect(enemy.hp).toBe(75);

    enemy.dispose();
  });

  it('only holds an attack token through WINDUP and ACTIVE, releasing on RECOVERY', () => {
    const materials = createMaterialStub();
    const events = new EventBus();
    const queue = new LocalAttackQueue();
    const enemy = new Enemy('guard-fsm', 'guard', { x: 0, y: 0, z: 0 }, 0, materials, events);
    const playerPos: Vec3 = { x: 0, y: 0, z: 1.5 };

    let sawWindupWithToken = false;
    let sawActiveAttack = false;
    let sawRecoveryWithoutToken = false;

    for (let i = 0; i < 200; i++) {
      enemy.update(0.05, playerPos, true, queue);
      if (enemy.state === 'WINDUP' && queue.hasToken('guard-fsm')) {
        sawWindupWithToken = true;
      }
      if (enemy.state === 'ACTIVE') {
        const attack = enemy.getActiveAttack();
        if (attack && attack.enemyId === 'guard-fsm' && attack.damage === 16) {
          sawActiveAttack = true;
          expect(queue.hasToken('guard-fsm')).toBe(true);
        }
      }
      if (enemy.state === 'RECOVERY') {
        if (!queue.hasToken('guard-fsm') && enemy.getActiveAttack() === null) {
          sawRecoveryWithoutToken = true;
          break;
        }
      }
    }

    expect(sawWindupWithToken).toBe(true);
    expect(sawActiveAttack).toBe(true);
    expect(sawRecoveryWithoutToken).toBe(true);

    enemy.dispose();
  });

  it('gives the elite a delayed heavy windup before exposing the active attack', () => {
    const materials = createMaterialStub();
    const events = new EventBus();
    const queue = new LocalAttackQueue();
    const enemy = new Enemy('elite-fsm', 'elite', { x: 0, y: 0, z: 0 }, 0, materials, events);
    const playerPos: Vec3 = { x: 0, y: 0, z: 2.0 };

    let enteredWindup = false;
    let windupSteps = 0;
    let activeAttack: ReturnType<Enemy['getActiveAttack']> = null;

    for (let i = 0; i < 120; i++) {
      enemy.update(0.05, playerPos, true, queue);
      if (enemy.state === 'WINDUP') {
        enteredWindup = true;
        windupSteps += 1;
      } else if (enteredWindup && enemy.state === 'ACTIVE') {
        activeAttack = enemy.getActiveAttack();
        break;
      }
    }

    expect(enteredWindup).toBe(true);
    expect(windupSteps).toBeGreaterThanOrEqual(23); // 1.15s windup at 0.05s steps
    expect(activeAttack).not.toBeNull();
    expect(activeAttack?.isHeavy).toBe(true);
    expect(activeAttack?.damage).toBe(34);

    enemy.dispose();
  });
});
