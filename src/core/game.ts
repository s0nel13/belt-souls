import * as THREE from 'three';
import {
  BOSS_CONSTANTS,
  LEVEL_CONSTANTS,
  PLAYER_CONSTANTS,
  angleDiff,
  clamp,
  clampDelta,
  lerp,
  normalizeAngle,
} from './constants';
import type {
  BossTelemetry,
  GamePhase,
  InteractableKind,
  InteractPrompt,
  LockOnScreen,
  PlayerActionState,
  SettingsState,
  Vec3,
  WeaponId,
} from './types';
import { EventBus } from './events';
import { InputManager } from './input';
import { ThirdPersonCamera } from './camera';
import type { CameraClampFn, LockOnTarget } from './camera';
import { isTargetInAttackArc } from '../combat/weapons';
import {
  canEnterBossFogGate,
  consumeRespawnSkipHint,
  createBossGateProgression,
  getFogGatePromptLabel,
  onBossFogGateEntered,
  onPlayerDiedToBoss,
  onPlayerDiedToMob,
  onRoadMobKilled,
  type BossGateProgressionState,
} from '../combat/progression';
import { LocalAttackQueue } from '../combat/attackQueue';
import type { AttackQueueCandidate } from '../combat/attackQueue';
import { SceneRenderer } from '../graphics/renderer';
import { VfxPools } from '../graphics/pools';
import type { LoadedAssets } from '../graphics/assets';
import {
  clampCameraToWorld,
  isInsideBossArena,
  resolveCircleMovement,
} from '../level/colliders';
import { RoadToBossLevel } from '../level/roadToBoss';
import { Player } from '../entities/player';
import type { MoveResolveFn } from '../entities/player';
import { Enemy } from '../entities/enemy';
import { Boss } from '../entities/boss';
import { SummonerNpc } from '../entities/summonerNpc';
import { PhantomClone } from '../entities/phantomClone';
import {
  EXECUTION_TIMINGS,
  createSummonerTrapState,
  resetSummonerTrap,
  stepExecutionCutscene,
  tickSummonerRitual,
  tryStartExecutionOnArenaEntry,
  trySummonPhantom,
  type SummonerTrapState,
} from '../combat/summoner';
import { SoundEngine } from '../audio/soundEngine';
import { bindAudioHooks } from '../audio/audioHooks';
import { SoulsHud } from '../ui/hud';
import { GameOverlays } from '../ui/overlays';
import { DebugOverlay } from '../ui/debugOverlay';
import type { DebugHitboxDescriptor } from '../ui/debugOverlay';
import {
  DEV_CHEATS_ENABLED,
  createDefaultDevCheatState,
  type DevCheatState,
} from '../ui/devCheats';

// ---------------------------------------------------------------------------
// Pure reset / fog-gate contracts (safe to import in Node Vitest)
// ---------------------------------------------------------------------------

export type WorldResetReason = 'bonfire' | 'death' | 'restart';

export interface WorldResetTarget {
  readonly events: EventBus;
  readonly player: {
    resetAtBonfire(pos: Vec3): void;
  };
  readonly camera: {
    resetBehind(playerPos: Vec3, yaw: number): void;
    clearLockOn(): void;
  };
  readonly enemies: readonly { resetToSpawn(): void }[];
  readonly boss: { reset(): void };
  readonly attackQueue: { clear(): void };
  readonly level: {
    setFogGateSealed(sealed: boolean): void;
    resetProps(): void;
  };
  readonly pools: { clearDecals(): void };
  readonly renderer: { setPhase2Factor(factor: number): void };
  clearCombatTracking(): void;
}

export interface FogGateTransitionTarget {
  readonly events: EventBus;
  readonly player: {
    readonly position: Vec3;
    yaw: number;
    readonly group: {
      readonly position: { set(x: number, y: number, z: number): void };
      readonly rotation: { y: number };
    };
  };
  readonly level: {
    readonly fogEntryDestination: Vec3;
    setFogGateSealed(sealed: boolean): void;
    isFogGateSealed?(): boolean;
  };
  readonly boss: { activate(): void };
  readonly camera: { clearLockOn(): void };
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/**
 * Classic Souls full world reset: respawn the player at the bonfire with full
 * HP/stamina/Estus, restore all road mobs, reset the boss and Phase 2
 * atmosphere, unseal the fog gate, restore props, clear decals/combat tracking
 * and broadcast `WORLD_RESET`.
 */
export function performWorldReset(target: WorldResetTarget, reason: WorldResetReason): void {
  const safeReason: WorldResetReason =
    reason === 'bonfire' || reason === 'death' || reason === 'restart' ? reason : 'restart';

  target.player.resetAtBonfire(LEVEL_CONSTANTS.PLAYER_SPAWN_POS);
  target.camera.clearLockOn();
  target.camera.resetBehind(LEVEL_CONSTANTS.PLAYER_SPAWN_POS, Math.PI);

  for (let i = 0; i < target.enemies.length; i++) {
    target.enemies[i]?.resetToSpawn();
  }

  target.attackQueue.clear();
  target.boss.reset();
  target.renderer.setPhase2Factor(0);
  target.level.setFogGateSealed(false);
  target.level.resetProps();
  target.pools.clearDecals();
  target.clearCombatTracking();

  target.events.emit('WORLD_RESET', { reason: safeReason });
}

/**
 * Enter the boss arena through the fog gate: seal the gate, move the player to
 * the vestibule destination, clear road-mob lock-on, wake the boss and emit
 * `FOG_ENTERED`. Returns false if the gate was already sealed.
 */
export function enterFogGate(target: FogGateTransitionTarget): boolean {
  if (target.level.isFogGateSealed?.() === true) {
    return false;
  }

  const destination = target.level.fogEntryDestination;
  const x = finiteOr(destination.x, 0);
  const y = finiteOr(destination.y, 0);
  const z = finiteOr(destination.z, 0);

  target.level.setFogGateSealed(true);
  target.player.position.x = x;
  target.player.position.y = y;
  target.player.position.z = z;
  target.player.group.position.set(x, y, z);
  target.player.yaw = Math.PI;
  target.player.group.rotation.y = Math.PI;
  target.camera.clearLockOn();
  target.boss.activate();
  target.events.emit('FOG_ENTERED', { sealed: true });
  return true;
}

/** Boss defeated: the sealed fog gate opens again behind the player. */
export function handleBossDefeated(target: FogGateTransitionTarget): void {
  target.level.setFogGateSealed(false);
}

// ---------------------------------------------------------------------------
// Internal scratch / mutable snapshot shapes (no per-frame allocations)
// ---------------------------------------------------------------------------

interface MutableDamagePayload {
  amount: number;
  poiseDamage: number;
  guardBreaksShield: boolean;
  knockback: number;
  hitstopMs: number;
  sourcePos: Vec3;
  targetPos: Vec3;
  weaponId?: WeaponId;
  isHeavy?: boolean;
}

interface MutableHudSnapshot {
  hp: number;
  maxHp: number;
  stamina: number;
  maxStamina: number;
  estusCharges: number;
  maxEstus: number;
  activeWeapon: WeaponId;
  souls: number;
  lockOnScreen: LockOnScreen | null;
  interactPrompt: InteractPrompt | null;
  bossVisible: boolean;
  bossNameRu: string;
  bossHp: number;
  bossMaxHp: number;
  bossPhase: 1 | 2;
  gamePhase: GamePhase;
  hintMessageRu: string | null;
}

interface MutableDebugSnapshot {
  fps: number;
  activeDynamicLights: number;
  bossTelemetry: BossTelemetry;
  playerPos: Vec3;
  playerState: PlayerActionState;
  bloomEnabled: boolean;
  showHitboxes: boolean;
}

interface PendingBanner {
  phase: 'YOU_DIED' | 'VICTORY';
  remainingSec: number;
}

interface FogTransitionState {
  elapsedSec: number;
  durationSec: number;
  fromX: number;
  fromY: number;
  fromZ: number;
  toX: number;
  toY: number;
  toZ: number;
}

// ---------------------------------------------------------------------------
// Game orchestrator
// ---------------------------------------------------------------------------

export class Game implements WorldResetTarget, FogGateTransitionTarget {
  readonly events: EventBus;
  readonly renderer: SceneRenderer;
  readonly pools: VfxPools;
  readonly level: RoadToBossLevel;
  readonly player: Player;
  readonly camera: ThirdPersonCamera;
  readonly enemies: Enemy[];
  readonly boss: Boss;
  readonly attackQueue: LocalAttackQueue;
  private readonly summonerNpc: SummonerNpc;
  private readonly phantomClone: PhantomClone;
  private readonly summonerState: SummonerTrapState = createSummonerTrapState();
  private executionBossStart: Vec3 = { x: 0, y: 0, z: -108 };
  private executionBossEnd: Vec3 = { x: 0, y: 0, z: -96 };
  private executionActive = false;
  private readonly executionCamTarget = new THREE.Vector3();
  private readonly executionLookTarget = new THREE.Vector3();

  private readonly loadedAssets: LoadedAssets | null;
  private readonly input: InputManager;
  private readonly sound: SoundEngine;
  private readonly hud: SoulsHud;
  private readonly overlays: GameOverlays;
  private readonly debugOverlay: DebugOverlay;
  private readonly unbindAudioHooks: () => void;
  private readonly eventUnsubscribers: Array<() => void> = [];

  private readonly settings: SettingsState = {
    bloomEnabled: true,
    muted: false,
    masterVolume: 0.7,
    mouseSensitivity: 1,
  };
  private readonly devCheats: DevCheatState = createDefaultDevCheatState();
  private readonly progression: BossGateProgressionState = createBossGateProgression();
  private devAttackIdSeq = 900_000;

  private hintMessageRu: string | null = null;
  private hintRemainingSec = 0;

  private gamePhase: GamePhase = 'TITLE';
  private souls = 0;
  private elapsedSec = 0;
  private viewportWidth = 1280;
  private viewportHeight = 720;
  private currentFps = 60;
  private fpsAccumSec = 0;
  private fpsAccumFrames = 0;

  private rafId: number | null = null;
  private lastTimestamp = 0;
  private disposed = false;
  private resizeAttached = false;

  private hitstopRemainingSec = 0;
  private pendingBanner: PendingBanner | null = null;
  private fogTransition: FogTransitionState | null = null;

  private readonly hitEnemyAttackIds = new Set<string>();
  private readonly hitBossAttackIds = new Set<number>();

  private readonly lockTargets: LockOnTarget[] = [];
  private readonly queueCandidates: AttackQueueCandidate[];

  private readonly scratchPosA: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchPosB: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchDirA: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchFogPrompt: { kind: InteractableKind; labelRu: string } = {
    kind: 'fog_gate',
    labelRu: '',
  };
  private readonly scratchSummonerPrompt: { kind: InteractableKind; labelRu: string } = {
    kind: 'summoner',
    labelRu: '',
  };

  private readonly scratchDamagePayload: MutableDamagePayload = {
    amount: 0,
    poiseDamage: 0,
    guardBreaksShield: false,
    knockback: 0,
    hitstopMs: 0,
    sourcePos: { x: 0, y: 0, z: 0 },
    targetPos: { x: 0, y: 0, z: 0 },
    weaponId: 'sword',
    isHeavy: false,
  };

  private readonly hudSnapshot: MutableHudSnapshot = {
    hp: PLAYER_CONSTANTS.MAX_HP,
    maxHp: PLAYER_CONSTANTS.MAX_HP,
    stamina: PLAYER_CONSTANTS.MAX_STAMINA,
    maxStamina: PLAYER_CONSTANTS.MAX_STAMINA,
    estusCharges: PLAYER_CONSTANTS.ESTUS_MAX_CHARGES,
    maxEstus: PLAYER_CONSTANTS.ESTUS_MAX_CHARGES,
    activeWeapon: 'sword',
    souls: 0,
    lockOnScreen: null,
    interactPrompt: null,
    bossVisible: false,
    bossNameRu: BOSS_CONSTANTS.NAME_RU,
    bossHp: BOSS_CONSTANTS.MAX_HP,
    bossMaxHp: BOSS_CONSTANTS.MAX_HP,
    bossPhase: 1,
    gamePhase: 'TITLE',
    hintMessageRu: null,
  };

  private readonly debugSnapshot: MutableDebugSnapshot;
  private readonly debugHitboxes: DebugHitboxDescriptor[] = [];

  private readonly resolveMoveFn: MoveResolveFn = (currentPos, desiredPos, radius, out) => {
    const colliders = this.level.colliders;
    const prevClosed = colliders.fogGateClosed;
    // Physically block walking/rolling through the fog wall before pressing [E]
    // (until the boss is defeated); scripted fog traversal interpolates directly.
    if (!prevClosed && this.boss.isAlive()) {
      colliders.fogGateClosed = true;
      resolveCircleMovement(currentPos, desiredPos, radius, colliders, out);
      colliders.fogGateClosed = prevClosed;
    } else {
      resolveCircleMovement(currentPos, desiredPos, radius, colliders, out);
    }
    this.level.resolveDestructibleProps(out, radius);
  };

  private readonly clampCameraFn: CameraClampFn = (origin, desired, out) => {
    clampCameraToWorld(origin, desired, this.level.colliders, out);
  };

  private readonly frame = (timestampMs: number): void => {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(this.frame);
    const now =
      Number.isFinite(timestampMs) && timestampMs >= 0 ? timestampMs : performance.now();
    const rawDt = (now - this.lastTimestamp) / 1000;
    this.lastTimestamp = now;
    this.updateFps(rawDt);
    this.update(clampDelta(rawDt));
  };

  private readonly handleResize = (): void => {
    if (typeof window === 'undefined') return;
    const width = window.innerWidth;
    const height = window.innerHeight;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    this.viewportWidth = width;
    this.viewportHeight = height;
    this.renderer.resize(width, height);
    this.camera.setAspect(width, height);
  };

  private readonly handleWindowKeyDown = (event: KeyboardEvent): void => {
    if (DEV_CHEATS_ENABLED && this.debugOverlay.handleDevKeyDown(event)) {
      return;
    }
    if (event.code !== 'Escape') return;
    if (this.gamePhase === 'PLAYING' && this.pendingBanner === null) {
      this.pauseGame();
    }
  };

  constructor(root: HTMLElement, canvas: HTMLCanvasElement, assets?: LoadedAssets | null) {
    this.events = new EventBus();
    this.loadedAssets = assets ?? null;

    const winWidth =
      typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280;
    const winHeight =
      typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 720;
    this.viewportWidth = winWidth;
    this.viewportHeight = winHeight;

    this.renderer = new SceneRenderer({ canvas, bloomEnabled: this.settings.bloomEnabled });
    if (this.loadedAssets) {
      this.renderer.materials.applyLoadedAssets(this.loadedAssets);
    }
    this.pools = new VfxPools(this.renderer.textures, this.renderer.scene);
    this.level = new RoadToBossLevel(this.renderer.materials);
    this.player = new Player(
      this.renderer.materials,
      this.events,
      'sword',
      LEVEL_CONSTANTS.PLAYER_SPAWN_POS,
    );
    this.camera = new ThirdPersonCamera(winWidth / winHeight);
    this.input = new InputManager();
    this.input.attach(canvas, (locked) => this.handlePointerLockChange(locked));
    this.attackQueue = new LocalAttackQueue();

    this.enemies = this.level.mobSpawns.map(
      (spawn) =>
        new Enemy(
          spawn.id,
          spawn.archetype,
          spawn.position,
          spawn.yaw,
          this.renderer.materials,
          this.events,
        ),
    );
    this.queueCandidates = this.enemies.map((enemy) => enemy.getQueueCandidate());

    this.boss = new Boss(
      this.level.bossSpawn,
      this.renderer.materials,
      this.events,
      this.pools,
    );
    this.summonerNpc = new SummonerNpc(
      this.renderer.materials,
      this.loadedAssets?.textures.summonerFace ?? null,
      this.loadedAssets?.textures.summonerHair ?? null,
      this.loadedAssets?.textures.summonerHairNormal ?? null,
    );
    this.summonerNpc.attachGltfModel(this.loadedAssets?.models.paladinKnight ?? null);
    this.renderer.scene.add(this.summonerNpc.group);
    this.phantomClone = new PhantomClone(this.pools);
    this.phantomClone.attachGltfModel(this.loadedAssets?.models.paladinKnight ?? null);
    this.renderer.scene.add(this.phantomClone.group);

    if (this.loadedAssets) {
      const assets = this.loadedAssets;
      this.level.attachGltfProps(assets);
      if (assets.models.paladinKnight) {
        this.player.attachGltfModel(assets.models.paladinKnight);
      }
      for (let i = 0; i < this.enemies.length; i++) {
        const enemy = this.enemies[i];
        if (!enemy) continue;
        if (assets.models.paladinKnight) {
          enemy.attachGltfModel(
            assets.models.paladinKnight,
            enemy.archetype === 'shield' ? assets.props.kiteShield : null,
          );
        }
      }
      if (assets.models.bossOverseer) {
        this.boss.attachGltfModel(assets.models.bossOverseer);
      }
    }

    this.sound = new SoundEngine();
    this.sound.setMasterVolume(this.settings.masterVolume);
    this.sound.setMuted(this.settings.muted);
    this.unbindAudioHooks = bindAudioHooks(this.events, this.sound);

    this.hud = new SoulsHud(root);
    this.overlays = new GameOverlays(root, {
      onStartGame: () => this.handleStartGame(),
      onResume: () => this.handleResume(),
      onRestart: () => this.handleRestart(),
      onSettingsChange: (patch) => this.applySettings(patch),
    });
    this.overlays.syncSettings(this.settings);
    this.debugOverlay = new DebugOverlay(
      root,
      () => this.toggleBloom(),
      DEV_CHEATS_ENABLED
        ? {
            onToggleGodMode: () => this.toggleDevGodMode(),
            onToggleInfiniteStamina: () => this.toggleDevInfiniteStamina(),
            onToggleOneShot: () => this.toggleDevOneShot(),
            onFullHeal: () => this.devFullHeal(),
            onTeleportToFog: () => this.devTeleportToFog(),
            onBossPhase2: () => this.devForceBossPhase2(),
            onKillMobs: () => this.devKillAllMobs(),
            onToggleBypassFogLock: () => this.toggleDevBypassFogLock(),
          }
        : undefined,
    );
    this.debugOverlay.syncDevCheats(this.devCheats);

    this.debugSnapshot = {
      fps: 0,
      activeDynamicLights: 0,
      bossTelemetry: this.boss.getTelemetry(),
      playerPos: { x: 0, y: 0, z: 0 },
      playerState: 'IDLE',
      bloomEnabled: this.renderer.isBloomEnabled(),
      showHitboxes: false,
    };

    // Scene graph wiring.
    this.renderer.scene.add(this.level.group);
    this.player.addTo(this.renderer.scene);
    for (let i = 0; i < this.enemies.length; i++) {
      const enemy = this.enemies[i];
      if (enemy) this.renderer.scene.add(enemy.group);
    }
    this.renderer.scene.add(this.boss.group);
    this.renderer.scene.add(this.debugOverlay.group);

    this.camera.resetBehind(this.player.position, this.player.yaw);

    this.bindGameEvents();
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  start(): void {
    if (this.disposed || this.rafId !== null) return;
    if (!this.resizeAttached) {
      window.addEventListener('resize', this.handleResize);
      window.addEventListener('keydown', this.handleWindowKeyDown);
      this.resizeAttached = true;
    }
    this.lastTimestamp = performance.now();
    this.rafId = requestAnimationFrame(this.frame);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.resizeAttached) {
      window.removeEventListener('resize', this.handleResize);
      window.removeEventListener('keydown', this.handleWindowKeyDown);
      this.resizeAttached = false;
    }

    for (let i = 0; i < this.eventUnsubscribers.length; i++) {
      const unsubscribe = this.eventUnsubscribers[i];
      if (unsubscribe) unsubscribe();
    }
    this.eventUnsubscribers.length = 0;
    this.unbindAudioHooks();

    this.input.dispose();
    this.sound.dispose();
    this.player.dispose();
    for (let i = 0; i < this.enemies.length; i++) {
      this.enemies[i]?.dispose();
    }
    this.boss.dispose();
    this.level.dispose();
    this.summonerNpc.dispose();
    this.phantomClone.dispose();
    this.pools.dispose();
    this.debugOverlay.dispose();
    this.hud.dispose();
    this.overlays.dispose();
    this.renderer.dispose();
    this.loadedAssets?.dispose();
  }

  // ---------------------------------------------------------------------------
  // World reset target
  // ---------------------------------------------------------------------------

  clearCombatTracking(): void {
    this.hitEnemyAttackIds.clear();
    this.hitBossAttackIds.clear();
    this.hitstopRemainingSec = 0;
    this.pendingBanner = null;
    this.fogTransition = null;
  }

  private resetWorld(reason: WorldResetReason): void {
    this.executionActive = false;
    resetSummonerTrap(this.summonerState);
    this.summonerNpc.reset();
    this.phantomClone.hide();
    performWorldReset(this, reason);
  }

  // ---------------------------------------------------------------------------
  // UI / pointer-lock / settings callbacks
  // ---------------------------------------------------------------------------

  private blurFocusedControl(): void {
    if (typeof document === 'undefined') return;
    const active = document.activeElement;
    if (active instanceof HTMLElement) {
      active.blur();
    }
  }

  private handleStartGame(): void {
    if (this.gamePhase !== 'TITLE') return;
    this.blurFocusedControl();
    this.input.reset();
    this.sound.unlock();
    this.sound.startAmbient();
    this.setGamePhase('PLAYING');
    this.input.requestPointerLock();
  }

  private handleResume(): void {
    if (this.gamePhase !== 'PAUSED') return;
    this.blurFocusedControl();
    this.input.reset();
    this.sound.unlock();
    this.sound.startAmbient();
    this.setGamePhase('PLAYING');
    this.input.requestPointerLock();
  }

  private handleRestart(): void {
    this.blurFocusedControl();
    this.resetWorld('restart');
    this.input.reset();
    this.sound.unlock();
    this.sound.startAmbient();
    this.setGamePhase('PLAYING');
    if (consumeRespawnSkipHint(this.progression)) {
      this.showHint('Врата к боссу уже открыты — стражей можно пробежать, не убивая повторно', 6.5);
    }
    this.input.requestPointerLock();
  }

  private handlePointerLockChange(locked: boolean): void {
    if (locked) return;
    if (this.gamePhase !== 'PLAYING') return;
    if (this.pendingBanner === null) {
      this.pauseGame();
    } else {
      this.input.reset();
    }
  }

  private pauseGame(): void {
    if (this.gamePhase !== 'PLAYING' || this.pendingBanner !== null) return;
    this.input.reset();
    this.setGamePhase('PAUSED');
    this.input.exitPointerLock();
  }

  private setGamePhase(phase: GamePhase): void {
    if (this.gamePhase === phase) return;
    this.gamePhase = phase;
    this.overlays.setPhase(phase);
  }

  private applySettings(patch: Partial<SettingsState>): void {
    if (typeof patch.bloomEnabled === 'boolean') {
      this.settings.bloomEnabled = patch.bloomEnabled;
      this.renderer.setBloomEnabled(this.settings.bloomEnabled);
    }
    if (typeof patch.muted === 'boolean') {
      this.settings.muted = patch.muted;
      this.sound.setMuted(this.settings.muted);
    }
    if (typeof patch.masterVolume === 'number' && Number.isFinite(patch.masterVolume)) {
      this.settings.masterVolume = clamp(patch.masterVolume, 0, 1);
      this.sound.setMasterVolume(this.settings.masterVolume);
    }
    if (
      typeof patch.mouseSensitivity === 'number' &&
      Number.isFinite(patch.mouseSensitivity)
    ) {
      this.settings.mouseSensitivity = clamp(patch.mouseSensitivity, 0.3, 2.5);
    }
    this.overlays.syncSettings(this.settings);
  }

  private toggleBloom(): void {
    this.applySettings({ bloomEnabled: !this.settings.bloomEnabled });
  }

  // ---------------------------------------------------------------------------
  // Dev cheats (gated by DEV_CHEATS_ENABLED in src/ui/devCheats.ts)
  // ---------------------------------------------------------------------------

  private toggleDevGodMode(): void {
    if (!DEV_CHEATS_ENABLED) return;
    this.devCheats.godMode = !this.devCheats.godMode;
    this.debugOverlay.syncDevCheats(this.devCheats);
  }

  private toggleDevInfiniteStamina(): void {
    if (!DEV_CHEATS_ENABLED) return;
    this.devCheats.infiniteStamina = !this.devCheats.infiniteStamina;
    if (this.devCheats.infiniteStamina) {
      this.player.stamina.current = this.player.stamina.max;
      this.player.stamina.regenDelayTimer = 0;
    }
    this.debugOverlay.syncDevCheats(this.devCheats);
  }

  private toggleDevOneShot(): void {
    if (!DEV_CHEATS_ENABLED) return;
    this.devCheats.oneShotMode = !this.devCheats.oneShotMode;
    this.debugOverlay.syncDevCheats(this.devCheats);
  }

  private toggleDevBypassFogLock(): void {
    if (!DEV_CHEATS_ENABLED) return;
    this.devCheats.bypassFogLock = !this.devCheats.bypassFogLock;
    this.debugOverlay.syncDevCheats(this.devCheats);
  }

  private isFogLockBypassed(): boolean {
    return DEV_CHEATS_ENABLED && this.devCheats.bypassFogLock;
  }

  private getAliveRoadMobCount(): number {
    let alive = 0;
    for (let i = 0; i < this.enemies.length; i++) {
      if (this.enemies[i]?.isAlive()) alive += 1;
    }
    return alive;
  }

  private showHint(messageRu: string, durationSec = 5.5): void {
    this.hintMessageRu = messageRu;
    this.hintRemainingSec = durationSec;
  }

  private devFullHeal(): void {
    if (!DEV_CHEATS_ENABLED) return;
    if (this.player.state === 'DEAD') return;
    this.player.hp = this.player.maxHp;
    this.player.stamina.current = this.player.stamina.max;
    this.player.stamina.regenDelayTimer = 0;
    this.player.estus.charges = this.player.estus.maxCharges;
    this.pools.spawnHealBurst(this.player.position);
  }

  private devTeleportToFog(): void {
    if (!DEV_CHEATS_ENABLED) return;
    if (this.player.state === 'DEAD') return;
    this.fogTransition = null;
    this.level.setFogGateSealed(false);
    this.boss.reset();
    this.renderer.setPhase2Factor(0);
    const destZ = LEVEL_CONSTANTS.FOG_GATE_Z + 2.8;
    this.player.position.x = 0;
    this.player.position.y = 0;
    this.player.position.z = destZ;
    this.player.group.position.set(0, 0, destZ);
    this.player.yaw = Math.PI;
    this.player.group.rotation.y = Math.PI;
    this.camera.clearLockOn();
    this.camera.resetBehind(this.player.position, Math.PI);
  }

  private devForceBossPhase2(): void {
    if (!DEV_CHEATS_ENABLED) return;
    if (!this.boss.isAlive()) return;
    if (!this.boss.isActive()) {
      this.boss.activate();
    }
    const targetHp = Math.floor(this.boss.ai.maxHp * 0.5) - 5;
    const damageNeeded = Math.max(0, this.boss.ai.hp - targetHp);
    if (damageNeeded <= 0) return;
    this.devAttackIdSeq += 1;
    this.boss.receivePlayerAttack(this.devAttackIdSeq, {
      amount: damageNeeded,
      poiseDamage: 0,
      guardBreaksShield: false,
      knockback: 0,
      hitstopMs: 0,
      sourcePos: this.player.position,
      targetPos: this.boss.position,
      weaponId: this.player.weaponId,
      isHeavy: false,
    });
  }

  private devKillAllMobs(): void {
    if (!DEV_CHEATS_ENABLED) return;
    this.devAttackIdSeq += 1;
    const attackId = this.devAttackIdSeq;
    for (let i = 0; i < this.enemies.length; i++) {
      const enemy = this.enemies[i];
      if (!enemy || !enemy.isAlive()) continue;
      enemy.receivePlayerAttack(attackId, {
        amount: 9999,
        poiseDamage: 999,
        guardBreaksShield: true,
        knockback: 4,
        hitstopMs: 0,
        sourcePos: this.player.position,
        targetPos: enemy.position,
        weaponId: this.player.weaponId,
        isHeavy: true,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Event bus subscriptions (VFX, hitstop, trauma, transitions)
  // ---------------------------------------------------------------------------

  private bindGameEvents(): void {
    this.eventUnsubscribers.push(
      this.events.on('HIT_LANDED', (event) => {
        const payload = event.payload;
        const tx = finiteOr(payload.targetPos.x, 0);
        const tz = finiteOr(payload.targetPos.z, 0);
        const sx = finiteOr(payload.sourcePos.x, tx);
        const sz = finiteOr(payload.sourcePos.z, tz);

        this.scratchPosA.x = tx;
        this.scratchPosA.y = finiteOr(payload.targetPos.y, 0) + 1.05;
        this.scratchPosA.z = tz;
        this.scratchDirA.x = tx - sx;
        this.scratchDirA.y = 0.35;
        this.scratchDirA.z = tz - sz;
        this.pools.spawnBloodBurst(this.scratchPosA, this.scratchDirA, event.killed ? 14 : 8);
        this.pools.spawnSparks(this.scratchPosA, event.killed ? 8 : 4, 0xffc27a);

        this.scratchPosB.x = tx;
        this.scratchPosB.y = 0;
        this.scratchPosB.z = tz;
        this.pools.spawnBloodDecal(this.scratchPosB, event.killed ? 1.25 : 0.85);

        this.player.notifyHitLanded();
        this.camera.addTrauma(payload.isHeavy === true ? 0.2 : 0.12);
        this.triggerHitstop(payload.hitstopMs / 1000);
      }),
    );

    this.eventUnsubscribers.push(
      this.events.on('PLAYER_DAMAGED', (payload) => {
        this.camera.addTrauma(0.45);
        this.triggerHitstop(payload.hitstopMs / 1000);

        const px = finiteOr(this.player.position.x, 0);
        const pz = finiteOr(this.player.position.z, 0);
        const sx = finiteOr(payload.sourcePos.x, px);
        const sz = finiteOr(payload.sourcePos.z, pz);

        this.scratchPosA.x = px;
        this.scratchPosA.y = 1.1;
        this.scratchPosA.z = pz;
        this.scratchDirA.x = px - sx;
        this.scratchDirA.y = 0.4;
        this.scratchDirA.z = pz - sz;
        this.pools.spawnBloodBurst(this.scratchPosA, this.scratchDirA, 9);

        this.scratchPosB.x = px;
        this.scratchPosB.y = 0;
        this.scratchPosB.z = pz;
        this.pools.spawnBloodDecal(this.scratchPosB, 0.95);
      }),
    );

    this.eventUnsubscribers.push(
      this.events.on('SHIELD_BLOCKED', (event) => {
        this.scratchPosA.x = finiteOr(event.position.x, 0);
        this.scratchPosA.y = finiteOr(event.position.y, 0) + 1.05;
        this.scratchPosA.z = finiteOr(event.position.z, 0);
        this.pools.spawnSparks(this.scratchPosA, 12, 0xe6f0ff);
        this.camera.addTrauma(0.1);
      }),
    );

    this.eventUnsubscribers.push(
      this.events.on('SHIELD_BROKEN', (event) => {
        this.scratchPosA.x = finiteOr(event.position.x, 0);
        this.scratchPosA.y = finiteOr(event.position.y, 0) + 1.05;
        this.scratchPosA.z = finiteOr(event.position.z, 0);
        this.pools.spawnSparks(this.scratchPosA, 20, 0xffe2a8);
        this.camera.addTrauma(0.35);
        this.triggerHitstop(0.06);
      }),
    );

    this.eventUnsubscribers.push(
      this.events.on('PROP_DESTROYED', (event) => {
        this.scratchPosA.x = finiteOr(event.position.x, 0);
        this.scratchPosA.y = finiteOr(event.position.y, 0) + 0.45;
        this.scratchPosA.z = finiteOr(event.position.z, 0);
        this.pools.spawnDust(this.scratchPosA, 12, 0.9);
        this.pools.spawnSparks(this.scratchPosA, 12, 0xd6a15a);
        this.camera.addTrauma(0.12);
        this.triggerHitstop(0.025);
      }),
    );

    this.eventUnsubscribers.push(
      this.events.on('BOSS_BELT_STRIKE', (event) => {
        this.camera.addTrauma(0.75);
        const bx = this.boss.position.x;
        const bz = this.boss.position.z;
        const yaw = this.boss.yaw;
        this.scratchPosA.x = bx + Math.sin(yaw) * 3.2;
        this.scratchPosA.y = 0.15;
        this.scratchPosA.z = bz + Math.cos(yaw) * 3.2;
        this.pools.spawnDust(this.scratchPosA, 18, 2.6);
        this.pools.spawnSparks(this.scratchPosA, 16, event.isReverse ? 0xff5a2a : 0xff9a3a);
      }),
    );

    this.eventUnsubscribers.push(
      this.events.on('BOSS_HEAL_PUNISH_TRIGGERED', () => {
        this.camera.addTrauma(0.35);
      }),
    );

    this.eventUnsubscribers.push(
      this.events.on('ENEMY_KILLED', (payload) => {
        this.souls += Math.max(0, Math.round(finiteOr(payload.soulsAwarded, 0)));
        const progress = onRoadMobKilled(this.progression, this.getAliveRoadMobCount());
        if (progress.justUnlockedFirstClear) {
          this.showHint('Все стражи повержены — туманные врата к Надзирателю открыты', 5.0);
        } else if (progress.showSkipMobsHint) {
          this.showHint(
            'Врата к боссу уже открыты — стражей можно пробежать, не убивая повторно',
            6.5,
          );
        }
      }),
    );

    this.eventUnsubscribers.push(
      this.events.on('BOSS_DEFEATED', (payload) => {
        this.souls += Math.max(0, Math.round(finiteOr(payload.soulsAwarded, 0)));
        handleBossDefeated(this);
        this.camera.addTrauma(0.55);
        if (this.pendingBanner === null) {
          this.pendingBanner = { phase: 'VICTORY', remainingSec: 0.8 };
          this.input.exitPointerLock();
        }
      }),
    );

    this.eventUnsubscribers.push(
      this.events.on('PLAYER_DIED', () => {
        if (this.pendingBanner !== null) return;
        if (
          this.boss.isActive() ||
          isInsideBossArena(this.player.position, this.level.colliders.arena)
        ) {
          onPlayerDiedToBoss(this.progression);
        } else {
          onPlayerDiedToMob(this.progression);
        }
        this.camera.addTrauma(0.4);
        this.pendingBanner = { phase: 'YOU_DIED', remainingSec: 0.45 };
        this.input.exitPointerLock();
      }),
    );

    this.eventUnsubscribers.push(
      this.events.on('HEAL_START', () => {
        if (!isInsideBossArena(this.player.position, this.level.colliders.arena)) return;
        if (!this.boss.isActive() || !this.boss.isAlive()) return;
        this.boss.onPlayerHealStart(this.player.position, this.elapsedSec);
      }),
    );

    this.eventUnsubscribers.push(
      this.events.on('HEAL_APPLIED', () => {
        this.pools.spawnHealBurst(this.player.position);
      }),
    );
  }

  private triggerHitstop(seconds: number): void {
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    const clamped = Math.min(0.1, seconds);
    if (clamped > this.hitstopRemainingSec) {
      this.hitstopRemainingSec = clamped;
    }
  }

  // ---------------------------------------------------------------------------
  // Frame loop
  // ---------------------------------------------------------------------------

  private updateFps(rawDt: number): void {
    const dt = Number.isFinite(rawDt) && rawDt > 0 ? Math.min(rawDt, 0.25) : 0;
    this.fpsAccumSec += dt;
    this.fpsAccumFrames += 1;
    if (this.fpsAccumSec >= 0.25) {
      this.currentFps = this.fpsAccumFrames / this.fpsAccumSec;
      this.fpsAccumSec = 0;
      this.fpsAccumFrames = 0;
    }
  }

  private update(dt: number): void {
    if (this.input.consumeDebugToggle()) {
      this.debugOverlay.toggle();
    }

    if (this.gamePhase === 'PAUSED') {
      this.updateHud(0);
      this.updateDebug();
      this.renderer.render(this.camera.camera);
      return;
    }

    this.elapsedSec += dt;

    if (this.gamePhase === 'PLAYING') {
      this.simulatePlaying(dt);
    } else {
      this.simulateAmbient(dt);
    }

    this.updateHud(dt);
    this.updateDebug();
    this.renderer.render(this.camera.camera);
  }

  private refreshLockTargets(): readonly LockOnTarget[] {
    this.lockTargets.length = 0;
    for (let i = 0; i < this.enemies.length; i++) {
      const enemy = this.enemies[i];
      if (enemy) this.lockTargets.push(enemy.getLockOnTarget());
    }
    if (this.boss.isActive()) {
      this.lockTargets.push(this.boss.getLockOnTarget());
    }
    return this.lockTargets;
  }

  private refreshQueueCandidates(): void {
    for (let i = 0; i < this.enemies.length; i++) {
      const enemy = this.enemies[i];
      if (!enemy) continue;
      this.queueCandidates[i] = enemy.getQueueCandidate();
    }
  }

  private getLockedTargetPos(candidates: readonly LockOnTarget[]): Vec3 | null {
    const id = this.camera.getLockedTargetId();
    if (id === null) return null;
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      if (candidate && candidate.id === id) {
        return candidate.position;
      }
    }
    return null;
  }

  private simulateAmbient(dt: number): void {
    const candidates = this.refreshLockTargets();
    this.pools.update(dt);
    this.summonerNpc.update(dt, this.player.position);
    tickSummonerRitual(this.summonerState, dt);
    this.level.update(dt, this.player.position, this.elapsedSec);
    this.renderer.updateLights(this.player.position, this.level.getFlameSources(), this.elapsedSec);
    this.renderer.setPhase2Factor(this.boss.getPhase2VisualFactor());
    this.camera.update(
      dt,
      this.player.position,
      0,
      0,
      this.settings.mouseSensitivity,
      candidates,
      this.clampCameraFn,
    );
  }

  private simulatePlaying(dt: number): void {
    if (this.hintRemainingSec > 0) {
      this.hintRemainingSec = Math.max(0, this.hintRemainingSec - dt);
      if (this.hintRemainingSec <= 0) {
        this.hintMessageRu = null;
      }
    }

    if (this.pendingBanner !== null) {
      this.pendingBanner.remainingSec -= dt;
      if (this.pendingBanner.remainingSec <= 0) {
        const nextPhase = this.pendingBanner.phase;
        this.pendingBanner = null;
        this.input.reset();
        this.input.exitPointerLock();
        this.setGamePhase(nextPhase);
        this.simulateAmbient(dt);
        return;
      }
    }

    const mouseDelta = this.input.consumeMouseDelta();
    const candidates = this.refreshLockTargets();
    if (this.input.consumeLockOnToggle()) {
      this.camera.toggleLockOn(this.player.position, candidates);
    }

    // Hitstop briefly pauses entity simulation while camera/render stay smooth.
    let simDt = dt;
    if (this.hitstopRemainingSec > 0) {
      this.hitstopRemainingSec = Math.max(0, this.hitstopRemainingSec - dt);
      if (!this.fogTransition) {
        simDt = 0;
      }
    }

    if (this.executionActive) {
      this.updateExecutionCutscene(dt);
      this.pools.update(dt);
      this.phantomClone.update(dt);
      this.level.update(dt, this.player.position, this.elapsedSec);
      this.renderer.updateLights(
        this.player.position,
        this.level.getFlameSources(),
        this.elapsedSec,
      );
      return;
    }

    if (this.fogTransition !== null) {
      this.updateFogTransition(dt);
    } else if (simDt > 0) {
      if (this.input.consumeInteract()) {
        this.handleInteraction();
      }
      if (this.fogTransition === null && !this.executionActive) {
        this.simulateEntities(simDt, candidates);
      }
    }

    this.pools.update(dt);
    this.summonerNpc.update(dt, this.player.position);
    this.phantomClone.update(dt);
    tickSummonerRitual(this.summonerState, dt);
    this.level.update(dt, this.player.position, this.elapsedSec);
    this.renderer.updateLights(this.player.position, this.level.getFlameSources(), this.elapsedSec);
    this.renderer.setPhase2Factor(this.boss.getPhase2VisualFactor());
    this.camera.update(
      dt,
      this.player.position,
      mouseDelta.dx,
      mouseDelta.dy,
      this.settings.mouseSensitivity,
      candidates,
      this.clampCameraFn,
    );
  }

  private simulateEntities(simDt: number, candidates: readonly LockOnTarget[]): void {
    if (DEV_CHEATS_ENABLED && this.devCheats.infiniteStamina) {
      this.player.stamina.current = this.player.stamina.max;
      this.player.stamina.regenDelayTimer = 0;
    }
    const lockedTargetPos = this.getLockedTargetPos(candidates);
    this.player.update(simDt, this.input, this.camera, lockedTargetPos, this.resolveMoveFn);
    if (DEV_CHEATS_ENABLED && this.devCheats.infiniteStamina) {
      this.player.stamina.current = this.player.stamina.max;
      this.player.stamina.regenDelayTimer = 0;
    }

    const playerAlive = this.player.state !== 'DEAD' && this.player.hp > 0;

    this.resolvePlayerAttack();

    this.refreshQueueCandidates();
    this.attackQueue.pruneOutOfRange(this.player.position, this.queueCandidates);
    for (let i = 0; i < this.enemies.length; i++) {
      const enemy = this.enemies[i];
      if (!enemy) continue;
      enemy.update(simDt, this.player.position, playerAlive, this.attackQueue, this.resolveMoveFn);
    }

    this.resolveEnemyAttacks(playerAlive);

    const stillAlive = this.player.state !== 'DEAD' && this.player.hp > 0;
    this.boss.update(
      simDt,
      this.player.position,
      stillAlive,
      this.elapsedSec,
      this.resolveMoveFn,
      (payload) => {
        if (!stillAlive) return;
        if (DEV_CHEATS_ENABLED && this.devCheats.godMode) return;
        this.player.takeDamage(payload);
      },
    );
    this.resolveBossAttack(stillAlive);
  }

  // ---------------------------------------------------------------------------
  // Combat resolution
  // ---------------------------------------------------------------------------

  private resolvePlayerAttack(): void {
    const attack = this.player.getActiveAttack();
    if (!attack) return;

    const brokenProps = this.level.tryBreakProps(attack.origin, attack.def.reach);
    for (let i = 0; i < brokenProps.length; i++) {
      const hit = brokenProps[i];
      if (!hit) continue;
      this.events.emit('PROP_DESTROYED', { position: hit.position, kind: hit.kind });
    }

    const payload = this.scratchDamagePayload;
    payload.amount =
      DEV_CHEATS_ENABLED && this.devCheats.oneShotMode
        ? attack.def.damage * 10
        : attack.def.damage;
    payload.poiseDamage = attack.def.poiseDamage;
    payload.guardBreaksShield = attack.def.guardBreaksShield;
    payload.knockback = attack.def.forwardImpulse;
    payload.hitstopMs = attack.def.hitstopMs;
    payload.sourcePos = attack.origin;
    payload.weaponId = attack.weaponId;
    payload.isHeavy = attack.kind === 'heavy';

    for (let i = 0; i < this.enemies.length; i++) {
      const enemy = this.enemies[i];
      if (!enemy || !enemy.isAlive()) continue;
      if (
        !isTargetInAttackArc(
          attack.origin,
          attack.yaw,
          enemy.position,
          enemy.config.radius,
          attack.def.reach,
          attack.def.arcDeg,
        )
      ) {
        continue;
      }
      payload.targetPos = enemy.position;
      enemy.receivePlayerAttack(attack.attackId, payload);
    }

    if (
      this.boss.isActive() &&
      this.boss.isAlive() &&
      isTargetInAttackArc(
        attack.origin,
        attack.yaw,
        this.boss.position,
        BOSS_CONSTANTS.RADIUS,
        attack.def.reach,
        attack.def.arcDeg,
      )
    ) {
      payload.targetPos = this.boss.position;
      this.boss.receivePlayerAttack(attack.attackId, payload);
    }
  }

  private resolveEnemyAttacks(playerAlive: boolean): void {
    if (!playerAlive) return;

    for (let i = 0; i < this.enemies.length; i++) {
      const enemy = this.enemies[i];
      if (!enemy) continue;
      const attack = enemy.getActiveAttack();
      if (!attack) continue;

      const key = `${attack.enemyId}:${attack.attackId}`;
      if (this.hitEnemyAttackIds.has(key)) continue;
      if (
        !isTargetInAttackArc(
          attack.origin,
          attack.yaw,
          this.player.position,
          PLAYER_CONSTANTS.RADIUS,
          attack.reach,
          attack.arcDeg,
        )
      ) {
        continue;
      }

      this.hitEnemyAttackIds.add(key);
      if (DEV_CHEATS_ENABLED && this.devCheats.godMode) {
        continue;
      }
      const payload = this.scratchDamagePayload;
      payload.amount = attack.damage;
      payload.poiseDamage = 0;
      payload.guardBreaksShield = false;
      payload.knockback = attack.knockback;
      payload.hitstopMs = attack.isHeavy ? 55 : 45;
      payload.sourcePos = attack.origin;
      payload.targetPos = this.player.position;
      payload.weaponId = undefined;
      payload.isHeavy = attack.isHeavy;
      this.player.takeDamage(payload);

      if (this.player.state === 'DEAD' || this.player.hp <= 0) {
        return;
      }
    }
  }

  private resolveBossAttack(playerAlive: boolean): void {
    if (!playerAlive) return;

    const hit = this.boss.getActiveHit();
    if (!hit) return;
    if (this.hitBossAttackIds.has(hit.attackId)) return;
    if (
      !isTargetInAttackArc(
        hit.origin,
        hit.yaw,
        this.player.position,
        PLAYER_CONSTANTS.RADIUS,
        hit.reach,
        hit.arcDeg,
      )
    ) {
      return;
    }

    this.hitBossAttackIds.add(hit.attackId);
    if (DEV_CHEATS_ENABLED && this.devCheats.godMode) {
      return;
    }
    const payload = this.scratchDamagePayload;
    payload.amount = hit.damage;
    payload.poiseDamage = 0;
    payload.guardBreaksShield = false;
    payload.knockback = hit.knockback;
    payload.hitstopMs = hit.hitstopMs;
    payload.sourcePos = hit.origin;
    payload.targetPos = this.player.position;
    payload.weaponId = undefined;
    payload.isHeavy = hit.isHeavy;
    this.player.takeDamage(payload);
  }

  // ---------------------------------------------------------------------------
  // Interactions & fog transition
  // ---------------------------------------------------------------------------

  private handleInteraction(): void {
    if (this.gamePhase !== 'PLAYING' || this.pendingBanner !== null) return;
    const prompt = this.level.getInteractPrompt(this.player.position);
    if (!prompt) return;

    switch (prompt.kind) {
      case 'bonfire': {
        this.resetWorld('bonfire');
        this.events.emit('BONFIRE_REST', {
          position: {
            x: LEVEL_CONSTANTS.BONFIRE_POS.x,
            y: LEVEL_CONSTANTS.BONFIRE_POS.y,
            z: LEVEL_CONSTANTS.BONFIRE_POS.z,
          },
        });
        this.scratchPosA.x = LEVEL_CONSTANTS.BONFIRE_POS.x;
        this.scratchPosA.y = LEVEL_CONSTANTS.BONFIRE_POS.y + 0.25;
        this.scratchPosA.z = LEVEL_CONSTANTS.BONFIRE_POS.z;
        this.pools.spawnEmbers(this.scratchPosA, 26);
        break;
      }
      case 'weapon_rack': {
        const nextWeapon: WeaponId = this.player.weaponId === 'sword' ? 'hammer' : 'sword';
        this.player.swapWeapon(nextWeapon);
        break;
      }
      case 'summoner': {
        if (this.summonerState.phantomSummoned) {
          this.showHint('Фантом уже призван', 2.4);
          break;
        }
        if (trySummonPhantom(this.summonerState)) {
          this.summonerNpc.triggerSummonRitual();
          this.scratchPosA.x = this.summonerNpc.position.x;
          this.scratchPosA.y = this.summonerNpc.position.y + 1.05;
          this.scratchPosA.z = this.summonerNpc.position.z;
          this.pools.spawnSparks(this.scratchPosA, 18, 0x9ad8ff);
          this.pools.spawnDust(this.scratchPosA, 10, 1.35);
          this.scratchPosA.x = this.player.position.x;
          this.scratchPosA.y = this.player.position.y + 1.0;
          this.scratchPosA.z = this.player.position.z;
          this.pools.spawnSparks(this.scratchPosA, 12, 0xcceeff);
          this.events.emit('SUMMONER_RITUAL', {
            position: {
              x: this.summonerNpc.position.x,
              y: this.summonerNpc.position.y,
              z: this.summonerNpc.position.z,
            },
          });
          this.showHint('Фантом услышал зов…', 3.4);
        }
        break;
      }
      case 'fog_gate': {
        if (this.level.isFogGateSealed() || this.fogTransition !== null) break;
        const alive = this.getAliveRoadMobCount();
        if (!canEnterBossFogGate(this.progression, alive, this.isFogLockBypassed())) {
          this.showHint(
            `Туман запечатан — сначала убейте всех стражей на дороге (осталось: ${alive})`,
            3.6,
          );
          break;
        }
        this.startFogTransition();
        break;
      }
      default:
        break;
    }
  }

  private startFogTransition(): void {
    const destination = this.level.fogEntryDestination;
    const toX = finiteOr(destination.x, 0);
    const toY = finiteOr(destination.y, 0);
    const toZ = finiteOr(destination.z, LEVEL_CONSTANTS.FOG_GATE_Z);
    const dist = Math.hypot(toX - this.player.position.x, toZ - this.player.position.z);
    // Deliberate Dark Souls push-through pace (~2.0 m/s, 2.2..3.0 s total).
    const durationSec = clamp(dist / 2.0, 2.2, 3.0);

    this.fogTransition = {
      elapsedSec: 0,
      durationSec,
      fromX: this.player.position.x,
      fromY: this.player.position.y,
      fromZ: this.player.position.z,
      toX,
      toY,
      toZ,
    };
    this.hitstopRemainingSec = 0;
    this.input.reset();
    this.camera.clearLockOn();
  }

  private updateFogTransition(dt: number): void {
    const transition = this.fogTransition;
    if (!transition) return;

    transition.elapsedSec += dt;
    const duration = Math.max(transition.durationSec, 0.01);
    const t = clamp(transition.elapsedSec / duration, 0, 1);
    const eased = t * t * (3 - 2 * t);
    const x = lerp(transition.fromX, transition.toX, eased);
    const y = lerp(transition.fromY, transition.toY, eased);
    const z = lerp(transition.fromZ, transition.toZ, eased);

    const prevX = this.player.position.x;
    const prevZ = this.player.position.z;
    this.player.position.x = x;
    this.player.position.y = y;
    this.player.position.z = z;
    this.player.group.position.set(x, y, z);

    const yawDelta = angleDiff(this.player.yaw, Math.PI);
    this.player.yaw = normalizeAngle(this.player.yaw + yawDelta * Math.min(1, dt * 6));
    this.player.group.rotation.y = this.player.yaw;

    const moveSpeed = dt > 1e-4 ? Math.hypot(x - prevX, z - prevZ) / dt : 2.0;
    this.player.stepCinematicWalk(dt, Math.max(moveSpeed, 1.4));

    // Keep the dormant boss breathing/idling in the distance while the player crosses the mist.
    this.boss.update(dt, this.player.position, true, this.elapsedSec, this.resolveMoveFn);

    if (t >= 1) {
      this.fogTransition = null;
      this.player.stepCinematicWalk(0, 0);
      this.input.reset();
      onBossFogGateEntered(
        this.progression,
        this.getAliveRoadMobCount(),
        this.isFogLockBypassed(),
      );
      enterFogGate(this);
      if (tryStartExecutionOnArenaEntry(this.summonerState)) {
        this.startExecutionCutscene();
      } else {
        // Boss waits briefly after the player steps out of the fog before attacking.
        this.boss.startIntroWait(2.4);
      }
    }
  }

  private startExecutionCutscene(): void {
    this.executionActive = true;
    this.input.reset();
    this.camera.clearLockOn();

    // Save boss start & calculate stop spot 1.55 m directly in front of the player.
    this.executionBossStart = {
      x: this.boss.position.x,
      y: this.boss.position.y,
      z: this.boss.position.z,
    };
    const toPlayerX = this.player.position.x - this.boss.position.x;
    const toPlayerZ = this.player.position.z - this.boss.position.z;
    const dist = Math.hypot(toPlayerX, toPlayerZ);
    const dirX = dist > 1e-4 ? toPlayerX / dist : 0;
    const dirZ = dist > 1e-4 ? toPlayerZ / dist : 1;
    this.executionBossEnd = {
      x: this.player.position.x - dirX * 1.55,
      y: this.player.position.y,
      z: this.player.position.z - dirZ * 1.55,
    };

    // Materialize the ghostly copy of the player ~1.65 m to the side facing the boss.
    const sideX = -dirZ;
    const sideZ = dirX;
    const phantomPos: Vec3 = {
      x: this.player.position.x + sideX * EXECUTION_TIMINGS.PHANTOM_OFFSET_DIST,
      y: this.player.position.y,
      z: this.player.position.z + sideZ * EXECUTION_TIMINGS.PHANTOM_OFFSET_DIST,
    };
    this.phantomClone.spawnNear(phantomPos, this.boss.position);
    this.events.emit('PHANTOM_APPEAR', { position: phantomPos });
  }

  private updateExecutionCutscene(dt: number): void {
    const step = stepExecutionCutscene(this.summonerState, dt);
    const p = step.phaseProgress;

    const toPlayerX = this.player.position.x - this.executionBossStart.x;
    const toPlayerZ = this.player.position.z - this.executionBossStart.z;
    const bossToPlayerYaw = Math.atan2(toPlayerX, toPlayerZ);
    const playerToBossYaw = Math.atan2(-toPlayerX, -toPlayerZ);

    if (step.grabTriggered) {
      this.phantomClone.beginDissolve();
      this.camera.addTrauma(0.55);
      this.events.emit('EXECUTION_DASH_GRAB', {
        position: {
          x: this.player.position.x,
          y: this.player.position.y + 1.2,
          z: this.player.position.z,
        },
      });
    }

    if (step.cleaveTriggered) {
      this.events.emit('EXECUTION_CLEAVE', {
        position: {
          x: this.player.position.x,
          y: this.player.position.y + 1.1,
          z: this.player.position.z,
        },
      });
    }

    if (step.killPlayerTriggered) {
      this.camera.addTrauma(0.95);
      this.scratchPosA.x = this.player.position.x;
      this.scratchPosA.y = this.player.position.y + 1.1;
      this.scratchPosA.z = this.player.position.z;
      this.pools.spawnSparks(this.scratchPosA, 32, 0xff5a22);
      this.pools.spawnDust(this.scratchPosA, 18, 2.2);
      this.player.forceExecutionKill(this.boss.position);
    }

    // Drive boss position & pose through the 4 cinematic beats.
    const pos: Vec3 = {
      x: this.executionBossStart.x,
      y: this.executionBossStart.y,
      z: this.executionBossStart.z,
    };
    let liftY = 0;
    if (step.phase === 'BOSS_DASH') {
      const e = p * p * (3 - 2 * p);
      pos.x = lerp(this.executionBossStart.x, this.executionBossEnd.x, e);
      pos.z = lerp(this.executionBossStart.z, this.executionBossEnd.z, e);
      this.scratchPosA.x = pos.x;
      this.scratchPosA.y = 0.1;
      this.scratchPosA.z = pos.z;
      this.pools.spawnDust(this.scratchPosA, 2, 1.1);
    } else if (step.phase === 'BOSS_GRAB_HOLD' || step.phase === 'BOSS_CLEAVE') {
      pos.x = this.executionBossEnd.x;
      pos.z = this.executionBossEnd.z;
      if (step.phase === 'BOSS_GRAB_HOLD') {
        const liftEase = clamp(p / 0.35, 0, 1);
        liftY = liftEase * liftEase * (3 - 2 * liftEase) * 0.56;
      } else {
        liftY = p < 0.42 ? 0.56 : lerp(0.56, 0, clamp((p - 0.42) / 0.58, 0, 1));
      }
    }

    if (
      step.phase === 'PAUSE_MATERIALIZE' ||
      step.phase === 'BOSS_DASH' ||
      step.phase === 'BOSS_GRAB_HOLD' ||
      step.phase === 'BOSS_CLEAVE'
    ) {
      this.boss.stepExecutionCutscenePose(
        dt,
        pos,
        bossToPlayerYaw,
        step.phase,
        p,
        this.elapsedSec,
      );
      if (!this.summonerState.killApplied) {
        this.player.stepExecutionVictim(dt, liftY, playerToBossYaw);
      }
    }

    // Dramatic low 3/4 side camera framing player, phantom, and incoming boss.
    const dist = Math.hypot(toPlayerX, toPlayerZ);
    const dirX = dist > 1e-4 ? toPlayerX / dist : 0;
    const dirZ = dist > 1e-4 ? toPlayerZ / dist : 1;
    const rightX = dirZ;
    const rightZ = -dirX;
    this.executionCamTarget.set(
      this.player.position.x + rightX * 5.2 + dirX * 2.4,
      1.95,
      this.player.position.z + rightZ * 5.2 + dirZ * 2.4,
    );
    this.executionLookTarget.set(
      lerp(this.player.position.x, this.boss.position.x, 0.3),
      1.45,
      lerp(this.player.position.z, this.boss.position.z, 0.3),
    );
    const camFactor = dt > 0 ? 1 - Math.exp(-3.8 * dt) : 1;
    this.camera.camera.position.lerp(this.executionCamTarget, camFactor);
    this.camera.camera.lookAt(this.executionLookTarget);

    if (step.finished) {
      this.executionActive = false;
      this.phantomClone.beginDissolve();
    }
  }

  // ---------------------------------------------------------------------------
  // HUD & F1 debug overlay
  // ---------------------------------------------------------------------------

  private updateHud(dt: number): void {
    const snap = this.hudSnapshot;
    snap.hp = this.player.hp;
    snap.maxHp = this.player.maxHp;
    snap.stamina = this.player.stamina.current;
    snap.maxStamina = this.player.stamina.max;
    snap.estusCharges = this.player.estus.charges;
    snap.maxEstus = this.player.estus.maxCharges;
    snap.activeWeapon = this.player.weaponId;
    snap.souls = this.souls;
    snap.lockOnScreen =
      this.gamePhase === 'PLAYING'
        ? this.camera.getLockOnScreen(this.viewportWidth, this.viewportHeight)
        : null;
    const rawPrompt =
      this.gamePhase === 'PLAYING' && this.fogTransition === null && this.pendingBanner === null
        ? this.level.getInteractPrompt(this.player.position)
        : null;
    if (rawPrompt?.kind === 'fog_gate') {
      this.scratchFogPrompt.labelRu = getFogGatePromptLabel(
        this.progression,
        this.getAliveRoadMobCount(),
        this.isFogLockBypassed(),
      );
      snap.interactPrompt = this.scratchFogPrompt;
    } else if (rawPrompt?.kind === 'summoner') {
      this.scratchSummonerPrompt.labelRu = this.summonerState.phantomSummoned
        ? 'Фантом уже призван'
        : 'Призвать фантома';
      snap.interactPrompt = this.scratchSummonerPrompt;
    } else {
      snap.interactPrompt = rawPrompt;
    }
    snap.hintMessageRu = this.hintRemainingSec > 0 ? this.hintMessageRu : null;

    const telemetry = this.boss.getTelemetry();
    snap.bossVisible = telemetry.state !== 'DORMANT';
    snap.bossHp = telemetry.hp;
    snap.bossMaxHp = telemetry.maxHp;
    snap.bossPhase = telemetry.phase;
    snap.gamePhase = this.gamePhase;

    this.hud.update(snap, dt);
  }

  private updateDebug(): void {
    if (!this.debugOverlay.isEnabled()) return;

    const telemetry = this.boss.getTelemetry();
    const snap = this.debugSnapshot;
    snap.fps = this.currentFps;
    snap.activeDynamicLights = this.renderer.getActiveDynamicLightCount();
    snap.bossTelemetry = telemetry;
    snap.playerPos.x = this.player.position.x;
    snap.playerPos.y = this.player.position.y;
    snap.playerPos.z = this.player.position.z;
    snap.playerState = this.player.state;
    snap.bloomEnabled = this.renderer.isBloomEnabled();
    snap.showHitboxes = true;

    this.buildDebugHitboxes(telemetry);
    this.debugOverlay.update(snap, this.debugHitboxes);
  }

  private buildDebugHitboxes(telemetry: BossTelemetry): void {
    const hitboxes = this.debugHitboxes;
    hitboxes.length = 0;

    hitboxes.push({
      id: 'player',
      kind: 'cylinder',
      x: this.player.position.x,
      z: this.player.position.z,
      radius: PLAYER_CONSTANTS.RADIUS,
      height: 1.8,
      colorHex: 0x6fd0ff,
    });

    for (let i = 0; i < this.enemies.length; i++) {
      const enemy = this.enemies[i];
      if (!enemy || !enemy.isAlive()) continue;
      hitboxes.push({
        id: `enemy:${enemy.id}`,
        kind: 'cylinder',
        x: enemy.position.x,
        z: enemy.position.z,
        radius: enemy.config.radius,
        height: enemy.config.height,
        colorHex: 0xff9a5a,
      });
    }

    if (this.boss.isAlive()) {
      hitboxes.push({
        id: 'boss',
        kind: 'cylinder',
        x: this.boss.position.x,
        z: this.boss.position.z,
        radius: BOSS_CONSTANTS.RADIUS,
        height: BOSS_CONSTANTS.HEIGHT,
        colorHex: 0xff4343,
      });
    }

    const playerAttack = this.player.getActiveAttack();
    if (playerAttack) {
      hitboxes.push({
        id: 'player_attack',
        kind: 'arc',
        x: playerAttack.origin.x,
        z: playerAttack.origin.z,
        radius: playerAttack.def.reach,
        yaw: playerAttack.yaw,
        arcDeg: playerAttack.def.arcDeg,
        colorHex: 0x90e0ff,
      });
    }

    for (let i = 0; i < this.enemies.length; i++) {
      const enemy = this.enemies[i];
      if (!enemy) continue;
      const enemyAttack = enemy.getActiveAttack();
      if (!enemyAttack) continue;
      hitboxes.push({
        id: `enemy_attack:${enemyAttack.enemyId}`,
        kind: 'arc',
        x: enemyAttack.origin.x,
        z: enemyAttack.origin.z,
        radius: enemyAttack.reach,
        yaw: enemyAttack.yaw,
        arcDeg: enemyAttack.arcDeg,
        colorHex: 0xffa050,
      });
    }

    const beltActive = telemetry.activeAttack === 'BELT_AOE_SLAM';
    const bossHit = this.boss.getActiveHit();
    if (bossHit && !(beltActive && bossHit.attack === 'BELT_AOE_SLAM')) {
      hitboxes.push({
        id: `boss_attack:${bossHit.attack}`,
        kind: 'arc',
        x: bossHit.origin.x,
        z: bossHit.origin.z,
        radius: bossHit.reach,
        yaw: bossHit.yaw,
        arcDeg: bossHit.arcDeg,
        colorHex: 0xff6a3a,
      });
    }

    if (beltActive) {
      const arcDeg =
        telemetry.phase === 2
          ? BOSS_CONSTANTS.BELT_SLAM.P2_ARC_DEG
          : BOSS_CONSTANTS.BELT_SLAM.P1_ARC_DEG;
      hitboxes.push({
        id: 'boss_belt_aoe',
        kind: 'arc',
        x: this.boss.position.x,
        z: this.boss.position.z,
        radius: BOSS_CONSTANTS.BELT_SLAM.RADIUS,
        yaw: this.boss.yaw,
        arcDeg,
        colorHex: 0xff2a2a,
      });
    }
  }
}
