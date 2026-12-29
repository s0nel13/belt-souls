import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clamp, clampDelta, lerp } from '../core/constants';
import type { EnemyArchetype, EnemyFSMState } from '../core/types';
import type { MaterialLibrary } from '../graphics/materials';
import {
  cloneRiggedCharacter,
  cloneStaticProp,
  type CharacterMaterialTweaks,
  type RiggedCharacterInstance,
} from '../graphics/assets';

/**
 * Procedural dark-fantasy enemy rigs for the four road archetypes.
 * Sculpted from tapered cylinders, capsules, spheres, cones and toruses —
 * no raw boxes — with reusable library materials, a brief white flash on
 * damage, per-state pose animation and deterministic cleanup.
 */

const TWO_PI = Math.PI * 2;
const HALF_PI = Math.PI / 2;
const BASE_HEIGHT = 1.9;
const HIT_FLASH_SEC = 0.11;
const GLTF_FADE_SEC = 0.14;
const GLTF_SHIELD_HEIGHT = 1.05;

const DEFAULT_HEIGHTS: Readonly<Record<EnemyArchetype, number>> = Object.freeze({
  guard: 1.8,
  fast: 1.7,
  shield: 1.9,
  elite: 2.15,
});

const GLTF_HEIGHTS: Readonly<Record<EnemyArchetype, number>> = Object.freeze({
  guard: 1.85,
  fast: 1.74,
  shield: 1.96,
  elite: 2.22,
});

const GLTF_XZ_SCALES: Readonly<Record<EnemyArchetype, number>> = Object.freeze({
  guard: 1.0,
  fast: 0.9,
  shield: 1.08,
  elite: 1.12,
});

const GLTF_MATERIAL_TWEAKS: Readonly<
  Record<EnemyArchetype, CharacterMaterialTweaks | undefined>
> = Object.freeze({
  guard: Object.freeze({
    colorTint: 0x7d716a,
    metalnessMax: 0.68,
    roughnessMin: 0.5,
  }),
  fast: Object.freeze({
    colorTint: 0x454a54,
    metalnessMax: 0.7,
    roughnessMin: 0.46,
  }),
  shield: Object.freeze({
    colorTint: 0x5c636e,
    metalnessMax: 0.72,
    roughnessMin: 0.46,
  }),
  elite: Object.freeze({
    colorTint: 0x35353c,
    metalnessMax: 0.78,
    roughnessMin: 0.4,
  }),
});

function ease01(value: number): number {
  const t = clamp(value, 0, 1);
  return t * t * (3 - 2 * t);
}

function damp(current: number, target: number, rate: number, step: number): number {
  if (step <= 0) return target;
  const factor = 1 - Math.exp(-rate * step);
  return current + (target - current) * factor;
}

function statePoseValue(
  base: number,
  windup: number,
  strike: number,
  state: EnemyFSMState,
  k: number,
): number {
  if (state === 'WINDUP') return base + (windup - base) * k;
  if (state === 'ACTIVE') return windup + (strike - windup) * k;
  if (state === 'RECOVERY') return strike + (base - strike) * k;
  return base;
}

interface FlashTarget {
  readonly mesh: THREE.Mesh;
  readonly original: THREE.Material | THREE.Material[];
}

export class EnemyMeshRig {
  readonly group = new THREE.Group();
  readonly archetype: EnemyArchetype;

  private readonly proceduralRoot = new THREE.Group();
  private readonly rigRoot = new THREE.Group();
  private readonly fallPivot = new THREE.Group();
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
  private readonly weaponGroup = new THREE.Group();
  private readonly offhandGroup = new THREE.Group();
  private readonly capePivots: THREE.Group[] = [];

  private readonly ownedGeometries: THREE.BufferGeometry[] = [];
  private readonly ownedMaterials: THREE.Material[] = [];
  private readonly flashTargets: FlashTarget[] = [];
  private readonly flashMaterial: THREE.MeshStandardMaterial;
  private eliteBladeMaterial: THREE.MeshStandardMaterial | null = null;

  // Optional rigged GLTF body (procedural skeleton remains the fallback).
  private gltfRig: RiggedCharacterInstance | null = null;
  private gltfAction: THREE.AnimationAction | null = null;
  private gltfActionKey = '';
  private readonly gltfFlashTargets: FlashTarget[] = [];
  private readonly gltfPropMaterials: THREE.Material[] = [];
  private readonly gltfExtraMaterials: THREE.Material[] = [];
  private readonly gltfExtraGeometries: THREE.BufferGeometry[] = [];
  private readonly gltfCapePivots: THREE.Group[] = [];
  private readonly scratchScale = new THREE.Vector3();
  private readonly materials: MaterialLibrary;

  private readonly hasShield: boolean;
  private readonly isElite: boolean;
  private readonly isFast: boolean;

  private flashActive = false;
  private flashTimer = 0;
  private shieldBlend = 0;
  private bladeGlow = 0.05;
  private animTime = 0;
  private walkBlend = 0;

  constructor(archetype: EnemyArchetype, materials: MaterialLibrary, height?: number) {
    this.archetype = archetype;
    this.materials = materials;
    this.hasShield = archetype === 'shield';
    this.isElite = archetype === 'elite';
    this.isFast = archetype === 'fast';
    this.group.name = `EnemyRig_${archetype}`;

    this.flashMaterial = new THREE.MeshStandardMaterial({
      name: 'EnemyHitFlash',
      color: 0xffffff,
      emissive: 0xffffff,
      emissiveIntensity: 2.4,
      metalness: 0.1,
      roughness: 0.35,
    });
    this.ownedMaterials.push(this.flashMaterial);

    const targetHeight =
      Number.isFinite(height) && height !== undefined && height > 0
        ? height
        : DEFAULT_HEIGHTS[archetype];
    const yScale = targetHeight / BASE_HEIGHT;
    const xScale =
      archetype === 'shield' ? 1.15 : archetype === 'elite' ? 1.1 : archetype === 'fast' ? 0.86 : 1;
    const zScale =
      archetype === 'shield' ? 1.12 : archetype === 'elite' ? 1.08 : archetype === 'fast' ? 0.84 : 1;
    this.rigRoot.scale.set(xScale, yScale, zScale);

    this.proceduralRoot.name = 'EnemyProceduralRoot';
    this.group.add(this.proceduralRoot);
    this.proceduralRoot.add(this.rigRoot);
    this.buildSkeleton();
    this.buildBody(materials);
    this.buildHead(materials);
    this.buildLimbs(materials);
    this.buildCloak(materials);
    this.buildWeapon(materials);
  }

  triggerHitFlash(): void {
    this.flashTimer = HIT_FLASH_SEC;
    if (!this.flashActive) this.setFlashActive(true);
  }

  clearHitFlash(): void {
    this.flashTimer = 0;
    if (this.flashActive) this.setFlashActive(false);
  }

  /**
   * Attach a rigged skeleton GLTF and drive it with a THREE.AnimationMixer.
   * Procedural proxy meshes are hidden, the archetype weapon is re-parented to
   * a counter-scaled socket on the animated right hand, and shield bearers can
   * use the bundled kite-shield prop on their left hand/forearm.
   */
  attachGltfModel(gltf: GLTF, shieldGltf?: GLTF | null): void {
    this.disposeGltf();

    const rig = cloneRiggedCharacter(
      gltf,
      GLTF_HEIGHTS[this.archetype],
      GLTF_MATERIAL_TWEAKS[this.archetype],
    );
    this.gltfRig = rig;
    this.proceduralRoot.visible = false;
    rig.root.position.set(0, 0, 0);
    rig.root.rotation.set(0, 0, 0);
    const scaleXZ = GLTF_XZ_SCALES[this.archetype];
    rig.root.scale.set(scaleXZ, 1, scaleXZ);
    this.group.add(rig.root);

    rig.model.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      this.gltfFlashTargets.push({ mesh: object, original: object.material });
      if (this.flashActive) object.material = this.flashMaterial;
    });

    const socketR = this.createGltfSocket(rig, [
      'mixamorig:RightHand',
      'mixamorigRightHand',
      'RightHand',
      'DEF-hand.R',
      'hand.R',
      'handR',
      'handslot.r',
      'handslotr',
    ]);
    socketR.add(this.weaponGroup);
    // Verified paladin RightHand axes: +X = forward (+Z), +Y = along fingers
    // (-X), +Z = down (-Y). Rotation Z = -PI/2 maps weapon +Y forward out of fist.
    this.weaponGroup.position.set(0.02, 0.09, 0.02);
    this.weaponGroup.rotation.set(0, 0, -Math.PI * 0.5);
    this.fitGltfSocketToWorldScale(socketR);

    if (this.hasShield || this.isFast) {
      const socketL = this.createGltfSocket(rig, [
        'mixamorig:LeftHand',
        'mixamorigLeftHand',
        'LeftHand',
        'DEF-hand.L',
        'hand.L',
        'handL',
        'handslot.l',
        'handslotl',
      ]);
      if (this.hasShield && shieldGltf) {
        const shield = cloneStaticProp(shieldGltf, GLTF_SHIELD_HEIGHT);
        shield.name = 'GltfKiteShield';
        shield.position.set(0, 0.06, 0.02);
        shield.rotation.set(-Math.PI * 0.5, 0, -Math.PI * 0.35);
        socketL.add(shield);
        shield.traverse((object) => {
          if (!(object instanceof THREE.Mesh)) return;
          const material = object.material;
          if (Array.isArray(material)) {
            for (let i = 0; i < material.length; i++) {
              const mat = material[i];
              if (mat) this.gltfPropMaterials.push(mat);
            }
          } else {
            this.gltfPropMaterials.push(material);
          }
          this.gltfFlashTargets.push({ mesh: object, original: material });
          if (this.flashActive) object.material = this.flashMaterial;
        });
        this.offhandGroup.visible = false;
      } else if (this.hasShield) {
        socketL.add(this.offhandGroup);
        this.offhandGroup.position.set(0, 0.06, 0.02);
        this.offhandGroup.rotation.set(-Math.PI * 0.5, 0, -Math.PI * 0.35);
      } else {
        socketL.add(this.offhandGroup);
        // LeftHand mirrors the right: +Z rotation points offhand blade forward.
        this.offhandGroup.position.set(-0.02, 0.09, 0.02);
        this.offhandGroup.rotation.set(0, 0, Math.PI * 0.5);
      }
      this.fitGltfSocketToWorldScale(socketL);
    }

    this.attachGltfArchetypeDetails(rig);

    this.gltfAction = null;
    this.gltfActionKey = '';
    this.updateGltfPose('IDLE', 0, 0);
    this.group.updateMatrixWorld(true);
  }

  private attachGltfArchetypeDetails(rig: RiggedCharacterInstance): void {
    if (this.isFast) {
      const spineSocket = this.createGltfDecorSocket(rig, ['mixamorig:Spine2', 'Spine2']);
      if (spineSocket) {
        this.buildGltfCape(
          spineSocket,
          this.materials.cloakCharcoal,
          this.materials.cloakCharcoal,
          3,
          0.22,
          0.26,
          0.26,
        );
      }
      return;
    }

    if (this.isElite) {
      const headSocket = this.createGltfDecorSocket(rig, ['mixamorig:Head', 'Head']);
      if (headSocket) {
        for (let side = -1; side <= 1; side += 2) {
          const eye = new THREE.Mesh(
            new THREE.SphereGeometry(0.018, 8, 6),
            this.materials.eyeGlow,
          );
          eye.name = `gltfEliteEye${side}`;
          eye.position.set(side * 0.036, 0.05, 0.11);
          eye.scale.set(1.5, 0.55, 0.42);
          eye.castShadow = false;
          eye.receiveShadow = false;
          eye.frustumCulled = false;
          headSocket.add(eye);
          this.gltfExtraGeometries.push(eye.geometry);
          this.gltfFlashTargets.push({ mesh: eye, original: eye.material });
          if (this.flashActive) eye.material = this.flashMaterial;
        }
      }
      const spineSocket = this.createGltfDecorSocket(rig, ['mixamorig:Spine2', 'Spine2']);
      if (spineSocket) {
        this.buildGltfCape(
          spineSocket,
          this.materials.cloakBurgundy,
          this.materials.cloakCharcoal,
          4,
          0.28,
          0.32,
          0.29,
        );
      }
    }
  }

  private createGltfDecorSocket(
    rig: RiggedCharacterInstance,
    candidates: readonly string[],
  ): THREE.Group | null {
    const bone = rig.findBone(candidates);
    if (!bone) return null;
    const socket = new THREE.Group();
    socket.name = 'GltfDecorSocket';
    bone.add(socket);
    this.fitGltfSocketToWorldScale(socket);
    return socket;
  }

  private buildGltfCape(
    socket: THREE.Group,
    topMaterial: THREE.Material,
    bottomMaterial: THREE.Material,
    segments: number,
    baseTopRadius: number,
    baseBottomRadius: number,
    segmentHeight: number,
  ): void {
    const cloakRoot = new THREE.Group();
    cloakRoot.name = 'gltfCapeRoot';
    // Seat curved cylinder cape flush against the knight's back armor plate.
    cloakRoot.position.set(0, 0.17, 0.06);
    cloakRoot.scale.set(0.86, 0.96, 0.72);
    socket.add(cloakRoot);
    let parent: THREE.Object3D = cloakRoot;
    const span = Math.PI * (this.isFast ? 0.8 : 0.9);
    for (let i = 0; i < segments; i++) {
      const pivot = new THREE.Group();
      pivot.name = `gltfCapePivot${i}`;
      if (i > 0) pivot.position.set(0, -segmentHeight + 0.02, -0.018);
      parent.add(pivot);
      const topR = baseTopRadius + i * 0.02;
      const bottomR = baseBottomRadius + i * 0.025;
      const geometry = new THREE.CylinderGeometry(
        topR,
        bottomR,
        segmentHeight,
        10,
        1,
        true,
        Math.PI - span * 0.5,
        span,
      );
      const material = i === segments - 1 ? bottomMaterial : topMaterial;
      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = `gltfCapeSegment${i}`;
      mesh.position.set(0, -segmentHeight * 0.5, 0);
      mesh.castShadow = true;
      mesh.receiveShadow = false;
      mesh.frustumCulled = false;
      pivot.add(mesh);
      this.gltfExtraGeometries.push(geometry);
      this.gltfFlashTargets.push({ mesh, original: material });
      if (this.flashActive) mesh.material = this.flashMaterial;
      this.gltfCapePivots.push(pivot);
      parent = pivot;
    }
  }

  private setFlashActive(active: boolean): void {
    if (this.flashActive === active) return;
    this.flashActive = active;
    for (let i = 0; i < this.flashTargets.length; i++) {
      const target = this.flashTargets[i];
      if (!target) continue;
      target.mesh.material = active ? this.flashMaterial : target.original;
    }
    for (let i = 0; i < this.gltfFlashTargets.length; i++) {
      const target = this.gltfFlashTargets[i];
      if (!target) continue;
      target.mesh.material = active ? this.flashMaterial : target.original;
    }
  }

  dispose(): void {
    if (this.group.parent) this.group.parent.remove(this.group);
    this.disposeGltf();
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
    this.flashTargets.length = 0;
  }

  // ---------------------------------------------------------------------------
  // Pose animation
  // ---------------------------------------------------------------------------
  updatePose(
    state: EnemyFSMState,
    stateElapsed: number,
    stateDuration: number,
    walkPhase: number,
    shieldRaised: boolean,
    dt: number,
  ): void {
    const step = clampDelta(dt);
    this.animTime += step;

    if (this.flashTimer > 0) {
      this.flashTimer = Math.max(0, this.flashTimer - step);
      if (this.flashTimer <= 0 && this.flashActive) this.setFlashActive(false);
    }

    const safeDuration = Number.isFinite(stateDuration) && stateDuration > 0 ? stateDuration : 0.001;
    const safeElapsed = Number.isFinite(stateElapsed) ? Math.max(0, stateElapsed) : 0;
    const p = clamp(safeElapsed / safeDuration, 0, 1);

    const shieldTarget =
      this.hasShield && shieldRaised && state !== 'DEAD' && state !== 'STAGGERED' ? 1 : 0;
    this.shieldBlend = damp(this.shieldBlend, shieldTarget, 14, step);

    const moving = state === 'CHASE' || state === 'AGGRO';
    this.walkBlend = damp(this.walkBlend, moving ? 1 : 0, 9, step);
    const phase = Number.isFinite(walkPhase) ? walkPhase : 0;
    const s = Math.sin(phase);
    const wp = this.walkBlend;

    // Base stance.
    let fallRotX = 0;
    let fallY = 0.92;
    let bodyBob = 0;
    let torsoRx = 0.04;
    let torsoRy = 0;
    let headRx = 0;
    let armLRx = -0.18;
    let armLRz = -0.16;
    let elbowLRx = -0.32;
    let armRRx = -0.36;
    let armRRz = 0.22;
    let elbowRRx = -0.72;
    let legLRx = 0;
    let legRRx = 0;
    let kneeLRx = 0;
    let kneeRRx = 0;

    if (this.isFast) {
      torsoRx = 0.28;
      headRx = -0.16;
      armLRx = -0.62;
      armLRz = -0.28;
      elbowLRx = -0.95;
      armRRx = -0.62;
      armRRz = 0.28;
      elbowRRx = -0.95;
      legLRx = -0.08;
      legRRx = 0.08;
      kneeLRx = 0.16;
      kneeRRx = 0.16;
    } else if (this.archetype === 'elite') {
      torsoRx = 0.02;
      armRRx = -0.42;
      elbowRRx = -0.68;
      armLRx = -0.3;
      elbowLRx = -0.5;
      armLRz = -0.22;
    } else if (this.hasShield) {
      torsoRx = 0.03;
      armRRx = -0.4;
      elbowRRx = -0.76;
    }

    const breathe = Math.sin(this.animTime * (this.isElite ? 1.2 : 1.8)) * 0.015;
    torsoRx += breathe;
    headRx += breathe * 0.5;

    if (wp > 0.001) {
      const amp = wp * (this.isFast ? 0.72 : this.isElite ? 0.42 : this.hasShield ? 0.38 : 0.52);
      legLRx += -s * amp;
      legRRx += s * amp;
      kneeLRx += Math.max(0, s) * amp * 0.9;
      kneeRRx += Math.max(0, -s) * amp * 0.9;
      bodyBob += Math.abs(s) * 0.032 * wp;
      torsoRy += s * 0.06 * wp;
      torsoRx += wp * (this.isFast ? 0.12 : 0.04);
      armLRx += s * 0.34 * wp;
      armRRx += -s * 0.32 * wp;
      elbowLRx -= Math.max(0, -s) * 0.16 * wp;
      elbowRRx -= Math.max(0, s) * 0.12 * wp;
    }

    if (state === 'AGGRO') {
      const alertK = Math.sin(clamp(p, 0, 1) * Math.PI);
      armRRx -= 0.22 * alertK;
      armLRx -= 0.12 * alertK;
      headRx -= 0.06 * alertK;
    } else if (state === 'WINDUP' || state === 'ACTIVE' || state === 'RECOVERY') {
      const k = ease01(p);

      // Per-archetype windup and strike targets.
      let wTorsoRx = -0.06;
      let wTorsoRy = 0.28;
      let wHeadRx = -0.04;
      let wArmRRx = -2.35;
      let wArmRRz = 0.28;
      let wElbowRRx = -0.5;
      let wArmLRx = -0.5;
      let wArmLRz = -0.22;
      let wElbowLRx = -0.7;
      let wLegLRx = 0.16;
      let wLegRRx = -0.14;
      let wKneeLRx = 0.08;
      let wKneeRRx = 0.12;

      let sTorsoRx = 0.34;
      let sTorsoRy = -0.24;
      let sHeadRx = 0.08;
      let sArmRRx = -0.68;
      let sArmRRz = 0.02;
      let sElbowRRx = -0.12;
      let sArmLRx = -0.45;
      let sArmLRz = -0.12;
      let sElbowLRx = -0.45;
      let sLegLRx = -0.28;
      let sLegRRx = 0.26;
      let sKneeLRx = 0.16;
      let sKneeRRx = 0.18;

      if (this.isFast) {
        wTorsoRx = 0.12;
        wTorsoRy = 0.36;
        wHeadRx = -0.12;
        wArmRRx = -2.25;
        wArmRRz = 0.38;
        wElbowRRx = -0.62;
        wArmLRx = -1.95;
        wArmLRz = -0.38;
        wElbowLRx = -0.72;
        wLegLRx = 0.22;
        wLegRRx = -0.18;
        wKneeLRx = 0.14;
        wKneeRRx = 0.18;

        sTorsoRx = 0.44;
        sTorsoRy = -0.46;
        sHeadRx = 0.14;
        sArmRRx = -0.46;
        sArmRRz = 0.0;
        sElbowRRx = -0.14;
        sArmLRx = -1.02;
        sArmLRz = -0.06;
        sElbowLRx = -0.34;
        sLegLRx = -0.36;
        sLegRRx = 0.3;
        sKneeLRx = 0.22;
        sKneeRRx = 0.2;
      } else if (this.hasShield) {
        wTorsoRx = -0.04;
        wTorsoRy = 0.3;
        wHeadRx = -0.04;
        wArmRRx = -2.5;
        wArmRRz = 0.32;
        wElbowRRx = -0.42;
        wArmLRx = -0.3;
        wArmLRz = -0.22;
        wElbowLRx = -0.45;
        wLegLRx = 0.16;
        wLegRRx = -0.16;
        wKneeLRx = 0.1;
        wKneeRRx = 0.14;

        sTorsoRx = 0.38;
        sTorsoRy = -0.26;
        sHeadRx = 0.1;
        sArmRRx = -0.76;
        sArmRRz = 0.04;
        sElbowRRx = -0.1;
        sArmLRx = -0.36;
        sArmLRz = -0.16;
        sElbowLRx = -0.42;
        sLegLRx = -0.3;
        sLegRRx = 0.28;
        sKneeLRx = 0.18;
        sKneeRRx = 0.2;
      } else if (this.isElite) {
        wTorsoRx = -0.18;
        wTorsoRy = 0.34;
        wHeadRx = -0.12;
        wArmRRx = -2.78;
        wArmRRz = 0.36;
        wElbowRRx = -0.36;
        wArmLRx = -1.62;
        wArmLRz = 0.18;
        wElbowLRx = -1.08;
        wLegLRx = 0.24;
        wLegRRx = -0.2;
        wKneeLRx = 0.16;
        wKneeRRx = 0.2;

        sTorsoRx = 0.52;
        sTorsoRy = -0.3;
        sHeadRx = 0.15;
        sArmRRx = -0.54;
        sArmRRz = 0.04;
        sElbowRRx = -0.06;
        sArmLRx = -0.64;
        sArmLRz = -0.12;
        sElbowLRx = -0.26;
        sLegLRx = -0.38;
        sLegRRx = 0.38;
        sKneeLRx = 0.26;
        sKneeRRx = 0.22;
      }

      torsoRx = statePoseValue(torsoRx, wTorsoRx, sTorsoRx, state, k);
      torsoRy = statePoseValue(torsoRy, wTorsoRy, sTorsoRy, state, k);
      headRx = statePoseValue(headRx, wHeadRx, sHeadRx, state, k);
      armRRx = statePoseValue(armRRx, wArmRRx, sArmRRx, state, k);
      armRRz = statePoseValue(armRRz, wArmRRz, sArmRRz, state, k);
      elbowRRx = statePoseValue(elbowRRx, wElbowRRx, sElbowRRx, state, k);
      armLRx = statePoseValue(armLRx, wArmLRx, sArmLRx, state, k);
      armLRz = statePoseValue(armLRz, wArmLRz, sArmLRz, state, k);
      elbowLRx = statePoseValue(elbowLRx, wElbowLRx, sElbowLRx, state, k);
      legLRx = statePoseValue(legLRx, wLegLRx, sLegLRx, state, k);
      legRRx = statePoseValue(legRRx, wLegRRx, sLegRRx, state, k);
      kneeLRx = statePoseValue(kneeLRx, wKneeLRx, sKneeLRx, state, k);
      kneeRRx = statePoseValue(kneeRRx, wKneeRRx, sKneeRRx, state, k);
      if (state === 'WINDUP') {
        bodyBob -= 0.035 * k;
      } else if (state === 'ACTIVE') {
        bodyBob -= 0.055 * Math.sin(k * Math.PI);
      }
    } else if (state === 'STAGGERED') {
      const k = 1 - ease01(p);
      torsoRx = -0.16 - 0.48 * k;
      headRx = -0.26 * k;
      armLRx = -0.18 - 0.55 * k;
      armRRx = -0.36 - 0.5 * k;
      armLRz = -0.16 - 0.34 * k;
      armRRz = 0.22 + 0.34 * k;
      elbowLRx = -0.35;
      elbowRRx = -0.4;
      legLRx = 0.22 * k;
      legRRx = -0.28 * k;
      kneeLRx = 0.3 * k;
      kneeRRx = 0.25 * k;
      bodyBob = -0.06 * k;
    } else if (state === 'DEAD') {
      const e = ease01(p);
      fallRotX = -HALF_PI * e;
      fallY = lerp(0.92, 0.34, e);
      bodyBob = 0;
      armLRx = lerp(armLRx, 0.42, e);
      armRRx = lerp(armRRx, 0.32, e);
      armLRz = lerp(armLRz, -0.62, e);
      armRRz = lerp(armRRz, 0.62, e);
      elbowLRx = lerp(elbowLRx, -0.15, e);
      elbowRRx = lerp(elbowRRx, -0.15, e);
      legLRx = lerp(legLRx, 0.16, e);
      legRRx = lerp(legRRx, -0.2, e);
      kneeLRx = lerp(kneeLRx, 0.12, e);
      kneeRRx = lerp(kneeRRx, 0.12, e);
      torsoRx = 0;
      headRx = -0.2 * e;
    }

    if (this.hasShield) {
      const sb = this.shieldBlend;
      armLRx = lerp(armLRx, -1.18, sb);
      armLRz = lerp(armLRz, 0.34, sb);
      elbowLRx = lerp(elbowLRx, -0.76, sb);
      torsoRx = lerp(torsoRx, torsoRx - 0.04, sb);
    }

    if (this.eliteBladeMaterial) {
      let target = 0.06;
      if (state === 'WINDUP') {
        target =
          lerp(0.22, 3.6, p) +
          Math.sin(this.animTime * 26) * 0.16 * p;
      } else if (state === 'ACTIVE') {
        target = 3.4;
      } else if (state === 'RECOVERY') {
        target = lerp(3.0, 0.06, p);
      }
      this.bladeGlow = damp(this.bladeGlow, Math.max(0, target), 12, step);
      this.eliteBladeMaterial.emissiveIntensity = this.bladeGlow;
    }

    for (let i = 0; i < this.capePivots.length; i++) {
      const pivot = this.capePivots[i];
      if (!pivot) continue;
      const sway =
        Math.sin(this.animTime * 2.3 + i * 0.55) * 0.05 +
        wp * 0.16 +
        (state === 'ACTIVE' ? 0.12 : 0);
      pivot.rotation.x = 0.05 + sway;
    }

    for (let i = 0; i < this.gltfCapePivots.length; i++) {
      const pivot = this.gltfCapePivots[i];
      if (!pivot) continue;
      const sway =
        Math.sin(this.animTime * 2.3 + i * 0.55) * 0.05 +
        wp * 0.16 +
        (state === 'ACTIVE' ? 0.12 : 0);
      pivot.rotation.x = 0.05 + sway;
    }

    this.fallPivot.rotation.x = fallRotX;
    this.fallPivot.position.y = fallY;
    this.bodyRoot.position.y = -0.92 + bodyBob;
    this.torsoPivot.rotation.x = torsoRx;
    this.torsoPivot.rotation.y = torsoRy;
    this.headGroup.rotation.x = headRx;
    this.headGroup.rotation.y = 0;
    this.shoulderL.rotation.set(armLRx, 0, armLRz);
    this.elbowL.rotation.x = elbowLRx;
    this.shoulderR.rotation.set(armRRx, 0, armRRz);
    this.elbowR.rotation.x = elbowRRx;
    this.legL.rotation.x = legLRx;
    this.legR.rotation.x = legRRx;
    this.kneeL.rotation.x = kneeLRx;
    this.kneeR.rotation.x = kneeRRx;

    if (!this.gltfRig) {
      if (this.hasShield) {
        // Keep the tower shield upright in world space regardless of arm angle.
        const inheritedX = torsoRx + armLRx + elbowLRx;
        this.offhandGroup.rotation.set(-inheritedX - 0.08 * this.shieldBlend, 0, 0);
      }

      this.weaponGroup.rotation.z = Math.sin(this.animTime * 1.5) * 0.02;
    }

    this.updateGltfPose(state, p, step);
  }

  // ---------------------------------------------------------------------------
  // Rigged GLTF animation + helpers
  // ---------------------------------------------------------------------------
  private disposeGltf(): void {
    if (this.flashActive) this.setFlashActive(false);
    if (this.gltfRig) {
      this.gltfRig.dispose();
      this.gltfRig = null;
    }
    this.gltfAction = null;
    this.gltfActionKey = '';
    this.gltfFlashTargets.length = 0;
    for (let i = 0; i < this.gltfPropMaterials.length; i++) {
      const material = this.gltfPropMaterials[i];
      if (material) material.dispose();
    }
    this.gltfPropMaterials.length = 0;
    for (let i = 0; i < this.gltfExtraMaterials.length; i++) {
      const material = this.gltfExtraMaterials[i];
      if (material) material.dispose();
    }
    this.gltfExtraMaterials.length = 0;
    for (let i = 0; i < this.gltfExtraGeometries.length; i++) {
      const geometry = this.gltfExtraGeometries[i];
      if (geometry) geometry.dispose();
    }
    this.gltfExtraGeometries.length = 0;
    this.gltfCapePivots.length = 0;

    // Restore procedural weapon/offhand transforms for fallback rendering.
    if (this.weaponGroup.parent !== this.handR) {
      this.weaponGroup.removeFromParent();
      this.handR.add(this.weaponGroup);
    }
    this.weaponGroup.position.set(0, -0.03, 0.03);
    this.weaponGroup.rotation.set(Math.PI, 0, 0);

    if (this.offhandGroup.parent !== this.handL) {
      this.offhandGroup.removeFromParent();
      this.handL.add(this.offhandGroup);
    }
    this.offhandGroup.position.set(0, -0.03, 0.03);
    this.offhandGroup.rotation.set(this.isFast ? Math.PI : 0, 0, 0);
    this.offhandGroup.visible = true;
  }

  private createGltfSocket(
    rig: RiggedCharacterInstance,
    candidates: readonly string[],
  ): THREE.Group {
    const bone = rig.findBone(candidates);
    const socket = new THREE.Group();
    socket.name = 'GltfEnemyWeaponSocket';
    if (bone) {
      bone.add(socket);
    } else {
      rig.root.add(socket);
      socket.position.set(0.36, 1.05, 0.05);
    }
    return socket;
  }

  private fitGltfSocketToWorldScale(socket: THREE.Group): void {
    const parent = socket.parent;
    if (!parent) return;
    this.group.updateMatrixWorld(true);
    this.scratchScale.setFromMatrixScale(parent.matrixWorld);
    const sx = Math.abs(this.scratchScale.x) > 1e-5 ? 1 / this.scratchScale.x : 1;
    const sy = Math.abs(this.scratchScale.y) > 1e-5 ? 1 / this.scratchScale.y : 1;
    const sz = Math.abs(this.scratchScale.z) > 1e-5 ? 1 / this.scratchScale.z : 1;
    socket.scale.set(sx, sy, sz);
  }

  private updateGltfPose(state: EnemyFSMState, p: number, step: number): void {
    const rig = this.gltfRig;
    if (!rig) return;

    let candidates: readonly string[];
    let loop = true;
    let key: string = state;
    let clampAtEnd = false;
    let controlledAttack = false;

    switch (state) {
      case 'IDLE':
      case 'AGGRO':
        candidates = ['Idle_Combat', 'Idle'];
        key = 'IDLE';
        break;
      case 'CHASE':
        candidates = this.isFast ? ['Run', 'Walk'] : ['Walk', 'Run'];
        key = 'CHASE';
        break;
      case 'WINDUP':
      case 'ACTIVE':
        candidates = ['Attack_Slash'];
        loop = false;
        clampAtEnd = true;
        key = 'ATTACK';
        controlledAttack = true;
        break;
      case 'RECOVERY':
        candidates = ['Idle_Combat', 'Idle'];
        key = 'RECOVERY';
        break;
      case 'STAGGERED':
        candidates = ['Hit_Heavy', 'Hit_Light'];
        loop = false;
        clampAtEnd = true;
        key = 'STAGGERED';
        break;
      case 'DEAD':
        candidates = ['Death'];
        loop = false;
        clampAtEnd = true;
        key = 'DEAD';
        break;
      default:
        candidates = ['Idle_Combat', 'Idle'];
        key = 'IDLE';
        break;
    }

    if (key !== this.gltfActionKey) {
      this.startGltfAction(rig, candidates, key, loop, clampAtEnd);
    }

    if (controlledAttack && this.gltfAction) {
      const action = this.gltfAction;
      const clipDuration = action.getClip().duration;
      const safeDuration = Number.isFinite(clipDuration) && clipDuration > 0.001 ? clipDuration : 1;
      action.paused = true;
      action.timeScale = 1;
      let fraction = 0;
      if (state === 'WINDUP') {
        // Advance swiftly into the raised-weapon pose, then slow/hold near apex.
        if (p < 0.8) {
          fraction = ease01(p / 0.8) * 0.4;
        } else {
          fraction = 0.4 + ease01((p - 0.8) / 0.2) * 0.04;
        }
      } else {
        fraction = 0.44 + ease01(p) * 0.44;
      }
      const targetTime = clamp(fraction, 0, 0.95) * safeDuration;
      if (Number.isFinite(targetTime)) action.time = targetTime;
    }

    rig.mixer.update(step);
  }

  private startGltfAction(
    rig: RiggedCharacterInstance,
    candidates: readonly string[],
    key: string,
    loop: boolean,
    clampAtEnd: boolean,
  ): void {
    this.gltfActionKey = key;
    const clip = rig.getClip(candidates);
    const prev = this.gltfAction;
    if (!clip) {
      if (prev) {
        prev.fadeOut(GLTF_FADE_SEC);
        this.gltfAction = null;
      }
      return;
    }
    const next = rig.mixer.clipAction(clip);
    if (prev === next) {
      if (!loop) {
        next.reset();
        next.enabled = true;
        next.setEffectiveWeight(1);
        next.setLoop(THREE.LoopOnce, 1);
        next.clampWhenFinished = clampAtEnd;
        next.timeScale = 1;
        next.paused = false;
        next.play();
      }
      return;
    }

    next.reset();
    next.enabled = true;
    next.setEffectiveWeight(1);
    next.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
    next.clampWhenFinished = !loop && clampAtEnd;
    next.timeScale = 1;
    next.paused = false;
    next.play();

    if (prev) {
      prev.crossFadeTo(next, GLTF_FADE_SEC, false);
    }
    this.gltfAction = next;
  }

  // ---------------------------------------------------------------------------
  // Rig construction helpers
  // ---------------------------------------------------------------------------
  private addMesh(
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
    this.flashTargets.push({ mesh, original: material });
    return mesh;
  }

  private buildSkeleton(): void {
    this.rigRoot.add(this.fallPivot);
    this.fallPivot.position.set(0, 0.92, 0);
    this.fallPivot.add(this.bodyRoot);
    this.bodyRoot.position.set(0, -0.92, 0);

    this.torsoPivot.position.set(0, 1.0, 0);
    this.bodyRoot.add(this.torsoPivot);

    const shoulderX =
      this.hasShield ? 0.45 : this.isElite ? 0.43 : this.isFast ? 0.3 : 0.37;
    this.shoulderL.position.set(-shoulderX, 0.46, 0);
    this.shoulderR.position.set(shoulderX, 0.46, 0);
    this.torsoPivot.add(this.shoulderL);
    this.torsoPivot.add(this.shoulderR);

    this.elbowL.position.set(0, -0.34, 0);
    this.elbowR.position.set(0, -0.34, 0);
    this.shoulderL.add(this.elbowL);
    this.shoulderR.add(this.elbowR);

    this.handL.position.set(0, -0.33, 0);
    this.handR.position.set(0, -0.33, 0);
    this.elbowL.add(this.handL);
    this.elbowR.add(this.handR);

    const hipX = this.isFast ? 0.13 : this.hasShield ? 0.18 : 0.155;
    this.legL.position.set(-hipX, 0.92, 0);
    this.legR.position.set(hipX, 0.92, 0);
    this.bodyRoot.add(this.legL);
    this.bodyRoot.add(this.legR);

    this.kneeL.position.set(0, -0.4, 0);
    this.kneeR.position.set(0, -0.4, 0);
    this.legL.add(this.kneeL);
    this.legR.add(this.kneeR);
  }

  private buildBody(materials: MaterialLibrary): void {
    const bodyMat = this.isFast ? materials.cloakCharcoal : materials.darkSteel;
    const plateMat = this.isElite ? materials.darkSteel : materials.wornSteel;
    const trimMat = this.isElite ? materials.wornSteel : materials.darkSteel;

    this.addMesh(
      this.bodyRoot,
      new THREE.CylinderGeometry(0.24, 0.27, 0.22, 10),
      materials.darkSteel,
      'pelvis',
      0,
      0.93,
      0,
    );

    const tassetHeight = this.isFast ? 0.42 : 0.3;
    this.addMesh(
      this.bodyRoot,
      new THREE.CylinderGeometry(0.235, this.isFast ? 0.29 : 0.34, tassetHeight, 10, 1, true),
      this.isFast ? materials.cloakCharcoal : materials.agedLeather,
      'tassets',
      0,
      0.79,
      0,
    );

    const belt = this.addMesh(
      this.bodyRoot,
      new THREE.TorusGeometry(0.265, 0.036, 6, 14),
      materials.agedLeather,
      'belt',
      0,
      1.02,
      0,
    );
    belt.rotation.x = HALF_PI;
    const buckle = this.addMesh(
      this.bodyRoot,
      new THREE.CylinderGeometry(0.05, 0.056, 0.04, 8),
      trimMat,
      'beltBuckle',
      0,
      1.02,
      0.27,
    );
    buckle.rotation.x = HALF_PI;

    const torsoTopR = this.hasShield ? 0.4 : this.isElite ? 0.36 : this.isFast ? 0.27 : 0.33;
    const torsoBottomR = this.hasShield ? 0.3 : this.isElite ? 0.27 : this.isFast ? 0.21 : 0.25;
    this.addMesh(
      this.torsoPivot,
      new THREE.CylinderGeometry(torsoTopR, torsoBottomR, 0.52, 10),
      bodyMat,
      'torso',
      0,
      0.26,
      0,
    );

    const chest = this.addMesh(
      this.torsoPivot,
      new THREE.SphereGeometry(this.hasShield ? 0.35 : this.isElite ? 0.32 : 0.3, 12, 8),
      plateMat,
      'chestPlate',
      0,
      0.38,
      0.05,
    );
    chest.scale.set(1.08, 0.82, 0.74);

    this.addMesh(
      this.torsoPivot,
      new THREE.CylinderGeometry(0.17, 0.22, 0.12, 10),
      plateMat,
      'gorget',
      0,
      0.56,
      0,
    );

    if (this.isFast) {
      // Ragged charcoal mantle draped over the shoulders.
      this.addMesh(
        this.torsoPivot,
        new THREE.CylinderGeometry(0.28, 0.4, 0.26, 10, 1, true),
        materials.cloakCharcoal,
        'mantle',
        0,
        0.5,
        -0.02,
      );
    } else if (this.isElite) {
      // Heavy layered collar.
      const collar = this.addMesh(
        this.torsoPivot,
        new THREE.CylinderGeometry(0.24, 0.32, 0.2, 10, 1, true),
        materials.darkSteel,
        'warCollar',
        0,
        0.54,
        -0.02,
      );
      collar.scale.set(1.12, 1, 1.05);
      const chain = this.addMesh(
        this.torsoPivot,
        new THREE.TorusGeometry(0.31, 0.022, 5, 14),
        materials.wornSteel,
        'chestChain',
        0,
        0.18,
        0.03,
      );
      chain.rotation.x = HALF_PI + 0.25;
      chain.scale.set(1, 0.8, 1);
    }
  }

  private buildHead(materials: MaterialLibrary): void {
    this.headGroup.position.set(0, 0.62, 0);
    this.torsoPivot.add(this.headGroup);

    if (this.isFast) {
      // Lean stalker: deep hood and glowing eyes.
      const hood = this.addMesh(
        this.headGroup,
        new THREE.SphereGeometry(0.19, 12, 10),
        materials.cloakCharcoal,
        'hood',
        0,
        0.14,
        -0.02,
      );
      hood.scale.set(1.02, 1.16, 1.1);
      const hoodPeak = this.addMesh(
        this.headGroup,
        new THREE.ConeGeometry(0.13, 0.34, 7),
        materials.cloakCharcoal,
        'hoodPeak',
        0,
        0.36,
        -0.08,
      );
      hoodPeak.rotation.x = -0.34;
      const faceWrap = this.addMesh(
        this.headGroup,
        new THREE.CylinderGeometry(0.145, 0.16, 0.14, 10),
        materials.agedLeather,
        'faceWrap',
        0,
        0.05,
        0.01,
      );
      faceWrap.scale.set(1, 1, 1.05);
      this.addEyes(materials, 0.02, 0.045, 0.155, 1.35);
      return;
    }

    const helmMat = this.isElite ? materials.darkSteel : materials.wornSteel;
    const trimMat = this.isElite ? materials.wornSteel : materials.darkSteel;
    const helmRadius = this.isElite ? 0.175 : this.hasShield ? 0.17 : 0.16;
    const helm = this.addMesh(
      this.headGroup,
      new THREE.SphereGeometry(helmRadius, 12, 10),
      helmMat,
      'helm',
      0,
      0.13,
      0,
    );
    helm.scale.set(1, 1.12, 1.03);

    const brow = this.addMesh(
      this.headGroup,
      new THREE.CylinderGeometry(
        helmRadius + 0.006,
        helmRadius + 0.006,
        0.075,
        12,
        1,
        true,
        -0.72,
        1.44,
      ),
      trimMat,
      'visorBrow',
      0,
      0.145,
      0,
    );
    brow.rotation.y = 0;

    this.addEyes(materials, 0.115, 0.135, helmRadius * 0.995, 1.15);

    if (this.isElite) {
      const crest = this.addMesh(
        this.headGroup,
        new THREE.ConeGeometry(0.06, 0.36, 5),
        materials.wornSteel,
        'helmCrest',
        0,
        0.39,
        -0.03,
      );
      crest.rotation.x = -0.16;
      const crestFin = this.addMesh(
        this.headGroup,
        new THREE.CylinderGeometry(0.02, 0.045, 0.24, 4),
        materials.darkSteel,
        'helmFin',
        0,
        0.3,
        -0.12,
      );
      crestFin.rotation.x = -0.5;
      for (let side = -1; side <= 1; side += 2) {
        const horn = this.addMesh(
          this.headGroup,
          new THREE.ConeGeometry(0.04, 0.22, 6),
          materials.darkSteel,
          `helmHorn${side}`,
          side * 0.15,
          0.22,
          -0.02,
        );
        horn.rotation.z = side * -0.85;
      }
    } else if (this.hasShield) {
      const crown = this.addMesh(
        this.headGroup,
        new THREE.TorusGeometry(helmRadius + 0.012, 0.025, 6, 14),
        trimMat,
        'helmCrown',
        0,
        0.2,
        0,
      );
      crown.rotation.x = HALF_PI;
      const ridge = this.addMesh(
        this.headGroup,
        new THREE.CylinderGeometry(0.022, 0.03, 0.18, 5),
        trimMat,
        'helmRidge',
        0,
        0.31,
        -0.02,
      );
      ridge.rotation.x = -0.2;
    } else {
      const crest = this.addMesh(
        this.headGroup,
        new THREE.ConeGeometry(0.038, 0.2, 5),
        trimMat,
        'helmCrest',
        0,
        0.34,
        -0.03,
      );
      crest.rotation.x = -0.24;
    }

    const nasal = this.addMesh(
      this.headGroup,
      new THREE.CylinderGeometry(0.016, 0.024, 0.16, 6),
      trimMat,
      'nasalGuard',
      0,
      0.105,
      helmRadius + 0.006,
    );
    nasal.rotation.x = 0.04;
  }

  private addEyes(
    materials: MaterialLibrary,
    y: number,
    spread: number,
    z: number,
    scaleY: number,
  ): void {
    for (let side = -1; side <= 1; side += 2) {
      const eye = this.addMesh(
        this.headGroup,
        new THREE.SphereGeometry(0.026, 8, 6),
        materials.eyeGlow,
        `eye${side}`,
        side * spread,
        y,
        z,
      );
      eye.scale.set(1.6, scaleY * 0.55, 0.42);
    }
  }

  private buildLimbs(materials: MaterialLibrary): void {
    const limbMat = this.isFast ? materials.cloakCharcoal : materials.agedLeather;
    const plateMat = this.isElite ? materials.darkSteel : materials.wornSteel;
    const trimMat = this.isElite ? materials.wornSteel : materials.darkSteel;
    const armR =
      this.hasShield ? 0.1 : this.isElite ? 0.1 : this.isFast ? 0.075 : 0.09;
    const pauldronR =
      this.hasShield ? 0.3 : this.isElite ? 0.27 : this.isFast ? 0.16 : 0.22;

    // Left pauldron + arm.
    const pauldronL = this.addMesh(
      this.shoulderL,
      new THREE.SphereGeometry(pauldronR, 10, 7, 0, TWO_PI, 0, Math.PI * 0.62),
      this.hasShield ? materials.darkSteel : plateMat,
      'pauldronL',
      0,
      0.02,
      0,
    );
    pauldronL.scale.set(1.08, 0.9, 1.05);
    pauldronL.rotation.z = 0.16;
    if (this.hasShield || this.isElite) {
      const spike = this.addMesh(
        this.shoulderL,
        new THREE.ConeGeometry(0.05, 0.24, 6),
        trimMat,
        'pauldronSpikeL',
        -0.17,
        0.06,
        0,
      );
      spike.rotation.z = 1.05;
    }

    this.addMesh(
      this.shoulderL,
      new THREE.CylinderGeometry(armR, armR * 0.84, 0.34, 8),
      limbMat,
      'upperArmL',
      0,
      -0.18,
      0,
    );
    this.addMesh(
      this.shoulderL,
      new THREE.SphereGeometry(armR * 0.9, 8, 6),
      trimMat,
      'elbowJointL',
      0,
      -0.35,
      0,
    );
    this.addMesh(
      this.elbowL,
      new THREE.CylinderGeometry(armR * 0.86, armR * 0.72, 0.32, 8),
      plateMat,
      'forearmL',
      0,
      -0.16,
      0,
    );
    this.addMesh(
      this.handL,
      new THREE.SphereGeometry(armR * 0.78, 8, 6),
      materials.agedLeather,
      'handL',
      0,
      0,
      0,
    );

    // Right pauldron + arm.
    const pauldronRScale = this.hasShield ? 1.12 : this.isElite ? 1.06 : 1;
    const pauldronRight = this.addMesh(
      this.shoulderR,
      new THREE.SphereGeometry(pauldronR * pauldronRScale, 10, 7, 0, TWO_PI, 0, Math.PI * 0.58),
      this.hasShield ? materials.darkSteel : plateMat,
      'pauldronR',
      0,
      0.03,
      0,
    );
    pauldronRight.scale.set(1.05, 0.88, 1.02);
    pauldronRight.rotation.z = -0.14;
    if (this.isElite || this.isFast) {
      const spike = this.addMesh(
        this.shoulderR,
        new THREE.ConeGeometry(0.04, this.isElite ? 0.22 : 0.14, 6),
        trimMat,
        'pauldronSpikeR',
        0.15,
        0.05,
        0,
      );
      spike.rotation.z = -1.12;
    }

    this.addMesh(
      this.shoulderR,
      new THREE.CylinderGeometry(armR, armR * 0.84, 0.34, 8),
      limbMat,
      'upperArmR',
      0,
      -0.18,
      0,
    );
    this.addMesh(
      this.shoulderR,
      new THREE.SphereGeometry(armR * 0.9, 8, 6),
      trimMat,
      'elbowJointR',
      0,
      -0.35,
      0,
    );
    this.addMesh(
      this.elbowR,
      new THREE.CylinderGeometry(armR * 0.86, armR * 0.72, 0.32, 8),
      plateMat,
      'forearmR',
      0,
      -0.16,
      0,
    );
    this.addMesh(
      this.handR,
      new THREE.SphereGeometry(armR * 0.78, 8, 6),
      materials.agedLeather,
      'handR',
      0,
      0,
      0,
    );

    // Legs.
    const thighR = this.hasShield ? 0.13 : this.isElite ? 0.125 : this.isFast ? 0.095 : 0.115;
    const shinR = thighR * 0.86;
    const footR = shinR * (this.hasShield || this.isElite ? 1.12 : 1.0);

    this.addMesh(
      this.legL,
      new THREE.CylinderGeometry(thighR, thighR * 0.84, 0.4, 8),
      limbMat,
      'thighL',
      0,
      -0.2,
      0,
    );
    this.addMesh(
      this.legL,
      new THREE.SphereGeometry(thighR * 0.82, 8, 6),
      trimMat,
      'kneeJointL',
      0,
      -0.41,
      0,
    );
    this.addMesh(
      this.kneeL,
      new THREE.CylinderGeometry(shinR, shinR * 0.82, 0.36, 8),
      plateMat,
      'shinL',
      0,
      -0.18,
      0,
    );
    const footL = this.addMesh(
      this.kneeL,
      new THREE.CylinderGeometry(footR, footR * 1.12, 0.23, 8),
      trimMat,
      'footL',
      0,
      -0.43,
      0.07,
    );
    footL.rotation.x = HALF_PI;

    this.addMesh(
      this.legR,
      new THREE.CylinderGeometry(thighR, thighR * 0.84, 0.4, 8),
      limbMat,
      'thighR',
      0,
      -0.2,
      0,
    );
    this.addMesh(
      this.legR,
      new THREE.SphereGeometry(thighR * 0.82, 8, 6),
      trimMat,
      'kneeJointR',
      0,
      -0.41,
      0,
    );
    this.addMesh(
      this.kneeR,
      new THREE.CylinderGeometry(shinR, shinR * 0.82, 0.36, 8),
      plateMat,
      'shinR',
      0,
      -0.18,
      0,
    );
    const footR2 = this.addMesh(
      this.kneeR,
      new THREE.CylinderGeometry(footR, footR * 1.12, 0.23, 8),
      trimMat,
      'footR',
      0,
      -0.43,
      0.07,
    );
    footR2.rotation.x = HALF_PI;
  }

  private buildCloak(materials: MaterialLibrary): void {
    if (this.isElite) {
      const cloakRoot = new THREE.Group();
      cloakRoot.name = 'eliteCapeRoot';
      cloakRoot.position.set(0, 0.46, -0.18);
      this.torsoPivot.add(cloakRoot);
      let parent: THREE.Object3D = cloakRoot;
      const span = Math.PI * 0.9;
      const segments = 4;
      for (let i = 0; i < segments; i++) {
        const pivot = new THREE.Group();
        pivot.name = `eliteCapePivot${i}`;
        if (i > 0) pivot.position.set(0, -0.26, -0.018);
        parent.add(pivot);
        const topR = 0.27 + i * 0.025;
        const bottomR = 0.31 + i * 0.034;
        this.addMesh(
          pivot,
          new THREE.CylinderGeometry(topR, bottomR, 0.29, 10, 1, true, Math.PI - span * 0.5, span),
          i === segments - 1 ? materials.cloakCharcoal : materials.cloakBurgundy,
          `eliteCapeSegment${i}`,
          0,
          -0.145,
          0,
        );
        this.capePivots.push(pivot);
        parent = pivot;
      }
    } else if (this.hasShield) {
      const tabard = this.addMesh(
        this.torsoPivot,
        new THREE.CylinderGeometry(0.3, 0.36, 0.46, 10, 1, true, Math.PI * 0.55, Math.PI * 0.9),
        materials.cloakBurgundy,
        'tabard',
        0,
        0.02,
        -0.02,
      );
      tabard.rotation.y = 0;
    } else if (this.isFast) {
      const tail = this.addMesh(
        this.torsoPivot,
        new THREE.CylinderGeometry(0.24, 0.36, 0.5, 8, 1, true),
        materials.cloakCharcoal,
        'mantleTail',
        0,
        0.08,
        -0.08,
      );
      tail.scale.set(1, 1, 0.72);
      tail.rotation.x = 0.14;
    } else {
      // Guard: short charcoal shoulder wrap.
      this.addMesh(
        this.torsoPivot,
        new THREE.CylinderGeometry(0.34, 0.39, 0.18, 10, 1, true),
        materials.cloakCharcoal,
        'shoulderWrap',
        0,
        0.47,
        -0.01,
      );
    }
  }

  private buildWeapon(materials: MaterialLibrary): void {
    this.weaponGroup.name = 'weaponGroup';
    this.weaponGroup.position.set(0, -0.03, 0.03);
    this.weaponGroup.rotation.x = Math.PI;
    this.handR.add(this.weaponGroup);

    this.offhandGroup.name = 'offhandGroup';
    this.offhandGroup.position.set(0, -0.03, 0.03);
    this.handL.add(this.offhandGroup);

    if (this.isFast) {
      this.offhandGroup.rotation.x = Math.PI;
      this.buildDagger(this.weaponGroup, materials, 'daggerR');
      this.buildDagger(this.offhandGroup, materials, 'daggerL');
      return;
    }

    if (this.hasShield) {
      this.buildTowerShield(this.offhandGroup, materials);
      this.buildMace(this.weaponGroup, materials);
      return;
    }

    if (this.isElite) {
      this.buildGreatsword(this.weaponGroup, materials);
      return;
    }

    this.buildBroadsword(this.weaponGroup, materials);
  }

  private buildDagger(parent: THREE.Object3D, materials: MaterialLibrary, tag: string): void {
    this.addMesh(
      parent,
      new THREE.CylinderGeometry(0.022, 0.026, 0.17, 6),
      materials.agedLeather,
      `${tag}Grip`,
      0,
      0,
      0,
    );
    const guard = this.addMesh(
      parent,
      new THREE.CylinderGeometry(0.02, 0.02, 0.15, 6),
      materials.darkSteel,
      `${tag}Guard`,
      0,
      0.085,
      0,
    );
    guard.rotation.z = HALF_PI;
    const blade = this.addMesh(
      parent,
      new THREE.CylinderGeometry(0.018, 0.044, 0.44, 4),
      materials.wornSteel,
      `${tag}Blade`,
      0.02,
      0.31,
      0,
    );
    blade.rotation.y = Math.PI / 4;
    blade.rotation.z = -0.08;
    const tip = this.addMesh(
      parent,
      new THREE.ConeGeometry(0.018, 0.17, 4),
      materials.wornSteel,
      `${tag}Tip`,
      0.058,
      0.6,
      0,
    );
    tip.rotation.y = Math.PI / 4;
    tip.rotation.z = -0.3;
  }

  private buildBroadsword(parent: THREE.Object3D, materials: MaterialLibrary): void {
    this.addMesh(
      parent,
      new THREE.CylinderGeometry(0.026, 0.031, 0.22, 8),
      materials.agedLeather,
      'guardSwordGrip',
      0,
      0,
      0,
    );
    this.addMesh(
      parent,
      new THREE.SphereGeometry(0.048, 8, 6),
      materials.wornSteel,
      'guardSwordPommel',
      0,
      -0.135,
      0,
    );
    const guard = this.addMesh(
      parent,
      new THREE.CylinderGeometry(0.026, 0.026, 0.32, 8),
      materials.darkSteel,
      'guardSwordGuard',
      0,
      0.15,
      0,
    );
    guard.rotation.z = HALF_PI;
    const blade = this.addMesh(
      parent,
      new THREE.CylinderGeometry(0.032, 0.06, 0.86, 4),
      materials.wornSteel,
      'guardSwordBlade',
      0,
      0.6,
      0,
    );
    blade.rotation.y = Math.PI / 4;
    const tip = this.addMesh(
      parent,
      new THREE.ConeGeometry(0.032, 0.18, 4),
      materials.wornSteel,
      'guardSwordTip',
      0,
      1.12,
      0,
    );
    tip.rotation.y = Math.PI / 4;
  }

  private buildMace(parent: THREE.Object3D, materials: MaterialLibrary): void {
    this.addMesh(
      parent,
      new THREE.CylinderGeometry(0.04, 0.047, 1.05, 8),
      materials.woodProp,
      'maceHaft',
      0,
      0.28,
      0,
    );
    this.addMesh(
      parent,
      new THREE.CylinderGeometry(0.05, 0.052, 0.24, 8),
      materials.agedLeather,
      'maceGrip',
      0,
      0.02,
      0,
    );
    this.addMesh(
      parent,
      new THREE.SphereGeometry(0.058, 8, 6),
      materials.darkSteel,
      'macePommel',
      0,
      -0.27,
      0,
    );
    const head = this.addMesh(
      parent,
      new THREE.CylinderGeometry(0.2, 0.2, 0.38, 8),
      materials.darkSteel,
      'maceHead',
      0,
      0.83,
      0,
    );
    head.rotation.z = HALF_PI;
    for (let side = -1; side <= 1; side += 2) {
      const collar = this.addMesh(
        parent,
        new THREE.CylinderGeometry(0.22, 0.22, 0.05, 8),
        materials.wornSteel,
        `maceCollar${side}`,
        side * 0.14,
        0.83,
        0,
      );
      collar.rotation.z = HALF_PI;
      const spike = this.addMesh(
        parent,
        new THREE.ConeGeometry(0.065, 0.22, 6),
        materials.wornSteel,
        `maceSpike${side}`,
        side * 0.3,
        0.83,
        0,
      );
      spike.rotation.z = side > 0 ? -HALF_PI : HALF_PI;
    }
  }

  private buildTowerShield(parent: THREE.Object3D, materials: MaterialLibrary): void {
    const body = this.addMesh(
      parent,
      new THREE.SphereGeometry(0.42, 14, 12),
      materials.darkSteel,
      'towerShieldBody',
      0,
      0.08,
      0,
    );
    body.scale.set(0.84, 1.34, 0.2);

    const face = this.addMesh(
      parent,
      new THREE.SphereGeometry(0.33, 12, 10),
      materials.wornSteel,
      'towerShieldFace',
      0,
      0.1,
      0.065,
    );
    face.scale.set(0.68, 1.2, 0.18);

    const rim = this.addMesh(
      parent,
      new THREE.TorusGeometry(0.36, 0.036, 6, 18),
      materials.darkSteel,
      'towerShieldRim',
      0,
      0.08,
      0.014,
    );
    rim.scale.set(0.84, 1.34, 1);

    const spine = this.addMesh(
      parent,
      new THREE.CylinderGeometry(0.045, 0.052, 0.94, 6),
      materials.wornSteel,
      'towerShieldSpine',
      0,
      0.08,
      0.115,
    );
    spine.scale.set(1, 1, 0.55);

    this.addMesh(
      parent,
      new THREE.SphereGeometry(0.115, 10, 8),
      materials.darkSteel,
      'towerShieldBoss',
      0,
      0.1,
      0.15,
    );

    for (let i = 0; i < 4; i++) {
      const rx = i < 2 ? -0.19 : 0.19;
      const ry = i % 2 === 0 ? -0.26 : 0.42;
      this.addMesh(
        parent,
        new THREE.SphereGeometry(0.036, 6, 5),
        materials.wornSteel,
        `towerShieldRivet${i}`,
        rx,
        ry,
        0.125,
      );
    }
  }

  private buildGreatsword(parent: THREE.Object3D, materials: MaterialLibrary): void {
    const bladeMaterial = materials.darkSteel.clone();
    bladeMaterial.name = 'EnemyEliteGreatswordBlade';
    bladeMaterial.color.setHex(0x2b3038);
    bladeMaterial.metalness = 0.9;
    bladeMaterial.roughness = 0.34;
    bladeMaterial.emissive.setHex(0xff5a1f);
    bladeMaterial.emissiveIntensity = 0.06;
    this.ownedMaterials.push(bladeMaterial);
    this.eliteBladeMaterial = bladeMaterial;

    this.addMesh(
      parent,
      new THREE.CylinderGeometry(0.034, 0.04, 0.36, 8),
      materials.agedLeather,
      'eliteSwordGrip',
      0,
      0,
      0,
    );
    this.addMesh(
      parent,
      new THREE.SphereGeometry(0.062, 8, 6),
      materials.darkSteel,
      'eliteSwordPommel',
      0,
      -0.22,
      0,
    );
    const guard = this.addMesh(
      parent,
      new THREE.CylinderGeometry(0.034, 0.034, 0.48, 8),
      materials.darkSteel,
      'eliteSwordGuard',
      0,
      0.2,
      0,
    );
    guard.rotation.z = HALF_PI;
    for (let side = -1; side <= 1; side += 2) {
      const quillon = this.addMesh(
        parent,
        new THREE.ConeGeometry(0.04, 0.14, 6),
        materials.wornSteel,
        `eliteSwordQuillon${side}`,
        side * 0.27,
        0.2,
        0,
      );
      quillon.rotation.z = side > 0 ? -HALF_PI : HALF_PI;
    }

    const blade = this.addMesh(
      parent,
      new THREE.CylinderGeometry(0.042, 0.088, 1.38, 4),
      bladeMaterial,
      'eliteSwordBlade',
      0,
      1.0,
      0,
    );
    blade.rotation.y = Math.PI / 4;

    const tip = this.addMesh(
      parent,
      new THREE.ConeGeometry(0.042, 0.3, 4),
      bladeMaterial,
      'eliteSwordTip',
      0,
      1.84,
      0,
    );
    tip.rotation.y = Math.PI / 4;

    const fuller = this.addMesh(
      parent,
      new THREE.CylinderGeometry(0.018, 0.024, 1.15, 4),
      materials.wornSteel,
      'eliteSwordFuller',
      0,
      0.94,
      0.065,
    );
    fuller.rotation.y = Math.PI / 4;
  }
}
