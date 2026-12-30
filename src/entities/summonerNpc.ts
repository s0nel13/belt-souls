import * as THREE from 'three';
import { angleDiff, clamp, clampDelta, normalizeAngle } from '../core/constants';
import type { Vec3 } from '../core/types';
import type { MaterialLibrary } from '../graphics/materials';
import { SUMMONER_POS, SUMMONER_RITUAL_SEC } from '../combat/summoner';

/**
 * Seated Summoner NPC positioned before the boss fog gate.
 *
 * Wears a tattered dark traveler cloak on a weathered stone slab. His 3D head
 * uses a curved front face patch UV-mapped to `public/assets/textures/npc_summoner_face.png`
 * framed by layered 3D tousled light-brown hair, bangs, ears, neck and hood back
 * so the meme portrait reads clearly without floating or using a flat billboard.
 * ZERO dynamic THREE.Light instances are created.
 */

const HAIR_BASE_HEX = 0x7b5e42;
const HAIR_DARK_HEX = 0x5c442f;
const SKIN_SIDE_HEX = 0xd9b39d;
const BASE_FACING_YAW = 1.05; // seated on left side, angled toward the approaching player

export class SummonerNpc {
  readonly group = new THREE.Group();
  readonly position: Vec3 = { x: SUMMONER_POS.x, y: SUMMONER_POS.y, z: SUMMONER_POS.z };

  private readonly torsoPivot = new THREE.Group();
  private readonly headPivot = new THREE.Group();
  private readonly rightArmPivot = new THREE.Group();
  private readonly leftArmPivot = new THREE.Group();
  private readonly faceMaterial: THREE.MeshStandardMaterial;
  private readonly ownedGeometries: THREE.BufferGeometry[] = [];
  private readonly ownedMaterials: THREE.Material[] = [];

  private elapsedSec = 0;
  private headYaw = 0;
  private ritualRemaining = 0;
  private hasSummoned = false;

  constructor(materials: MaterialLibrary, faceTexture: THREE.Texture | null = null) {
    this.group.name = 'SummonerNPC';
    this.group.position.set(this.position.x, this.position.y, this.position.z);
    this.group.rotation.y = BASE_FACING_YAW;

    // Stone slab / rubble seat grounded strictly at y = 0.
    const seatGeo = new THREE.CylinderGeometry(0.46, 0.56, 0.44, 7);
    this.addMesh(this.group, seatGeo, materials.ancientStone, 'summonerSeat', 0, 0.22, -0.05);
    const chipGeo = new THREE.DodecahedronGeometry(0.24, 0);
    const chip = this.addMesh(
      this.group,
      chipGeo,
      materials.stoneTrim,
      'summonerSeatChip',
      -0.36,
      0.16,
      -0.22,
    );
    chip.scale.set(1.2, 0.72, 1.0);

    // Seated lower robes & tucked knees resting naturally on the stone.
    const lowerRobeGeo = new THREE.CylinderGeometry(0.28, 0.44, 0.5, 10);
    this.addMesh(
      this.group,
      lowerRobeGeo,
      materials.cloakCharcoal,
      'summonerLowerRobe',
      0,
      0.46,
      0.04,
    );

    const thighGeo = new THREE.CapsuleGeometry(0.105, 0.34, 5, 8);
    const leftThigh = this.addMesh(
      this.group,
      thighGeo,
      materials.cloakCharcoal,
      'summonerThighL',
      -0.14,
      0.5,
      0.26,
    );
    leftThigh.rotation.x = Math.PI * 0.46;
    leftThigh.rotation.z = 0.14;
    const rightThigh = this.addMesh(
      this.group,
      thighGeo,
      materials.cloakCharcoal,
      'summonerThighR',
      0.14,
      0.5,
      0.26,
    );
    rightThigh.rotation.x = Math.PI * 0.46;
    rightThigh.rotation.z = -0.14;

    const bootGeo = new THREE.CapsuleGeometry(0.075, 0.18, 4, 8);
    for (const side of [-1, 1] as const) {
      const shin = this.addMesh(
        this.group,
        bootGeo,
        materials.agedLeather,
        `summonerShin_${side}`,
        side * 0.19,
        0.24,
        0.44,
      );
      shin.rotation.x = 0.14;
    }

    // Upper body pivot (breathing sway).
    this.torsoPivot.position.set(0, 0.62, -0.02);
    this.group.add(this.torsoPivot);

    const torsoGeo = new THREE.CylinderGeometry(0.24, 0.3, 0.56, 10);
    this.addMesh(
      this.torsoPivot,
      torsoGeo,
      materials.cloakCharcoal,
      'summonerTorso',
      0,
      0.26,
      0,
    );
    const mantleGeo = new THREE.CylinderGeometry(0.2, 0.34, 0.28, 10, 1, true);
    this.addMesh(
      this.torsoPivot,
      mantleGeo,
      materials.agedLeather,
      'summonerMantle',
      0,
      0.46,
      0,
    );
    const hoodBackGeo = new THREE.SphereGeometry(
      0.24,
      10,
      8,
      Math.PI * 0.18,
      Math.PI * 0.64,
      0,
      Math.PI * 0.72,
    );
    const hoodBack = this.addMesh(
      this.torsoPivot,
      hoodBackGeo,
      materials.cloakCharcoal,
      'summonerDroppedHood',
      0,
      0.48,
      -0.14,
    );
    hoodBack.rotation.x = 0.55;

    // Arms.
    const armGeo = new THREE.CapsuleGeometry(0.072, 0.38, 4, 8);
    const skinMat = new THREE.MeshStandardMaterial({
      name: 'SummonerSkin',
      color: SKIN_SIDE_HEX,
      roughness: 0.78,
      metalness: 0.02,
      envMapIntensity: 0.35,
    });
    const hairMat = new THREE.MeshStandardMaterial({
      name: 'SummonerHair',
      color: HAIR_BASE_HEX,
      roughness: 0.86,
      metalness: 0.02,
      envMapIntensity: 0.3,
    });
    const hairDarkMat = new THREE.MeshStandardMaterial({
      name: 'SummonerHairDark',
      color: HAIR_DARK_HEX,
      roughness: 0.9,
      metalness: 0.02,
      envMapIntensity: 0.25,
    });
    this.ownedMaterials.push(skinMat, hairMat, hairDarkMat);

    // Subtle self-lit face material so the meme photo stays unmistakable in the dark courtyard.
    this.faceMaterial = new THREE.MeshStandardMaterial({
      name: 'SummonerPhotoFace',
      color: faceTexture ? 0xffffff : SKIN_SIDE_HEX,
      map: faceTexture ?? undefined,
      emissive: faceTexture ? 0xffffff : 0x000000,
      emissiveMap: faceTexture ?? undefined,
      emissiveIntensity: faceTexture ? 0.36 : 0,
      roughness: 0.72,
      metalness: 0.02,
      envMapIntensity: 0.25,
    });
    this.ownedMaterials.push(this.faceMaterial);

    const handGeo = new THREE.SphereGeometry(0.068, 8, 6);

    this.leftArmPivot.position.set(0.24, 0.44, 0.02);
    this.torsoPivot.add(this.leftArmPivot);
    const leftArm = this.addMesh(
      this.leftArmPivot,
      armGeo,
      materials.cloakCharcoal,
      'summonerArmL',
      0.04,
      -0.18,
      0.16,
    );
    leftArm.rotation.x = 0.72;
    this.addMesh(this.leftArmPivot, handGeo, skinMat, 'summonerHandL', 0.05, -0.26, 0.34);

    this.rightArmPivot.position.set(-0.24, 0.44, 0.02);
    this.torsoPivot.add(this.rightArmPivot);
    const rightArm = this.addMesh(
      this.rightArmPivot,
      armGeo,
      materials.cloakCharcoal,
      'summonerArmR',
      -0.04,
      -0.18,
      0.16,
    );
    rightArm.rotation.x = 0.72;
    this.addMesh(this.rightArmPivot, handGeo, skinMat, 'summonerHandR', -0.05, -0.26, 0.34);

    // Real 3D head (neck + cranium + ears + curved UV-mapped photo face + tousled 3D hair & bangs).
    this.headPivot.position.set(0, 0.58, 0.02);
    this.torsoPivot.add(this.headPivot);

    const neckGeo = new THREE.CylinderGeometry(0.072, 0.088, 0.14, 10);
    this.addMesh(this.headPivot, neckGeo, skinMat, 'summonerNeck', 0, 0.05, 0);

    const craniumGeo = new THREE.SphereGeometry(0.175, 16, 14);
    const cranium = this.addMesh(this.headPivot, craniumGeo, skinMat, 'summonerCranium', 0, 0.21, 0);
    cranium.scale.set(0.95, 1.06, 0.96);

    // Ears framing the head sides so the photo blends naturally from 3/4 angles.
    const earGeo = new THREE.SphereGeometry(0.042, 8, 6);
    for (const side of [-1, 1] as const) {
      const ear = this.addMesh(
        this.headPivot,
        earGeo,
        skinMat,
        `summonerEar_${side}`,
        side * 0.165,
        0.2,
        -0.01,
      );
      ear.scale.set(0.45, 0.95, 0.7);
    }

    // Curved front face mask UV-mapped to `npc_summoner_face.png`.
    const facePatchGeo = new THREE.SphereGeometry(
      0.179,
      18,
      14,
      Math.PI * 0.5 - 0.88,
      1.76,
      Math.PI * 0.5 - 0.72,
      1.42,
    );
    const faceMesh = this.addMesh(
      this.headPivot,
      facePatchGeo,
      this.faceMaterial,
      'summonerFacePatch',
      0,
      0.21,
      0.008,
    );
    faceMesh.scale.set(0.95, 1.06, 0.97);
    faceMesh.castShadow = false;

    // Layered 3D disheveled light-brown hair & thick bangs matching the reference photo.
    const hairCapGeo = new THREE.SphereGeometry(
      0.192,
      16,
      12,
      0,
      Math.PI * 2,
      0,
      Math.PI * 0.58,
    );
    const hairCap = this.addMesh(
      this.headPivot,
      hairCapGeo,
      hairMat,
      'summonerHairCap',
      0,
      0.235,
      -0.025,
    );
    hairCap.scale.set(1.02, 1.02, 1.06);

    const hairBackGeo = new THREE.SphereGeometry(0.185, 12, 10);
    const hairBack = this.addMesh(
      this.headPivot,
      hairBackGeo,
      hairDarkMat,
      'summonerHairBack',
      0,
      0.21,
      -0.085,
    );
    hairBack.scale.set(0.98, 1.02, 0.86);

    const lockGeo = new THREE.ConeGeometry(0.052, 0.14, 6);
    const bangSpecs: readonly [number, number, number, number, number, number][] = [
      [-0.11, 0.34, 0.14, 0.55, 0.1, 0.3],
      [-0.05, 0.355, 0.165, 0.72, 0.04, 0.12],
      [0.02, 0.355, 0.17, 0.75, -0.04, -0.05],
      [0.085, 0.345, 0.155, 0.65, -0.08, -0.22],
      [-0.155, 0.285, 0.08, 0.3, 0.4, 0.7],
      [0.155, 0.285, 0.08, 0.3, -0.4, -0.7],
      [-0.08, 0.4, 0.0, -0.35, 0.2, 0.4],
      [0.06, 0.41, -0.02, -0.4, -0.2, -0.35],
      [0.0, 0.415, -0.06, -0.55, 0.0, 0.08],
    ];
    for (let i = 0; i < bangSpecs.length; i++) {
      const spec = bangSpecs[i];
      if (!spec) continue;
      const [lx, ly, lz, rx, ry, rz] = spec;
      const lock = this.addMesh(
        this.headPivot,
        lockGeo,
        i % 2 === 0 ? hairMat : hairDarkMat,
        `summonerHairLock_${i}`,
        lx,
        ly,
        lz,
      );
      lock.rotation.set(rx + Math.PI, ry, rz);
    }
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
    this.faceMaterial.emissiveIntensity = 0.36;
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

  update(rawDt: number, playerPos: Vec3): void {
    const dt = clampDelta(rawDt);
    this.elapsedSec += dt;

    // Gentle seated breathing sway.
    this.torsoPivot.rotation.x = 0.08 + Math.sin(this.elapsedSec * 1.45) * 0.025;
    this.torsoPivot.rotation.z = Math.sin(this.elapsedSec * 0.7) * 0.015;

    // Track the approaching player's head yaw subtly.
    const dx = playerPos.x - this.position.x;
    const dz = playerPos.z - this.position.z;
    const dist = Math.hypot(dx, dz);
    let targetYaw = 0;
    if (dist > 0.1 && dist < 10.0) {
      const worldYaw = Math.atan2(dx, dz);
      targetYaw = clamp(angleDiff(BASE_FACING_YAW, worldYaw), -0.9, 0.9);
    }
    const headFactor = dt > 0 ? 1 - Math.exp(-5.0 * dt) : 0;
    this.headYaw = normalizeAngle(this.headYaw + (targetYaw - this.headYaw) * headFactor);
    this.headPivot.rotation.y = this.headYaw;
    this.headPivot.rotation.x =
      dist < 6.0 ? -0.08 : 0.06 + Math.sin(this.elapsedSec * 1.45) * 0.02;

    // Summoning gesture on [E]: raises right arm upward in a calm beckoning call.
    if (this.ritualRemaining > 0) {
      this.ritualRemaining = Math.max(0, this.ritualRemaining - dt);
      const p = 1 - this.ritualRemaining / Math.max(0.01, SUMMONER_RITUAL_SEC);
      const raise = Math.sin(clamp(p, 0, 1) * Math.PI);
      this.rightArmPivot.rotation.x = -1.65 * raise;
      this.rightArmPivot.rotation.z = -0.25 * raise;
      this.leftArmPivot.rotation.x = -0.35 * raise;
    } else if (this.hasSummoned) {
      this.rightArmPivot.rotation.x *= Math.exp(-6 * dt);
      this.rightArmPivot.rotation.z *= Math.exp(-6 * dt);
      this.leftArmPivot.rotation.x *= Math.exp(-6 * dt);
    } else {
      this.rightArmPivot.rotation.set(0, 0, 0);
      this.leftArmPivot.rotation.set(0, 0, 0);
    }
  }

  dispose(): void {
    this.group.removeFromParent();
    for (const g of this.ownedGeometries) g.dispose();
    for (const m of this.ownedMaterials) m.dispose();
    this.ownedGeometries.length = 0;
    this.ownedMaterials.length = 0;
  }
}
