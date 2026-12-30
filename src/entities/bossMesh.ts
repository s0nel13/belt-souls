import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { BOSS_CONSTANTS, clamp, clampDelta, lerp } from '../core/constants';
import type { BeltSlamPhase, BossAIState, BossAttackId } from '../core/types';
import type { MaterialLibrary } from '../graphics/materials';
import { cloneRiggedCharacter, type RiggedCharacterInstance } from '../graphics/assets';

/**
 * Procedural 2.8 m dark-fantasy rig for the boss «Надзиратель».
 * Sculpted from tapered cylinders, capsules, spheres, cones, toruses and
 * tubes (no raw cubes): broad hunched armoured torso, wide spiked pauldrons,
 * high gothic iron collar, iron-cage helm around a smoldering ember core with
 * glowing eyes, draped torso chains (InstancedMesh), tattered layered mantle
 * and articulated arms/legs.
 */

export interface BossVisualPose {
  readonly state: BossAIState;
  readonly activeAttack: BossAttackId | null;
  readonly beltPhase: BeltSlamPhase;
  readonly phaseProgress: number;
  readonly phase: 1 | 2;
  readonly holdElapsedSec: number;
  readonly walkPhase: number;
  readonly healPunishFlash: number; // 0..1 instant crimson flash on eyes/core
}

interface FlashTarget {
  readonly mesh: THREE.Mesh | THREE.InstancedMesh;
  readonly original: THREE.Material | THREE.Material[];
}

interface GltfMaterialState {
  readonly material: THREE.MeshStandardMaterial;
  readonly baseColor: THREE.Color;
  readonly baseEmissive: THREE.Color;
  readonly baseEmissiveIntensity: number;
}

const TWO_PI = Math.PI * 2;
const HALF_PI = Math.PI / 2;
const GLTF_FADE_SEC = 0.14;

const EYE_BASE_HEX = 0xff3b22;
const CORE_BASE_HEX = 0xff6a24;
const FLASH_CRIMSON_HEX = 0xff1826;
const GLTF_CRIMSON_TINT_HEX = 0x8f101b;
const GLTF_CRIMSON_EMISSIVE_HEX = 0xff1826;

function sanitize01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return clamp(value, 0, 1);
}

function ease01(value: number): number {
  const t = clamp(value, 0, 1);
  return t * t * (3 - 2 * t);
}

function damp(current: number, target: number, rate: number, step: number): number {
  if (!Number.isFinite(step) || step <= 0) return current;
  const factor = 1 - Math.exp(-rate * step);
  return current + (target - current) * factor;
}

export class BossMeshRig {
  readonly group = new THREE.Group();
  readonly rightHandAnchor = new THREE.Object3D();

  // ---------------------------------------------------------------------------
  // Rig groups
  // ---------------------------------------------------------------------------
  private readonly proceduralRoot = new THREE.Group();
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
  private readonly cloakRoot = new THREE.Group();
  private readonly cloakPivots: THREE.Group[] = [];
  private readonly tatterPivots: THREE.Group[] = [];
  private readonly tatterBaseRotX: number[] = [];
  private readonly tatterBaseRotZ: number[] = [];

  // ---------------------------------------------------------------------------
  // Owned resources
  // ---------------------------------------------------------------------------
  private readonly ownedGeometries: THREE.BufferGeometry[] = [];
  private readonly ownedMaterials: THREE.Material[] = [];
  private readonly flashTargets: FlashTarget[] = [];
  private readonly flashMaterial: THREE.MeshStandardMaterial;
  private readonly eyeMaterial: THREE.MeshStandardMaterial;
  private readonly coreMaterial: THREE.MeshStandardMaterial;
  private readonly leftCleaverGroup = new THREE.Group();
  private readonly leftBladeRuneMaterial: THREE.MeshStandardMaterial;
  private readonly bossMaterials: MaterialLibrary;

  // Optional rigged GLTF boss (procedural overseer remains the fallback).
  private gltfRig: RiggedCharacterInstance | null = null;
  private gltfAction: THREE.AnimationAction | null = null;
  private gltfActionKey = '';
  private gltfRightHand: THREE.Object3D | null = null;
  private gltfLeftSwordSocket: THREE.Group | null = null;
  private gltfSpine02: THREE.Object3D | null = null;
  private gltfLeftArm: THREE.Object3D | null = null;
  private gltfLeftForeArm: THREE.Object3D | null = null;
  private gltfRightArm: THREE.Object3D | null = null;
  private readonly savedSpine02Quat = new THREE.Quaternion();
  private readonly savedLeftArmQuat = new THREE.Quaternion();
  private readonly savedLeftForeArmQuat = new THREE.Quaternion();
  private readonly savedRightArmQuat = new THREE.Quaternion();
  private hasSavedCleaverPose = false;
  private readonly scratchScale = new THREE.Vector3();
  private readonly vAxisWorld = new THREE.Vector3();
  private readonly qRoot = new THREE.Quaternion();
  private readonly qParentInv = new THREE.Quaternion();
  private readonly qBoneWorld = new THREE.Quaternion();
  private readonly qDelta = new THREE.Quaternion();
  private gltfBeltPhase: BeltSlamPhase = 'NONE';
  private readonly gltfFlashTargets: FlashTarget[] = [];
  private readonly gltfMaterials: GltfMaterialState[] = [];
  private readonly gltfCrimsonTint = new THREE.Color(GLTF_CRIMSON_TINT_HEX);
  private readonly gltfCrimsonEmissive = new THREE.Color(GLTF_CRIMSON_EMISSIVE_HEX);

  // ---------------------------------------------------------------------------
  // Animation state
  // ---------------------------------------------------------------------------
  private animTime = 0;
  private flashActive = false;
  private flashTimer = 0;
  private phaseBlend = 0;
  private deadElapsed = 0;
  private followSide = -1;

  constructor(materials: MaterialLibrary) {
    this.group.name = 'BossRig_Overlook';

    this.flashMaterial = new THREE.MeshStandardMaterial({
      name: 'BossHitFlash',
      color: 0xffffff,
      emissive: 0xffffff,
      emissiveIntensity: 2.8,
      metalness: 0.1,
      roughness: 0.35,
    });
    this.ownedMaterials.push(this.flashMaterial);

    this.eyeMaterial = materials.eyeGlow.clone();
    this.eyeMaterial.name = 'BossEyeGlow';
    this.coreMaterial = materials.emberGlow.clone();
    this.coreMaterial.name = 'BossEmberCoreGlow';
    this.leftBladeRuneMaterial = new THREE.MeshStandardMaterial({
      name: 'BossCleaverRune',
      color: 0x3b0b0c,
      emissive: 0xff3b1e,
      emissiveIntensity: 0.25,
      roughness: 0.35,
      metalness: 0.2,
    });
    this.bossMaterials = materials;
    this.ownedMaterials.push(this.eyeMaterial, this.coreMaterial, this.leftBladeRuneMaterial);

    this.proceduralRoot.name = 'BossProceduralRoot';
    this.group.add(this.proceduralRoot);
    this.buildSkeleton();
    this.buildTorso(materials);
    this.buildHead(materials);
    this.buildChains(materials);
    this.buildArms(materials);
    this.buildLegs(materials);
    this.buildCloak(materials);
    this.buildLeftCleaver(materials);

    // Initial rest pose before the first updatePose call.
    this.torsoPivot.rotation.set(0.2, 0, 0);
    this.shoulderR.rotation.set(-0.22, 0, 0.32);
    this.shoulderL.rotation.set(-0.18, 0, -0.34);
    this.elbowR.rotation.x = -0.58;
    this.elbowL.rotation.x = -0.78;
    this.legL.rotation.x = -0.02;
    this.legR.rotation.x = 0.02;
    this.kneeL.rotation.x = 0.1;
    this.kneeR.rotation.x = 0.1;
  }

  triggerHitFlash(): void {
    // Keep boss PBR shading intact on impact (removed white emissive hit-flash).
  }

  clearHitFlash(): void {
    this.flashTimer = 0;
    if (this.flashActive) this.setFlashActive(false);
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

  getRightHandWorldPos(out: THREE.Vector3): THREE.Vector3 {
    const hand = this.gltfRightHand ?? this.rightHandAnchor;
    hand.getWorldPosition(out);
    if (!Number.isFinite(out.x) || !Number.isFinite(out.y) || !Number.isFinite(out.z)) {
      out.set(0, 0, 0);
    }
    return out;
  }

  attachGltfModel(gltf: GLTF): void {
    this.disposeGltf();

    const rig = cloneRiggedCharacter(gltf, BOSS_CONSTANTS.HEIGHT, {
      colorTint: 0x948e8c,
      metalnessMax: 0.76,
      roughnessMin: 0.4,
      envMapIntensity: 0.55,
    });
    this.gltfRig = rig;
    this.proceduralRoot.visible = false;
    rig.root.position.set(0, 0, 0);
    rig.root.rotation.set(0, 0, 0);
    this.group.add(rig.root);

    this.gltfRightHand = rig.findBone(['RightHand', 'hand.R', 'DEF-hand.R', 'handslot.r']);
    this.gltfSpine02 = rig.findBone(['Spine02', 'Spine2', 'mixamorig:Spine2']);
    this.gltfLeftArm = rig.findBone(['LeftArm', 'upperarm.L', 'mixamorig:LeftArm']);
    this.gltfLeftForeArm = rig.findBone(['LeftForeArm', 'forearm.L', 'mixamorig:LeftForeArm']);
    this.gltfRightArm = rig.findBone(['RightArm', 'upperarm.R', 'mixamorig:RightArm']);

    // Collect ONLY boss_overseer.glb's own cloned materials BEFORE attaching leftCleaverGroup,
    // otherwise shared MaterialLibrary materials (darkSteel, wornSteel, agedLeather) get
    // pulled into gltfMaterials and turn bright neon red across the entire arena/player!
    const seenMaterials = new Set<THREE.MeshStandardMaterial>();
    rig.model.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      this.gltfFlashTargets.push({ mesh: object, original: object.material });
      if (this.flashActive) object.material = this.flashMaterial;
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      for (let i = 0; i < materials.length; i++) {
        const material = materials[i];
        if (!(material instanceof THREE.MeshStandardMaterial)) continue;
        if (seenMaterials.has(material)) continue;
        seenMaterials.add(material);
        this.gltfMaterials.push({
          material,
          baseColor: material.color.clone(),
          baseEmissive: material.emissive.clone(),
          baseEmissiveIntensity: Number.isFinite(material.emissiveIntensity)
            ? material.emissiveIntensity
            : 1,
        });
      }
    });

    // Mount the 2.1m dark-steel executioner cleaver to a counter-scaled socket on LeftHand.
    const leftHand = rig.findBone(['LeftHand', 'hand.L', 'DEF-hand.L', 'handslot.l']);
    const swordSocket = new THREE.Group();
    swordSocket.name = 'BossLeftSwordSocket';
    if (leftHand) {
      leftHand.add(swordSocket);
    } else {
      rig.root.add(swordSocket);
      swordSocket.position.set(0.65, 1.45, 0.2);
    }
    this.leftCleaverGroup.removeFromParent();
    swordSocket.add(this.leftCleaverGroup);
    // LeftHand bone +Y runs along arm/fingers; rotating +0.25*PI around X angles blade
    // naturally forward-down (avoids sticking out horizontally like a stiff board during belt hold).
    this.leftCleaverGroup.position.set(0, 0.14, 0.04);
    this.leftCleaverGroup.rotation.set(Math.PI * 0.25, 0.1, 0.06);
    this.group.updateMatrixWorld(true);
    if (swordSocket.parent) {
      this.scratchScale.setFromMatrixScale(swordSocket.parent.matrixWorld);
      const sx = Math.abs(this.scratchScale.x) > 1e-5 ? 1 / this.scratchScale.x : 1;
      const sy = Math.abs(this.scratchScale.y) > 1e-5 ? 1 / this.scratchScale.y : 1;
      const sz = Math.abs(this.scratchScale.z) > 1e-5 ? 1 / this.scratchScale.z : 1;
      swordSocket.scale.set(sx, sy, sz);
    }
    this.gltfLeftSwordSocket = swordSocket;

    this.gltfAction = null;
    this.gltfActionKey = '';
    this.gltfBeltPhase = 'NONE';
    this.updateGltfPose('IDLE', null, 'NONE', 0, 0, 0, 0, 0);
    this.group.updateMatrixWorld(true);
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
    this.cloakPivots.length = 0;
    this.tatterPivots.length = 0;
    this.tatterBaseRotX.length = 0;
    this.tatterBaseRotZ.length = 0;
  }

  // ---------------------------------------------------------------------------
  // Construction helpers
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
    return this.addSharedMesh(parent, geometry, material, name, x, y, z);
  }

  private addSharedMesh(
    parent: THREE.Object3D,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    name: string,
    x: number,
    y: number,
    z: number,
  ): THREE.Mesh {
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
    this.proceduralRoot.add(this.fallPivot);
    this.fallPivot.add(this.bodyRoot);
    this.bodyRoot.add(this.torsoPivot);
    this.torsoPivot.position.set(0, 1.3, 0);

    this.shoulderL.position.set(-0.64, 0.78, 0.04);
    this.shoulderR.position.set(0.64, 0.78, 0.04);
    this.torsoPivot.add(this.shoulderL, this.shoulderR);

    this.elbowL.position.set(0, -0.5, 0);
    this.elbowR.position.set(0, -0.5, 0);
    this.shoulderL.add(this.elbowL);
    this.shoulderR.add(this.elbowR);

    this.handL.position.set(0, -0.48, 0);
    this.handR.position.set(0, -0.48, 0);
    this.elbowL.add(this.handL);
    this.elbowR.add(this.handR);

    this.rightHandAnchor.name = 'RightHandAnchor';
    this.rightHandAnchor.position.set(0, -0.1, 0.08);
    this.handR.add(this.rightHandAnchor);

    this.headGroup.position.set(0, 0.98, 0.14);
    this.torsoPivot.add(this.headGroup);

    this.legL.position.set(-0.26, 1.3, 0);
    this.legR.position.set(0.26, 1.3, 0);
    this.bodyRoot.add(this.legL, this.legR);

    this.kneeL.position.set(0, -0.6, 0);
    this.kneeR.position.set(0, -0.6, 0);
    this.legL.add(this.kneeL);
    this.legR.add(this.kneeR);

    this.cloakRoot.position.set(0, 0.84, -0.2);
    this.torsoPivot.add(this.cloakRoot);
  }

  private buildTorso(materials: MaterialLibrary): void {
    // Under-tunic + broad hunched chest cuirass.
    const tunic = this.addMesh(
      this.torsoPivot,
      new THREE.CylinderGeometry(0.56, 0.4, 0.92, 10),
      materials.agedLeather,
      'torsoUnder',
      0,
      0.4,
      0,
    );
    tunic.scale.set(1, 1, 0.72);

    const chest = this.addMesh(
      this.torsoPivot,
      new THREE.SphereGeometry(0.52, 14, 10),
      materials.darkSteel,
      'chestPlate',
      0,
      0.6,
      0.1,
    );
    chest.scale.set(1.32, 1.0, 0.8);

    const upperChest = this.addMesh(
      this.torsoPivot,
      new THREE.CylinderGeometry(0.46, 0.55, 0.26, 12),
      materials.darkSteel,
      'upperChest',
      0,
      0.82,
      0.02,
    );
    upperChest.scale.z = 0.78;

    // Layered abdominal bands.
    for (let i = 0; i < 3; i++) {
      const band = this.addMesh(
        this.torsoPivot,
        new THREE.CylinderGeometry(0.45 - i * 0.018, 0.47 - i * 0.02, 0.14, 10, 1, true),
        i === 0 ? materials.wornSteel : materials.darkSteel,
        `abBand${i}`,
        0,
        0.26 - i * 0.12,
        0.01,
      );
      band.scale.z = 0.74;
    }

    // Chest emblem.
    const emblemRing = this.addMesh(
      this.torsoPivot,
      new THREE.TorusGeometry(0.15, 0.032, 6, 12),
      materials.wornSteel,
      'chestEmblemRing',
      0,
      0.62,
      0.465,
    );
    emblemRing.rotation.x = 0;
    this.addMesh(
      this.torsoPivot,
      new THREE.SphereGeometry(0.07, 8, 6),
      materials.darkSteel,
      'chestEmblemCore',
      0,
      0.62,
      0.48,
    );

    // Hunched upper-back hump + spine ridges.
    const hump = this.addMesh(
      this.torsoPivot,
      new THREE.SphereGeometry(0.42, 12, 8),
      materials.darkSteel,
      'backHump',
      0,
      0.86,
      -0.18,
    );
    hump.scale.set(1.35, 0.72, 0.85);

    for (let i = 0; i < 4; i++) {
      const spine = this.addMesh(
        this.torsoPivot,
        new THREE.ConeGeometry(0.06, 0.3, 5),
        materials.wornSteel,
        `spineSpike${i}`,
        0,
        0.78 - i * 0.22,
        -0.44,
      );
      spine.rotation.x = -1.15;
    }

    // Pelvis, tassets, tabard and waist belt on the body root.
    this.addMesh(
      this.bodyRoot,
      new THREE.CylinderGeometry(0.36, 0.4, 0.28, 10),
      materials.darkSteel,
      'pelvis',
      0,
      1.28,
      0,
    );
    const tassets = this.addMesh(
      this.bodyRoot,
      new THREE.CylinderGeometry(0.38, 0.52, 0.44, 10, 1, true),
      materials.agedLeather,
      'tassets',
      0,
      1.03,
      0,
    );
    tassets.scale.z = 0.82;

    const tabard = this.addMesh(
      this.bodyRoot,
      new THREE.CylinderGeometry(0.16, 0.27, 0.74, 5, 1, true, -0.75, 1.5),
      materials.cloakBurgundy,
      'frontTabard',
      0,
      0.9,
      0.24,
    );
    tabard.scale.z = 0.5;

    const waistBelt = this.addMesh(
      this.bodyRoot,
      new THREE.TorusGeometry(0.4, 0.05, 6, 16),
      materials.agedLeather,
      'waistBelt',
      0,
      1.2,
      0,
    );
    waistBelt.rotation.x = HALF_PI;
    waistBelt.scale.set(0.82, 0.66, 1);
  }

  private buildHead(materials: MaterialLibrary): void {
    // Neck stub.
    this.addMesh(
      this.headGroup,
      new THREE.CylinderGeometry(0.17, 0.22, 0.18, 8),
      materials.darkSteel,
      'neck',
      0,
      0.02,
      0,
    );

    // Iron cage rings.
    const baseRing = this.addMesh(
      this.headGroup,
      new THREE.TorusGeometry(0.25, 0.045, 6, 16),
      materials.wornSteel,
      'cageBaseRing',
      0,
      0.1,
      0,
    );
    baseRing.rotation.x = HALF_PI;
    const topRing = this.addMesh(
      this.headGroup,
      new THREE.TorusGeometry(0.18, 0.035, 6, 14),
      materials.wornSteel,
      'cageTopRing',
      0,
      0.5,
      0,
    );
    topRing.rotation.x = HALF_PI;

    // Eight curved vertical bars sharing one TubeGeometry.
    const barCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0.1, 0.245),
      new THREE.Vector3(0, 0.22, 0.305),
      new THREE.Vector3(0, 0.36, 0.275),
      new THREE.Vector3(0, 0.5, 0.175),
    ]);
    const barGeo = new THREE.TubeGeometry(barCurve, 8, 0.024, 5, false);
    this.ownedGeometries.push(barGeo);
    for (let k = 0; k < 8; k++) {
      const bar = this.addSharedMesh(
        this.headGroup,
        barGeo,
        materials.wornSteel,
        `cageBar${k}`,
        0,
        0,
        0,
      );
      bar.rotation.y = (k / 8) * TWO_PI;
    }

    // Crown spikes around the cage top.
    for (let k = 0; k < 4; k++) {
      const angle = (k / 4) * TWO_PI + Math.PI / 4;
      const spike = this.addMesh(
        this.headGroup,
        new THREE.ConeGeometry(0.045, 0.22, 5),
        materials.wornSteel,
        `cageCrownSpike${k}`,
        Math.sin(angle) * 0.12,
        0.58,
        Math.cos(angle) * 0.12,
      );
      spike.rotation.x = Math.cos(angle) * 0.25;
      spike.rotation.z = -Math.sin(angle) * 0.25;
    }

    // Smoldering ember core inside the cage.
    const core = this.addMesh(
      this.headGroup,
      new THREE.SphereGeometry(0.155, 10, 8),
      this.coreMaterial,
      'emberCore',
      0,
      0.3,
      0,
    );
    core.scale.set(1, 1.3, 1);
    core.castShadow = false;

    // Two slanted glowing eyes looking out through the bars.
    for (let side = -1; side <= 1; side += 2) {
      const eye = this.addMesh(
        this.headGroup,
        new THREE.SphereGeometry(0.05, 8, 6),
        this.eyeMaterial,
        `cageEye${side}`,
        side * 0.095,
        0.34,
        0.225,
      );
      eye.scale.set(1.7, 0.5, 0.45);
      eye.rotation.z = side * 0.25;
      eye.castShadow = false;
    }

    // High gothic iron collar wrapping the back of the head/shoulders.
    const collar = this.addMesh(
      this.torsoPivot,
      new THREE.CylinderGeometry(0.44, 0.6, 0.56, 12, 1, true, Math.PI * 0.35, Math.PI * 1.3),
      materials.darkSteel,
      'gothicCollar',
      0,
      0.98,
      -0.03,
    );
    collar.scale.z = 0.85;

    for (let k = 0; k < 6; k++) {
      const angle = Math.PI * 0.42 + (k / 5) * Math.PI * 1.16;
      const px = Math.sin(angle) * 0.46;
      const pz = Math.cos(angle) * 0.46 * 0.85;
      const spike = this.addMesh(
        this.torsoPivot,
        new THREE.ConeGeometry(0.055, 0.46, 5),
        materials.wornSteel,
        `collarSpike${k}`,
        px,
        1.28,
        pz,
      );
      spike.rotation.x = Math.cos(angle) * 0.28;
      spike.rotation.z = -Math.sin(angle) * 0.28;
    }
  }

  private buildChains(materials: MaterialLibrary): void {
    const linkGeo = new THREE.TorusGeometry(0.062, 0.02, 5, 8);
    this.ownedGeometries.push(linkGeo);

    const swagCount = 8;
    const waistCount = 11;
    const dropCount = 6;
    const total = swagCount * 2 + waistCount + dropCount;
    const inst = new THREE.InstancedMesh(linkGeo, materials.wornSteel, total);
    inst.name = 'torsoChains';
    inst.castShadow = true;
    inst.receiveShadow = false;

    const dummy = new THREE.Object3D();
    const axisX = new THREE.Vector3(1, 0, 0);
    const axisZ = new THREE.Vector3(0, 0, 1);
    const qAlign = new THREE.Quaternion();
    const qTwist = new THREE.Quaternion();
    let idx = 0;

    const placeLink = (
      x: number,
      y: number,
      z: number,
      dx: number,
      dy: number,
      twist: boolean,
    ): void => {
      const angle = Math.atan2(dy, dx);
      qAlign.setFromAxisAngle(axisZ, angle);
      if (twist) {
        qTwist.setFromAxisAngle(axisX, HALF_PI);
        qAlign.multiply(qTwist);
      }
      dummy.position.set(x, y, z);
      dummy.quaternion.copy(qAlign);
      dummy.scale.set(1.5, 0.92, 1.0);
      dummy.updateMatrix();
      inst.setMatrixAt(idx, dummy.matrix);
      idx++;
    };

    // Two chest swags sagging from the shoulders to the sternum.
    for (let side = -1; side <= 1; side += 2) {
      const p0x = side * 0.5;
      const p0y = 0.7;
      const p0z = 0.32;
      const cx = side * 0.28;
      const cy = 0.36;
      const cz = 0.46;
      const p1x = 0.0;
      const p1y = 0.44;
      const p1z = 0.46;
      for (let k = 0; k < swagCount; k++) {
        const t = (k + 0.5) / swagCount;
        const it = 1 - t;
        const x = it * it * p0x + 2 * it * t * cx + t * t * p1x;
        const y = it * it * p0y + 2 * it * t * cy + t * t * p1y;
        const z = it * it * p0z + 2 * it * t * cz + t * t * p1z;
        const dx = 2 * it * (cx - p0x) + 2 * t * (p1x - cx);
        const dy = 2 * it * (cy - p0y) + 2 * t * (p1y - cy);
        placeLink(x, y, z, dx, dy, k % 2 === 1);
      }
    }

    // Waist chain across the front.
    for (let k = 0; k < waistCount; k++) {
      const t = (k + 0.5) / waistCount;
      const it = 1 - t;
      const p0x = -0.44;
      const p0y = 0.2;
      const p0z = 0.26;
      const cx = 0;
      const cy = 0.02;
      const cz = 0.5;
      const p1x = 0.44;
      const p1y = 0.2;
      const p1z = 0.26;
      const x = it * it * p0x + 2 * it * t * cx + t * t * p1x;
      const y = it * it * p0y + 2 * it * t * cy + t * t * p1y;
      const z = it * it * p0z + 2 * it * t * cz + t * t * p1z;
      const dx = 2 * it * (cx - p0x) + 2 * t * (p1x - cx);
      const dy = 2 * it * (cy - p0y) + 2 * t * (p1y - cy);
      placeLink(x, y, z, dx, dy, k % 2 === 1);
    }

    // Hanging hip chain.
    for (let k = 0; k < dropCount; k++) {
      const t = (k + 0.5) / dropCount;
      const it = 1 - t;
      const p0x = -0.4;
      const p0y = 0.16;
      const p0z = 0.3;
      const cx = -0.44;
      const cy = -0.05;
      const cz = 0.34;
      const p1x = -0.46;
      const p1y = -0.26;
      const p1z = 0.24;
      const x = it * it * p0x + 2 * it * t * cx + t * t * p1x;
      const y = it * it * p0y + 2 * it * t * cy + t * t * p1y;
      const z = it * it * p0z + 2 * it * t * cz + t * t * p1z;
      const dx = 2 * it * (cx - p0x) + 2 * t * (p1x - cx);
      const dy = 2 * it * (cy - p0y) + 2 * t * (p1y - cy);
      placeLink(x, y, z, dx, dy, k % 2 === 1);
    }

    inst.count = idx;
    inst.instanceMatrix.needsUpdate = true;
    inst.computeBoundingSphere();
    this.torsoPivot.add(inst);
    this.flashTargets.push({ mesh: inst, original: materials.wornSteel });
  }

  private buildArms(materials: MaterialLibrary): void {
    for (let side = -1; side <= 1; side += 2) {
      const isRight = side > 0;
      const shoulder = isRight ? this.shoulderR : this.shoulderL;
      const elbow = isRight ? this.elbowR : this.elbowL;
      const hand = isRight ? this.handR : this.handL;
      const tag = isRight ? 'R' : 'L';

      // Wide layered spiked pauldron.
      const pauldron = this.addMesh(
        shoulder,
        new THREE.SphereGeometry(0.4, 12, 8, 0, TWO_PI, 0, Math.PI * 0.62),
        materials.darkSteel,
        `pauldron${tag}`,
        side * 0.08,
        0.14,
        0,
      );
      pauldron.scale.set(1.25, 0.85, 1.15);
      pauldron.rotation.z = -side * 0.2;

      const pauldronLayer = this.addMesh(
        shoulder,
        new THREE.SphereGeometry(0.3, 10, 6, 0, TWO_PI, 0, Math.PI * 0.6),
        materials.wornSteel,
        `pauldronLayer${tag}`,
        side * 0.16,
        0.03,
        0.02,
      );
      pauldronLayer.scale.set(1.15, 0.7, 1.1);
      pauldronLayer.rotation.z = -side * 0.35;

      const spikeA = this.addMesh(
        shoulder,
        new THREE.ConeGeometry(0.08, 0.44, 6),
        materials.wornSteel,
        `pauldronSpikeA${tag}`,
        side * 0.4,
        0.24,
        0,
      );
      spikeA.rotation.z = -side * 0.85;

      const spikeB = this.addMesh(
        shoulder,
        new THREE.ConeGeometry(0.065, 0.34, 5),
        materials.darkSteel,
        `pauldronSpikeB${tag}`,
        side * 0.24,
        0.36,
        -0.14,
      );
      spikeB.rotation.z = -side * 0.5;
      spikeB.rotation.x = -0.18;

      const spikeC = this.addMesh(
        shoulder,
        new THREE.ConeGeometry(0.05, 0.26, 5),
        materials.wornSteel,
        `pauldronSpikeC${tag}`,
        side * 0.3,
        0.3,
        0.16,
      );
      spikeC.rotation.z = -side * 0.65;
      spikeC.rotation.x = 0.2;

      this.addMesh(
        shoulder,
        new THREE.SphereGeometry(0.19, 10, 8),
        materials.darkSteel,
        `shoulderJoint${tag}`,
        0,
        0,
        0,
      );

      // Upper arm.
      this.addMesh(
        shoulder,
        new THREE.CylinderGeometry(0.155, 0.135, 0.5, 8),
        materials.agedLeather,
        `upperArm${tag}`,
        0,
        -0.25,
        0,
      );
      const upperPlate = this.addMesh(
        shoulder,
        new THREE.CylinderGeometry(0.175, 0.15, 0.28, 8, 1, true),
        materials.darkSteel,
        `upperArmPlate${tag}`,
        0,
        -0.18,
        0,
      );
      upperPlate.scale.z = 0.92;
      const armBand = this.addMesh(
        shoulder,
        new THREE.TorusGeometry(0.145, 0.025, 5, 10),
        materials.wornSteel,
        `armBand${tag}`,
        0,
        -0.41,
        0,
      );
      armBand.rotation.x = HALF_PI;

      // Elbow joint + spike.
      this.addMesh(
        elbow,
        new THREE.SphereGeometry(0.135, 8, 6),
        materials.wornSteel,
        `elbowJoint${tag}`,
        0,
        0,
        0,
      );
      const elbowSpike = this.addMesh(
        elbow,
        new THREE.ConeGeometry(0.05, 0.2, 5),
        materials.darkSteel,
        `elbowSpike${tag}`,
        0,
        0.02,
        -0.12,
      );
      elbowSpike.rotation.x = -HALF_PI;

      // Forearm + bracer.
      this.addMesh(
        elbow,
        new THREE.CylinderGeometry(0.14, 0.105, 0.48, 8),
        isRight ? materials.wornSteel : materials.darkSteel,
        `forearm${tag}`,
        0,
        -0.24,
        0,
      );
      const bracer = this.addMesh(
        elbow,
        new THREE.TorusGeometry(0.135, 0.03, 5, 10),
        materials.darkSteel,
        `bracer${tag}`,
        0,
        -0.12,
        0,
      );
      bracer.rotation.x = HALF_PI;

      if (isRight) {
        const finA = this.addMesh(
          elbow,
          new THREE.ConeGeometry(0.045, 0.22, 5),
          materials.wornSteel,
          'forearmFinA',
          0.13,
          -0.2,
          -0.03,
        );
        finA.rotation.z = -1.1;
        const finB = this.addMesh(
          elbow,
          new THREE.ConeGeometry(0.04, 0.18, 5),
          materials.wornSteel,
          'forearmFinB',
          0.12,
          -0.32,
          0,
        );
        finB.rotation.z = -1.2;
      }

      if (isRight) {
        // Heavy gauntlet fist gripping the belt.
        const fist = this.addMesh(
          hand,
          new THREE.SphereGeometry(0.155, 8, 6),
          materials.darkSteel,
          'gauntletFistR',
          0,
          -0.02,
          0,
        );
        fist.scale.set(1.0, 0.95, 1.15);
        this.addMesh(
          hand,
          new THREE.CylinderGeometry(0.12, 0.1, 0.14, 8),
          materials.agedLeather,
          'gripWrapR',
          0,
          -0.12,
          0.03,
        );
      } else {
        // Left claw hand with three curved talons.
        const palm = this.addMesh(
          hand,
          new THREE.SphereGeometry(0.14, 8, 6),
          materials.darkSteel,
          'clawPalmL',
          0,
          -0.02,
          0,
        );
        palm.scale.set(1.05, 0.85, 1.1);
        for (let k = -1; k <= 1; k++) {
          const claw = this.addMesh(
            hand,
            new THREE.ConeGeometry(0.05, 0.36, 5),
            materials.wornSteel,
            `claw${k}`,
            k * 0.085,
            -0.16,
            0.05,
          );
          claw.rotation.x = 2.2;
          claw.rotation.z = -k * 0.22;
        }
      }
    }
  }

  private buildLegs(materials: MaterialLibrary): void {
    for (let side = -1; side <= 1; side += 2) {
      const isLeft = side < 0;
      const leg = isLeft ? this.legL : this.legR;
      const knee = isLeft ? this.kneeL : this.kneeR;
      const tag = isLeft ? 'L' : 'R';

      this.addMesh(
        leg,
        new THREE.CylinderGeometry(0.2, 0.165, 0.58, 8),
        materials.agedLeather,
        `thigh${tag}`,
        0,
        -0.3,
        0,
      );
      const thighPlate = this.addMesh(
        leg,
        new THREE.CylinderGeometry(0.215, 0.175, 0.34, 8, 1, true),
        materials.darkSteel,
        `thighPlate${tag}`,
        0,
        -0.26,
        0.01,
      );
      thighPlate.scale.z = 0.95;

      this.addMesh(
        knee,
        new THREE.SphereGeometry(0.16, 8, 6),
        materials.wornSteel,
        `kneeJoint${tag}`,
        0,
        0,
        0,
      );
      const kneeSpike = this.addMesh(
        knee,
        new THREE.ConeGeometry(0.06, 0.24, 5),
        materials.wornSteel,
        `kneeSpike${tag}`,
        0,
        0.02,
        0.14,
      );
      kneeSpike.rotation.x = HALF_PI;

      this.addMesh(
        knee,
        new THREE.CylinderGeometry(0.145, 0.175, 0.54, 8),
        materials.darkSteel,
        `shin${tag}`,
        0,
        -0.28,
        0,
      );
      const greave = this.addMesh(
        knee,
        new THREE.CylinderGeometry(0.155, 0.185, 0.36, 8, 1, true),
        materials.wornSteel,
        `greave${tag}`,
        0,
        -0.26,
        0.015,
      );
      greave.scale.z = 0.95;

      const foot = this.addMesh(
        knee,
        new THREE.CylinderGeometry(0.16, 0.2, 0.44, 8),
        materials.darkSteel,
        `foot${tag}`,
        0,
        -0.55,
        0.14,
      );
      foot.rotation.x = HALF_PI;
      const toe = this.addMesh(
        knee,
        new THREE.SphereGeometry(0.15, 8, 6),
        materials.wornSteel,
        `toeCap${tag}`,
        0,
        -0.55,
        0.34,
      );
      toe.scale.set(0.9, 0.6, 1.0);
    }
  }

  private buildCloak(materials: MaterialLibrary): void {
    const segLen = 0.42;
    const span = 2.1;
    let parent: THREE.Object3D = this.cloakRoot;
    for (let i = 0; i < 5; i++) {
      const pivot = new THREE.Group();
      pivot.name = `cloakPivot${i}`;
      if (i > 0) pivot.position.set(0, -segLen, 0);
      parent.add(pivot);
      const topR = 0.64 + i * 0.07;
      const botR = topR + 0.08;
      const mat = i === 2 || i === 4 ? materials.cloakBurgundy : materials.cloakCharcoal;
      const mesh = this.addMesh(
        pivot,
        new THREE.CylinderGeometry(topR, botR, segLen * 1.06, 10, 1, true, Math.PI - span * 0.5, span),
        mat,
        `cloakSeg${i}`,
        0,
        -segLen * 0.5,
        0,
      );
      mesh.scale.z = 0.82;
      this.cloakPivots.push(pivot);
      parent = pivot;
    }

    const tatters: ReadonlyArray<{
      x: number;
      y: number;
      z: number;
      len: number;
      rx: number;
      rz: number;
      burgundy: boolean;
    }> = [
      { x: -0.46, y: 0.6, z: -0.34, len: 0.95, rx: 0.16, rz: 0.14, burgundy: true },
      { x: 0.46, y: 0.6, z: -0.34, len: 0.88, rx: 0.16, rz: -0.14, burgundy: false },
      { x: -0.2, y: 0.34, z: -0.52, len: 1.25, rx: 0.2, rz: 0.06, burgundy: false },
      { x: 0.2, y: 0.34, z: -0.52, len: 1.18, rx: 0.2, rz: -0.06, burgundy: true },
      { x: 0.0, y: 0.2, z: -0.56, len: 1.35, rx: 0.18, rz: 0.0, burgundy: false },
    ];

    for (let i = 0; i < tatters.length; i++) {
      const spec = tatters[i];
      if (!spec) continue;
      const pivot = new THREE.Group();
      pivot.name = `cloakTatter${i}`;
      pivot.position.set(spec.x, spec.y, spec.z);
      this.torsoPivot.add(pivot);
      this.addMesh(
        pivot,
        new THREE.CylinderGeometry(0.1, 0.025, spec.len, 4, 1, true),
        spec.burgundy ? materials.cloakBurgundy : materials.cloakCharcoal,
        `cloakTatterMesh${i}`,
        0,
        -spec.len * 0.5,
        0,
      );
      this.tatterPivots.push(pivot);
      this.tatterBaseRotX.push(spec.rx);
      this.tatterBaseRotZ.push(spec.rz);
    }
  }

  // ---------------------------------------------------------------------------
  // Rigged GLTF animation + helpers
  // ---------------------------------------------------------------------------
  private buildLeftCleaver(materials: MaterialLibrary): void {
    this.leftCleaverGroup.name = 'BossExecutionerCleaver';
    this.handL.add(this.leftCleaverGroup);

    const ironMat = materials.darkSteel;
    const edgeMat = materials.wornSteel;
    const gripMat = materials.agedLeather;

    // Pommel ring + spherical counterweight.
    this.addMesh(
      this.leftCleaverGroup,
      new THREE.SphereGeometry(0.068, 10, 8),
      ironMat,
      'cleaverPommel',
      0,
      -0.36,
      0,
    );
    const pommelRing = this.addMesh(
      this.leftCleaverGroup,
      new THREE.TorusGeometry(0.078, 0.016, 6, 12),
      edgeMat,
      'cleaverPommelRing',
      0,
      -0.36,
      0,
    );
    pommelRing.rotation.y = HALF_PI;

    // Wrapped long leather grip.
    this.addMesh(
      this.leftCleaverGroup,
      new THREE.CylinderGeometry(0.036, 0.044, 0.56, 8),
      gripMat,
      'cleaverGrip',
      0,
      -0.06,
      0,
    );

    // Heavy spiked gothic crossguard.
    const guardShape = new THREE.Shape();
    guardShape.moveTo(-0.27, 0.0);
    guardShape.lineTo(-0.21, 0.055);
    guardShape.lineTo(0.21, 0.055);
    guardShape.lineTo(0.27, 0.0);
    guardShape.lineTo(0.2, -0.045);
    guardShape.lineTo(-0.2, -0.045);
    guardShape.closePath();
    const guardGeo = new THREE.ExtrudeGeometry(guardShape, {
      depth: 0.05,
      bevelEnabled: true,
      bevelThickness: 0.014,
      bevelSize: 0.014,
      bevelSegments: 2,
    });
    guardGeo.center();
    this.addMesh(this.leftCleaverGroup, guardGeo, ironMat, 'cleaverGuard', 0, 0.22, 0);

    // Wide beveled executioner cleaver blade (~1.68 m blade, ~2.1 m total weapon length).
    const bladeShape = new THREE.Shape();
    bladeShape.moveTo(-0.08, 0.0);
    bladeShape.lineTo(0.08, 0.0);
    bladeShape.lineTo(0.115, 0.55);
    bladeShape.lineTo(0.138, 1.15);
    bladeShape.lineTo(0.15, 1.48); // broad flared executioner front
    bladeShape.lineTo(0.05, 1.66); // clipped diagonal point
    bladeShape.lineTo(-0.075, 1.6); // flat-notched back spine
    bladeShape.lineTo(-0.09, 1.24);
    bladeShape.lineTo(-0.062, 1.18); // brutal spine notch
    bladeShape.lineTo(-0.095, 1.1);
    bladeShape.lineTo(-0.082, 0.55);
    bladeShape.closePath();
    const bladeGeo = new THREE.ExtrudeGeometry(bladeShape, {
      depth: 0.032,
      bevelEnabled: true,
      bevelThickness: 0.018,
      bevelSize: 0.014,
      bevelSegments: 2,
    });
    bladeGeo.translate(0, 0, -0.016);
    this.addMesh(this.leftCleaverGroup, bladeGeo, ironMat, 'cleaverBlade', 0, 0.23, 0);

    // Bright worn steel cutting edge running down the front side.
    const edgeGeo = new THREE.BoxGeometry(0.026, 1.42, 0.014);
    this.addMesh(this.leftCleaverGroup, edgeGeo, edgeMat, 'cleaverEdge', 0.132, 0.96, 0).rotation.z =
      -0.025;

    // Etched glowing crimson-ember rune strip on both blade faces (ignites in Phase 2!).
    const runeGeo = new THREE.BoxGeometry(0.022, 1.08, 0.074);
    this.addMesh(
      this.leftCleaverGroup,
      runeGeo,
      this.leftBladeRuneMaterial,
      'cleaverRuneStrip',
      0.012,
      0.92,
      0,
    );

    // Suppress unused parameter lint if future refactors inspect bossMaterials.
    void this.bossMaterials;
  }

  private disposeGltf(): void {
    this.leftCleaverGroup.removeFromParent();
    this.handL.add(this.leftCleaverGroup);
    this.leftCleaverGroup.position.set(0, 0, 0);
    this.leftCleaverGroup.rotation.set(0, 0, 0);
    this.gltfLeftSwordSocket = null;
    if (this.gltfRig) {
      this.gltfRig.dispose();
      this.gltfRig = null;
    }
    this.gltfAction = null;
    this.gltfActionKey = '';
    this.gltfRightHand = null;
    this.gltfSpine02 = null;
    this.gltfLeftArm = null;
    this.gltfLeftForeArm = null;
    this.gltfRightArm = null;
    this.hasSavedCleaverPose = false;
    this.gltfBeltPhase = 'NONE';
    this.gltfFlashTargets.length = 0;
    this.gltfMaterials.length = 0;
  }

  private updateGltfPose(
    state: BossAIState,
    activeAttack: BossAttackId | null,
    beltPhase: BeltSlamPhase,
    progress: number,
    holdElapsed: number,
    p2Blend: number,
    healFlash: number,
    step: number,
  ): void {
    const rig = this.gltfRig;
    if (!rig) return;

    const isBeltSlam =
      activeAttack === 'BELT_AOE_SLAM' || (activeAttack === null && beltPhase !== 'NONE');
    let candidates: readonly string[];
    let loop = true;
    let key = 'IDLE';
    let clampAtEnd = false;
    let beltControlled = false;
    let actionTimeScale = 1;

    if (state === 'DEAD') {
      candidates = ['Death01'];
      loop = false;
      clampAtEnd = true;
      key = 'DEAD';
    } else if (state === 'STAGGERED') {
      candidates = ['Hit_Chest'];
      loop = false;
      clampAtEnd = true;
      key = 'STAGGERED';
    } else if (state === 'CHASE') {
      candidates = ['Jog_Fwd_Loop', 'Walk_Loop'];
      key = 'CHASE';
    } else if (state === 'ATTACK') {
      if (isBeltSlam) {
        candidates = ['Sword_Attack', 'Punch_Cross'];
        loop = false;
        clampAtEnd = true;
        key = 'BELT_SLAM';
        beltControlled = true;
      } else if (activeAttack === 'PUNISH_WHIP_LUNGE' || activeAttack === 'GAP_CLOSER') {
        candidates = ['Sprint_Loop', 'Sword_Attack'];
        key = `ATTACK:${activeAttack}`;
      } else if (
        activeAttack === 'CLOSE_SWIPE' ||
        activeAttack === 'DOUBLE_SLASH' ||
        activeAttack === 'CLEAVER_FINISHER'
      ) {
        // Use idle stance legs/breathing and drive real sweeping sword slashes on LeftArm bones.
        candidates = ['Sword_Idle', 'Idle_Loop'];
        key = 'ATTACK:CLEAVER_STANCE';
      } else if (activeAttack === 'BACKSTEP_RETREAT') {
        candidates = ['Sword_Idle', 'Idle_Loop'];
        key = 'ATTACK:BACKSTEP';
      } else if (activeAttack === 'MAGIC_SPEARS' || activeAttack === 'MAGIC_PILLARS') {
        candidates = ['Interact', 'Sword_Idle'];
        loop = false;
        clampAtEnd = true;
        actionTimeScale = 1.2;
        key = `ATTACK:${activeAttack}`;
      } else if (activeAttack === 'PHASE2_TRANSITION') {
        candidates = ['Interact', 'Hit_Chest'];
        loop = false;
        clampAtEnd = true;
        actionTimeScale = 1.45;
        key = 'ATTACK:PHASE2_TRANSITION';
      } else {
        candidates = ['Sword_Idle', 'Idle_Loop'];
        key = 'IDLE';
      }
    } else {
      candidates = ['Sword_Idle', 'Idle_Loop'];
      key = 'IDLE';
    }

    if (key !== this.gltfActionKey) {
      this.startGltfAction(rig, candidates, key, loop, clampAtEnd, actionTimeScale);
      if (key === 'BELT_SLAM') this.gltfBeltPhase = 'NONE';
    }

    rig.root.position.set(0, 0, 0);
    rig.root.rotation.set(0, 0, 0);

    let chargeGlow = 0;

    if (state === 'ATTACK' && activeAttack === 'BACKSTEP_RETREAT') {
      const hop = Math.sin(clamp(progress, 0, 1) * Math.PI);
      rig.root.position.y = hop * 0.42;
      rig.root.rotation.x = 0.2 * hop;
    } else if (
      state === 'ATTACK' &&
      (activeAttack === 'CLOSE_SWIPE' ||
        activeAttack === 'DOUBLE_SLASH' ||
        activeAttack === 'CLEAVER_FINISHER')
    ) {
      // Keep legs and root firmly planted (no spinning the whole model!).
      rig.root.position.set(0, 0, 0);
      rig.root.rotation.set(0, 0, 0);
    } else if (
      state === 'ATTACK' &&
      (activeAttack === 'MAGIC_SPEARS' || activeAttack === 'MAGIC_PILLARS')
    ) {
      chargeGlow = 0.55 + 0.35 * Math.sin(clamp(progress, 0, 1) * Math.PI);
      rig.root.rotation.x = -0.06;
    } else if (state === 'ATTACK' && activeAttack === 'PHASE2_TRANSITION') {
      chargeGlow = clamp(0.35 + progress * 0.65, 0, 1);
      rig.root.position.y = -0.08 * (1 - progress);
      rig.root.rotation.x = lerp(0.18, -0.14, progress);
    }

    if (beltControlled && this.gltfAction) {
      const action = this.gltfAction;
      const duration = action.getClip().duration;
      const safeDuration = Number.isFinite(duration) && duration > 0.001 ? duration : 1;
      const phaseChanged = this.gltfBeltPhase !== beltPhase;
      if (phaseChanged) {
        this.gltfBeltPhase = beltPhase;
        if (beltPhase === 'STRIKE' || beltPhase === 'REVERSE_STRIKE') {
          action.paused = false;
          action.timeScale = 2.4;
          action.time = 0.4 * safeDuration;
        }
      }

      if (beltPhase === 'WINDUP') {
        const k = ease01(progress);
        action.paused = true;
        action.timeScale = 1;
        action.time = k * 0.25 * safeDuration;
        rig.root.rotation.x = lerp(0, -0.05, k);
        rig.root.rotation.y = lerp(0, 0.05, k);
        rig.root.position.z = lerp(0, -0.06, k);
        rig.root.position.y = lerp(0, -0.02, k);
        chargeGlow = 0.12 * k;
      } else if (beltPhase === 'RANDOM_HOLD') {
        // Heavy Elden Ring-style progressive tension draw (zero buzzing jitter):
        // smoothly raises arm deeper, braces back, and swells slightly with breath.
        const draw = ease01(progress);
        const breathSwell = Math.sin(holdElapsed * 1.9) * 0.005;
        action.paused = true;
        action.timeScale = 1;
        action.time = (0.25 + draw * 0.1 + breathSwell) * safeDuration;
        rig.root.rotation.x = lerp(-0.05, -0.11, draw) - breathSwell * 1.4;
        rig.root.rotation.y = lerp(0.05, 0.1, draw);
        rig.root.position.z = lerp(-0.06, -0.14, draw);
        rig.root.position.y = lerp(-0.02, -0.06, draw);
        chargeGlow = lerp(0.12, 0.52, draw);
      } else if (beltPhase === 'SNAP_TELL') {
        action.paused = true;
        action.timeScale = 1;
        if (progress < 0.58) {
          // Crisp apex reach-back before the downward whip.
          const coil = ease01(progress / 0.58);
          action.time = (0.35 + coil * 0.05) * safeDuration;
          rig.root.rotation.x = lerp(-0.11, -0.16, coil);
          rig.root.rotation.y = lerp(0.1, 0.14, coil);
          rig.root.position.z = lerp(-0.14, -0.19, coil);
          rig.root.position.y = lerp(-0.06, -0.05, coil);
          chargeGlow = lerp(0.52, 0.92, coil);
        } else {
          // Explosive forward body bow & slam so impact lands on frame 1 of STRIKE.
          const down = ease01((progress - 0.58) / 0.42);
          action.time = (0.4 + down * 0.18) * safeDuration;
          rig.root.rotation.x = lerp(-0.16, 0.16, down);
          rig.root.rotation.y = lerp(0.14, -0.1, down);
          rig.root.position.z = lerp(-0.19, 0.24, down);
          rig.root.position.y = lerp(-0.05, -0.1, down);
          chargeGlow = lerp(0.92, 1.0, down);
        }
      } else if (beltPhase === 'STRIKE' || beltPhase === 'REVERSE_STRIKE') {
        action.paused = false;
        action.timeScale = 2.0;
        const follow = ease01(progress);
        const dir = beltPhase === 'REVERSE_STRIKE' ? 1 : -1;
        rig.root.rotation.x = lerp(0.16, 0.1, follow);
        rig.root.rotation.y = lerp(dir * 0.1, dir * 0.06, follow);
        rig.root.position.z = lerp(0.24, 0.18, follow);
        rig.root.position.y = lerp(-0.1, -0.06, follow);
        chargeGlow = lerp(0.9, 0.22, follow);
      } else if (beltPhase === 'REVERSE_WINDUP') {
        // Distinct opposite-shoulder snatch-up before the reverse diagonal slam.
        action.paused = true;
        action.timeScale = 1;
        if (progress < 0.68) {
          const coil = ease01(progress / 0.68);
          action.time = lerp(0.5, 0.34, coil) * safeDuration;
          rig.root.rotation.x = lerp(0.1, -0.14, coil);
          rig.root.rotation.y = lerp(-0.08, -0.16, coil);
          rig.root.position.z = lerp(0.18, -0.12, coil);
          rig.root.position.y = lerp(-0.06, -0.04, coil);
          chargeGlow = lerp(0.25, 0.88, coil);
        } else {
          const down = ease01((progress - 0.68) / 0.32);
          action.time = (0.34 + down * 0.24) * safeDuration;
          rig.root.rotation.x = lerp(-0.14, 0.16, down);
          rig.root.rotation.y = lerp(-0.16, 0.12, down);
          rig.root.position.z = lerp(-0.12, 0.24, down);
          rig.root.position.y = lerp(-0.04, -0.1, down);
          chargeGlow = lerp(0.88, 1.0, down);
        }
      } else if (beltPhase === 'RECOVERY') {
        const rec = ease01(progress);
        action.paused = true;
        action.timeScale = 1;
        action.time = clamp(action.time, 0.82 * safeDuration, 0.96 * safeDuration);
        rig.root.rotation.x = lerp(0.1, 0, rec);
        rig.root.rotation.y = lerp(-0.06, 0, rec);
        rig.root.position.z = lerp(0.18, 0, rec);
        rig.root.position.y = lerp(-0.06, 0, rec);
        chargeGlow = lerp(0.2, 0, rec);
      } else {
        action.paused = true;
        action.timeScale = 1;
      }
    } else {
      this.gltfBeltPhase = 'NONE';
    }

    // Restore pre-override quaternions BEFORE mixer.update() so Three.js PropertyMixer's
    // buffer-equality optimization never causes procedural deltas to accumulate at 120 FPS!
    if (this.hasSavedCleaverPose) {
      if (this.gltfSpine02) this.gltfSpine02.quaternion.copy(this.savedSpine02Quat);
      if (this.gltfLeftArm) this.gltfLeftArm.quaternion.copy(this.savedLeftArmQuat);
      if (this.gltfLeftForeArm) this.gltfLeftForeArm.quaternion.copy(this.savedLeftForeArmQuat);
      if (this.gltfRightArm) this.gltfRightArm.quaternion.copy(this.savedRightArmQuat);
      this.hasSavedCleaverPose = false;
    }

    rig.mixer.update(step);
    // Apply exact model-space sweeping sword slashes on the LeftHand executioner cleaver.
    if (
      state === 'ATTACK' &&
      (activeAttack === 'CLOSE_SWIPE' ||
        activeAttack === 'DOUBLE_SLASH' ||
        activeAttack === 'CLEAVER_FINISHER')
    ) {
      if (this.gltfSpine02) this.savedSpine02Quat.copy(this.gltfSpine02.quaternion);
      if (this.gltfLeftArm) this.savedLeftArmQuat.copy(this.gltfLeftArm.quaternion);
      if (this.gltfLeftForeArm) this.savedLeftForeArmQuat.copy(this.gltfLeftForeArm.quaternion);
      this.hasSavedCleaverPose = true;
      this.applyCleaverSlashPose(rig.root, activeAttack, progress);
    }
    this.applyGltfMaterials(p2Blend, healFlash, chargeGlow);
    // Ignite the executioner cleaver's etched crimson rune brightly in Phase 2 and on swings.
    const runeTarget = 0.2 + p2Blend * 2.1 + chargeGlow * 0.9 + healFlash * 1.4;
    this.leftBladeRuneMaterial.emissiveIntensity = runeTarget;
    void this.gltfLeftSwordSocket;
  }

  /**
   * Drive the boss rig during the summoner-trap execution cutscene (dash ->
   * throat grab & hoist -> executioner cleaver finish). Safe against 120 FPS
   * accumulation via savedQuat restore/capture.
   */
  updateExecutionPose(
    phase: 'PAUSE_MATERIALIZE' | 'BOSS_DASH' | 'BOSS_GRAB_HOLD' | 'BOSS_CLEAVE',
    rawProgress: number,
    rawDt: number,
  ): void {
    const dt = clampDelta(rawDt);
    const p = clamp(rawProgress, 0, 1);
    const rig = this.gltfRig;
    if (!rig) return;

    if (this.hasSavedCleaverPose) {
      if (this.gltfSpine02) this.gltfSpine02.quaternion.copy(this.savedSpine02Quat);
      if (this.gltfLeftArm) this.gltfLeftArm.quaternion.copy(this.savedLeftArmQuat);
      if (this.gltfLeftForeArm) this.gltfLeftForeArm.quaternion.copy(this.savedLeftForeArmQuat);
      if (this.gltfRightArm) this.gltfRightArm.quaternion.copy(this.savedRightArmQuat);
      this.hasSavedCleaverPose = false;
    }

    const candidates =
      phase === 'BOSS_DASH' ? ['Sprint_Loop', 'Jog_Fwd_Loop'] : ['Sword_Idle', 'Idle_Loop'];
    const key = phase === 'BOSS_DASH' ? 'EXEC:DASH' : 'EXEC:STANCE';
    if (key !== this.gltfActionKey) {
      this.startGltfAction(rig, candidates, key, true, false, phase === 'BOSS_DASH' ? 1.45 : 1);
    }

    rig.root.position.set(0, 0, 0);
    rig.root.rotation.set(0, 0, 0);
    rig.mixer.update(dt);

    if (phase === 'BOSS_GRAB_HOLD' || phase === 'BOSS_CLEAVE') {
      if (this.gltfSpine02) this.savedSpine02Quat.copy(this.gltfSpine02.quaternion);
      if (this.gltfLeftArm) this.savedLeftArmQuat.copy(this.gltfLeftArm.quaternion);
      if (this.gltfLeftForeArm) this.savedLeftForeArmQuat.copy(this.gltfLeftForeArm.quaternion);
      if (this.gltfRightArm) this.savedRightArmQuat.copy(this.gltfRightArm.quaternion);
      this.hasSavedCleaverPose = true;

      if (phase === 'BOSS_GRAB_HOLD') {
        const k = ease01(clamp(p / 0.35, 0, 1));
        this.applyModelDeltaRotation(this.gltfRightArm, rig.root, 1, 0, 0, lerp(0, -1.75, k));
        this.applyModelDeltaRotation(this.gltfSpine02, rig.root, 1, 0, 0, lerp(0, -0.08, k));
        this.applyModelDeltaRotation(this.gltfLeftArm, rig.root, 1, 0, 0, lerp(0, -2.35, k));
        this.applyModelDeltaRotation(this.gltfLeftForeArm, rig.root, 1, 0, 0, lerp(0, -0.3, k));
      } else {
        const s = ease01(clamp(p / 0.44, 0, 1));
        this.applyModelDeltaRotation(this.gltfRightArm, rig.root, 1, 0, 0, lerp(-1.75, -0.5, s));
        this.applyModelDeltaRotation(this.gltfSpine02, rig.root, 1, 0, 0, lerp(-0.08, 0.28, s));
        this.applyModelDeltaRotation(this.gltfLeftArm, rig.root, 1, 0, 0, lerp(-2.35, -0.68, s));
        this.applyModelDeltaRotation(this.gltfLeftForeArm, rig.root, 1, 0, 0, lerp(-0.3, -0.06, s));
      }
    }

    this.applyGltfMaterials(this.phaseBlend, 0, 0);
    this.leftBladeRuneMaterial.emissiveIntensity = 0.65 + (phase === 'BOSS_CLEAVE' ? 1.8 : 0.6);
  }

  private applyModelDeltaRotation(
    bone: THREE.Object3D | null,
    root: THREE.Object3D,
    ax: number,
    ay: number,
    az: number,
    angle: number,
  ): void {
    if (!bone || !Number.isFinite(angle) || Math.abs(angle) < 1e-4) return;
    root.updateMatrixWorld(true);
    root.getWorldQuaternion(this.qRoot);
    this.vAxisWorld.set(ax, ay, az);
    if (this.vAxisWorld.lengthSq() < 1e-6) return;
    this.vAxisWorld.normalize().applyQuaternion(this.qRoot);
    this.qDelta.setFromAxisAngle(this.vAxisWorld, angle);
    bone.getWorldQuaternion(this.qBoneWorld);
    if (bone.parent) {
      bone.parent.getWorldQuaternion(this.qParentInv).invert();
    } else {
      this.qParentInv.identity();
    }
    bone.quaternion.copy(this.qParentInv).multiply(this.qDelta).multiply(this.qBoneWorld);
    bone.updateMatrixWorld(true);
  }

  /**
   * Drive a clean, non-twisting LeftArm executioner cleaver slash in model space.
   * Rules to avoid pretzel flipping:
   *  - Root/legs stay firmly planted (zero whole-model spin).
   *  - Single modest torso turn on Spine02 only (never stacking Spine01 + root).
   *  - First lift the downward-hanging arm FORWARD toward +Z (pitch X), THEN apply
   *    one clean horizontal sweep (yaw Y) so the blade always arcs in front of the boss.
   */
  private applyCleaverSlashPose(
    root: THREE.Object3D,
    attack: 'CLOSE_SWIPE' | 'DOUBLE_SLASH' | 'CLEAVER_FINISHER',
    rawP: number,
  ): void {
    const p = clamp(rawP, 0, 1);
    let spineY = 0;
    let spineX = 0;
    let liftX = 0; // negative X lifts downward-hanging LeftArm forward/up toward +Z
    let sweepY = 0; // +Y opens arm LEFT (+X), -Y sweeps arm across RIGHT (-X)
    let elbowX = 0;

    if (attack === 'CLOSE_SWIPE') {
      // Wide, readable horizontal cleave from boss's LEFT across to his RIGHT.
      if (p < 0.34) {
        const k = ease01(p / 0.34);
        spineY = lerp(0, 0.28, k);
        liftX = lerp(0, -1.35, k);
        sweepY = lerp(0, 0.95, k);
        elbowX = lerp(0, -0.32, k);
      } else if (p < 0.52) {
        const k = ease01((p - 0.34) / 0.18);
        spineY = lerp(0.28, -0.32, k);
        spineX = lerp(0, 0.14, k);
        liftX = lerp(-1.35, -1.25, k);
        sweepY = lerp(0.95, -1.05, k);
        elbowX = lerp(-0.32, -0.1, k);
      } else {
        const k = ease01((p - 0.52) / 0.48);
        spineY = lerp(-0.32, 0, k);
        spineX = lerp(0.14, 0, k);
        liftX = lerp(-1.25, 0, k);
        sweepY = lerp(-1.05, 0, k);
        elbowX = lerp(-0.1, 0, k);
      }
    } else if (attack === 'DOUBLE_SLASH') {
      // Hit 1: wide left-to-right horizontal cleave; Hit 2: clean backhand return right-to-left.
      if (p < 0.26) {
        const k = ease01(p / 0.26);
        spineY = lerp(0, 0.28, k);
        liftX = lerp(0, -1.35, k);
        sweepY = lerp(0, 0.95, k);
        elbowX = lerp(0, -0.28, k);
      } else if (p < 0.42) {
        const k = ease01((p - 0.26) / 0.16);
        spineY = lerp(0.28, -0.32, k);
        spineX = lerp(0, 0.12, k);
        liftX = lerp(-1.35, -1.25, k);
        sweepY = lerp(0.95, -1.05, k);
        elbowX = lerp(-0.28, -0.08, k);
      } else if (p < 0.62) {
        // Hold coiled low-right before backhand.
        const k = ease01((p - 0.42) / 0.2);
        spineY = lerp(-0.32, -0.36, k);
        spineX = lerp(0.12, 0.08, k);
        liftX = lerp(-1.25, -1.18, k);
        sweepY = lerp(-1.05, -1.12, k);
        elbowX = lerp(-0.08, -0.24, k);
      } else if (p < 0.78) {
        // Clean backhand sweep across from RIGHT back to LEFT.
        const k = ease01((p - 0.62) / 0.16);
        spineY = lerp(-0.36, 0.3, k);
        spineX = lerp(0.08, 0.04, k);
        liftX = lerp(-1.18, -1.42, k);
        sweepY = lerp(-1.12, 0.98, k);
        elbowX = lerp(-0.24, -0.08, k);
      } else {
        const k = ease01((p - 0.78) / 0.22);
        spineY = lerp(0.3, 0, k);
        spineX = lerp(0.04, 0, k);
        liftX = lerp(-1.42, 0, k);
        sweepY = lerp(0.98, 0, k);
        elbowX = lerp(-0.08, 0, k);
      }
    } else {
      // CLEAVER_FINISHER: high overhead hoist -> straight vertical chop into cobblestones.
      if (p < 0.34) {
        const k = ease01(p / 0.34);
        spineX = lerp(0, -0.18, k);
        liftX = lerp(0, -2.55, k);
        sweepY = lerp(0, 0.12, k);
        elbowX = lerp(0, -0.32, k);
      } else if (p < 0.46) {
        const k = ease01((p - 0.34) / 0.12);
        spineX = lerp(-0.18, 0.28, k);
        liftX = lerp(-2.55, -0.78, k);
        sweepY = lerp(0.12, -0.08, k);
        elbowX = lerp(-0.32, -0.06, k);
      } else if (p < 0.62) {
        spineX = 0.28;
        liftX = -0.78;
        sweepY = -0.08;
        elbowX = -0.06;
      } else {
        const k = ease01((p - 0.62) / 0.38);
        spineX = lerp(0.28, 0, k);
        liftX = lerp(-0.78, 0, k);
        sweepY = lerp(-0.08, 0, k);
        elbowX = lerp(-0.06, 0, k);
      }
    }

    // Apply modest torso torque on Spine02 only, then liftX FIRST and sweepY SECOND on LeftArm
    // so the blade always swings cleanly in front of the boss without clipping through his chest.
    this.applyModelDeltaRotation(this.gltfSpine02, root, 0, 1, 0, spineY);
    this.applyModelDeltaRotation(this.gltfSpine02, root, 1, 0, 0, spineX);
    this.applyModelDeltaRotation(this.gltfLeftArm, root, 1, 0, 0, liftX);
    this.applyModelDeltaRotation(this.gltfLeftArm, root, 0, 1, 0, sweepY);
    this.applyModelDeltaRotation(this.gltfLeftForeArm, root, 1, 0, 0, elbowX);
  }

  private applyGltfMaterials(p2Blend: number, healFlash: number, _chargeGlow = 0): void {
    if (this.gltfMaterials.length === 0) return;
    const p2 = clamp(p2Blend, 0, 1);
    const heal = clamp(healFlash, 0, 1);
    const tintMix = Math.min(1, p2 * 0.28 + heal * 0.35);
    const emissiveMix = Math.min(1, p2 * 0.65 + heal * 0.5);
    for (let i = 0; i < this.gltfMaterials.length; i++) {
      const entry = this.gltfMaterials[i];
      if (!entry) continue;
      entry.material.color.copy(entry.baseColor).lerp(this.gltfCrimsonTint, tintMix);
      entry.material.emissive.copy(entry.baseEmissive).lerp(this.gltfCrimsonEmissive, emissiveMix);
      entry.material.emissiveIntensity =
        entry.baseEmissiveIntensity + p2 * 0.32 + heal * 2.6;
    }
  }

  private startGltfAction(
    rig: RiggedCharacterInstance,
    candidates: readonly string[],
    key: string,
    loop: boolean,
    clampAtEnd: boolean,
    timeScale = 1,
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
    next.reset();
    next.enabled = true;
    next.setEffectiveWeight(1);
    next.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
    next.clampWhenFinished = !loop && clampAtEnd;
    next.timeScale = Number.isFinite(timeScale) && timeScale > 0 ? timeScale : 1;
    next.paused = false;
    next.play();

    if (prev && prev !== next) {
      prev.crossFadeTo(next, GLTF_FADE_SEC, false);
    }
    this.gltfAction = next;
  }

  // ---------------------------------------------------------------------------
  // Pose animation
  // ---------------------------------------------------------------------------
  updatePose(pose: BossVisualPose, rawDt: number): void {
    const step = clampDelta(rawDt);
    this.animTime += step;

    if (this.flashTimer > 0) {
      this.flashTimer = Math.max(0, this.flashTimer - step);
      if (this.flashTimer <= 0 && this.flashActive) this.setFlashActive(false);
    }

    const state = pose.state;
    const activeAttack = pose.activeAttack;
    const beltPhase = pose.beltPhase;
    const phase2 = pose.phase === 2;
    const progress = sanitize01(pose.phaseProgress);
    const holdElapsed = Number.isFinite(pose.holdElapsedSec)
      ? Math.max(0, pose.holdElapsedSec)
      : this.animTime;
    const healFlash = sanitize01(pose.healPunishFlash);
    const walkPhase = Number.isFinite(pose.walkPhase) ? pose.walkPhase : 0;

    this.phaseBlend = damp(this.phaseBlend, phase2 ? 1 : 0, 3.5, step);
    const p2Blend = this.phaseBlend;

    if (state === 'DEAD') {
      if (step > 0) {
        this.deadElapsed = Math.min(1, this.deadElapsed + step / 1.05);
      }
    } else {
      this.deadElapsed = 0;
    }

    // Base hunched stance.
    let bodyY = 0;
    let bodyZ = 0;
    let fallRx = 0;
    let fallRz = 0;
    let fallY = 0;
    let torsoRx = 0.2 + p2Blend * 0.06;
    let torsoRy = 0;
    let torsoRz = 0;
    let headRx = 0.08 - p2Blend * 0.04;
    let headRy = 0;
    let headRz = 0;
    let armRRx = -0.22;
    let armRRy = 0;
    let armRRz = 0.32 + p2Blend * 0.06;
    let elbowRRx = -0.58;
    let elbowRRy = 0;
    let elbowRRz = 0;
    let armLRx = -0.18;
    let armLRy = 0;
    let armLRz = -0.34 - p2Blend * 0.06;
    let elbowLRx = -0.78;
    let elbowLRy = 0;
    let elbowLRz = 0;
    let legLRx = -0.02;
    let legLRz = -0.06;
    let legRRx = 0.02;
    let legRRz = 0.06;
    let kneeLRx = 0.1;
    let kneeRRx = 0.1;
    let strikeWind = 0;

    const breath = Math.sin(this.animTime * 1.25) * 0.018;
    torsoRx += breath;
    headRx += breath * 0.5;
    armRRz += Math.sin(this.animTime * 0.9) * 0.02;
    armLRz -= Math.sin(this.animTime * 0.8 + 0.6) * 0.02;

    if (state === 'DEAD') {
      const collapse = ease01(this.deadElapsed);
      const buckle = ease01(clamp(this.deadElapsed / 0.4, 0, 1));
      const fall = ease01(clamp((this.deadElapsed - 0.12) / 0.88, 0, 1));
      bodyY = lerp(-0.1, -0.34, buckle);
      fallRx = fall * 1.42;
      fallRz = collapse * 0.12;
      fallY = fall * 0.26;
      torsoRx = lerp(0.45, 0.25, collapse);
      torsoRy = 0.1 * Math.sin(collapse * Math.PI);
      headRx = 0.3;
      armRRx = lerp(-0.5, 0.25, collapse);
      armRRz = lerp(0.4, 0.95, collapse);
      elbowRRx = -0.25;
      armLRx = lerp(-0.5, 0.15, collapse);
      armLRz = lerp(-0.4, -0.95, collapse);
      elbowLRx = -0.3;
      legLRx = lerp(-0.5, -0.15, collapse);
      legRRx = lerp(-0.5, 0.1, collapse);
      kneeLRx = lerp(0.9, 0.35, collapse);
      kneeRRx = lerp(0.9, 0.45, collapse);
    } else if (state === 'STAGGERED') {
      const sway = Math.sin(this.animTime * 2.3) * 0.04;
      bodyY = -0.4;
      torsoRx = 0.86 + sway * 0.5;
      torsoRy = Math.sin(this.animTime * 1.1) * 0.08;
      torsoRz = sway;
      headRx = 0.42;
      headRy = Math.sin(this.animTime * 0.9 + 0.5) * 0.1;
      armRRx = -0.62;
      armRRz = 0.18 + sway * 0.5;
      elbowRRx = -0.28;
      armLRx = -0.55;
      armLRz = -0.16 - sway * 0.5;
      elbowLRx = -0.32;
      legLRx = -1.04;
      legRRx = -1.0;
      legLRz = -0.16;
      legRRz = 0.16;
      kneeLRx = 1.38;
      kneeRRx = 1.34;
    } else if (state === 'DORMANT') {
      const dormantBreath = Math.sin(this.animTime * 0.8) * 0.025;
      bodyY = -0.16;
      torsoRx = 0.52 + dormantBreath;
      headRx = 0.34;
      armRRx = -0.42;
      armRRz = 0.26;
      elbowRRx = -0.4;
      armLRx = -0.38;
      armLRz = -0.28;
      elbowLRx = -0.5;
      legLRx = -0.4;
      legRRx = -0.36;
      kneeLRx = 0.62;
      kneeRRx = 0.58;
    } else {
      // Locomotion (chase / strafe) blended with base breathing.
      if (state === 'CHASE') {
        const s = Math.sin(walkPhase);
        legLRx += -s * 0.55;
        legRRx += s * 0.55;
        kneeLRx += Math.max(0, s) * 0.5;
        kneeRRx += Math.max(0, -s) * 0.5;
        bodyY += Math.abs(s) * 0.045;
        torsoRy += s * 0.07;
        torsoRx += 0.05;
        armRRx += -s * 0.25;
        armLRx += s * 0.28;
      } else if (state === 'STRAFE') {
        const s = Math.sin(walkPhase);
        torsoRz += s * 0.05;
        bodyY += Math.abs(s) * 0.02;
        legLRz += s * 0.05;
        legRRz += s * 0.05;
        legLRx += -s * 0.2;
        legRRx += s * 0.2;
      }

      if (activeAttack === 'PUNISH_WHIP_LUNGE') {
        const isWindup = beltPhase === 'WINDUP' || (beltPhase === 'NONE' && progress < 0.62);
        const isRecovery = beltPhase === 'RECOVERY' || (beltPhase === 'NONE' && progress >= 0.98);
        if (isWindup) {
          const localP = beltPhase === 'WINDUP' ? progress : clamp(progress / 0.62, 0, 1);
          const k = ease01(localP);
          torsoRx = lerp(0.2, 0.34, k);
          torsoRy = lerp(0, 0.34, k);
          armRRx = lerp(-0.22, 1.62, k);
          armRRz = lerp(0.32, 0.38, k);
          elbowRRx = lerp(-0.58, -1.12, k);
          armLRx = lerp(-0.18, -0.92, k);
          armLRz = lerp(-0.34, -0.42, k);
          elbowLRx = lerp(-0.78, -0.45, k);
          legLRx = lerp(-0.02, -0.26, k);
          legRRx = lerp(0.02, 0.2, k);
          kneeLRx = lerp(0.1, 0.28, k);
          kneeRRx = lerp(0.1, 0.24, k);
          headRy = lerp(0, -0.22, k);
          bodyY = -0.14 * k;
          bodyZ = -0.1 * k;
          strikeWind = 0.12 * k;
        } else if (isRecovery) {
          const k = ease01(progress);
          torsoRx = lerp(0.74, 0.26, k);
          torsoRy = lerp(-0.28, 0, k);
          armRRx = lerp(-1.35, -0.35, k);
          armRRz = lerp(-0.05, 0.3, k);
          elbowRRx = lerp(-0.08, -0.58, k);
          armLRx = lerp(0.55, -0.18, k);
          armLRz = lerp(-0.5, -0.34, k);
          elbowLRx = lerp(-0.55, -0.78, k);
          legLRx = lerp(-0.55, -0.12, k);
          legRRx = lerp(0.5, 0.1, k);
          kneeLRx = lerp(0.5, 0.2, k);
          kneeRRx = lerp(0.15, 0.18, k);
          headRx = lerp(-0.15, 0.1, k);
          bodyY = lerp(-0.2, -0.05, k);
          bodyZ = lerp(0.3, 0, k);
          strikeWind = 0.25 * (1 - k);
        } else {
          const e = ease01(
            beltPhase === 'STRIKE' ? progress : clamp((progress - 0.62) / 0.38, 0, 1),
          );
          torsoRx = lerp(0.34, 0.74, e);
          torsoRy = lerp(0.3, -0.28, e);
          torsoRz = -0.08 * Math.sin(e * Math.PI);
          armRRx = lerp(1.62, -1.35, e);
          armRRz = lerp(0.38, -0.05, e);
          elbowRRx = lerp(-1.12, -0.08, e);
          armLRx = lerp(-0.92, 0.55, e);
          armLRz = lerp(-0.42, -0.5, e);
          elbowLRx = lerp(-0.45, -0.55, e);
          legLRx = lerp(-0.26, -0.58, e);
          legRRx = lerp(0.2, 0.52, e);
          kneeLRx = lerp(0.28, 0.52, e);
          kneeRRx = lerp(0.24, 0.14, e);
          headRx = lerp(0.06, -0.15, e);
          headRy = lerp(-0.22, 0.16, e);
          bodyY = lerp(-0.14, -0.22, e);
          bodyZ = lerp(-0.1, 0.32, e);
          strikeWind = 0.4 + 0.4 * Math.sin(e * Math.PI);
        }
      } else if (activeAttack === 'CLOSE_SWIPE') {
        if (progress < 0.3) {
          const k = ease01(progress / 0.3);
          torsoRy = lerp(0, 0.38, k);
          torsoRx = lerp(0.2, 0.26, k);
          armRRx = lerp(-0.22, -0.85, k);
          armRRz = lerp(0.32, 0.62, k);
          elbowRRx = lerp(-0.58, -1.2, k);
          armLRx = lerp(-0.18, -0.55, k);
          armLRz = lerp(-0.34, -0.55, k);
          headRy = lerp(0, -0.15, k);
          bodyY = -0.06 * k;
        } else if (progress < 0.68) {
          const k = ease01((progress - 0.3) / 0.38);
          torsoRy = lerp(0.38, -0.46, k);
          torsoRx = lerp(0.26, 0.46, k);
          torsoRz = -0.08 * Math.sin(k * Math.PI);
          armRRx = lerp(-0.85, -1.15, k);
          armRRz = lerp(0.62, -0.62, k);
          elbowRRx = lerp(-1.2, -0.22, k);
          armLRx = lerp(-0.55, 0.2, k);
          armLRz = lerp(-0.55, -0.7, k);
          headRy = lerp(-0.15, 0.22, k);
          bodyY = -0.09;
          bodyZ = 0.06 * k;
          strikeWind = 0.35 * Math.sin(k * Math.PI);
        } else {
          const k = ease01((progress - 0.68) / 0.32);
          torsoRy = lerp(-0.46, 0, k);
          torsoRx = lerp(0.46, 0.22, k);
          armRRx = lerp(-1.15, -0.22, k);
          armRRz = lerp(-0.62, 0.32, k);
          elbowRRx = lerp(-0.22, -0.58, k);
          armLRx = lerp(0.2, -0.18, k);
          armLRz = lerp(-0.7, -0.34, k);
          headRy = lerp(0.22, 0, k);
          bodyY = lerp(-0.09, 0, k);
          bodyZ = lerp(0.06, 0, k);
          strikeWind = 0.15 * (1 - k);
        }
      } else if (activeAttack === 'DOUBLE_SLASH') {
        const first = progress < 0.5;
        const q = first ? progress * 2 : (progress - 0.5) * 2;
        const dir = first ? 1 : -1;
        let phaseId = 0;
        let k = 0;
        if (q < 0.28) {
          phaseId = 0;
          k = ease01(q / 0.28);
        } else if (q < 0.7) {
          phaseId = 1;
          k = ease01((q - 0.28) / 0.42);
        } else {
          phaseId = 2;
          k = ease01((q - 0.7) / 0.3);
        }

        const wTorsoRy = dir * 0.42;
        const sTorsoRy = -dir * 0.46;
        const wArmRRx = first ? -0.95 : -0.35;
        const sArmRRx = first ? -1.12 : 0.22;
        const wArmRRz = first ? 0.58 : 0.6;
        const sArmRRz = first ? -0.58 : 0.55;
        const wElbRRx = first ? -1.15 : -0.7;
        const sElbRRx = first ? -0.25 : -0.55;
        const wArmLRx = first ? -0.35 : -0.95;
        const sArmLRx = first ? 0.2 : -1.12;
        const wArmLRz = first ? -0.6 : -0.58;
        const sArmLRz = first ? -0.7 : 0.42;
        const wElbLRx = first ? -0.7 : -1.15;
        const sElbLRx = first ? -0.5 : -0.25;

        if (phaseId === 0) {
          torsoRx = lerp(0.22, 0.24, k);
          torsoRy = lerp(0, wTorsoRy, k);
          torsoRz = dir * 0.06 * k;
          armRRx = lerp(-0.22, wArmRRx, k);
          armRRz = lerp(0.32, wArmRRz, k);
          elbowRRx = lerp(-0.58, wElbRRx, k);
          armLRx = lerp(-0.18, wArmLRx, k);
          armLRz = lerp(-0.34, wArmLRz, k);
          elbowLRx = lerp(-0.78, wElbLRx, k);
          headRy = lerp(0, -wTorsoRy * 0.4, k);
          bodyY = -0.05 * k;
        } else if (phaseId === 1) {
          torsoRx = lerp(0.24, 0.46, k);
          torsoRy = lerp(wTorsoRy, sTorsoRy, k);
          torsoRz = dir * 0.06 + (-dir * 0.08 - dir * 0.06) * k;
          armRRx = lerp(wArmRRx, sArmRRx, k);
          armRRz = lerp(wArmRRz, sArmRRz, k);
          elbowRRx = lerp(wElbRRx, sElbRRx, k);
          armLRx = lerp(wArmLRx, sArmLRx, k);
          armLRz = lerp(wArmLRz, sArmLRz, k);
          elbowLRx = lerp(wElbLRx, sElbLRx, k);
          headRy = lerp(-wTorsoRy * 0.4, -sTorsoRy * 0.4, k);
          bodyY = lerp(-0.05, -0.1, k);
          bodyZ = 0.08 * k;
          strikeWind = 0.35 * Math.sin(k * Math.PI);
        } else {
          torsoRx = lerp(0.46, 0.22, k);
          torsoRy = lerp(sTorsoRy, 0, k);
          torsoRz = lerp(-dir * 0.08, 0, k);
          armRRx = lerp(sArmRRx, -0.22, k);
          armRRz = lerp(sArmRRz, 0.32, k);
          elbowRRx = lerp(sElbRRx, -0.58, k);
          armLRx = lerp(sArmLRx, -0.18, k);
          armLRz = lerp(sArmLRz, -0.34, k);
          elbowLRx = lerp(sElbLRx, -0.78, k);
          headRy = lerp(-sTorsoRy * 0.4, 0, k);
          bodyY = lerp(-0.1, 0, k);
          bodyZ = lerp(0.08, 0, k);
          strikeWind = 0.15 * (1 - k);
        }
      } else if (activeAttack === 'GAP_CLOSER') {
        if (progress < 0.32) {
          const k = ease01(progress / 0.32);
          torsoRx = lerp(0.2, 0.56, k);
          armRRx = lerp(-0.22, 0.85, k);
          armRRz = lerp(0.32, 0.5, k);
          elbowRRx = lerp(-0.58, -0.35, k);
          armLRx = lerp(-0.18, 0.85, k);
          armLRz = lerp(-0.34, -0.5, k);
          elbowLRx = lerp(-0.78, -0.35, k);
          legLRx = lerp(-0.02, -0.72, k);
          legRRx = lerp(0.02, -0.68, k);
          kneeLRx = lerp(0.1, 1.02, k);
          kneeRRx = lerp(0.1, 0.98, k);
          bodyY = lerp(0, -0.32, k);
          headRx = lerp(0.08, -0.18, k);
        } else if (progress < 0.72) {
          const k = ease01((progress - 0.32) / 0.4);
          torsoRx = lerp(0.56, 0.42, k);
          armRRx = lerp(0.85, 0.3, k);
          armRRz = 0.55;
          elbowRRx = -0.4;
          armLRx = lerp(0.85, 0.3, k);
          armLRz = -0.55;
          elbowLRx = -0.4;
          legLRx = lerp(-0.72, 0.35, k);
          legRRx = lerp(-0.68, -0.45, k);
          kneeLRx = lerp(1.02, 0.25, k);
          kneeRRx = lerp(0.98, 0.55, k);
          bodyY = lerp(-0.32, 0.18, k);
          bodyZ = 0.12;
          headRx = -0.15;
          strikeWind = 0.5;
        } else {
          const k = ease01((progress - 0.72) / 0.28);
          torsoRx = lerp(0.42, 0.22, k);
          armRRx = lerp(0.3, -0.22, k);
          armRRz = lerp(0.55, 0.32, k);
          elbowRRx = lerp(-0.4, -0.58, k);
          armLRx = lerp(0.3, -0.18, k);
          armLRz = lerp(-0.55, -0.34, k);
          elbowLRx = lerp(-0.4, -0.78, k);
          legLRx = lerp(0.35, -0.02, k);
          legRRx = lerp(-0.45, 0.02, k);
          kneeLRx = lerp(0.25, 0.1, k);
          kneeRRx = lerp(0.55, 0.1, k);
          bodyY = lerp(0.18, 0, k);
          bodyZ = lerp(0.12, 0, k);
          strikeWind = 0.2 * (1 - k);
        }
      } else if (
        activeAttack === 'BELT_AOE_SLAM' ||
        (activeAttack === null && beltPhase !== 'NONE')
      ) {
        if (beltPhase === 'WINDUP') {
          const k = ease01(progress);
          torsoRx = lerp(0.2, 0.02, k);
          torsoRy = lerp(0, 0.52, k);
          armRRx = lerp(-0.22, 2.28, k);
          armRRz = lerp(0.32, 0.44, k);
          elbowRRx = lerp(-0.58, -0.88, k);
          armLRx = lerp(-0.18, -0.78, k);
          armLRz = lerp(-0.34, -0.58, k);
          elbowLRx = lerp(-0.78, -0.52, k);
          legLRx = lerp(-0.02, -0.18, k);
          legRRx = lerp(0.02, 0.14, k);
          kneeLRx = lerp(0.1, 0.16, k);
          kneeRRx = lerp(0.1, 0.2, k);
          headRy = lerp(0, -0.26, k);
          bodyY = -0.06 * k;
          strikeWind = 0.1 * k;
        } else if (beltPhase === 'RANDOM_HOLD') {
          const draw = ease01(progress);
          const swell = Math.sin(holdElapsed * 1.9) * 0.015;
          torsoRx = lerp(0.02, -0.08, draw) + swell * 0.5;
          torsoRy = lerp(0.52, 0.64, draw);
          torsoRz = lerp(0, 0.04, draw);
          armRRx = lerp(2.28, 2.48, draw) + swell;
          armRRz = lerp(0.44, 0.52, draw);
          elbowRRx = lerp(-0.88, -1.06, draw);
          armLRx = lerp(-0.78, -0.88, draw);
          armLRz = -0.6;
          elbowLRx = -0.48;
          legLRx = -0.18;
          legRRx = 0.14;
          kneeLRx = lerp(0.16, 0.26, draw);
          kneeRRx = lerp(0.2, 0.3, draw);
          headRy = lerp(-0.26, -0.32, draw);
          headRx = lerp(0.06, 0.02, draw);
          bodyY = lerp(-0.06, -0.14, draw);
          strikeWind = 0.12 + 0.06 * draw;
        } else if (beltPhase === 'SNAP_TELL') {
          const k = ease01(progress);
          if (progress < 0.58) {
            const c = ease01(progress / 0.58);
            torsoRx = lerp(-0.08, -0.14, c);
            torsoRy = lerp(0.64, 0.7, c);
            armRRx = lerp(2.48, 2.58, c);
            armRRz = 0.52;
            elbowRRx = lerp(-1.06, -1.16, c);
          } else {
            const d = ease01((progress - 0.58) / 0.42);
            torsoRx = lerp(-0.14, 0.58, d);
            torsoRy = lerp(0.7, -0.58, d);
            armRRx = lerp(2.58, -1.0, d);
            armRRz = lerp(0.52, -0.42, d);
            elbowRRx = lerp(-1.16, -0.18, d);
          }
          armLRx = -0.82;
          armLRz = -0.62;
          elbowLRx = -0.45;
          legLRx = -0.2;
          legRRx = 0.16;
          kneeLRx = 0.18;
          kneeRRx = 0.22;
          headRy = lerp(-0.32, 0.18, k);
          headRx = 0.03;
          bodyY = -0.08;
          strikeWind = 0.15 + 0.2 * k;
        } else if (beltPhase === 'STRIKE') {
          const e = ease01(progress);
          torsoRx = lerp(0.02, 0.62, e);
          torsoRy = lerp(0.58, -0.62, e);
          torsoRz = -0.1 * Math.sin(e * Math.PI);
          armRRx = lerp(2.38, -1.05, e);
          armRRz = lerp(0.48, -0.45, e);
          elbowRRx = lerp(-1.02, -0.18, e);
          armLRx = lerp(-0.82, 0.35, e);
          armLRz = lerp(-0.62, -0.78, e);
          elbowLRx = lerp(-0.45, -0.55, e);
          legLRx = lerp(-0.2, -0.36, e);
          legRRx = lerp(0.16, 0.28, e);
          kneeLRx = lerp(0.18, 0.28, e);
          kneeRRx = lerp(0.22, 0.3, e);
          headRy = lerp(-0.3, 0.28, e);
          headRx = lerp(0.03, 0.12, e);
          bodyY = lerp(-0.08, -0.13, e);
          bodyZ = 0.13 * e;
          strikeWind = 0.35 + 0.4 * Math.sin(e * Math.PI);
          this.followSide = -1;
        } else if (beltPhase === 'REVERSE_WINDUP') {
          const k = ease01(progress);
          torsoRx = lerp(0.62, 0.3, k);
          torsoRy = lerp(-0.62, -0.5, k);
          torsoRz = lerp(-0.08, 0.06, k);
          armRRx = lerp(-1.05, -0.95, k);
          armRRz = lerp(-0.45, -0.58, k);
          elbowRRx = lerp(-0.18, -1.1, k);
          armLRx = lerp(0.35, 0.3, k);
          armLRz = lerp(-0.78, -0.62, k);
          elbowLRx = -0.55;
          legLRx = lerp(-0.36, -0.24, k);
          legRRx = lerp(0.28, 0.18, k);
          kneeLRx = 0.24;
          kneeRRx = 0.26;
          headRy = lerp(0.28, 0.25, k);
          bodyY = lerp(-0.13, -0.09, k);
          bodyZ = lerp(0.13, 0, k);
          strikeWind = 0.2;
        } else if (beltPhase === 'REVERSE_STRIKE') {
          const e = ease01(progress);
          torsoRx = lerp(0.3, 0.55, e);
          torsoRy = lerp(-0.5, 0.58, e);
          torsoRz = 0.1 * Math.sin(e * Math.PI);
          armRRx = lerp(-0.95, -1.15, e);
          armRRz = lerp(-0.58, 0.65, e);
          elbowRRx = lerp(-1.1, -0.25, e);
          armLRx = lerp(0.3, -0.4, e);
          armLRz = lerp(-0.62, -0.5, e);
          elbowLRx = -0.55;
          legLRx = lerp(-0.24, 0.1, e);
          legRRx = lerp(0.18, -0.2, e);
          kneeLRx = 0.24;
          kneeRRx = 0.24;
          headRy = lerp(0.25, -0.28, e);
          headRx = 0.1;
          bodyY = lerp(-0.09, -0.12, e);
          bodyZ = 0.1 * e;
          strikeWind = 0.35 + 0.4 * Math.sin(e * Math.PI);
          this.followSide = 1;
        } else if (beltPhase === 'RECOVERY') {
          const settle = ease01(progress);
          const side = this.followSide;
          torsoRx = lerp(0.68, 0.3, settle);
          torsoRy = side * lerp(0.58, 0.14, settle);
          torsoRz = side * lerp(0.12, 0.02, settle);
          armRRx = lerp(-0.88, -0.4, settle);
          armRRz = lerp(side * 0.42, 0.3, settle);
          elbowRRx = lerp(-0.3, -0.62, settle);
          armLRx = lerp(-0.3, -0.22, settle);
          armLRz = lerp(-0.72, -0.38, settle);
          elbowLRx = lerp(-0.35, -0.72, settle);
          legLRx = lerp(-0.34, -0.12, settle);
          legRRx = lerp(0.26, 0.08, settle);
          kneeLRx = lerp(0.32, 0.16, settle);
          kneeRRx = lerp(0.3, 0.16, settle);
          headRx = lerp(0.38, 0.14, settle);
          headRy = -torsoRy * 0.45;
          bodyY = lerp(-0.2, -0.08, settle);
          bodyZ = lerp(0.1, 0, settle);
          strikeWind = 0.15 * (1 - settle);
        }
      }
    }

    // Apply rig transforms.
    this.fallPivot.rotation.x = fallRx;
    this.fallPivot.rotation.z = fallRz;
    this.fallPivot.position.y = fallY;
    this.bodyRoot.position.y = bodyY;
    this.bodyRoot.position.z = bodyZ;
    this.torsoPivot.rotation.set(torsoRx, torsoRy, torsoRz);
    this.headGroup.rotation.set(headRx, headRy, headRz);
    this.shoulderR.rotation.set(armRRx, armRRy, armRRz);
    this.elbowR.rotation.set(elbowRRx, elbowRRy, elbowRRz);
    this.shoulderL.rotation.set(armLRx, armLRy, armLRz);
    this.elbowL.rotation.set(elbowLRx, elbowLRy, elbowLRz);
    this.legL.rotation.set(legLRx, 0, legLRz);
    this.legR.rotation.set(legRRx, 0, legRRz);
    this.kneeL.rotation.x = kneeLRx;
    this.kneeR.rotation.x = kneeRRx;

    // Cloak sway on strikes and billowing in Phase 2.
    for (let i = 0; i < this.cloakPivots.length; i++) {
      const pivot = this.cloakPivots[i];
      if (!pivot) continue;
      const base = 0.1 + i * 0.015;
      const billow = p2Blend * (0.1 + 0.03 * i);
      const sway =
        Math.sin(this.animTime * (1.7 + 0.15 * i) + i * 0.7) *
        (0.045 + 0.035 * p2Blend);
      const gust = strikeWind * (0.14 + 0.05 * i);
      pivot.rotation.x = base + billow + sway + gust;
      pivot.rotation.z =
        Math.sin(this.animTime * 1.3 + i * 0.5) * (0.04 + 0.05 * p2Blend) +
        strikeWind * 0.08 * Math.sin(i * 1.1);
    }

    for (let i = 0; i < this.tatterPivots.length; i++) {
      const pivot = this.tatterPivots[i];
      if (!pivot) continue;
      const baseX = this.tatterBaseRotX[i] ?? 0.15;
      const baseZ = this.tatterBaseRotZ[i] ?? 0;
      pivot.rotation.x =
        baseX +
        Math.sin(this.animTime * 2.1 + i * 1.1) * 0.08 +
        p2Blend * 0.12 +
        strikeWind * 0.25;
      pivot.rotation.z =
        baseZ +
        Math.cos(this.animTime * 1.7 + i * 1.3) * (0.05 + 0.04 * p2Blend) +
        strikeWind * 0.1;
    }

    // Cloned emissive materials: intensify in Phase 2, crimson flash on heal punish / death.
    const flicker = 0.88 + 0.12 * Math.sin(this.animTime * 7.1) * Math.sin(this.animTime * 2.9 + 1.4);
    const deadDim = state === 'DEAD' ? Math.max(0, 1 - this.deadElapsed * 1.3) : 1;
    const dormantDim = state === 'DORMANT' ? 0.35 : 1;
    const dim = deadDim * dormantDim;
    const eyeBase = lerp(2.5, 4.4, p2Blend);
    const coreBase = lerp(2.4, 4.0, p2Blend) * flicker;
    const eyeHex = healFlash > 0 ? FLASH_CRIMSON_HEX : EYE_BASE_HEX;
    const coreHex = healFlash > 0 ? FLASH_CRIMSON_HEX : CORE_BASE_HEX;
    const flashBoost = healFlash * 4.5;
    this.eyeMaterial.color.setHex(eyeHex);
    this.eyeMaterial.emissive.setHex(eyeHex);
    this.eyeMaterial.emissiveIntensity = (eyeBase + flashBoost) * dim;
    this.coreMaterial.color.setHex(coreHex);
    this.coreMaterial.emissive.setHex(coreHex);
    this.coreMaterial.emissiveIntensity = (coreBase + flashBoost * 1.2) * dim;

    this.updateGltfPose(
      state,
      activeAttack,
      beltPhase,
      progress,
      holdElapsed,
      p2Blend,
      healFlash,
      step,
    );
  }
}
