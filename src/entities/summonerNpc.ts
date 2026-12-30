import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { angleDiff, clamp, clampDelta, normalizeAngle } from '../core/constants';
import type { Vec3 } from '../core/types';
import type { MaterialLibrary } from '../graphics/materials';
import { cloneRiggedCharacter, type RiggedCharacterInstance } from '../graphics/assets';
import { SUMMONER_POS, SUMMONER_RITUAL_SEC } from '../combat/summoner';

/**
 * Seated Summoner NPC positioned before the boss fog gate.
 *
 * Uses a cloned, weathered `paladin_knight.glb` body posed seated on a stone
 * slab (procedural cloak fallback kept strictly for headless tests) with a
 * sculpted 3D head mounted on `mixamorig:Head`: curved UV-mapped portrait face
 * (`public/assets/textures/npc_summoner_face.png`), ears, neck collar, and
 * layered curved 3D hair ribbons/bangs matching the reference photo.
 * ZERO dynamic THREE.Light instances are created.
 */

const HAIR_BASE_HEX = 0x7b6044;
const HAIR_DARK_HEX = 0x5c4630;
const SKIN_SIDE_HEX = 0xb47d74; // true sRGB match to balanced deskewed face texture
const BASE_FACING_YAW = 1.05; // seated left of the fog gate, angled toward player
const GLTF_SEATED_HEIGHT = 1.78;
const GLTF_SEATED_DROP_Y = -0.34;

export class SummonerNpc {
  readonly group = new THREE.Group();
  readonly position: Vec3 = { x: SUMMONER_POS.x, y: SUMMONER_POS.y, z: SUMMONER_POS.z };

  private readonly proceduralRoot = new THREE.Group();
  private readonly torsoPivot = new THREE.Group();
  private readonly headGroup = new THREE.Group();
  private readonly headPivot = new THREE.Group();
  private readonly rightArmPivot = new THREE.Group();
  private readonly leftArmPivot = new THREE.Group();

  private readonly faceMaterial: THREE.MeshStandardMaterial;
  private readonly ownedGeometries: THREE.BufferGeometry[] = [];
  private readonly ownedMaterials: THREE.Material[] = [];

  // Optional cloned rigged paladin body seated on the stone block.
  private gltfRig: RiggedCharacterInstance | null = null;
  private gltfHeadSocket: THREE.Group | null = null;
  private gltfSpine2: THREE.Object3D | null = null;
  private gltfLeftUpLeg: THREE.Object3D | null = null;
  private gltfRightUpLeg: THREE.Object3D | null = null;
  private gltfLeftLeg: THREE.Object3D | null = null;
  private gltfRightLeg: THREE.Object3D | null = null;
  private gltfLeftArm: THREE.Object3D | null = null;
  private gltfRightArm: THREE.Object3D | null = null;
  private gltfLeftForeArm: THREE.Object3D | null = null;
  private gltfRightForeArm: THREE.Object3D | null = null;
  private readonly savedQuats = new Map<THREE.Object3D, THREE.Quaternion>();
  private hasSavedPose = false;

  // Scratch math (zero per-frame allocations).
  private readonly scratchScale = new THREE.Vector3();
  private readonly vAxisWorld = new THREE.Vector3();
  private readonly qRoot = new THREE.Quaternion();
  private readonly qParentInv = new THREE.Quaternion();
  private readonly qBoneWorld = new THREE.Quaternion();
  private readonly qDelta = new THREE.Quaternion();

  private elapsedSec = 0;
  private headYaw = 0;
  private ritualRemaining = 0;
  private hasSummoned = false;

  constructor(
    materials: MaterialLibrary,
    faceTexture: THREE.Texture | null = null,
    hairTexture: THREE.Texture | null = null,
    hairNormalTexture: THREE.Texture | null = null,
  ) {
    this.group.name = 'SummonerNPC';
    this.group.position.set(this.position.x, this.position.y, this.position.z);
    this.group.rotation.y = BASE_FACING_YAW;

    // Weathered stone slab seat grounded strictly at y = 0.
    const seatGeo = new THREE.CylinderGeometry(0.46, 0.58, 0.48, 8);
    this.addMesh(this.group, seatGeo, materials.ancientStone, 'summonerSeat', 0, 0.24, -0.06);
    const slabTopGeo = new THREE.CylinderGeometry(0.5, 0.47, 0.08, 8);
    this.addMesh(this.group, slabTopGeo, materials.stoneTrim, 'summonerSeatTop', 0, 0.49, -0.06);
    const chipGeo = new THREE.DodecahedronGeometry(0.24, 0);
    const chip = this.addMesh(
      this.group,
      chipGeo,
      materials.ancientStone,
      'summonerSeatChip',
      -0.38,
      0.16,
      -0.24,
    );
    chip.scale.set(1.2, 0.72, 1.0);

    // Seamless feathered RGBA face portrait blended over color-matched skull skin.
    this.faceMaterial = new THREE.MeshStandardMaterial({
      name: 'SummonerPhotoFace',
      color: faceTexture ? 0xffffff : SKIN_SIDE_HEX,
      map: faceTexture ?? undefined,
      emissive: faceTexture ? 0xffffff : 0x000000,
      emissiveMap: faceTexture ?? undefined,
      emissiveIntensity: faceTexture ? 0.34 : 0,
      roughness: 0.72,
      metalness: 0.02,
      envMapIntensity: 0.25,
      transparent: Boolean(faceTexture),
      alphaTest: faceTexture ? 0.01 : 0,
      depthWrite: !faceTexture,
    });
    this.ownedMaterials.push(this.faceMaterial);

    const skinMat = new THREE.MeshStandardMaterial({
      name: 'SummonerSkin',
      color: SKIN_SIDE_HEX,
      roughness: 0.76,
      metalness: 0.02,
      envMapIntensity: 0.28,
    });
    const hairMat = new THREE.MeshStandardMaterial({
      name: 'SummonerHair',
      color: hairTexture ? 0xf5efe6 : HAIR_BASE_HEX,
      map: hairTexture ?? undefined,
      normalMap: hairNormalTexture ?? undefined,
      normalScale: new THREE.Vector2(0.75, 0.75),
      roughness: 0.76,
      metalness: 0.04,
      envMapIntensity: 0.34,
      side: THREE.DoubleSide,
    });
    const hairDarkMat = new THREE.MeshStandardMaterial({
      name: 'SummonerHairDark',
      color: hairTexture ? 0xb5a695 : HAIR_DARK_HEX,
      map: hairTexture ?? undefined,
      normalMap: hairNormalTexture ?? undefined,
      normalScale: new THREE.Vector2(0.7, 0.7),
      roughness: 0.82,
      metalness: 0.03,
      envMapIntensity: 0.28,
      side: THREE.DoubleSide,
    });
    this.ownedMaterials.push(skinMat, hairMat, hairDarkMat);

    // Build reusable high-craft 3D head (mounted on procedural rig OR GLTF mixamorig:Head).
    this.buildDetailedHead(skinMat, hairMat, hairDarkMat);

    // Build procedural body fallback (hidden when paladin_knight.glb is attached).
    this.proceduralRoot.name = 'SummonerProceduralFallback';
    this.group.add(this.proceduralRoot);
    this.buildProceduralBody(materials, skinMat);
    this.headPivot.add(this.headGroup);
  }

  private buildDetailedHead(
    skinMat: THREE.Material,
    hairMat: THREE.Material,
    hairDarkMat: THREE.Material,
  ): void {
    this.headGroup.name = 'SummonerDetailedHead';

    // Neck base hiding any seam between armor collar and head.
    const neckGeo = new THREE.CylinderGeometry(0.088, 0.105, 0.18, 12);
    this.addMesh(this.headGroup, neckGeo, skinMat, 'summonerNeck', 0, -0.02, 0);

    // Slightly enlarged meme-readable cranium that cleanly covers the paladin visor helm.
    const craniumGeo = new THREE.SphereGeometry(0.19, 20, 16);
    const cranium = this.addMesh(
      this.headGroup,
      craniumGeo,
      skinMat,
      'summonerCranium',
      0,
      0.16,
      0,
    );
    cranium.scale.set(0.96, 1.06, 0.98);

    // Ears framing the portrait sides naturally from 3/4 angles.
    const earGeo = new THREE.SphereGeometry(0.048, 10, 8);
    for (const side of [-1, 1] as const) {
      const ear = this.addMesh(
        this.headGroup,
        earGeo,
        skinMat,
        `summonerEar_${side}`,
        side * 0.18,
        0.155,
        -0.015,
      );
      ear.scale.set(0.42, 0.96, 0.72);
    }

    // Curved front face mask UV-mapped to feathered deskewed `npc_summoner_face.png`.
    // Wider full-bangs portrait mapped across natural human proportions (no stretched nose).
    const facePatchGeo = new THREE.SphereGeometry(
      0.194,
      24,
      18,
      Math.PI * 0.5 - 0.83,
      1.66,
      Math.PI * 0.5 - 0.75,
      1.5,
    );
    const faceMesh = this.addMesh(
      this.headGroup,
      facePatchGeo,
      this.faceMaterial,
      'summonerFacePatch',
      0,
      0.162,
      0.006,
    );
    faceMesh.scale.set(0.96, 1.06, 0.99);
    faceMesh.castShadow = false;
    faceMesh.renderOrder = 2;

    // Hair cap + dense back hair covering the entire helmet rear cleanly.
    const hairCapGeo = new THREE.SphereGeometry(
      0.207,
      20,
      14,
      0,
      Math.PI * 2,
      0,
      Math.PI * 0.58,
    );
    const hairCap = this.addMesh(
      this.headGroup,
      hairCapGeo,
      hairMat,
      'summonerHairCap',
      0,
      0.188,
      -0.02,
    );
    hairCap.scale.set(1.02, 1.03, 1.06);

    const hairBackGeo = new THREE.SphereGeometry(0.2, 16, 12);
    const hairBack = this.addMesh(
      this.headGroup,
      hairBackGeo,
      hairDarkMat,
      'summonerHairBack',
      0,
      0.14,
      -0.085,
    );
    hairBack.scale.set(0.99, 1.08, 0.88);

    // Layered curved 3D hair ribbons (replacing stiff cones!) for thick tousled bangs & sides.
    const ribbonGeo = new THREE.CylinderGeometry(0.068, 0.082, 0.14, 8, 1, true, -0.7, 1.4);
    const ribbonSpecs: readonly [number, number, number, number, number, number, number][] = [
      // Front thick tousled bangs.
      [-0.095, 0.305, 0.135, 0.35, -0.35, 0.15, 0.95],
      [-0.032, 0.318, 0.152, 0.38, -0.1, 0.04, 1.05],
      [0.034, 0.318, 0.152, 0.38, 0.1, -0.04, 1.02],
      [0.095, 0.305, 0.135, 0.35, 0.35, -0.15, 0.94],
      // Soft side sweeps past temples.
      [-0.165, 0.23, 0.055, 0.15, -1.15, 0.18, 1.15],
      [0.165, 0.23, 0.055, 0.15, 1.15, -0.18, 1.15],
      [-0.155, 0.13, -0.04, 0.08, -1.7, 0.1, 1.1],
      [0.155, 0.13, -0.04, 0.08, 1.7, -0.1, 1.1],
      // Tousled crown tufts.
      [-0.06, 0.375, 0.01, -0.85, -0.3, 0.3, 0.9],
      [0.065, 0.38, -0.02, -0.9, 0.35, -0.25, 0.95],
      [0.0, 0.37, -0.08, -1.15, 0.0, 0.05, 1.05],
    ];
    for (let i = 0; i < ribbonSpecs.length; i++) {
      const spec = ribbonSpecs[i];
      if (!spec) continue;
      const [rx, ry, rz, ax, ay, az, sc] = spec;
      const strand = this.addMesh(
        this.headGroup,
        ribbonGeo,
        i % 2 === 0 ? hairMat : hairDarkMat,
        `summonerHairRibbon_${i}`,
        rx,
        ry,
        rz,
      );
      strand.rotation.set(ax, ay, az);
      strand.scale.setScalar(sc);
    }
  }

  private buildProceduralBody(materials: MaterialLibrary, skinMat: THREE.Material): void {
    const lowerRobeGeo = new THREE.CylinderGeometry(0.28, 0.44, 0.5, 10);
    this.addMesh(
      this.proceduralRoot,
      lowerRobeGeo,
      materials.cloakCharcoal,
      'summonerLowerRobe',
      0,
      0.5,
      0.04,
    );

    this.torsoPivot.position.set(0, 0.66, -0.02);
    this.proceduralRoot.add(this.torsoPivot);
    const torsoGeo = new THREE.CylinderGeometry(0.24, 0.3, 0.56, 10);
    this.addMesh(this.torsoPivot, torsoGeo, materials.cloakCharcoal, 'summonerTorso', 0, 0.26, 0);

    const armGeo = new THREE.CapsuleGeometry(0.072, 0.38, 4, 8);
    const handGeo = new THREE.SphereGeometry(0.068, 8, 6);
    this.leftArmPivot.position.set(0.24, 0.44, 0.02);
    this.torsoPivot.add(this.leftArmPivot);
    this.addMesh(this.leftArmPivot, armGeo, materials.cloakCharcoal, 'summonerArmL', 0.04, -0.18, 0.16).rotation.x =
      0.72;
    this.addMesh(this.leftArmPivot, handGeo, skinMat, 'summonerHandL', 0.05, -0.26, 0.34);

    this.rightArmPivot.position.set(-0.24, 0.44, 0.02);
    this.torsoPivot.add(this.rightArmPivot);
    this.addMesh(this.rightArmPivot, armGeo, materials.cloakCharcoal, 'summonerArmR', -0.04, -0.18, 0.16).rotation.x =
      0.72;
    this.addMesh(this.rightArmPivot, handGeo, skinMat, 'summonerHandR', -0.05, -0.26, 0.34);

    this.headPivot.position.set(0, 0.6, 0.02);
    this.torsoPivot.add(this.headPivot);
  }

  /**
   * Upgrade the NPC body to a real cloned `paladin_knight.glb` seated on the
   * weathered stone block, carrying the sculpted portrait head on `mixamorig:Head`.
   */
  attachGltfModel(gltf: GLTF | null): void {
    this.disposeGltf();
    if (!gltf) return;

    const rig = cloneRiggedCharacter(gltf, GLTF_SEATED_HEIGHT, {
      colorTint: 0x5c5b61, // weathered dark traveler steel/cloth
      metalnessMax: 0.48,
      roughnessMin: 0.62,
      envMapIntensity: 0.4,
    });
    this.gltfRig = rig;
    this.proceduralRoot.visible = false;

    rig.root.position.set(0, GLTF_SEATED_DROP_Y, 0.08);
    rig.root.rotation.set(0, 0, 0);
    this.group.add(rig.root);

    this.gltfSpine2 = rig.findBone(['mixamorig:Spine2', 'mixamorigSpine2', 'Spine2']);
    this.gltfLeftUpLeg = rig.findBone(['mixamorig:LeftUpLeg', 'mixamorigLeftUpLeg', 'LeftUpLeg']);
    this.gltfRightUpLeg = rig.findBone(['mixamorig:RightUpLeg', 'mixamorigRightUpLeg', 'RightUpLeg']);
    this.gltfLeftLeg = rig.findBone(['mixamorig:LeftLeg', 'mixamorigLeftLeg', 'LeftLeg']);
    this.gltfRightLeg = rig.findBone(['mixamorig:RightLeg', 'mixamorigRightLeg', 'RightLeg']);
    this.gltfLeftArm = rig.findBone(['mixamorig:LeftArm', 'mixamorigLeftArm', 'LeftArm']);
    this.gltfRightArm = rig.findBone(['mixamorig:RightArm', 'mixamorigRightArm', 'RightArm']);
    this.gltfLeftForeArm = rig.findBone(['mixamorig:LeftForeArm', 'mixamorigLeftForeArm', 'LeftForeArm']);
    this.gltfRightForeArm = rig.findBone(['mixamorig:RightForeArm', 'mixamorigRightForeArm', 'RightForeArm']);

    // Mount sculpted meme portrait head onto a counter-scaled socket on mixamorig:Head.
    const headBone = rig.findBone(['mixamorig:Head', 'mixamorigHead', 'Head']);
    const headSocket = new THREE.Group();
    headSocket.name = 'SummonerGltfHeadSocket';
    if (headBone) {
      headBone.add(headSocket);
    } else {
      rig.root.add(headSocket);
      headSocket.position.set(0, 1.48, 0);
    }
    this.headGroup.removeFromParent();
    headSocket.add(this.headGroup);
    this.headGroup.position.set(0, -0.04, 0.01);
    this.headGroup.rotation.set(0, 0, 0);
    this.group.updateMatrixWorld(true);
    if (headSocket.parent) {
      this.scratchScale.setFromMatrixScale(headSocket.parent.matrixWorld);
      const sx = Math.abs(this.scratchScale.x) > 1e-5 ? 1 / this.scratchScale.x : 1;
      const sy = Math.abs(this.scratchScale.y) > 1e-5 ? 1 / this.scratchScale.y : 1;
      const sz = Math.abs(this.scratchScale.z) > 1e-5 ? 1 / this.scratchScale.z : 1;
      headSocket.scale.set(sx, sy, sz);
    }
    this.gltfHeadSocket = headSocket;

    const idleClip = rig.getClip(['Idle', 'Idle_Combat']);
    if (idleClip) {
      const action = rig.mixer.clipAction(idleClip);
      action.setLoop(THREE.LoopRepeat, Infinity);
      action.timeScale = 0.65;
      action.play();
    }
    this.applySeatedPose(0);
  }

  private addMesh(
    parent: THREE.Object3D,
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    name: string,
    x: number,
    y: number,
    z: number,
  ): THREE.Mesh {
    this.ownedGeometries.push(geo);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = name;
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  }

  setFaceTexture(texture: THREE.Texture | null): void {
    if (!texture) return;
    this.faceMaterial.color.setHex(0xffffff);
    this.faceMaterial.map = texture;
    this.faceMaterial.emissive.setHex(0xffffff);
    this.faceMaterial.emissiveMap = texture;
    this.faceMaterial.emissiveIntensity = 0.34;
    this.faceMaterial.transparent = true;
    this.faceMaterial.alphaTest = 0.01;
    this.faceMaterial.depthWrite = false;
    this.faceMaterial.needsUpdate = true;
  }

  triggerSummonRitual(): void {
    this.ritualRemaining = SUMMONER_RITUAL_SEC;
    this.hasSummoned = true;
  }

  reset(): void {
    this.ritualRemaining = 0;
    this.hasSummoned = false;
    this.headYaw = 0;
    this.rightArmPivot.rotation.set(0, 0, 0);
    this.leftArmPivot.rotation.set(0, 0, 0);
    this.headPivot.rotation.set(0, 0, 0);
  }

  private restoreSavedQuats(): void {
    if (!this.hasSavedPose) return;
    for (const [bone, quat] of this.savedQuats.entries()) {
      bone.quaternion.copy(quat);
    }
    this.hasSavedPose = false;
  }

  private saveBoneQuat(bone: THREE.Object3D | null): void {
    if (!bone) return;
    let saved = this.savedQuats.get(bone);
    if (!saved) {
      saved = new THREE.Quaternion();
      this.savedQuats.set(bone, saved);
    }
    saved.copy(bone.quaternion);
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

  private applySeatedPose(dt: number): void {
    const rig = this.gltfRig;
    if (!rig) return;

    this.restoreSavedQuats();
    rig.mixer.update(dt);

    // Save pristine post-mixer quaternions before applying seated override.
    this.saveBoneQuat(this.gltfSpine2);
    this.saveBoneQuat(this.gltfLeftUpLeg);
    this.saveBoneQuat(this.gltfRightUpLeg);
    this.saveBoneQuat(this.gltfLeftLeg);
    this.saveBoneQuat(this.gltfRightLeg);
    this.saveBoneQuat(this.gltfLeftArm);
    this.saveBoneQuat(this.gltfRightArm);
    this.saveBoneQuat(this.gltfLeftForeArm);
    this.saveBoneQuat(this.gltfRightForeArm);
    this.hasSavedPose = true;

    const root = rig.root;
    const breath = Math.sin(this.elapsedSec * 1.45) * 0.025;

    // Seated legs: thighs forward ~78°, knees bent ~78° straight down onto the cobbles.
    this.applyModelDeltaRotation(this.gltfLeftUpLeg, root, 1, 0, 0, -1.36);
    this.applyModelDeltaRotation(this.gltfLeftUpLeg, root, 0, 0, 1, 0.14);
    this.applyModelDeltaRotation(this.gltfRightUpLeg, root, 1, 0, 0, -1.36);
    this.applyModelDeltaRotation(this.gltfRightUpLeg, root, 0, 0, 1, -0.14);
    this.applyModelDeltaRotation(this.gltfLeftLeg, root, 1, 0, 0, 1.36);
    this.applyModelDeltaRotation(this.gltfRightLeg, root, 1, 0, 0, 1.36);

    // Weary seated torso lean.
    this.applyModelDeltaRotation(this.gltfSpine2, root, 1, 0, 0, 0.12 + breath);

    // Relaxed arms resting on knees; RightArm lifts smoothly during the summon ritual.
    let ritualRaise = 0;
    if (this.ritualRemaining > 0) {
      const p = 1 - this.ritualRemaining / Math.max(0.01, SUMMONER_RITUAL_SEC);
      ritualRaise = Math.sin(clamp(p, 0, 1) * Math.PI);
    }
    this.applyModelDeltaRotation(this.gltfLeftArm, root, 1, 0, 0, -0.58 - 0.25 * ritualRaise);
    this.applyModelDeltaRotation(this.gltfLeftForeArm, root, 1, 0, 0, -0.5);
    this.applyModelDeltaRotation(this.gltfRightArm, root, 1, 0, 0, -0.58 - 1.35 * ritualRaise);
    this.applyModelDeltaRotation(this.gltfRightForeArm, root, 1, 0, 0, -0.42 + 0.25 * ritualRaise);

    if (this.gltfHeadSocket) {
      this.headGroup.rotation.y = this.headYaw;
      this.headGroup.rotation.x = -0.05 + breath * 0.6;
    }
  }

  update(rawDt: number, playerPos: Vec3): void {
    const dt = clampDelta(rawDt);
    this.elapsedSec += dt;

    if (this.ritualRemaining > 0) {
      this.ritualRemaining = Math.max(0, this.ritualRemaining - dt);
    }

    // Track the approaching player's head yaw subtly.
    const dx = playerPos.x - this.position.x;
    const dz = playerPos.z - this.position.z;
    const dist = Math.hypot(dx, dz);
    let targetYaw = 0;
    if (dist > 0.1 && dist < 10.0) {
      const worldYaw = Math.atan2(dx, dz);
      targetYaw = clamp(angleDiff(BASE_FACING_YAW, worldYaw), -0.85, 0.85);
    }
    const headFactor = dt > 0 ? 1 - Math.exp(-5.0 * dt) : 0;
    this.headYaw = normalizeAngle(this.headYaw + (targetYaw - this.headYaw) * headFactor);

    if (this.gltfRig) {
      this.applySeatedPose(dt);
      return;
    }

    // Procedural fallback animation.
    this.torsoPivot.rotation.x = 0.08 + Math.sin(this.elapsedSec * 1.45) * 0.025;
    this.headPivot.rotation.y = this.headYaw;
    if (this.ritualRemaining > 0) {
      const p = 1 - this.ritualRemaining / Math.max(0.01, SUMMONER_RITUAL_SEC);
      const raise = Math.sin(clamp(p, 0, 1) * Math.PI);
      this.rightArmPivot.rotation.x = -1.65 * raise;
      this.leftArmPivot.rotation.x = -0.35 * raise;
    } else if (this.hasSummoned) {
      this.rightArmPivot.rotation.x *= Math.exp(-6 * dt);
      this.leftArmPivot.rotation.x *= Math.exp(-6 * dt);
    }
  }

  private disposeGltf(): void {
    this.restoreSavedQuats();
    this.savedQuats.clear();
    this.headGroup.removeFromParent();
    this.headPivot.add(this.headGroup);
    this.headGroup.position.set(0, 0, 0);
    this.headGroup.rotation.set(0, 0, 0);
    this.gltfHeadSocket = null;
    this.gltfSpine2 = null;
    this.gltfLeftUpLeg = null;
    this.gltfRightUpLeg = null;
    this.gltfLeftLeg = null;
    this.gltfRightLeg = null;
    this.gltfLeftArm = null;
    this.gltfRightArm = null;
    this.gltfLeftForeArm = null;
    this.gltfRightForeArm = null;
    if (this.gltfRig) {
      this.gltfRig.dispose();
      this.gltfRig = null;
    }
    this.proceduralRoot.visible = true;
  }

  dispose(): void {
    this.disposeGltf();
    this.group.removeFromParent();
    for (const g of this.ownedGeometries) g.dispose();
    for (const m of this.ownedMaterials) m.dispose();
    this.ownedGeometries.length = 0;
    this.ownedMaterials.length = 0;
  }
}
