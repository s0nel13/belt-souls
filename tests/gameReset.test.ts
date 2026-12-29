import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { BOSS_CONSTANTS, LEVEL_CONSTANTS, PLAYER_CONSTANTS } from '../src/core/constants';
import type { DamagePayload, Vec3 } from '../src/core/types';
import { EventBus } from '../src/core/events';
import type { MaterialLibrary } from '../src/graphics/materials';
import {
  enterFogGate,
  handleBossDefeated,
  performWorldReset,
  type FogGateTransitionTarget,
  type WorldResetReason,
  type WorldResetTarget,
} from '../src/core/game';
import { isInsideBossArena } from '../src/level/colliders';
import { RoadToBossLevel } from '../src/level/roadToBoss';
import { BossAI } from '../src/entities/bossAI';
import { LocalAttackQueue } from '../src/combat/attackQueue';
import { Player } from '../src/entities/player';
import { Enemy } from '../src/entities/enemy';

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

function createResetSpyTarget(): {
  events: EventBus;
  calls: {
    playerResetPositions: Vec3[];
    cameraResets: Array<{ pos: Vec3; yaw: number }>;
    cameraClears: number;
    enemyResets: number[];
    bossResets: number;
    queueClears: number;
    fogSealStates: boolean[];
    propsResets: number;
    decalClears: number;
    phase2Factors: number[];
    combatTrackingClears: number;
  };
  target: WorldResetTarget;
} {
  const events = new EventBus();
  const calls = {
    playerResetPositions: [] as Vec3[],
    cameraResets: [] as Array<{ pos: Vec3; yaw: number }>,
    cameraClears: 0,
    enemyResets: [0, 0, 0, 0],
    bossResets: 0,
    queueClears: 0,
    fogSealStates: [] as boolean[],
    propsResets: 0,
    decalClears: 0,
    phase2Factors: [] as number[],
    combatTrackingClears: 0,
  };
  const enemyResetters = [0, 1, 2, 3].map((index) => ({
    resetToSpawn(): void {
      calls.enemyResets[index] = (calls.enemyResets[index] ?? 0) + 1;
    },
  }));
  const target: WorldResetTarget = {
    events,
    player: {
      resetAtBonfire(pos: Vec3): void {
        calls.playerResetPositions.push({ x: pos.x, y: pos.y, z: pos.z });
      },
    },
    camera: {
      resetBehind(pos: Vec3, yaw: number): void {
        calls.cameraResets.push({ pos: { x: pos.x, y: pos.y, z: pos.z }, yaw });
      },
      clearLockOn(): void {
        calls.cameraClears += 1;
      },
    },
    enemies: enemyResetters,
    boss: {
      reset(): void {
        calls.bossResets += 1;
      },
    },
    attackQueue: {
      clear(): void {
        calls.queueClears += 1;
      },
    },
    level: {
      setFogGateSealed(sealed: boolean): void {
        calls.fogSealStates.push(sealed);
      },
      resetProps(): void {
        calls.propsResets += 1;
      },
    },
    pools: {
      clearDecals(): void {
        calls.decalClears += 1;
      },
    },
    renderer: {
      setPhase2Factor(factor: number): void {
        calls.phase2Factors.push(factor);
      },
    },
    clearCombatTracking(): void {
      calls.combatTrackingClears += 1;
    },
  };
  return { events, calls, target };
}

describe('performWorldReset', () => {
  it.each<WorldResetReason>(['bonfire', 'death', 'restart'])(
    'resets player, 4 mobs, boss, fog gate, props, decals and Phase 2 atmosphere for %s',
    (reason) => {
      const { events, calls, target } = createResetSpyTarget();
      const emittedReasons: WorldResetReason[] = [];
      events.on('WORLD_RESET', (payload) => {
        emittedReasons.push(payload.reason);
      });

      performWorldReset(target, reason);

      expect(calls.playerResetPositions).toHaveLength(1);
      expect(calls.playerResetPositions[0]).toEqual({
        x: LEVEL_CONSTANTS.PLAYER_SPAWN_POS.x,
        y: LEVEL_CONSTANTS.PLAYER_SPAWN_POS.y,
        z: LEVEL_CONSTANTS.PLAYER_SPAWN_POS.z,
      });

      expect(calls.cameraClears).toBe(1);
      expect(calls.cameraResets).toHaveLength(1);
      expect(calls.cameraResets[0]?.yaw).toBe(Math.PI);
      expect(calls.cameraResets[0]?.pos).toEqual({
        x: LEVEL_CONSTANTS.PLAYER_SPAWN_POS.x,
        y: LEVEL_CONSTANTS.PLAYER_SPAWN_POS.y,
        z: LEVEL_CONSTANTS.PLAYER_SPAWN_POS.z,
      });

      expect(calls.enemyResets).toEqual([1, 1, 1, 1]);
      expect(calls.bossResets).toBe(1);
      expect(calls.queueClears).toBe(1);
      expect(calls.fogSealStates).toEqual([false]);
      expect(calls.propsResets).toBe(1);
      expect(calls.decalClears).toBe(1);
      expect(calls.phase2Factors).toEqual([0]);
      expect(calls.combatTrackingClears).toBe(1);
      expect(emittedReasons).toEqual([reason]);
    },
  );

  it('restores a real Player to full HP, stamina, Estus and spawn transform', () => {
    const materials = createMaterialStub();
    const events = new EventBus();
    const player = new Player(
      materials,
      events,
      'sword',
      LEVEL_CONSTANTS.PLAYER_SPAWN_POS,
    );

    player.hp = 17;
    player.stamina.current = 4;
    player.estus.charges = 0;
    player.position.x = 8;
    player.position.z = -35;
    player.yaw = 0.4;
    player.group.position.set(8, 0, -35);
    player.group.rotation.y = 0.4;

    const { target, calls } = createResetSpyTarget();
    const realPlayerTarget: WorldResetTarget = { ...target, player };

    performWorldReset(realPlayerTarget, 'death');

    expect(player.hp).toBe(PLAYER_CONSTANTS.MAX_HP);
    expect(player.maxHp).toBe(PLAYER_CONSTANTS.MAX_HP);
    expect(player.stamina.current).toBe(PLAYER_CONSTANTS.MAX_STAMINA);
    expect(player.stamina.max).toBe(PLAYER_CONSTANTS.MAX_STAMINA);
    expect(player.estus.charges).toBe(3);
    expect(player.estus.maxCharges).toBe(3);
    expect(player.position).toEqual({
      x: LEVEL_CONSTANTS.PLAYER_SPAWN_POS.x,
      y: LEVEL_CONSTANTS.PLAYER_SPAWN_POS.y,
      z: LEVEL_CONSTANTS.PLAYER_SPAWN_POS.z,
    });
    expect(player.group.position.x).toBe(LEVEL_CONSTANTS.PLAYER_SPAWN_POS.x);
    expect(player.group.position.z).toBe(LEVEL_CONSTANTS.PLAYER_SPAWN_POS.z);
    expect(player.yaw).toBe(Math.PI);
    expect(player.group.rotation.y).toBe(Math.PI);
    expect(calls.enemyResets).toEqual([1, 1, 1, 1]);
  });
});

describe('fog gate transitions', () => {
  it('seals the gate, moves the player into the vestibule, activates the boss and emits FOG_ENTERED', () => {
    const materials = createMaterialStub();
    const events = new EventBus();
    const level = new RoadToBossLevel(materials);
    const player = new Player(materials, events, 'sword', LEVEL_CONSTANTS.PLAYER_SPAWN_POS);
    const state = { bossActivations: 0, cameraClears: 0 };
    const target: FogGateTransitionTarget = {
      events,
      player,
      level,
      boss: {
        activate(): void {
          state.bossActivations += 1;
        },
      },
      camera: {
        clearLockOn(): void {
          state.cameraClears += 1;
        },
      },
    };
    const fogEvents: boolean[] = [];
    events.on('FOG_ENTERED', (payload) => {
      fogEvents.push(payload.sealed);
    });

    expect(enterFogGate(target)).toBe(true);

    expect(level.colliders.fogGateClosed).toBe(true);
    expect(level.isFogGateSealed()).toBe(true);
    expect(player.position).toEqual({
      x: level.fogEntryDestination.x,
      y: level.fogEntryDestination.y,
      z: level.fogEntryDestination.z,
    });
    expect(player.position.z).toBeLessThan(LEVEL_CONSTANTS.FOG_GATE_Z);
    expect(isInsideBossArena(player.position, level.colliders.arena)).toBe(true);
    expect(player.yaw).toBe(Math.PI);
    expect(state.bossActivations).toBe(1);
    expect(state.cameraClears).toBeGreaterThanOrEqual(1);
    expect(fogEvents).toEqual([true]);

    // Already sealed: a second attempt is rejected and does not double-emit.
    expect(enterFogGate(target)).toBe(false);
    expect(fogEvents).toEqual([true]);

    handleBossDefeated(target);
    expect(level.colliders.fogGateClosed).toBe(false);
    expect(level.isFogGateSealed()).toBe(false);
  });
});

describe('reset cycle integration (RoadToBossLevel + BossAI + LocalAttackQueue)', () => {
  it('restores boss to 650 HP / Phase 1 / DORMANT, opens fog gate and clears queue after death reset', () => {
    const materials = createMaterialStub();
    const events = new EventBus();
    const level = new RoadToBossLevel(materials);
    const player = new Player(materials, events, 'sword', LEVEL_CONSTANTS.PLAYER_SPAWN_POS);
    const enemies = level.mobSpawns.map(
      (spawn) =>
        new Enemy(
          spawn.id,
          spawn.archetype,
          spawn.position,
          spawn.yaw,
          materials,
          events,
        ),
    );
    const attackQueue = new LocalAttackQueue();
    const bossAI = new BossAI(level.bossSpawn, () => 0.99);

    // Dirty the world: kill a mob, hurt another, damage boss into Phase 2,
    // seal fog gate, hold a queue token, break a prop and move/damage player.
    const firstEnemy = enemies[0];
    expect(firstEnemy).toBeDefined();
    const killPayload: DamagePayload = {
      amount: 999,
      poiseDamage: 50,
      guardBreaksShield: true,
      knockback: 2,
      hitstopMs: 45,
      sourcePos: {
        x: firstEnemy!.position.x,
        y: 0,
        z: firstEnemy!.position.z + 2,
      },
      targetPos: firstEnemy!.position,
      weaponId: 'sword',
      isHeavy: true,
    };
    firstEnemy!.receivePlayerAttack(901, killPayload);
    expect(firstEnemy!.isAlive()).toBe(false);

    const secondEnemy = enemies[1]!;
    secondEnemy.hp = 5;
    secondEnemy.position.x = 4;
    secondEnemy.position.z = -40;
    secondEnemy.yaw = 0.8;
    secondEnemy.state = 'CHASE';

    bossAI.activate();
    const bossDamage = bossAI.applyDamage(330, 0);
    expect(bossDamage.enteredPhase2).toBe(true);
    expect(bossAI.phase).toBe(2);
    expect(bossAI.hp).toBe(320);

    level.setFogGateSealed(true);
    expect(level.colliders.fogGateClosed).toBe(true);

    const tokenPlayerPos = { x: secondEnemy.position.x, z: secondEnemy.position.z + 1 };
    expect(
      attackQueue.requestToken(secondEnemy.id, secondEnemy.position, tokenPlayerPos),
    ).toBe(true);
    expect(attackQueue.getActiveCount()).toBe(1);

    const brokenBeforeReset = level.tryBreakProps({ x: -5.8, y: 0, z: -3.2 }, 1.5);
    expect(brokenBeforeReset.length).toBeGreaterThan(0);

    player.hp = 22;
    player.estus.charges = 1;
    player.position.x = -12;
    player.position.z = -50;
    player.yaw = 0.9;

    const spy = {
      cameraResets: 0,
      cameraClears: 0,
      decalClears: 0,
      phase2Factors: [] as number[],
      combatTrackingClears: 0,
      resetReasons: [] as WorldResetReason[],
    };
    events.on('WORLD_RESET', (payload) => {
      spy.resetReasons.push(payload.reason);
    });

    const target: WorldResetTarget = {
      events,
      player,
      camera: {
        resetBehind(): void {
          spy.cameraResets += 1;
        },
        clearLockOn(): void {
          spy.cameraClears += 1;
        },
      },
      enemies,
      boss: {
        reset(): void {
          bossAI.reset(level.bossSpawn);
        },
      },
      attackQueue,
      level,
      pools: {
        clearDecals(): void {
          spy.decalClears += 1;
        },
      },
      renderer: {
        setPhase2Factor(factor: number): void {
          spy.phase2Factors.push(factor);
        },
      },
      clearCombatTracking(): void {
        spy.combatTrackingClears += 1;
      },
    };

    performWorldReset(target, 'death');

    // Boss fully restored.
    expect(bossAI.hp).toBe(BOSS_CONSTANTS.MAX_HP);
    expect(bossAI.maxHp).toBe(650);
    expect(bossAI.phase).toBe(1);
    expect(bossAI.state).toBe('DORMANT');
    expect(bossAI.activeAttack).toBeNull();
    expect(bossAI.beltPhase).toBe('NONE');
    expect(bossAI.position).toEqual({
      x: level.bossSpawn.x,
      y: level.bossSpawn.y,
      z: level.bossSpawn.z,
    });

    // Fog gate open, queue clear, props/decals/atmosphere restored.
    expect(level.colliders.fogGateClosed).toBe(false);
    expect(level.isFogGateSealed()).toBe(false);
    expect(attackQueue.getActiveCount()).toBe(0);
    expect(spy.decalClears).toBe(1);
    expect(spy.phase2Factors).toEqual([0]);
    expect(spy.cameraResets).toBe(1);
    expect(spy.cameraClears).toBe(1);
    expect(spy.combatTrackingClears).toBe(1);
    expect(spy.resetReasons).toEqual(['death']);

    const brokenAfterReset = level.tryBreakProps({ x: -5.8, y: 0, z: -3.2 }, 1.5);
    expect(brokenAfterReset.length).toBeGreaterThan(0);

    // All 4 mobs restored to spawn state.
    for (let i = 0; i < enemies.length; i++) {
      const enemy = enemies[i]!;
      const spawn = level.mobSpawns[i]!;
      expect(enemy.isAlive()).toBe(true);
      expect(enemy.state).toBe('IDLE');
      expect(enemy.hp).toBe(enemy.maxHp);
      expect(enemy.position.x).toBe(spawn.position.x);
      expect(enemy.position.y).toBe(spawn.position.y);
      expect(enemy.position.z).toBe(spawn.position.z);
      expect(enemy.yaw).toBe(spawn.yaw);
    }

    // Player restored at bonfire spawn.
    expect(player.hp).toBe(PLAYER_CONSTANTS.MAX_HP);
    expect(player.stamina.current).toBe(PLAYER_CONSTANTS.MAX_STAMINA);
    expect(player.estus.charges).toBe(3);
    expect(player.position).toEqual({
      x: LEVEL_CONSTANTS.PLAYER_SPAWN_POS.x,
      y: LEVEL_CONSTANTS.PLAYER_SPAWN_POS.y,
      z: LEVEL_CONSTANTS.PLAYER_SPAWN_POS.z,
    });
    expect(player.yaw).toBe(Math.PI);
  });
});
