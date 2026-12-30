/**
 * Shared pure-TypeScript domain contracts for the game.
 * This module must not import Three.js or touch the DOM so Vitest can run in Node.
 */

export interface Vec2 {
  x: number;
  z: number;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export type RngFn = () => number;

export type WeaponId = 'sword' | 'hammer';

export type AttackKind = 'light' | 'heavy';

export interface WeaponAttackDef {
  readonly damage: number;
  readonly staminaCost: number;
  readonly reach: number;
  readonly arcDeg: number;
  readonly windupSec: number;
  readonly activeSec: number;
  readonly recoverySec: number;
  readonly poiseDamage: number;
  readonly guardBreaksShield: boolean;
  readonly forwardImpulse: number;
  readonly hitstopMs: number;
}

export interface WeaponConfig {
  readonly id: WeaponId;
  readonly nameRu: string;
  readonly lightCombo: readonly WeaponAttackDef[];
  readonly heavy: WeaponAttackDef;
  readonly trailColorHex: number;
}

export type PlayerActionState =
  | 'IDLE'
  | 'MOVE'
  | 'SPRINT'
  | 'ROLL'
  | 'ATTACK_LIGHT'
  | 'ATTACK_HEAVY'
  | 'HEAL'
  | 'STAGGERED'
  | 'DEAD';

export type EnemyArchetype = 'guard' | 'fast' | 'shield' | 'elite';

export type EnemyFSMState =
  | 'IDLE'
  | 'AGGRO'
  | 'CHASE'
  | 'WINDUP'
  | 'ACTIVE'
  | 'RECOVERY'
  | 'STAGGERED'
  | 'DEAD';

export type BossAttackId =
  | 'BELT_AOE_SLAM'
  | 'PUNISH_WHIP_LUNGE'
  | 'CLOSE_SWIPE'
  | 'DOUBLE_SLASH'
  | 'CLEAVER_FINISHER'
  | 'GAP_CLOSER'
  | 'BACKSTEP_RETREAT'
  | 'MAGIC_SPEARS'
  | 'MAGIC_PILLARS'
  | 'PHASE2_TRANSITION';

export type BossAIState = 'DORMANT' | 'IDLE' | 'CHASE' | 'STRAFE' | 'ATTACK' | 'STAGGERED' | 'DEAD';

export type BeltSlamPhase =
  | 'NONE'
  | 'WINDUP'
  | 'RANDOM_HOLD'
  | 'SNAP_TELL'
  | 'STRIKE'
  | 'REVERSE_WINDUP'
  | 'REVERSE_STRIKE'
  | 'RECOVERY';

export interface HealPunishLogEntry {
  readonly roll: number;
  readonly triggered: boolean;
  readonly formatted: string;
  readonly timestampSec: number;
}

export interface BossTelemetry {
  readonly hp: number;
  readonly maxHp: number;
  readonly phase: 1 | 2;
  readonly state: BossAIState;
  readonly activeAttack: BossAttackId | null;
  readonly beltPhase: BeltSlamPhase;
  readonly currentHoldSec: number;
  readonly holdElapsedSec: number;
  readonly lastHealPunish: HealPunishLogEntry | null;
  readonly poise: number;
  readonly maxPoise: number;
}

export interface AABBCollider {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly maxY?: number;
}

export interface CylinderCollider {
  readonly x: number;
  readonly z: number;
  readonly radius: number;
  readonly height?: number;
}

export interface ArenaCircleCollider {
  readonly centerX: number;
  readonly centerZ: number;
  readonly radius: number;
}

export interface WorldColliders {
  aabbs: readonly AABBCollider[];
  cylinders: readonly CylinderCollider[];
  arena: ArenaCircleCollider;
  fogGateClosed: boolean;
  fogGateCollider: AABBCollider | null;
}

export type InteractableKind = 'bonfire' | 'weapon_rack' | 'fog_gate' | 'summoner';

export interface InteractPrompt {
  readonly kind: InteractableKind;
  readonly labelRu: string;
}

export type GamePhase = 'TITLE' | 'PLAYING' | 'PAUSED' | 'YOU_DIED' | 'VICTORY';

export interface SettingsState {
  bloomEnabled: boolean;
  muted: boolean;
  masterVolume: number;
  mouseSensitivity: number;
}

export interface LockOnScreen {
  readonly x: number;
  readonly y: number;
  readonly visible: boolean;
}

export interface HudSnapshot {
  readonly hp: number;
  readonly maxHp: number;
  readonly stamina: number;
  readonly maxStamina: number;
  readonly estusCharges: number;
  readonly maxEstus: number;
  readonly activeWeapon: WeaponId;
  readonly souls: number;
  readonly lockOnScreen: LockOnScreen | null;
  readonly interactPrompt: InteractPrompt | null;
  readonly bossVisible: boolean;
  readonly bossNameRu: string;
  readonly bossHp: number;
  readonly bossMaxHp: number;
  readonly bossPhase: 1 | 2;
  readonly gamePhase: GamePhase;
  readonly hintMessageRu: string | null;
}

export interface DebugSnapshot {
  readonly fps: number;
  readonly activeDynamicLights: number;
  readonly bossTelemetry: BossTelemetry;
  readonly playerPos: Vec3;
  readonly playerState: PlayerActionState;
  readonly bloomEnabled: boolean;
  readonly showHitboxes: boolean;
}

export interface DamagePayload {
  readonly amount: number;
  readonly poiseDamage: number;
  readonly guardBreaksShield: boolean;
  readonly knockback: number;
  readonly hitstopMs: number;
  readonly sourcePos: Vec3;
  readonly targetPos: Vec3;
  readonly weaponId?: WeaponId;
  readonly isHeavy?: boolean;
}
