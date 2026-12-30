import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  PLAYER_CONSTANTS,
  WEAPON_CONFIGS,
  angleDiff,
  clamp,
  clampDelta,
  lerp,
  normalizeAngle,
} from '../core/constants';
import type {
  AttackKind,
  DamagePayload,
  PlayerActionState,
  Vec2,
  Vec3,
  WeaponAttackDef,
  WeaponId,
} from '../core/types';
import type { EventBus } from '../core/events';
import type { InputAction, InputManager } from '../core/input';
import type { ThirdPersonCamera } from '../core/camera';
import type { MaterialLibrary } from '../graphics/materials';
import { cloneRiggedCharacter, type RiggedCharacterInstance } from '../graphics/assets';
import { RibbonTrail } from '../graphics/ribbonTrail';
import {
  canEarlyCancelAttack,
  consumeNextComboIndex,
  consumeStamina,
  createComboChainState,
  createEstusState,
  createStaminaState,
  getWeaponAttackDef,
  isRollInvulnerable,
  resetComboChain,
  startEstus,
  tickComboChain,
  tickEstus,
  tickStamina,
} from '../combat/weapons';
import type { ComboChainState } from '../combat/weapons';

/**
 * Player knight: sculpted procedural armour, 4-segment hinged cloak, dodge-only
 * state machine, stamina/Estus rules, weapon swaps, hitbox descriptors and
 * world-space ribbon trails. All hot-path math reuses scratch objects.
 */

export type MoveResolveFn = (
  currentPos: Vec3,
  desiredPos: Vec3,
  radius: number,
  out: Vec3,
) => void;

export interface ActivePlayerAttack {
  readonly attackId: number;
  readonly weaponId: WeaponId;
  readonly kind: AttackKind;
  readonly def: WeaponAttackDef;
  readonly origin: Vec3;
  readonly yaw: number;
}

const TWO_PI = Math.PI * 2;
const HALF_PI = Math.PI / 2;
const QUARTER_PI = Math.PI / 4;
const BLOOD_TINT_SEC = 2.4;
const STAGGER_BASE_SEC = 0.42;
const STAGGER_HEAVY_SEC = 0.62;
const FOOTSTEP_WALK_SEC = 0.44;
const FOOTSTEP_SPRINT_SEC = 0.3;
const GLTF_FADE_SEC = 0.14;
const GLTF_SNAPPY_FADE_SEC = 0.07;
const GLTF_PLAYER_HEIGHT = 1.82;
const GLTF_ROLL_PIVOT_REST_Y = 0.85;
const GLTF_ROLL_TUCK_OFFSET = 0.32;
const GLTF_ROLL_TUMBLE_PORTION = 0.78;

const ALL_ACTIONS: readonly InputAction[] = ['ROLL', 'ATTACK_LIGHT', 'HEAL'];

function isLowerBodyTrack(trackName: string): boolean {
  const dotIdx = trackName.lastIndexOf('.');
  const nodeName = (dotIdx >= 0 ? trackName.slice(0, dotIdx) : trackName).toLowerCase();
  return (
    nodeName.includes('hips') ||
    nodeName.includes('upleg') ||
    nodeName.includes('leftleg') ||
    nodeName.includes('rightleg') ||
    nodeName.includes('foot') ||
    nodeName.includes('toebase') ||
    nodeName.includes('toe_end')
  );
}

function filterClipTracks(
  clip: THREE.AnimationClip | null,
  name: string,
  predicate: (trackName: string) => boolean,
): THREE.AnimationClip | null {
  if (!clip) return null;
  const tracks = clip.tracks.filter((track) => predicate(track.name));
  if (tracks.length === 0) return null;
  return new THREE.AnimationClip(name, clip.duration, tracks);
}

function ease01(value: number): number {
  const t = clamp(value, 0, 1);
  return t * t * (3 - 2 * t);
}

function damp(current: number, target: number, rate: number, step: number): number {
  if (step <= 0) return target;
  const factor = 1 - Math.exp(-rate * step);
  return current + (target - current) * factor;
}

function attackPoseValue(
  base: number,
  windup: number,
  active: number,
  elapsed: number,
  w: number,
  a: number,
  r: number,
): number {
  if (elapsed < w) {
    const t = w > 0 ? ease01(elapsed / w) : 1;
    return base + (windup - base) * t;
  }
  if (elapsed < w + a) {
    const t = a > 0 ? ease01((elapsed - w) / a) : 1;
    return windup + (active - windup) * t;
  }
  const t = r > 0 ? ease01((elapsed - w - a) / r) : 1;
  return active + (base - active) * t;
}

export class Player {
  readonly group = new THREE.Group();
  readonly position: Vec3;
  readonly stamina = createStaminaState();
  readonly estus = createEstusState();
  readonly trail: RibbonTrail;

  hp: number = PLAYER_CONSTANTS.MAX_HP;
  maxHp: number = PLAYER_CONSTANTS.MAX_HP;
  state: PlayerActionState = 'IDLE';
  weaponId: WeaponId;
  yaw = Math.PI;

  private readonly events: EventBus;

  // ---------------------------------------------------------------------------
  // Rig groups
  // ---------------------------------------------------------------------------
  private readonly rollPivot = new THREE.Group();
  private readonly bodyRoot = new THREE.Group();
  private readonly torsoPivot = new THREE.Group();
  private readonly headGroup = new THREE.Group();
  private readonly shoulderL = new THREE.Group();
  private readonly shoulderR = new THREE.Group();
  private readonly elbowL = new THREE.Group();
  private readonly elbowR = new THREE.Group();
  private readonly handL = new THREE.Group();
  private readonly handR = new THREE.Group();
  private readonly legL = new THREE.Group();
  private readonly legR = new THREE.Group();
  private readonly kneeL = new THREE.Group();
  private readonly kneeR = new THREE.Group();
  private readonly cloakRoot = new THREE.Group();
  private readonly cloakPivots: THREE.Group[] = [];
  private readonly swordGroup = new THREE.Group();
  private readonly hammerGroup = new THREE.Group();
  private readonly estusFlask = new THREE.Group();
  private estusLiquidMaterial: THREE.MeshStandardMaterial | null = null;

  private readonly swordBaseAnchor = new THREE.Object3D();
  private readonly swordTipAnchor = new THREE.Object3D();
  private readonly hammerBaseAnchor = new THREE.Object3D();
  private readonly hammerTipAnchor = new THREE.Object3D();

  private readonly swordBladeMaterial: THREE.MeshStandardMaterial;
  private readonly hammerHeadMaterial: THREE.MeshStandardMaterial;
  private readonly visorMaterial: THREE.MeshStandardMaterial;
  private readonly swordBaseColor = new THREE.Color(0x8f9cab);
  private readonly hammerBaseColor = new THREE.Color(0x5d646f);
  private readonly bloodColor = new THREE.Color(0x5c0a0e);
  private readonly bloodEmissive = new THREE.Color(0x6e0c10);
  private readonly zeroColor = new THREE.Color(0x000000);

  private readonly ownedGeometries: THREE.BufferGeometry[] = [];
  private readonly ownedMaterials: THREE.Material[] = [];

  // Optional rigged GLTF character (procedural knight remains the fallback).
  private gltfRig: RiggedCharacterInstance | null = null;
  private gltfRollPivot: THREE.Group | null = null;
  private gltfAction: THREE.AnimationAction | null = null;
  private gltfActionKey = '';
  private gltfLegAction: THREE.AnimationAction | null = null;
  private gltfLegKey = '';
  private gltfDrinkUpperClip: THREE.AnimationClip | null = null;
  private gltfLegClips: {
    idle: THREE.AnimationClip | null;
    walk: THREE.AnimationClip | null;
    strafeLeft: THREE.AnimationClip | null;
    strafeRight: THREE.AnimationClip | null;
  } = { idle: null, walk: null, strafeLeft: null, strafeRight: null };
  private gltfOneShotSeq = 0;

  // ---------------------------------------------------------------------------
  // State machine fields
  // ---------------------------------------------------------------------------
  private readonly comboChain: ComboChainState = createComboChainState();
  private stateElapsed = 0;
  private rollDirX = 0;
  private rollDirZ = 0;
  private attackKind: AttackKind = 'light';
  private attackDef: WeaponAttackDef = getWeaponAttackDef('sword', 'light', 0);
  private attackComboIndex = 0;
  private attackIdCounter = 0;
  private attackHasActive = false;
  private readonly activeAttackSnapshot: {
    attackId: number;
    weaponId: WeaponId;
    kind: AttackKind;
    def: WeaponAttackDef;
    origin: Vec3;
    yaw: number;
  } = {
    attackId: 0,
    weaponId: 'sword',
    kind: 'light',
    def: getWeaponAttackDef('sword', 'light', 0),
    origin: { x: 0, y: 0, z: 0 },
    yaw: 0,
  };

  private knockbackDirX = 0;
  private knockbackDirZ = 0;
  private knockbackSpeed = 0;
  private staggerDuration = STAGGER_BASE_SEC;

  private bloodTimer = 0;
  private lastBloodAmount = -1;
  private tintedBlade: WeaponId | null = null;

  private walkPhase = 0;
  private walkBlend = 0;
  private moveLocalF = 1;
  private moveLocalL = 0;
  private moveLockedOn = false;
  private healMoving = false;
  private gltfLocomotionYaw = 0;
  private cloakSway = 0.12;
  private cloakTuck = 0;
  private animTime = 0;
  private footstepTimer = 0;

  // Reused scratch data (zero per-frame allocations).
  private readonly scratchForward: Vec2 = { x: 0, z: 1 };
  private readonly scratchRight: Vec2 = { x: 1, z: 0 };
  private readonly scratchDesired: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly scratchResolved: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly v3Base = new THREE.Vector3();

  constructor(
    materials: MaterialLibrary,
    events: EventBus,
    initialWeapon: WeaponId = 'sword',
    initialPos: Vec3 = { x: 0, y: 0, z: 0 },
  ) {
    this.events = events;
    this.weaponId = initialWeapon === 'hammer' ? 'hammer' : 'sword';

    this.group.name = 'PlayerKnight';
    const px = Number.isFinite(initialPos.x) ? initialPos.x : 0;
    const py = Number.isFinite(initialPos.y) ? initialPos.y : 0;
    const pz = Number.isFinite(initialPos.z) ? initialPos.z : 0;
    this.position = { x: px, y: py, z: pz };
    this.group.position.set(px, py, pz);
    this.group.rotation.y = this.yaw;

    this.swordBladeMaterial = materials.wornSteel.clone();
    this.swordBladeMaterial.name = 'PlayerSwordBlade';
    this.swordBladeMaterial.color.copy(this.swordBaseColor);
    this.swordBladeMaterial.metalness = 0.86;
    this.swordBladeMaterial.roughness = 0.34;

    this.hammerHeadMaterial = materials.darkSteel.clone();
    this.hammerHeadMaterial.name = 'PlayerHammerHead';
    this.hammerHeadMaterial.color.copy(this.hammerBaseColor);
    this.hammerHeadMaterial.metalness = 0.85;
    this.hammerHeadMaterial.roughness = 0.4;

    this.visorMaterial = materials.darkSteel.clone();
    this.visorMaterial.name = 'PlayerVisorSlit';
    this.visorMaterial.color.setHex(0x040508);
    this.visorMaterial.metalness = 0.4;
    this.visorMaterial.roughness = 0.3;
    this.ownedMaterials.push(
      this.swordBladeMaterial,
      this.hammerHeadMaterial,
      this.visorMaterial,
    );

    this.buildKnight(materials);
    this.updateWeaponVisibility();

    this.trail = new RibbonTrail(WEAPON_CONFIGS[this.weaponId].trailColorHex);
    this.trail.setActive(false);
    this.trail.mesh.visible = false;
  }

  // ---------------------------------------------------------------------------
  // Public combat API
  // ---------------------------------------------------------------------------
  getActiveAttack(): ActivePlayerAttack | null {
    if (!this.attackHasActive) return null;
    if (this.state !== 'ATTACK_LIGHT' && this.state !== 'ATTACK_HEAVY') return null;
    return this.activeAttackSnapshot;
  }

  swapWeapon(id: WeaponId): boolean {
    if (id !== 'sword' && id !== 'hammer') return false;
    if (id === this.weaponId) return false;
    if (!this.canSwapWeapon()) return false;

    this.weaponId = id;
    this.updateWeaponVisibility();
    this.trail.setColor(WEAPON_CONFIGS[id].trailColorHex);
    this.trail.clear();
    this.trail.setActive(false);
    resetComboChain(this.comboChain);
    this.resetBloodTint();
    this.events.emit('WEAPON_SWAPPED', { weaponId: id });
    return true;
  }

  notifyHitLanded(): void {
    // Keep weapon steel PBR clean (removed V1 emissive red blade tint).
  }

  takeDamage(payload: DamagePayload): boolean {
    if (this.state === 'DEAD' || this.hp <= 0) return false;
    if (this.state === 'ROLL' && isRollInvulnerable(this.stateElapsed)) return false;

    const amount = Number.isFinite(payload.amount) ? Math.max(0, payload.amount) : 0;
    this.hp = clamp(this.hp - amount, 0, this.maxHp);

    // Interrupt telegraphed actions.
    this.attackHasActive = false;
    this.trail.setActive(false);
    this.trail.clear();
    resetComboChain(this.comboChain);
    if (this.estus.active) this.estus.active = false;
    this.healMoving = false;

    const sourceX = Number.isFinite(payload.sourcePos.x) ? payload.sourcePos.x : this.position.x;
    const sourceZ = Number.isFinite(payload.sourcePos.z) ? payload.sourcePos.z : this.position.z;
    let dx = this.position.x - sourceX;
    let dz = this.position.z - sourceZ;
    const dist = Math.hypot(dx, dz);
    if (dist > 1e-4) {
      dx /= dist;
      dz /= dist;
    } else {
      dx = -Math.sin(this.yaw);
      dz = -Math.cos(this.yaw);
    }
    this.knockbackDirX = dx;
    this.knockbackDirZ = dz;
    this.knockbackSpeed =
      Number.isFinite(payload.knockback) && payload.knockback > 0
        ? Math.min(payload.knockback, 30)
        : 0;
    this.staggerDuration = payload.isHeavy ? STAGGER_HEAVY_SEC : STAGGER_BASE_SEC;

    this.events.emit('PLAYER_DAMAGED', payload);

    if (this.hp <= 0) {
      this.hp = 0;
      this.state = 'DEAD';
      this.stateElapsed = 0;
      this.knockbackSpeed = 0;
      this.gltfOneShotSeq += 1;
      this.events.emit('PLAYER_DIED', {
        position: { x: this.position.x, y: this.position.y, z: this.position.z },
      });
    } else {
      this.state = 'STAGGERED';
      this.stateElapsed = 0;
      this.gltfOneShotSeq += 1;
    }
    return true;
  }

  resetAtBonfire(pos: Vec3): void {
    const px = Number.isFinite(pos.x) ? pos.x : 0;
    const py = Number.isFinite(pos.y) ? pos.y : 0;
    const pz = Number.isFinite(pos.z) ? pos.z : 0;
    this.position.x = px;
    this.position.y = py;
    this.position.z = pz;
    this.group.position.set(px, py, pz);
    this.yaw = Math.PI;
    this.group.rotation.y = Math.PI;

    this.hp = PLAYER_CONSTANTS.MAX_HP;
    this.maxHp = PLAYER_CONSTANTS.MAX_HP;
    this.stamina.current = PLAYER_CONSTANTS.MAX_STAMINA;
    this.stamina.max = PLAYER_CONSTANTS.MAX_STAMINA;
    this.stamina.regenDelayTimer = 0;

    this.estus.charges = PLAYER_CONSTANTS.ESTUS_MAX_CHARGES;
    this.estus.maxCharges = PLAYER_CONSTANTS.ESTUS_MAX_CHARGES;
    this.estus.active = false;
    this.estus.elapsedSec = 0;
    this.estus.healApplied = false;

    this.state = 'IDLE';
    this.stateElapsed = 0;
    this.attackHasActive = false;
    resetComboChain(this.comboChain);
    this.knockbackSpeed = 0;
    this.footstepTimer = 0;
    this.walkBlend = 0;
    this.walkPhase = 0;
    this.moveLocalF = 1;
    this.moveLocalL = 0;
    this.moveLockedOn = false;
    this.healMoving = false;
    this.gltfLocomotionYaw = 0;
    this.cloakTuck = 0;
    this.cloakSway = 0.12;
    this.trail.setActive(false);
    this.trail.clear();
    this.resetBloodTint();
    if (this.gltfRollPivot) {
      this.gltfRollPivot.rotation.set(0, 0, 0);
      this.gltfRollPivot.position.set(0, GLTF_ROLL_PIVOT_REST_Y, 0);
    }
    this.resetGltfAnimation();
    this.updateVisuals(0, false, 0, false);
    this.updateWeaponVisibility();
  }

  /**
   * Drive a slow, solemn walking animation and footsteps during scripted
   * Souls-style fog-gate traversal without consuming player input or stamina.
   * Pass `speed <= 0` when the traversal completes to return cleanly to IDLE.
   */
  stepCinematicWalk(dt: number, speed: number): void {
    const step = clampDelta(dt);
    const moving = Number.isFinite(speed) && speed > 0.05;
    this.state = moving ? 'MOVE' : 'IDLE';
    this.stateElapsed = 0;
    this.attackHasActive = false;
    this.trail.setActive(false);
    this.trail.clear();
    this.estusFlask.visible = false;
    this.moveLocalF = 1;
    this.moveLocalL = 0;
    this.moveLockedOn = false;
    this.healMoving = false;
    this.gltfLocomotionYaw = 0;

    if (moving && step > 0) {
      const animStep = step * 0.65;
      this.walkPhase = (this.walkPhase + animStep * 5.2) % TWO_PI;
      this.footstepTimer -= step;
      if (this.footstepTimer <= 0) {
        this.footstepTimer = 0.62;
        this.events.emit('PLAYER_FOOTSTEP', {
          position: { x: this.position.x, y: this.position.y, z: this.position.z },
          sprinting: false,
        });
      }
      this.updateVisuals(animStep, true, speed, false);
    } else {
      this.footstepTimer = 0.25;
      this.updateVisuals(step, false, 0, false);
    }
  }

  /**
   * Pose the player helplessly during the summoner-trap execution cutscene
   * (stunned idle/hit-heavy pose, hoisted upward during the throat grab).
   */
  stepExecutionVictim(dt: number, liftY: number, faceYaw: number): void {
    const step = clampDelta(dt);
    this.state = 'STAGGERED';
    this.stateElapsed = 0;
    this.attackHasActive = false;
    this.estusFlask.visible = false;
    this.yaw = normalizeAngle(faceYaw);
    this.position.y = Math.max(0, Number.isFinite(liftY) ? liftY : 0);
    this.updateGroupTransform();
    this.updateVisuals(step, false, 0, false);
    this.group.updateMatrixWorld(true);
  }

  /**
   * Guaranteed fatal execution hit for the summoner-trap cutscene: bypasses
   * roll i-frames and any dev god-mode flag, emitting the standard PLAYER_DIED
   * event so YOU DIED / souls loss / respawn run identically to normal death.
   */
  forceExecutionKill(sourcePos: Vec3): void {
    if (this.state === 'DEAD' || this.hp <= 0) return;
    const fatalAmount = Math.max(this.maxHp, this.hp, 100);
    this.hp = 0;
    this.attackHasActive = false;
    this.trail.setActive(false);
    this.trail.clear();
    resetComboChain(this.comboChain);
    if (this.estus.active) this.estus.active = false;
    this.healMoving = false;
    this.knockbackSpeed = 0;
    this.state = 'DEAD';
    this.stateElapsed = 0;
    this.gltfOneShotSeq += 1;

    this.events.emit('PLAYER_DAMAGED', {
      amount: fatalAmount,
      poiseDamage: 0,
      guardBreaksShield: false,
      knockback: 0,
      hitstopMs: 85,
      sourcePos: { x: sourcePos.x, y: sourcePos.y, z: sourcePos.z },
      targetPos: { x: this.position.x, y: this.position.y, z: this.position.z },
      weaponId: undefined,
      isHeavy: true,
    });
    this.events.emit('PLAYER_DIED', {
      position: { x: this.position.x, y: this.position.y, z: this.position.z },
    });
  }

  /**
   * Advance player simulation + animation for one frame. `dt` is clamped to
   * `<= 0.05`; all movement resolves through `resolveMove` when supplied.
   */
  update(
    dt: number,
    input: InputManager,
    camera: ThirdPersonCamera,
    lockedTargetPos: Vec3 | null | undefined,
    resolveMove?: MoveResolveFn | null,
  ): void {
    const step = clampDelta(dt);
    input.update(step);

    const swapRequest = input.consumeWeaponSwap();
    if (swapRequest) {
      this.swapWeapon(swapRequest);
    }

    if (this.state === 'DEAD') {
      this.stateElapsed += step;
      this.updateVisuals(step, false, 0, false);
      this.updateBloodTint(step);
      this.updateGroupTransform();
      this.group.updateMatrixWorld(true);
      this.trail.setActive(false);
      this.trail.update(step);
      return;
    }

    const axes = input.getMoveAxes();
    const axisX = Number.isFinite(axes.x) ? axes.x : 0;
    const axisY = Number.isFinite(axes.y) ? axes.y : 0;

    const camForward = camera.getForwardXZ(this.scratchForward);
    const camRight = camera.getRightXZ(this.scratchRight);
    let moveX = camForward.x * axisY + camRight.x * axisX;
    let moveZ = camForward.z * axisY + camRight.z * axisX;
    const moveLen = Math.hypot(moveX, moveZ);
    const hasMove = moveLen > 1e-4;
    if (hasMove) {
      moveX /= moveLen;
      moveZ /= moveLen;
    } else {
      moveX = 0;
      moveZ = 0;
    }

    let hasLockedTarget = false;
    let lockYaw = this.yaw;
    if (lockedTargetPos) {
      const lx = lockedTargetPos.x - this.position.x;
      const lz = lockedTargetPos.z - this.position.z;
      if (
        Number.isFinite(lx) &&
        Number.isFinite(lz) &&
        Math.hypot(lx, lz) > 1e-4
      ) {
        hasLockedTarget = true;
        lockYaw = Math.atan2(lx, lz);
      }
    }

    let movingVisual = false;
    let walkingForSteps = false;
    let speedVisual = 0;
    let sprintingNow = false;
    const stateAtStart = this.state;

    switch (this.state) {
      case 'IDLE':
      case 'MOVE':
      case 'SPRINT': {
        tickComboChain(this.comboChain, step);
        const action = input.consumeBufferedAction(ALL_ACTIONS);
        const started =
          action !== null &&
          this.executeBufferedAction(
            action,
            moveX,
            moveZ,
            hasMove,
            hasLockedTarget,
            lockYaw,
            stateAtStart,
          );

        if (started) {
          // New action begins next frame.
          break;
        }

        if (hasMove) {
          const canSprint = input.isSprinting() && this.stamina.current > 0;
          sprintingNow = canSprint;
          speedVisual = canSprint ? PLAYER_CONSTANTS.SPRINT_SPEED : PLAYER_CONSTANTS.WALK_SPEED;
          this.state = canSprint ? 'SPRINT' : 'MOVE';
          this.applyDisplacement(moveX * speedVisual * step, moveZ * speedVisual * step, resolveMove);
          movingVisual = true;
          walkingForSteps = true;
        } else {
          this.state = 'IDLE';
        }

        if (hasLockedTarget) {
          this.faceYaw(lockYaw, step, 14);
        } else if (hasMove) {
          this.faceYaw(Math.atan2(moveX, moveZ), step, 15);
        }

        if (hasMove && hasLockedTarget) {
          const sinY = Math.sin(this.yaw);
          const cosY = Math.cos(this.yaw);
          this.moveLocalF = moveX * sinY + moveZ * cosY;
          this.moveLocalL = moveX * cosY - moveZ * sinY;
          this.moveLockedOn = true;
        } else {
          this.moveLocalF = 1;
          this.moveLocalL = 0;
          this.moveLockedOn = false;
        }
        break;
      }

      case 'ROLL': {
        this.stateElapsed += step;
        const progress = clamp(this.stateElapsed / PLAYER_CONSTANTS.ROLL_TOTAL_SEC, 0, 1);
        speedVisual = PLAYER_CONSTANTS.ROLL_SPEED * (1 - 0.62 * progress);
        this.applyDisplacement(
          this.rollDirX * speedVisual * step,
          this.rollDirZ * speedVisual * step,
          resolveMove,
        );
        movingVisual = true;
        if (hasLockedTarget) {
          this.yaw = normalizeAngle(lockYaw);
        }

        if (this.stateElapsed >= PLAYER_CONSTANTS.ROLL_TOTAL_SEC) {
          this.stateElapsed = 0;
          this.state = 'IDLE';
          const next = input.consumeBufferedAction(ALL_ACTIONS);
          if (next) {
            this.executeBufferedAction(
              next,
              moveX,
              moveZ,
              hasMove,
              hasLockedTarget,
              lockYaw,
              'ROLL',
            );
          }
        }
        break;
      }

      case 'ATTACK_LIGHT':
      case 'ATTACK_HEAVY': {
        this.stateElapsed += step;
        const def = this.attackDef;
        const activeStart = def.windupSec;
        const activeEnd = def.windupSec + def.activeSec;
        const total = activeEnd + def.recoverySec;

        if (hasLockedTarget && this.stateElapsed < activeStart) {
          this.faceYaw(lockYaw, step, 12);
        }

        if (this.stateElapsed < activeEnd) {
          // Match the physical forward step-lunge (smooth ease, zero skate at windup start/end).
          const lungeStart = activeStart * 0.35;
          const lungeLen = Math.max(activeEnd - lungeStart, 0.05);
          const prevU = clamp((this.stateElapsed - step - lungeStart) / lungeLen, 0, 1);
          const currU = clamp((this.stateElapsed - lungeStart) / lungeLen, 0, 1);
          const stepFrac = ease01(currU) - ease01(prevU);
          if (stepFrac > 0) {
            const dist = def.forwardImpulse * stepFrac;
            this.applyDisplacement(
              Math.sin(this.yaw) * dist,
              Math.cos(this.yaw) * dist,
              resolveMove,
            );
            speedVisual = step > 0 ? dist / step : 0;
          }
        }

        if (this.stateElapsed >= activeStart && this.stateElapsed < activeEnd) {
          this.attackHasActive = true;
          const snap = this.activeAttackSnapshot;
          snap.attackId = this.attackIdCounter;
          snap.weaponId = this.weaponId;
          snap.kind = this.attackKind;
          snap.def = def;
          snap.origin.x = this.position.x;
          snap.origin.y = this.position.y;
          snap.origin.z = this.position.z;
          snap.yaw = this.yaw;
          this.trail.setActive(false);
        } else {
          this.attackHasActive = false;
          this.trail.setActive(false);
        }

        if (this.stateElapsed < total) {
          const comboLength = WEAPON_CONFIGS[this.weaponId].lightCombo.length;
          const isFinisher =
            this.attackKind === 'heavy' || this.attackComboIndex >= comboLength - 1;

          // Crisp combo chaining out of late recovery on Hits 1 & 2.
          if (canEarlyCancelAttack(this.stateElapsed, def, 'ATTACK_LIGHT', isFinisher)) {
            const nextAttack = input.consumeBufferedAction(['ATTACK_LIGHT']);
            if (nextAttack) {
              this.attackHasActive = false;
              this.trail.setActive(false);
              this.trail.clear();
              const started = this.executeBufferedAction(
                nextAttack,
                moveX,
                moveZ,
                hasMove,
                hasLockedTarget,
                lockYaw,
                stateAtStart,
              );
              if (started) {
                break;
              }
            }
          }

          // Souls roll-cancel out of late recovery (including the Hit 3 finisher).
          if (canEarlyCancelAttack(this.stateElapsed, def, 'ROLL', isFinisher)) {
            const nextRoll = input.consumeBufferedAction(['ROLL']);
            if (nextRoll) {
              this.attackHasActive = false;
              this.trail.setActive(false);
              this.trail.clear();
              const started = this.executeBufferedAction(
                nextRoll,
                moveX,
                moveZ,
                hasMove,
                hasLockedTarget,
                lockYaw,
                stateAtStart,
              );
              if (started) {
                break;
              }
            }
          }
        }

        if (this.stateElapsed >= total) {
          this.attackHasActive = false;
          this.trail.setActive(false);
          this.state = 'IDLE';
          this.stateElapsed = 0;
          const previous = stateAtStart;
          const next = input.consumeBufferedAction(ALL_ACTIONS);
          if (next) {
            this.executeBufferedAction(
              next,
              moveX,
              moveZ,
              hasMove,
              hasLockedTarget,
              lockYaw,
              previous,
            );
          }
        }
        break;
      }

      case 'HEAL': {
        this.stateElapsed += step;
        const result = tickEstus(this.estus, step);
        if (result.healedAmount > 0) {
          this.hp = clamp(this.hp + result.healedAmount, 0, this.maxHp);
          this.events.emit('HEAL_APPLIED', {
            amount: result.healedAmount,
            hpAfter: this.hp,
          });
        }

        if (hasMove) {
          speedVisual = PLAYER_CONSTANTS.WALK_SPEED * PLAYER_CONSTANTS.ESTUS_MOVE_SPEED_MULT;
          this.applyDisplacement(moveX * speedVisual * step, moveZ * speedVisual * step, resolveMove);
          movingVisual = true;
          walkingForSteps = true;
        }
        this.healMoving = hasMove;

        if (hasLockedTarget) {
          this.faceYaw(lockYaw, step, 10);
        } else if (hasMove) {
          this.faceYaw(Math.atan2(moveX, moveZ), step, 10);
        }

        if (hasMove && hasLockedTarget) {
          const sinY = Math.sin(this.yaw);
          const cosY = Math.cos(this.yaw);
          this.moveLocalF = moveX * sinY + moveZ * cosY;
          this.moveLocalL = moveX * cosY - moveZ * sinY;
          this.moveLockedOn = true;
        } else {
          this.moveLocalF = 1;
          this.moveLocalL = 0;
          this.moveLockedOn = false;
        }

        if (result.finished || this.stateElapsed >= PLAYER_CONSTANTS.ESTUS_DURATION_SEC) {
          this.estus.active = false;
          this.healMoving = false;
          this.state = 'IDLE';
          this.stateElapsed = 0;
          const next = input.consumeBufferedAction(ALL_ACTIONS);
          if (next) {
            this.executeBufferedAction(
              next,
              moveX,
              moveZ,
              hasMove,
              hasLockedTarget,
              lockYaw,
              'HEAL',
            );
          }
        }
        break;
      }

      case 'STAGGERED': {
        this.stateElapsed += step;
        if (this.knockbackSpeed > 0.01 && step > 0) {
          this.applyDisplacement(
            this.knockbackDirX * this.knockbackSpeed * step,
            this.knockbackDirZ * this.knockbackSpeed * step,
            resolveMove,
          );
          this.knockbackSpeed *= Math.exp(-7 * step);
        } else {
          this.knockbackSpeed = 0;
        }
        if (this.stateElapsed >= this.staggerDuration) {
          this.state = 'IDLE';
          this.stateElapsed = 0;
        }
        break;
      }

      default:
        break;
    }

    if (walkingForSteps) {
      this.footstepTimer -= step;
      if (this.footstepTimer <= 0) {
        this.footstepTimer = sprintingNow ? FOOTSTEP_SPRINT_SEC : FOOTSTEP_WALK_SEC;
        this.events.emit('PLAYER_FOOTSTEP', {
          position: { x: this.position.x, y: this.position.y, z: this.position.z },
          sprinting: sprintingNow,
        });
      }
    } else {
      this.footstepTimer = Math.min(this.footstepTimer, FOOTSTEP_WALK_SEC * 0.6);
    }

    const actionLocked =
      this.state === 'ROLL' ||
      this.state === 'ATTACK_LIGHT' ||
      this.state === 'ATTACK_HEAVY' ||
      this.state === 'HEAL' ||
      this.state === 'STAGGERED';
    tickStamina(this.stamina, step, sprintingNow && this.state === 'SPRINT', actionLocked);

    this.updateVisuals(step, movingVisual, speedVisual, sprintingNow);
    this.updateBloodTint(step);
    this.updateGroupTransform();
    this.group.updateMatrixWorld(true);
    this.trail.setActive(false);
    this.trail.update(step);
  }

  addTo(scene: THREE.Scene): void {
    scene.add(this.group);
  }

  /**
   * Attach a rigged GLTF knight and drive it with a THREE.AnimationMixer.
   * Hides the procedural body and re-parents the existing weapons to a
   * counter-scaled socket on the real animated right-hand bone so trails and
   * hitboxes keep reading live world-space anchor positions.
   */
  attachGltfModel(gltf: GLTF): void {
    this.disposeGltfRig();

    const rig = cloneRiggedCharacter(gltf, GLTF_PLAYER_HEIGHT, {
      colorTint: 0xaab0ba,
      metalnessMax: 0.72,
      roughnessMin: 0.42,
      envMapIntensity: 0.52,
    });
    this.gltfRig = rig;
    this.bodyRoot.visible = false;

    // Inner somersault pivot around hip height; resets to rest outside ROLL.
    const rollPivot = new THREE.Group();
    rollPivot.name = 'GltfRollPivot';
    rollPivot.position.set(0, GLTF_ROLL_PIVOT_REST_Y, 0);
    rig.root.position.set(0, -GLTF_ROLL_PIVOT_REST_Y, 0);
    rig.root.rotation.set(0, 0, 0);
    rollPivot.add(rig.root);
    this.group.add(rollPivot);
    this.gltfRollPivot = rollPivot;

    const handBone = rig.findBone([
      'mixamorig:RightHand',
      'mixamorigRightHand',
      'RightHand',
      'DEF-hand.R',
    ]);
    const socket = new THREE.Group();
    socket.name = 'GltfWeaponSocket';
    if (handBone) {
      handBone.add(socket);
    } else {
      rig.root.add(socket);
      socket.position.set(0.33, 1.02, 0.06);
    }
    socket.add(this.swordGroup, this.hammerGroup);

    // Verified paladin RightHand axes: +X = forward (+Z), +Y = along fingers (-X),
    // +Z = down (-Y). Rotation Z = -PI/2 maps weapon +Y (blade) onto +X forward.
    this.swordGroup.position.set(0.02, 0.09, 0.02);
    this.swordGroup.rotation.set(0, 0, -Math.PI * 0.5);
    this.hammerGroup.position.set(0.02, 0.09, 0.02);
    this.hammerGroup.rotation.set(0, 0, -Math.PI * 0.5);
    this.fitGltfSocketScale(socket);

    const leftHandBone = rig.findBone([
      'mixamorig:LeftHand',
      'mixamorigLeftHand',
      'LeftHand',
      'DEF-hand.L',
    ]);
    const estusSocket = new THREE.Group();
    estusSocket.name = 'GltfEstusSocket';
    if (leftHandBone) {
      leftHandBone.add(estusSocket);
    } else {
      rig.root.add(estusSocket);
      estusSocket.position.set(-0.22, 1.04, 0.24);
    }
    this.estusFlask.removeFromParent();
    estusSocket.add(this.estusFlask);
    // In Drink_Flask, LeftHand local +Y aligns with the upright/pouring flask neck.
    this.estusFlask.position.set(0, 0.01, 0);
    this.estusFlask.rotation.set(0, 0, 0);
    this.estusFlask.scale.set(0.88, 0.88, 0.88);
    this.fitGltfSocketScale(estusSocket);
    this.estusFlask.visible = false;

    this.cloakRoot.visible = false;

    // Cache upper/lower-body clip masks so drinking Estus animates legs cleanly
    // while moving without restarting Drink_Flask or diluting leg weights.
    const drinkClip = rig.getClip(['Drink_Flask']);
    this.gltfDrinkUpperClip = filterClipTracks(
      drinkClip,
      'Drink_Flask_Upper',
      (trackName) => !isLowerBodyTrack(trackName),
    );
    this.gltfLegClips = {
      idle: filterClipTracks(
        rig.getClip(['Idle_Combat', 'Idle']),
        'Idle_Legs',
        isLowerBodyTrack,
      ),
      walk: filterClipTracks(rig.getClip(['Walk', 'Run']), 'Walk_Legs', isLowerBodyTrack),
      strafeLeft: filterClipTracks(
        rig.getClip(['Strafe_Left', 'Walk']),
        'Strafe_Left_Legs',
        isLowerBodyTrack,
      ),
      strafeRight: filterClipTracks(
        rig.getClip(['Strafe_Right', 'Walk']),
        'Strafe_Right_Legs',
        isLowerBodyTrack,
      ),
    };

    this.gltfAction = null;
    this.gltfActionKey = '';
    this.gltfLegAction = null;
    this.gltfLegKey = '';
    this.updateGltfAnimation(0);
    this.updateWeaponVisibility();
    this.group.updateMatrixWorld(true);
  }

  private fitGltfSocketScale(socket: THREE.Group): void {
    const parent = socket.parent;
    if (!parent) return;
    this.group.updateMatrixWorld(true);
    this.v3Base.setFromMatrixScale(parent.matrixWorld);
    const sx = Math.abs(this.v3Base.x) > 1e-5 ? 1 / this.v3Base.x : 1;
    const sy = Math.abs(this.v3Base.y) > 1e-5 ? 1 / this.v3Base.y : 1;
    const sz = Math.abs(this.v3Base.z) > 1e-5 ? 1 / this.v3Base.z : 1;
    socket.scale.set(sx, sy, sz);
  }

  private disposeGltfRig(): void {
    if (this.gltfRig) {
      this.gltfRig.dispose();
      this.gltfRig = null;
    }
    if (this.gltfRollPivot) {
      this.gltfRollPivot.removeFromParent();
      this.gltfRollPivot = null;
    }
    this.gltfAction = null;
    this.gltfActionKey = '';
    this.gltfLegAction = null;
    this.gltfLegKey = '';
    this.gltfDrinkUpperClip = null;
    this.gltfLegClips = { idle: null, walk: null, strafeLeft: null, strafeRight: null };
    if (this.estusFlask.parent !== this.handL) {
      this.estusFlask.removeFromParent();
      this.handL.add(this.estusFlask);
    }
    this.estusFlask.position.set(0, -0.06, 0.06);
    this.estusFlask.rotation.set(0, 0, 0);
    this.estusFlask.scale.set(1, 1, 1);
    this.estusFlask.visible = false;
    if (this.cloakRoot.parent !== this.torsoPivot) {
      this.cloakRoot.removeFromParent();
      this.torsoPivot.add(this.cloakRoot);
    }
    this.cloakRoot.position.set(0, 0.45, -0.17);
    this.cloakRoot.rotation.set(0, 0, 0);
    this.cloakRoot.scale.set(1, 1, 1);
  }

  dispose(): void {
    if (this.group.parent) this.group.parent.remove(this.group);
    this.trail.dispose();
    this.disposeGltfRig();
    for (let i = 0; i < this.ownedGeometries.length; i++) {
      const geometry = this.ownedGeometries[i];
      if (geometry) geometry.dispose();
    }
    this.ownedGeometries.length = 0;
    for (let i = 0; i < this.ownedMaterials.length; i++) {
      const material = this.ownedMaterials[i];
      if (material) material.dispose();
    }
    this.ownedMaterials.length = 0;
  }

  // ---------------------------------------------------------------------------
  // Action starters / helpers
  // ---------------------------------------------------------------------------
  private canSwapWeapon(): boolean {
    return this.state === 'IDLE' || this.state === 'MOVE' || this.state === 'SPRINT';
  }

  private executeBufferedAction(
    action: InputAction,
    moveDirX: number,
    moveDirZ: number,
    hasMove: boolean,
    hasLockedTarget: boolean,
    lockYaw: number,
    _previousState: PlayerActionState,
  ): boolean {
    switch (action) {
      case 'ROLL':
        return this.startRoll(moveDirX, moveDirZ, hasMove, hasLockedTarget, lockYaw);
      case 'ATTACK_LIGHT': {
        const comboLength = WEAPON_CONFIGS[this.weaponId].lightCombo.length;
        const comboIndex = consumeNextComboIndex(this.comboChain, comboLength);
        return this.startAttack(
          'light',
          comboIndex,
          moveDirX,
          moveDirZ,
          hasMove,
          hasLockedTarget,
          lockYaw,
        );
      }
      case 'HEAL':
        return this.startHeal();
      default:
        return false;
    }
  }

  private startRoll(
    moveDirX: number,
    moveDirZ: number,
    hasMove: boolean,
    hasLockedTarget: boolean,
    lockYaw: number,
  ): boolean {
    if (!consumeStamina(this.stamina, PLAYER_CONSTANTS.ROLL_STAMINA_COST)) return false;
    resetComboChain(this.comboChain);

    let dirX = moveDirX;
    let dirZ = moveDirZ;
    if (!hasMove) {
      if (hasLockedTarget) {
        dirX = -Math.sin(this.yaw);
        dirZ = -Math.cos(this.yaw);
      } else {
        dirX = Math.sin(this.yaw);
        dirZ = Math.cos(this.yaw);
      }
    } else if (hasLockedTarget) {
      // Locked-on rolls snap to 8 compass directions around the target.
      const angle = Math.atan2(dirX, dirZ);
      const quantized = Math.round(angle / QUARTER_PI) * QUARTER_PI;
      dirX = Math.sin(quantized);
      dirZ = Math.cos(quantized);
    }

    const len = Math.hypot(dirX, dirZ);
    if (Number.isFinite(len) && len > 1e-5) {
      dirX /= len;
      dirZ /= len;
    } else {
      dirX = Math.sin(this.yaw);
      dirZ = Math.cos(this.yaw);
    }

    this.rollDirX = dirX;
    this.rollDirZ = dirZ;
    this.state = 'ROLL';
    this.stateElapsed = 0;
    this.gltfOneShotSeq += 1;
    this.attackHasActive = false;
    this.trail.setActive(false);
    this.trail.clear();
    this.yaw = normalizeAngle(hasLockedTarget ? lockYaw : Math.atan2(dirX, dirZ));
    this.group.rotation.y = this.yaw;

    this.events.emit('PLAYER_ROLL', {
      position: { x: this.position.x, y: this.position.y, z: this.position.z },
      direction: { x: dirX, y: 0, z: dirZ },
    });
    return true;
  }

  private startAttack(
    kind: AttackKind,
    comboIndex: number,
    moveDirX: number,
    moveDirZ: number,
    hasMove: boolean,
    hasLockedTarget: boolean,
    lockYaw: number,
  ): boolean {
    const def = getWeaponAttackDef(this.weaponId, kind, comboIndex);
    if (!consumeStamina(this.stamina, def.staminaCost)) return false;
    if (kind === 'heavy') resetComboChain(this.comboChain);

    this.attackKind = kind;
    this.attackDef = def;
    this.attackComboIndex = comboIndex;
    this.state = kind === 'light' ? 'ATTACK_LIGHT' : 'ATTACK_HEAVY';
    this.stateElapsed = 0;
    this.attackHasActive = false;
    this.attackIdCounter += 1;

    let trailColor = WEAPON_CONFIGS[this.weaponId].trailColorHex;
    if (this.weaponId === 'sword' && kind === 'light') {
      if (comboIndex === 0) trailColor = 0xcfe4ff;
      else if (comboIndex === 1) trailColor = 0xe2f0ff;
      else if (comboIndex === 2) trailColor = 0xffe2a2;
    }
    this.trail.setColor(trailColor);
    this.trail.setActive(false);
    this.trail.clear();

    if (hasLockedTarget) {
      this.yaw = normalizeAngle(lockYaw);
    } else if (hasMove) {
      this.yaw = normalizeAngle(Math.atan2(moveDirX, moveDirZ));
    }
    this.group.rotation.y = this.yaw;

    this.events.emit('PLAYER_SWING', {
      weaponId: this.weaponId,
      kind,
      comboIndex,
    });
    return true;
  }

  private startHeal(): boolean {
    if (!startEstus(this.estus)) return false;
    resetComboChain(this.comboChain);
    this.state = 'HEAL';
    this.stateElapsed = 0;
    this.gltfOneShotSeq += 1;
    this.attackHasActive = false;
    this.trail.setActive(false);
    this.trail.clear();
    this.events.emit('HEAL_START', {
      chargesRemaining: this.estus.charges,
      position: { x: this.position.x, y: this.position.y, z: this.position.z },
    });
    return true;
  }

  private updateWeaponVisibility(): void {
    this.swordGroup.visible = this.weaponId === 'sword';
    this.hammerGroup.visible = this.weaponId === 'hammer';
  }

  private faceYaw(targetYaw: number, step: number, rate: number): void {
    if (!Number.isFinite(targetYaw)) return;
    if (step <= 0) {
      this.yaw = normalizeAngle(targetYaw);
      return;
    }
    const factor = 1 - Math.exp(-rate * step);
    this.yaw = normalizeAngle(this.yaw + angleDiff(this.yaw, targetYaw) * factor);
  }

  private applyDisplacement(
    dx: number,
    dz: number,
    resolveMove?: MoveResolveFn | null,
  ): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dz)) return;
    const cur = this.position;
    const desired = this.scratchDesired;
    desired.x = cur.x + dx;
    desired.y = cur.y;
    desired.z = cur.z + dz;

    let nextX = desired.x;
    let nextY = desired.y;
    let nextZ = desired.z;
    if (resolveMove) {
      const out = this.scratchResolved;
      out.x = desired.x;
      out.y = desired.y;
      out.z = desired.z;
      resolveMove(cur, desired, PLAYER_CONSTANTS.RADIUS, out);
      if (Number.isFinite(out.x) && Number.isFinite(out.y) && Number.isFinite(out.z)) {
        nextX = out.x;
        nextY = out.y;
        nextZ = out.z;
      }
    }

    cur.x = nextX;
    cur.y = nextY;
    cur.z = nextZ;
    this.group.position.set(nextX, nextY, nextZ);
  }

  private updateGroupTransform(): void {
    this.group.position.set(this.position.x, this.position.y, this.position.z);
    this.group.rotation.y = this.yaw;
  }

  private resetBloodTint(): void {
    this.bloodTimer = 0;
    this.lastBloodAmount = -1;
    this.tintedBlade = null;
    this.swordBladeMaterial.color.copy(this.swordBaseColor);
    this.swordBladeMaterial.emissive.copy(this.zeroColor);
    this.hammerHeadMaterial.color.copy(this.hammerBaseColor);
    this.hammerHeadMaterial.emissive.copy(this.zeroColor);
  }

  private applyBloodAmount(amount: number): void {
    const k = clamp(amount, 0, 1);
    if (this.tintedBlade === 'sword') {
      this.swordBladeMaterial.color
        .copy(this.swordBaseColor)
        .lerp(this.bloodColor, k * 0.9);
      this.swordBladeMaterial.emissive.copy(this.bloodEmissive).multiplyScalar(k * 0.55);
    } else if (this.tintedBlade === 'hammer') {
      this.hammerHeadMaterial.color
        .copy(this.hammerBaseColor)
        .lerp(this.bloodColor, k * 0.9);
      this.hammerHeadMaterial.emissive.copy(this.bloodEmissive).multiplyScalar(k * 0.55);
    }
  }

  private updateBloodTint(step: number): void {
    if (this.bloodTimer > 0) {
      this.bloodTimer = Math.max(0, this.bloodTimer - step);
    }
    if (this.tintedBlade === null) return;
    const amount = clamp(this.bloodTimer / BLOOD_TINT_SEC, 0, 1);
    if (Math.abs(amount - this.lastBloodAmount) < 0.001) return;
    this.applyBloodAmount(amount);
    this.lastBloodAmount = amount;
  }

  // ---------------------------------------------------------------------------
  // Procedural knight rig
  // ---------------------------------------------------------------------------
  private addPart(
    parent: THREE.Object3D,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    name: string,
    x: number,
    y: number,
    z: number,
  ): THREE.Mesh {
    this.ownedGeometries.push(geometry);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    mesh.castShadow = true;
    mesh.receiveShadow = false;
    mesh.position.set(x, y, z);
    parent.add(mesh);
    return mesh;
  }

  private buildKnight(materials: MaterialLibrary): void {
    this.group.add(this.rollPivot);
    this.rollPivot.position.set(0, 0.9, 0);
    this.rollPivot.add(this.bodyRoot);
    this.bodyRoot.position.set(0, -0.9, 0);

    // Pelvis, armored skirt and leather belt.
    this.addPart(
      this.bodyRoot,
      new THREE.CylinderGeometry(0.24, 0.27, 0.22, 10),
      materials.darkSteel,
      'pelvis',
      0,
      0.93,
      0,
    );
    this.addPart(
      this.bodyRoot,
      new THREE.CylinderGeometry(0.235, 0.33, 0.3, 10, 1, true),
      materials.agedLeather,
      'tassets',
      0,
      0.78,
      0,
    );
    const belt = this.addPart(
      this.bodyRoot,
      new THREE.TorusGeometry(0.265, 0.035, 6, 14),
      materials.agedLeather,
      'belt',
      0,
      1.02,
      0,
    );
    belt.rotation.x = HALF_PI;
    const buckle = this.addPart(
      this.bodyRoot,
      new THREE.CylinderGeometry(0.05, 0.055, 0.04, 8),
      materials.wornSteel,
      'beltBuckle',
      0,
      1.02,
      0.27,
    );
    buckle.rotation.x = HALF_PI;

    // Torso.
    this.torsoPivot.position.set(0, 1.02, 0);
    this.bodyRoot.add(this.torsoPivot);
    this.addPart(
      this.torsoPivot,
      new THREE.CylinderGeometry(0.33, 0.25, 0.52, 10),
      materials.darkSteel,
      'torso',
      0,
      0.26,
      0,
    );
    const chest = this.addPart(
      this.torsoPivot,
      new THREE.SphereGeometry(0.3, 12, 8),
      materials.wornSteel,
      'chestPlate',
      0,
      0.38,
      0.045,
    );
    chest.scale.set(1.08, 0.82, 0.72);
    this.addPart(
      this.torsoPivot,
      new THREE.CylinderGeometry(0.17, 0.22, 0.12, 10),
      materials.wornSteel,
      'gorget',
      0,
      0.56,
      0,
    );

    // Head: faceted helm with slotted visor and nasal guard.
    this.headGroup.position.set(0, 0.62, 0);
    this.torsoPivot.add(this.headGroup);
    const helm = this.addPart(
      this.headGroup,
      new THREE.SphereGeometry(0.165, 12, 10),
      materials.darkSteel,
      'helmet',
      0,
      0.12,
      0,
    );
    helm.scale.set(1, 1.12, 1.02);
    this.addPart(
      this.headGroup,
      new THREE.CylinderGeometry(0.171, 0.171, 0.05, 12, 1, true, -0.62, 1.24),
      this.visorMaterial,
      'visorSlit',
      0,
      0.13,
      0,
    );
    this.addPart(
      this.headGroup,
      new THREE.CylinderGeometry(0.016, 0.022, 0.15, 6),
      materials.wornSteel,
      'nasalGuard',
      0,
      0.115,
      0.165,
    );
    const crest = this.addPart(
      this.headGroup,
      new THREE.ConeGeometry(0.035, 0.2, 5),
      materials.darkSteel,
      'helmCrest',
      0,
      0.33,
      -0.03,
    );
    crest.rotation.x = -0.25;

    // Asymmetric layered pauldrons + arms.
    this.shoulderL.position.set(-0.38, 0.46, 0);
    this.torsoPivot.add(this.shoulderL);
    this.shoulderR.position.set(0.38, 0.46, 0);
    this.torsoPivot.add(this.shoulderR);

    const pauldronL = this.addPart(
      this.shoulderL,
      new THREE.SphereGeometry(0.24, 10, 7, 0, TWO_PI, 0, Math.PI * 0.62),
      materials.wornSteel,
      'pauldronL',
      0,
      0.02,
      0,
    );
    pauldronL.scale.set(1.08, 0.9, 1.05);
    pauldronL.rotation.z = 0.18;
    const pauldronL2 = this.addPart(
      this.shoulderL,
      new THREE.SphereGeometry(0.19, 10, 6, 0, TWO_PI, 0, Math.PI * 0.55),
      materials.darkSteel,
      'pauldronL2',
      -0.03,
      -0.08,
      0,
    );
    pauldronL2.rotation.z = 0.28;
    const spikeL = this.addPart(
      this.shoulderL,
      new THREE.ConeGeometry(0.055, 0.3, 6),
      materials.darkSteel,
      'pauldronSpikeL',
      -0.18,
      0.05,
      0,
    );
    spikeL.rotation.z = 1.12;

    const pauldronR = this.addPart(
      this.shoulderR,
      new THREE.SphereGeometry(0.19, 10, 7, 0, TWO_PI, 0, Math.PI * 0.58),
      materials.wornSteel,
      'pauldronR',
      0,
      0.03,
      0,
    );
    pauldronR.scale.set(1.05, 0.88, 1.02);
    pauldronR.rotation.z = -0.16;
    const spikeR = this.addPart(
      this.shoulderR,
      new THREE.ConeGeometry(0.04, 0.2, 6),
      materials.darkSteel,
      'pauldronSpikeR',
      0.15,
      0.04,
      0,
    );
    spikeR.rotation.z = -1.2;

    this.addPart(
      this.shoulderL,
      new THREE.CylinderGeometry(0.095, 0.08, 0.34, 8),
      materials.cloakCharcoal,
      'upperArmL',
      0,
      -0.19,
      0,
    );
    this.addPart(
      this.shoulderL,
      new THREE.SphereGeometry(0.085, 8, 6),
      materials.darkSteel,
      'elbowJointL',
      0,
      -0.37,
      0,
    );
    this.elbowL.position.set(0, -0.36, 0);
    this.shoulderL.add(this.elbowL);
    this.addPart(
      this.elbowL,
      new THREE.CylinderGeometry(0.08, 0.068, 0.32, 8),
      materials.wornSteel,
      'forearmL',
      0,
      -0.16,
      0,
    );
    this.handL.position.set(0, -0.34, 0);
    this.elbowL.add(this.handL);
    this.addPart(
      this.handL,
      new THREE.SphereGeometry(0.072, 8, 6),
      materials.agedLeather,
      'handL',
      0,
      0,
      0,
    );

    this.addPart(
      this.shoulderR,
      new THREE.CylinderGeometry(0.095, 0.08, 0.34, 8),
      materials.cloakCharcoal,
      'upperArmR',
      0,
      -0.19,
      0,
    );
    this.addPart(
      this.shoulderR,
      new THREE.SphereGeometry(0.085, 8, 6),
      materials.darkSteel,
      'elbowJointR',
      0,
      -0.37,
      0,
    );
    this.elbowR.position.set(0, -0.36, 0);
    this.shoulderR.add(this.elbowR);
    this.addPart(
      this.elbowR,
      new THREE.CylinderGeometry(0.08, 0.068, 0.32, 8),
      materials.wornSteel,
      'forearmR',
      0,
      -0.16,
      0,
    );
    this.handR.position.set(0, -0.34, 0);
    this.elbowR.add(this.handR);
    this.addPart(
      this.handR,
      new THREE.SphereGeometry(0.072, 8, 6),
      materials.agedLeather,
      'handR',
      0,
      0,
      0,
    );

    // Legs.
    this.legL.position.set(-0.155, 0.92, 0);
    this.bodyRoot.add(this.legL);
    this.addPart(
      this.legL,
      new THREE.CylinderGeometry(0.115, 0.095, 0.4, 8),
      materials.cloakCharcoal,
      'thighL',
      0,
      -0.2,
      0,
    );
    this.addPart(
      this.legL,
      new THREE.SphereGeometry(0.09, 8, 6),
      materials.darkSteel,
      'kneeJointL',
      0,
      -0.41,
      0,
    );
    this.kneeL.position.set(0, -0.4, 0);
    this.legL.add(this.kneeL);
    this.addPart(
      this.kneeL,
      new THREE.CylinderGeometry(0.085, 0.07, 0.36, 8),
      materials.wornSteel,
      'shinL',
      0,
      -0.18,
      0,
    );
    const footL = this.addPart(
      this.kneeL,
      new THREE.CylinderGeometry(0.085, 0.095, 0.22, 8),
      materials.darkSteel,
      'footL',
      0,
      -0.43,
      0.07,
    );
    footL.rotation.x = HALF_PI;

    this.legR.position.set(0.155, 0.92, 0);
    this.bodyRoot.add(this.legR);
    this.addPart(
      this.legR,
      new THREE.CylinderGeometry(0.115, 0.095, 0.4, 8),
      materials.cloakCharcoal,
      'thighR',
      0,
      -0.2,
      0,
    );
    this.addPart(
      this.legR,
      new THREE.SphereGeometry(0.09, 8, 6),
      materials.darkSteel,
      'kneeJointR',
      0,
      -0.41,
      0,
    );
    this.kneeR.position.set(0, -0.4, 0);
    this.legR.add(this.kneeR);
    this.addPart(
      this.kneeR,
      new THREE.CylinderGeometry(0.085, 0.07, 0.36, 8),
      materials.wornSteel,
      'shinR',
      0,
      -0.18,
      0,
    );
    const footR = this.addPart(
      this.kneeR,
      new THREE.CylinderGeometry(0.085, 0.095, 0.22, 8),
      materials.darkSteel,
      'footR',
      0,
      -0.43,
      0.07,
    );
    footR.rotation.x = HALF_PI;

    // Cloak hidden by user preference (kept attached to torsoPivot for clean disposal).
    this.cloakRoot.name = 'cloakRoot';
    this.cloakRoot.visible = false;
    this.cloakRoot.position.set(0, 0.45, -0.17);
    this.torsoPivot.add(this.cloakRoot);
    let cloakParent: THREE.Object3D = this.cloakRoot;
    const span = Math.PI * 0.86;
    for (let i = 0; i < 4; i++) {
      const pivot = new THREE.Group();
      pivot.name = `cloakPivot${i}`;
      if (i > 0) {
        pivot.position.set(0, -0.27, -0.018);
      }
      cloakParent.add(pivot);
      const topRadius = 0.27 + i * 0.02;
      const bottomRadius = 0.3 + i * 0.026;
      const segment = this.addPart(
        pivot,
        new THREE.CylinderGeometry(
          topRadius,
          bottomRadius,
          0.3,
          10,
          1,
          true,
          Math.PI - span * 0.5,
          span,
        ),
        i === 3 ? materials.cloakCharcoal : materials.cloakBurgundy,
        `cloakSegment${i}`,
        0,
        -0.15,
        0,
      );
      segment.receiveShadow = false;
      this.cloakPivots.push(pivot);
      cloakParent = pivot;
    }

    // Weapons: Short Sword & Heavy War Hammer.
    this.swordGroup.position.set(0, -0.03, 0.03);
    this.swordGroup.rotation.x = Math.PI;
    this.handR.add(this.swordGroup);

    this.addPart(
      this.swordGroup,
      new THREE.CylinderGeometry(0.027, 0.032, 0.2, 8),
      materials.agedLeather,
      'swordGrip',
      0,
      0,
      0,
    );
    this.addPart(
      this.swordGroup,
      new THREE.SphereGeometry(0.045, 8, 6),
      materials.wornSteel,
      'swordPommel',
      0,
      -0.125,
      0,
    );
    const swordGuard = this.addPart(
      this.swordGroup,
      new THREE.CylinderGeometry(0.024, 0.024, 0.27, 8),
      materials.wornSteel,
      'swordGuard',
      0,
      0.115,
      0,
    );
    swordGuard.rotation.z = HALF_PI;
    const swordBlade = this.addPart(
      this.swordGroup,
      new THREE.CylinderGeometry(0.03, 0.052, 0.86, 4),
      this.swordBladeMaterial,
      'swordBlade',
      0,
      0.56,
      0,
    );
    swordBlade.rotation.y = QUARTER_PI;
    const swordTip = this.addPart(
      this.swordGroup,
      new THREE.ConeGeometry(0.03, 0.16, 4),
      this.swordBladeMaterial,
      'swordTip',
      0,
      1.07,
      0,
    );
    swordTip.rotation.y = QUARTER_PI;

    this.swordBaseAnchor.name = 'swordBaseAnchor';
    this.swordBaseAnchor.position.set(0, 0.17, 0);
    this.swordGroup.add(this.swordBaseAnchor);
    this.swordTipAnchor.name = 'swordTipAnchor';
    this.swordTipAnchor.position.set(0, 1.12, 0);
    this.swordGroup.add(this.swordTipAnchor);

    this.hammerGroup.position.set(0, -0.03, 0.03);
    this.hammerGroup.rotation.x = Math.PI;
    this.handR.add(this.hammerGroup);

    this.addPart(
      this.hammerGroup,
      new THREE.CylinderGeometry(0.035, 0.042, 1.25, 8),
      materials.woodProp,
      'hammerHaft',
      0,
      0.35,
      0,
    );
    this.addPart(
      this.hammerGroup,
      new THREE.CylinderGeometry(0.046, 0.048, 0.26, 8),
      materials.agedLeather,
      'hammerGrip',
      0,
      0.04,
      0,
    );
    this.addPart(
      this.hammerGroup,
      new THREE.SphereGeometry(0.05, 8, 6),
      materials.darkSteel,
      'hammerPommel',
      0,
      -0.29,
      0,
    );
    const hammerHead = this.addPart(
      this.hammerGroup,
      new THREE.CylinderGeometry(0.18, 0.18, 0.44, 8),
      this.hammerHeadMaterial,
      'hammerHead',
      0,
      0.94,
      0,
    );
    hammerHead.rotation.z = HALF_PI;
    for (let side = -1; side <= 1; side += 2) {
      const collar = this.addPart(
        this.hammerGroup,
        new THREE.CylinderGeometry(0.2, 0.2, 0.05, 8),
        materials.wornSteel,
        `hammerCollar${side}`,
        side * 0.16,
        0.94,
        0,
      );
      collar.rotation.z = HALF_PI;
      const spike = this.addPart(
        this.hammerGroup,
        new THREE.ConeGeometry(0.06, 0.2, 6),
        materials.darkSteel,
        `hammerSpike${side}`,
        side * 0.32,
        0.94,
        0,
      );
      spike.rotation.z = side > 0 ? -HALF_PI : HALF_PI;
    }

    this.hammerBaseAnchor.name = 'hammerBaseAnchor';
    this.hammerBaseAnchor.position.set(0, 0.18, 0);
    this.hammerGroup.add(this.hammerBaseAnchor);
    this.hammerTipAnchor.name = 'hammerTipAnchor';
    this.hammerTipAnchor.position.set(0, 1.05, 0);
    this.hammerGroup.add(this.hammerTipAnchor);

    // Sculpted Elden Ring / Estus Tear Flask in the offhand (re-parented to GLTF LeftHand).
    this.estusFlask.position.set(0, -0.06, 0.06);
    this.handL.add(this.estusFlask);

    const estusLiquidMat = new THREE.MeshStandardMaterial({
      name: 'EstusLiquidGlow',
      color: 0xff8a24,
      emissive: 0xff9220,
      emissiveIntensity: 3.2,
      roughness: 0.18,
      metalness: 0.12,
      envMapIntensity: 0.6,
    });
    const estusGoldMat = new THREE.MeshStandardMaterial({
      name: 'EstusGoldTrim',
      color: 0xb88b3c,
      roughness: 0.32,
      metalness: 0.84,
      envMapIntensity: 0.7,
    });
    this.ownedMaterials.push(estusLiquidMat, estusGoldMat);
    this.estusLiquidMaterial = estusLiquidMat;

    // Ornate flask silhouette (+Y is neck/mouth, base sits around y = -0.09, lip at y = +0.14).
    const flaskProfile = [
      new THREE.Vector2(0.001, -0.085),
      new THREE.Vector2(0.042, -0.085),
      new THREE.Vector2(0.056, -0.062),
      new THREE.Vector2(0.072, -0.015),
      new THREE.Vector2(0.068, 0.032),
      new THREE.Vector2(0.038, 0.068),
      new THREE.Vector2(0.024, 0.095),
      new THREE.Vector2(0.022, 0.128),
      new THREE.Vector2(0.034, 0.142),
      new THREE.Vector2(0.022, 0.142),
    ];
    const flaskBody = this.addPart(
      this.estusFlask,
      new THREE.LatheGeometry(flaskProfile, 14),
      estusLiquidMat,
      'estusFlaskBody',
      0,
      0,
      0,
    );
    flaskBody.castShadow = false;

    // Forged gold foot ring, belly band, neck collar, and lip rim.
    this.addPart(
      this.estusFlask,
      new THREE.CylinderGeometry(0.046, 0.049, 0.022, 12),
      estusGoldMat,
      'estusFootBand',
      0,
      -0.076,
      0,
    );
    this.addPart(
      this.estusFlask,
      new THREE.TorusGeometry(0.072, 0.007, 6, 14),
      estusGoldMat,
      'estusBellyRing',
      0,
      0.006,
      0,
    ).rotation.x = HALF_PI;
    this.addPart(
      this.estusFlask,
      new THREE.CylinderGeometry(0.029, 0.036, 0.032, 12),
      estusGoldMat,
      'estusNeckCollar',
      0,
      0.086,
      0,
    );
    this.addPart(
      this.estusFlask,
      new THREE.TorusGeometry(0.03, 0.006, 6, 12),
      estusGoldMat,
      'estusLipRim',
      0,
      0.139,
      0,
    ).rotation.x = HALF_PI;

    this.estusFlask.visible = false;
  }

  // ---------------------------------------------------------------------------
  // Rigged GLTF animation
  // ---------------------------------------------------------------------------
  private resetGltfAnimation(): void {
    this.gltfLocomotionYaw = 0;
    this.healMoving = false;
    if (this.gltfRollPivot) {
      this.gltfRollPivot.rotation.set(0, 0, 0);
      this.gltfRollPivot.position.set(0, GLTF_ROLL_PIVOT_REST_Y, 0);
    }
    if (!this.gltfRig) return;
    this.gltfRig.mixer.stopAllAction();
    this.gltfRig.mixer.setTime(0);
    this.gltfAction = null;
    this.gltfActionKey = '';
    this.gltfLegAction = null;
    this.gltfLegKey = '';
  }

  private updateGltfAnimation(step: number): void {
    const rig = this.gltfRig;
    if (!rig) return;

    const state = this.state;
    let candidates: readonly string[];
    let loop = true;
    let key: string = state;
    let targetDurationSec = 0;
    let clampAtEnd = false;
    let locoTimeScale = 1;
    let targetDiagYaw = 0;
    let isLocomotion = false;

    switch (state) {
      case 'IDLE':
        candidates = ['Idle_Combat', 'Idle'];
        break;
      case 'MOVE':
      case 'SPRINT': {
        isLocomotion = true;
        const isSprint = state === 'SPRINT';
        if (this.moveLockedOn) {
          const f = this.moveLocalF;
          const l = this.moveLocalL;
          const absF = Math.abs(f);
          if (absF < 0.25 && Math.abs(l) > 0.05) {
            // Pure sideways strafe (A / D) while locked onto target.
            if (l > 0) {
              candidates = ['Strafe_Left', isSprint ? 'Run' : 'Walk'];
              key = isSprint ? 'SPRINT:STRAFE_L' : 'MOVE:STRAFE_L';
            } else {
              candidates = ['Strafe_Right', isSprint ? 'Run' : 'Walk'];
              key = isSprint ? 'SPRINT:STRAFE_R' : 'MOVE:STRAFE_R';
            }
            locoTimeScale = isSprint ? 1.28 : 1;
            targetDiagYaw = 0;
          } else if (f >= 0) {
            // Forward or forward-diagonal (W, W+A, W+D).
            candidates = isSprint ? ['Run', 'Walk'] : ['Walk', 'Run'];
            key = isSprint ? 'SPRINT:LOCO' : 'MOVE:LOCO';
            locoTimeScale = 1;
            targetDiagYaw = clamp(Math.atan2(l, Math.max(absF, 0.001)), -0.82, 0.82);
          } else {
            // Backward or backward-diagonal (S, S+A, S+D).
            candidates = isSprint ? ['Run', 'Walk'] : ['Walk', 'Run'];
            key = isSprint ? 'SPRINT:LOCO' : 'MOVE:LOCO';
            locoTimeScale = -1;
            targetDiagYaw = clamp(Math.atan2(-l, Math.max(absF, 0.001)), -0.82, 0.82);
          }
        } else {
          candidates = isSprint ? ['Run', 'Walk'] : ['Walk', 'Run'];
          key = isSprint ? 'SPRINT:LOCO' : 'MOVE:LOCO';
          locoTimeScale = 1;
          targetDiagYaw = 0;
        }
        break;
      }
      case 'ROLL':
        candidates = ['Roll', 'Idle_Combat'];
        loop = false;
        targetDurationSec = PLAYER_CONSTANTS.ROLL_TOTAL_SEC;
        clampAtEnd = true;
        key = `ROLL:${this.gltfOneShotSeq}`;
        break;
      case 'ATTACK_LIGHT':
      case 'ATTACK_HEAVY': {
        const def = this.attackDef;
        const total = def.windupSec + def.activeSec + def.recoverySec;
        if (this.weaponId === 'sword' && this.attackKind === 'light') {
          if (this.attackComboIndex === 1) {
            candidates = ['Attack_Slash_Backhand', 'Attack_Slash'];
          } else if (this.attackComboIndex === 2) {
            candidates = ['Attack_Slash_Finisher', 'Attack_Slash'];
          } else {
            candidates = ['Attack_Slash'];
          }
        } else if (this.attackKind === 'heavy') {
          candidates = ['Attack_Slash_Finisher', 'Attack_Slash'];
        } else {
          candidates = ['Attack_Slash'];
        }
        loop = false;
        targetDurationSec = total > 0.01 ? total : 0.5;
        clampAtEnd = true;
        key = `${state}:${this.attackIdCounter}`;
        break;
      }
      case 'HEAL':
        candidates = ['Drink_Flask', 'Idle_Combat', 'Idle'];
        loop = false;
        targetDurationSec = PLAYER_CONSTANTS.ESTUS_DURATION_SEC;
        clampAtEnd = true;
        key = `HEAL:${this.gltfOneShotSeq}`;
        break;
      case 'STAGGERED':
        candidates = ['Hit_Heavy', 'Hit_Light'];
        loop = false;
        clampAtEnd = true;
        key = `STAGGERED:${this.gltfOneShotSeq}`;
        break;
      case 'DEAD':
        candidates = ['Death'];
        loop = false;
        clampAtEnd = true;
        key = 'DEAD';
        break;
      default:
        candidates = ['Idle_Combat', 'Idle'];
        break;
    }

    if (key !== this.gltfActionKey) {
      if (state === 'HEAL' && this.gltfDrinkUpperClip) {
        this.startGltfClipAction(
          rig,
          this.gltfDrinkUpperClip,
          key,
          false,
          targetDurationSec,
          true,
          1,
          GLTF_FADE_SEC,
        );
      } else {
        this.startGltfAction(
          rig,
          candidates,
          key,
          loop,
          targetDurationSec,
          clampAtEnd,
          isLocomotion ? locoTimeScale : 1,
        );
      }
    } else if (isLocomotion && this.gltfAction) {
      this.gltfAction.timeScale = locoTimeScale;
    }

    // Drive hips + legs independently during HEAL so the pelvis stays matched
    // to Walk/Strafe/Idle (avoiding the 58 deg Idle_Combat->Walk hip twist and
    // 13 cm sink) while Drink_Flask_Upper animates spine/head/arms cleanly.
    if (state === 'HEAL' && this.gltfDrinkUpperClip) {
      let desiredLegClip: THREE.AnimationClip | null = this.gltfLegClips.idle;
      let desiredLegKey = 'HEAL_LEG:IDLE';
      let desiredLegScale = 1;
      if (this.healMoving) {
        if (this.moveLockedOn) {
          const f = this.moveLocalF;
          const l = this.moveLocalL;
          const absF = Math.abs(f);
          if (absF < 0.25 && Math.abs(l) > 0.05) {
            if (l > 0) {
              desiredLegClip = this.gltfLegClips.strafeLeft ?? this.gltfLegClips.walk;
              desiredLegKey = 'HEAL_LEG:STRAFE_L';
            } else {
              desiredLegClip = this.gltfLegClips.strafeRight ?? this.gltfLegClips.walk;
              desiredLegKey = 'HEAL_LEG:STRAFE_R';
            }
            desiredLegScale = 0.72;
          } else if (f >= 0) {
            desiredLegClip = this.gltfLegClips.walk;
            desiredLegKey = 'HEAL_LEG:WALK';
            desiredLegScale = 0.72;
          } else {
            desiredLegClip = this.gltfLegClips.walk;
            desiredLegKey = 'HEAL_LEG:WALK';
            desiredLegScale = -0.72;
          }
        } else {
          desiredLegClip = this.gltfLegClips.walk;
          desiredLegKey = 'HEAL_LEG:WALK';
          desiredLegScale = 0.72;
        }
      }
      if (desiredLegKey !== this.gltfLegKey) {
        this.startGltfLegAction(rig, desiredLegClip, desiredLegKey, desiredLegScale);
      } else if (this.gltfLegAction) {
        this.gltfLegAction.timeScale = desiredLegScale;
      }
    } else if (this.gltfLegAction) {
      const legFadeSec =
        state === 'ROLL' || state === 'ATTACK_LIGHT' || state === 'ATTACK_HEAVY'
          ? GLTF_SNAPPY_FADE_SEC
          : GLTF_FADE_SEC;
      this.gltfLegAction.fadeOut(legFadeSec);
      this.gltfLegAction = null;
      this.gltfLegKey = '';
    }

    if (isLocomotion) {
      this.gltfLocomotionYaw = damp(this.gltfLocomotionYaw, targetDiagYaw, 11, step);
    } else if (state === 'IDLE' || state === 'HEAL') {
      this.gltfLocomotionYaw = damp(this.gltfLocomotionYaw, 0, 14, step);
    } else {
      this.gltfLocomotionYaw = 0;
    }

    if (this.gltfRollPivot) {
      if (state === 'ROLL') {
        const p = clamp(this.stateElapsed / PLAYER_CONSTANTS.ROLL_TOTAL_SEC, 0, 1);
        const rollPhase = clamp(p / GLTF_ROLL_TUMBLE_PORTION, 0, 1);
        const theta = ease01(rollPhase) * TWO_PI;
        this.gltfRollPivot.rotation.x = theta;
        this.gltfRollPivot.rotation.z = Math.sin(rollPhase * Math.PI) * 0.22;
        this.gltfRollPivot.position.set(
          0,
          GLTF_ROLL_PIVOT_REST_Y - GLTF_ROLL_TUCK_OFFSET * (1 - Math.cos(theta)),
          GLTF_ROLL_TUCK_OFFSET * Math.sin(theta),
        );
      } else {
        this.gltfRollPivot.rotation.x = 0;
        this.gltfRollPivot.rotation.z = 0;
        this.gltfRollPivot.position.set(0, GLTF_ROLL_PIVOT_REST_Y, 0);
      }
      if (
        state === 'ATTACK_LIGHT' &&
        this.weaponId === 'sword' &&
        this.attackComboIndex === 2
      ) {
        const def = this.attackDef;
        const activeEnd = def.windupSec + def.activeSec;
        const spin = ease01(
          clamp(this.stateElapsed / Math.max(activeEnd, 0.05), 0, 1),
        );
        this.gltfRollPivot.rotation.y = spin * TWO_PI;
      } else {
        this.gltfRollPivot.rotation.y = this.gltfLocomotionYaw;
      }
    }

    if (state === 'HEAL') {
      const e = this.stateElapsed;
      const showFlask = e >= 0.08 && e <= PLAYER_CONSTANTS.ESTUS_DURATION_SEC - 0.12;
      this.estusFlask.visible = showFlask;
      if (this.estusLiquidMaterial) {
        // Radiant golden-amber pulse right as the crimson tear restores HP (~0.65s).
        const distFromHeal = Math.abs(e - PLAYER_CONSTANTS.ESTUS_HEAL_TRIGGER_SEC);
        const surge = Math.max(0, 1 - distFromHeal / 0.28);
        const drained = e > PLAYER_CONSTANTS.ESTUS_HEAL_TRIGGER_SEC + 0.18 ? 0.55 : 1;
        this.estusLiquidMaterial.emissiveIntensity = (2.8 + surge * 2.8) * drained;
      }
    } else {
      this.estusFlask.visible = false;
    }

    rig.mixer.update(step);
  }

  private startGltfAction(
    rig: RiggedCharacterInstance,
    candidates: readonly string[],
    key: string,
    loop: boolean,
    targetDurationSec: number,
    clampAtEnd: boolean,
    loopTimeScale = 1,
  ): void {
    const clip = rig.getClip(candidates);
    const snappy =
      key.startsWith('ATTACK_LIGHT') ||
      key.startsWith('ATTACK_HEAVY') ||
      key.startsWith('ROLL');
    const fadeSec = snappy ? GLTF_SNAPPY_FADE_SEC : GLTF_FADE_SEC;
    this.startGltfClipAction(rig, clip, key, loop, targetDurationSec, clampAtEnd, loopTimeScale, fadeSec);
  }

  private startGltfClipAction(
    rig: RiggedCharacterInstance,
    clip: THREE.AnimationClip | null,
    key: string,
    loop: boolean,
    targetDurationSec: number,
    clampAtEnd: boolean,
    loopTimeScale: number,
    fadeSec: number,
  ): void {
    this.gltfActionKey = key;
    const prev = this.gltfAction;
    if (!clip) {
      if (prev) {
        prev.fadeOut(GLTF_FADE_SEC);
        this.gltfAction = null;
      }
      return;
    }

    const next = rig.mixer.clipAction(clip);
    let scale = loop ? (Number.isFinite(loopTimeScale) && loopTimeScale !== 0 ? loopTimeScale : 1) : 1;
    if (!loop && targetDurationSec > 0.001 && clip.duration > 0.001) {
      scale = clip.duration / targetDurationSec;
      if (!Number.isFinite(scale) || scale <= 0) scale = 1;
    }

    if (prev === next) {
      // Consecutive combo hits reuse the same Sword_Attack clip action, so
      // explicitly reset and replay it or hits 2/3 freeze at the final frame.
      next.reset();
      next.enabled = true;
      next.setEffectiveWeight(1);
      next.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
      next.clampWhenFinished = !loop && clampAtEnd;
      next.timeScale = scale;
      next.paused = false;
      next.play();
      this.gltfAction = next;
      return;
    }

    next.reset();
    next.enabled = true;
    next.setEffectiveWeight(1);
    next.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
    next.clampWhenFinished = !loop && clampAtEnd;
    next.timeScale = scale;
    next.paused = false;
    next.play();

    if (prev) {
      prev.crossFadeTo(next, fadeSec, false);
    }
    this.gltfAction = next;
  }

  private startGltfLegAction(
    rig: RiggedCharacterInstance,
    clip: THREE.AnimationClip | null,
    key: string,
    timeScale: number,
  ): void {
    this.gltfLegKey = key;
    const prev = this.gltfLegAction;
    if (!clip) {
      if (prev) {
        prev.fadeOut(GLTF_FADE_SEC);
        this.gltfLegAction = null;
      }
      return;
    }

    const next = rig.mixer.clipAction(clip);
    const scale = Number.isFinite(timeScale) && timeScale !== 0 ? timeScale : 1;
    if (prev === next) {
      next.timeScale = scale;
      return;
    }

    next.reset();
    next.enabled = true;
    next.setEffectiveWeight(1);
    next.setLoop(THREE.LoopRepeat, Infinity);
    next.clampWhenFinished = false;
    next.timeScale = scale;
    next.paused = false;
    next.play();

    if (prev) {
      prev.crossFadeTo(next, GLTF_FADE_SEC, false);
    } else {
      next.fadeIn(GLTF_FADE_SEC);
    }
    this.gltfLegAction = next;
  }

  // ---------------------------------------------------------------------------
  // Procedural animation
  // ---------------------------------------------------------------------------
  private updateVisuals(step: number, moving: boolean, speed: number, sprinting: boolean): void {
    if (this.gltfRig) {
      this.animTime += step;
      this.updateGltfAnimation(step);
      return;
    }

    this.animTime += step;
    const state = this.state;
    const elapsed = this.stateElapsed;

    let rollRotX = 0;
    let rollPosY = 0.9;
    let bodyBob = 0;
    let torsoRx = 0.02;
    let torsoRy = 0;
    let headRx = 0;
    let legLRx = 0;
    let legRRx = 0;
    let kneeLRx = 0;
    let kneeRRx = 0;
    let armLRx = -0.12;
    let armLRz = -0.14;
    let elbowLRx = -0.28;
    let armRRx = -0.32;
    let armRRz = 0.14;
    let elbowRRx = -0.78;
    let flaskVisible = false;
    let tuckTarget = 0;

    if (state !== 'IDLE' && state !== 'MOVE' && state !== 'SPRINT' && state !== 'HEAL') {
      this.walkBlend = damp(this.walkBlend, 0, 12, step);
    }

    if (state === 'IDLE' || state === 'MOVE' || state === 'SPRINT') {
      const targetBlend = moving ? (sprinting ? 1 : 0.72) : 0;
      this.walkBlend = damp(this.walkBlend, targetBlend, 10, step);
      if (moving) {
        this.walkPhase = (this.walkPhase + step * Math.max(3.2, speed * 1.95)) % TWO_PI;
      }
      const wb = this.walkBlend;
      const s = Math.sin(this.walkPhase);
      const amp = wb * (sprinting ? 0.82 : 0.55);

      legLRx = -s * amp;
      legRRx = s * amp;
      kneeLRx = Math.max(0, s) * amp * 0.9 + 0.05 * wb;
      kneeRRx = Math.max(0, -s) * amp * 0.9 + 0.05 * wb;
      bodyBob = Math.abs(s) * 0.035 * wb;
      torsoRx = 0.02 + wb * (sprinting ? 0.18 : 0.06);
      torsoRy = s * 0.08 * wb;
      armLRx = -0.12 + s * 0.42 * wb * (sprinting ? 1.25 : 1);
      elbowLRx = -0.28 - Math.max(0, -s) * 0.25 * wb;
      armRRx = -0.32 - s * 0.1 * wb;
      elbowRRx = -0.78;

      const breathe = Math.sin(this.animTime * 1.7) * 0.015 * (1 - Math.min(1, wb));
      torsoRx += breathe;
      headRx = breathe * 0.6;
    } else if (state === 'ROLL') {
      const p = clamp(elapsed / PLAYER_CONSTANTS.ROLL_TOTAL_SEC, 0, 1);
      rollRotX = p * TWO_PI;
      rollPosY = 0.9;
      tuckTarget = 1;
      armLRx = -0.95;
      armRRx = -1.0;
      armLRz = -0.22;
      armRRz = 0.22;
      elbowLRx = -1.35;
      elbowRRx = -1.35;
      legLRx = -0.85;
      legRRx = -0.75;
      kneeLRx = 1.35;
      kneeRRx = 1.25;
      torsoRx = 0.5;
      headRx = 0.35;
    } else if (state === 'ATTACK_LIGHT' || state === 'ATTACK_HEAVY') {
      const def = this.attackDef;
      const w = def.windupSec;
      const a = def.activeSec;
      const r = def.recoverySec;
      const e = elapsed;

      if (this.weaponId === 'sword' && this.attackKind === 'light') {
        if (this.attackComboIndex === 1) {
          // Hit 2: left-to-right backhand return slash.
          torsoRy = attackPoseValue(0, -0.55, 0.65, e, w, a, r);
          torsoRx = attackPoseValue(0.02, -0.04, 0.18, e, w, a, r);
          armRRx = attackPoseValue(-0.32, -2.0, -0.7, e, w, a, r);
          armRRz = attackPoseValue(0.14, -0.45, 0.38, e, w, a, r);
          elbowRRx = attackPoseValue(-0.78, -0.5, -0.1, e, w, a, r);
          armLRx = attackPoseValue(-0.12, 0.2, -0.3, e, w, a, r);
          armLRz = attackPoseValue(-0.14, 0.4, 0.15, e, w, a, r);
          elbowLRx = attackPoseValue(-0.28, -0.5, -0.65, e, w, a, r);
          legLRx = attackPoseValue(0, 0.15, -0.22, e, w, a, r);
          legRRx = attackPoseValue(0, -0.12, 0.2, e, w, a, r);
          headRx = attackPoseValue(0, 0.05, 0.07, e, w, a, r);
        } else if (this.attackComboIndex >= 2) {
          // Hit 3: heavy high-to-low overhead cleaving finisher.
          torsoRy = attackPoseValue(0, 0.28, -0.32, e, w, a, r);
          torsoRx = attackPoseValue(0.02, -0.22, 0.42, e, w, a, r);
          armRRx = attackPoseValue(-0.32, -2.75, -0.55, e, w, a, r);
          armRRz = attackPoseValue(0.14, 0.25, -0.12, e, w, a, r);
          elbowRRx = attackPoseValue(-0.78, -0.35, -0.08, e, w, a, r);
          armLRx = attackPoseValue(-0.12, -2.45, -0.5, e, w, a, r);
          armLRz = attackPoseValue(-0.14, -0.3, -0.12, e, w, a, r);
          elbowLRx = attackPoseValue(-0.28, -0.45, -0.1, e, w, a, r);
          legLRx = attackPoseValue(0, 0.2, -0.32, e, w, a, r);
          legRRx = attackPoseValue(0, -0.18, 0.26, e, w, a, r);
          kneeLRx = attackPoseValue(0, 0.12, 0.28, e, w, a, r);
          kneeRRx = attackPoseValue(0, 0.1, 0.25, e, w, a, r);
          headRx = attackPoseValue(0, -0.07, 0.15, e, w, a, r);
        } else {
          // Hit 1: forehand right-to-left diagonal slash (unchanged).
          torsoRy = attackPoseValue(0, 0.55, -0.65, e, w, a, r);
          torsoRx = attackPoseValue(0.02, -0.06, 0.2, e, w, a, r);
          armRRx = attackPoseValue(-0.32, -2.35, -0.85, e, w, a, r);
          armRRz = attackPoseValue(0.14, 0.55, -0.35, e, w, a, r);
          elbowRRx = attackPoseValue(-0.78, -0.45, -0.12, e, w, a, r);
          armLRx = attackPoseValue(-0.12, 0.25, -0.35, e, w, a, r);
          armLRz = attackPoseValue(-0.14, -0.45, -0.2, e, w, a, r);
          elbowLRx = attackPoseValue(-0.28, -0.55, -0.7, e, w, a, r);
          legLRx = attackPoseValue(0, 0.18, -0.25, e, w, a, r);
          legRRx = attackPoseValue(0, -0.15, 0.22, e, w, a, r);
          headRx = attackPoseValue(0, 0.06, 0.08, e, w, a, r);
        }
      } else if (this.weaponId === 'sword' && this.attackKind === 'heavy') {
        torsoRy = attackPoseValue(0, 0.5, -0.18, e, w, a, r);
        torsoRx = attackPoseValue(0.02, -0.12, 0.32, e, w, a, r);
        armRRx = attackPoseValue(-0.32, 0.45, -1.55, e, w, a, r);
        armRRz = attackPoseValue(0.14, 0.25, -0.05, e, w, a, r);
        elbowRRx = attackPoseValue(-0.78, -1.85, -0.06, e, w, a, r);
        armLRx = attackPoseValue(-0.12, -0.55, -0.75, e, w, a, r);
        armLRz = attackPoseValue(-0.14, -0.3, -0.15, e, w, a, r);
        elbowLRx = attackPoseValue(-0.28, -0.85, -0.55, e, w, a, r);
        legLRx = attackPoseValue(0, 0.15, -0.45, e, w, a, r);
        legRRx = attackPoseValue(0, -0.1, 0.5, e, w, a, r);
        kneeLRx = attackPoseValue(0, 0.1, 0.25, e, w, a, r);
        kneeRRx = attackPoseValue(0, 0.1, 0.35, e, w, a, r);
        headRx = attackPoseValue(0, -0.05, 0.12, e, w, a, r);
      } else if (this.weaponId === 'hammer' && this.attackKind === 'light') {
        torsoRy = attackPoseValue(0, 1.0, -1.0, e, w, a, r);
        torsoRx = attackPoseValue(0.02, -0.02, 0.18, e, w, a, r);
        armRRx = attackPoseValue(-0.32, -1.1, -0.95, e, w, a, r);
        armRRz = attackPoseValue(0.14, 1.05, -0.35, e, w, a, r);
        elbowRRx = attackPoseValue(-0.78, -0.35, -0.12, e, w, a, r);
        armLRx = attackPoseValue(-0.12, -0.4, -0.75, e, w, a, r);
        armLRz = attackPoseValue(-0.14, -0.35, 0.2, e, w, a, r);
        elbowLRx = attackPoseValue(-0.28, -0.6, -0.45, e, w, a, r);
        legLRx = attackPoseValue(0, 0.2, -0.3, e, w, a, r);
        legRRx = attackPoseValue(0, -0.18, 0.26, e, w, a, r);
        kneeLRx = attackPoseValue(0, 0.1, 0.2, e, w, a, r);
        torsoRy += 0.01;
      } else {
        torsoRx = attackPoseValue(0.02, -0.16, 0.48, e, w, a, r);
        armRRx = attackPoseValue(-0.32, -2.75, -0.55, e, w, a, r);
        armRRz = attackPoseValue(0.14, 0.3, 0.05, e, w, a, r);
        elbowRRx = attackPoseValue(-0.78, -0.45, -0.08, e, w, a, r);
        armLRx = attackPoseValue(-0.12, -2.55, -0.6, e, w, a, r);
        armLRz = attackPoseValue(-0.14, -0.35, -0.15, e, w, a, r);
        elbowLRx = attackPoseValue(-0.28, -0.5, -0.1, e, w, a, r);
        legLRx = attackPoseValue(0, 0.2, -0.35, e, w, a, r);
        legRRx = attackPoseValue(0, -0.2, 0.28, e, w, a, r);
        kneeLRx = attackPoseValue(0, 0.15, 0.35, e, w, a, r);
        kneeRRx = attackPoseValue(0, 0.1, 0.3, e, w, a, r);
        headRx = attackPoseValue(0, -0.08, 0.18, e, w, a, r);
      }
    } else if (state === 'HEAL') {
      const targetBlend = moving ? 0.45 : 0;
      this.walkBlend = damp(this.walkBlend, targetBlend, 8, step);
      if (moving) {
        this.walkPhase = (this.walkPhase + step * Math.max(2.5, speed * 2.8)) % TWO_PI;
      }
      const s = Math.sin(this.walkPhase);
      const amp = this.walkBlend * 0.45;
      legLRx = -s * amp;
      legRRx = s * amp;
      kneeLRx = Math.max(0, s) * amp * 0.8;
      kneeRRx = Math.max(0, -s) * amp * 0.8;
      bodyBob = Math.abs(s) * 0.025 * this.walkBlend;

      const gulp = Math.sin(this.animTime * 8) * 0.035;
      armLRx = -2.05 + gulp;
      armLRz = -0.32;
      elbowLRx = -1.35;
      torsoRx = 0.04;
      headRx = 0.15;
      armRRx = -0.25;
      armRRz = 0.12;
      elbowRRx = -0.65;
      flaskVisible = true;
    } else if (state === 'STAGGERED') {
      const p = clamp(elapsed / Math.max(this.staggerDuration, 0.01), 0, 1);
      const k = 1 - ease01(p);
      torsoRx = -0.38 * k;
      headRx = -0.2 * k;
      armLRx = 0.1 - 0.3 * k;
      armRRx = -0.1 - 0.2 * k;
      armLRz = -0.14 - 0.5 * k;
      armRRz = 0.14 + 0.5 * k;
      elbowLRx = -0.25;
      elbowRRx = -0.3;
      legLRx = 0.2 * k;
      legRRx = -0.25 * k;
      kneeLRx = 0.35 * k;
      kneeRRx = 0.25 * k;
      bodyBob = -0.05 * k;
    } else if (state === 'DEAD') {
      const p = clamp(this.stateElapsed / 0.42, 0, 1);
      const e = ease01(p);
      rollRotX = -HALF_PI * e;
      rollPosY = lerp(0.9, 0.27, e);
      armLRx = 0.15;
      armRRx = 0.1;
      armLRz = -0.14 - 0.38 * e;
      armRRz = 0.14 + 0.38 * e;
      elbowLRx = -0.15;
      elbowRRx = -0.15;
      legLRx = 0.1 * e;
      legRRx = -0.12 * e;
      kneeLRx = 0.15 * e;
      kneeRRx = 0.15 * e;
      headRx = -0.15 * e;
      torsoRx = 0;
    }

    this.rollPivot.rotation.x = rollRotX;
    this.rollPivot.position.y = rollPosY;
    this.bodyRoot.position.y = -0.9 + bodyBob;
    this.torsoPivot.rotation.x = torsoRx;
    this.torsoPivot.rotation.y = torsoRy;
    this.headGroup.rotation.x = headRx;
    this.shoulderL.rotation.set(armLRx, 0, armLRz);
    this.elbowL.rotation.x = elbowLRx;
    this.shoulderR.rotation.set(armRRx, 0, armRRz);
    this.elbowR.rotation.x = elbowRRx;
    this.legL.rotation.x = legLRx;
    this.legR.rotation.x = legRRx;
    this.kneeL.rotation.x = kneeLRx;
    this.kneeR.rotation.x = kneeRRx;
    this.estusFlask.visible = flaskVisible;

    // Hinged cloak: speed-driven sway + sinusoidal ripple, tucked during roll.
    this.updateCloak(step, state, speed, tuckTarget);
  }

  private updateCloak(
    step: number,
    state: PlayerActionState,
    speed: number,
    tuckTarget: number,
  ): void {
    const speedFrac = clamp(speed / PLAYER_CONSTANTS.SPRINT_SPEED, 0, 1);
    const targetSway =
      0.04 +
      speedFrac * 0.34 +
      (state === 'STAGGERED' ? 0.28 : 0) +
      (state === 'DEAD' ? -0.1 : 0);
    this.cloakSway = damp(this.cloakSway, targetSway, 9, step);
    this.cloakTuck = damp(this.cloakTuck, tuckTarget, 16, step);
    const waveFreq = 4.2 + speedFrac * 3.4;
    const waveAmp = 0.035 + speedFrac * 0.085;
    for (let i = 0; i < this.cloakPivots.length; i++) {
      const pivot = this.cloakPivots[i];
      if (!pivot) continue;
      const wave = Math.sin(this.animTime * waveFreq - i * 0.8) * waveAmp;
      const normal = this.cloakSway * (0.5 + i * 0.22) + wave;
      const tucked = 0.45 + i * 0.16;
      pivot.rotation.x = normal * (1 - this.cloakTuck) + tucked * this.cloakTuck;
    }
  }
}
