import * as THREE from 'three';
import type { ProceduralTextures } from './textures';

/**
 * Shared dark-fantasy PBR material library. Materials are created once and
 * reused across meshes; procedural maps are owned by ProceduralTextures.
 */
export class MaterialLibrary {
  readonly wornSteel: THREE.MeshStandardMaterial;
  readonly darkSteel: THREE.MeshStandardMaterial;
  readonly ancientStone: THREE.MeshStandardMaterial;
  readonly stoneTrim: THREE.MeshStandardMaterial;
  readonly cloakBurgundy: THREE.MeshStandardMaterial;
  readonly cloakCharcoal: THREE.MeshStandardMaterial;
  readonly agedLeather: THREE.MeshStandardMaterial;
  readonly woodProp: THREE.MeshStandardMaterial;
  readonly emberGlow: THREE.MeshStandardMaterial;
  readonly eyeGlow: THREE.MeshStandardMaterial;
  readonly buckleGlow: THREE.MeshStandardMaterial;

  private readonly materials: THREE.MeshStandardMaterial[] = [];

  constructor(textures: ProceduralTextures) {
    this.wornSteel = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x9aa4b2,
        metalness: 0.85,
        roughness: 0.36,
        roughnessMap: textures.steelRoughness,
        normalMap: textures.steelNormal,
        normalScale: new THREE.Vector2(0.85, 0.85),
        envMapIntensity: 1.2,
      }),
    );

    this.darkSteel = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x5c6472,
        metalness: 0.88,
        roughness: 0.34,
        roughnessMap: textures.steelRoughness,
        normalMap: textures.steelNormal,
        normalScale: new THREE.Vector2(0.9, 0.9),
        envMapIntensity: 1.1,
      }),
    );

    this.ancientStone = this.track(
      new THREE.MeshStandardMaterial({
        color: 0xbac0c8,
        metalness: 0.0,
        roughness: 0.85,
        map: textures.stoneAlbedo,
        roughnessMap: textures.stoneRoughness,
        normalMap: textures.stoneNormal,
        normalScale: new THREE.Vector2(1.25, 1.25),
        envMapIntensity: 0.45,
      }),
    );

    this.stoneTrim = this.track(
      new THREE.MeshStandardMaterial({
        color: 0xcbd0d8,
        metalness: 0.04,
        roughness: 0.78,
        map: textures.stoneAlbedo,
        roughnessMap: textures.stoneRoughness,
        normalMap: textures.stoneNormal,
        normalScale: new THREE.Vector2(1.0, 1.0),
        envMapIntensity: 0.55,
      }),
    );

    this.cloakBurgundy = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x7a2b30,
        metalness: 0.02,
        roughness: 0.86,
        side: THREE.DoubleSide,
        roughnessMap: textures.clothRoughness,
        bumpMap: textures.clothBump,
        bumpScale: 0.03,
        envMapIntensity: 0.5,
      }),
    );

    this.cloakCharcoal = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x383d48,
        metalness: 0.04,
        roughness: 0.86,
        side: THREE.DoubleSide,
        roughnessMap: textures.clothRoughness,
        bumpMap: textures.clothBump,
        bumpScale: 0.03,
        envMapIntensity: 0.5,
      }),
    );

    this.agedLeather = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x5a3b2a,
        metalness: 0.06,
        roughness: 0.8,
        normalMap: textures.leatherNormal,
        normalScale: new THREE.Vector2(0.9, 0.9),
        envMapIntensity: 0.55,
      }),
    );

    this.woodProp = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x6b4b34,
        metalness: 0.0,
        roughness: 0.88,
        envMapIntensity: 0.4,
      }),
    );

    this.emberGlow = this.track(
      new THREE.MeshStandardMaterial({
        color: 0xff6a24,
        emissive: 0xff6a24,
        emissiveIntensity: 2.4,
        metalness: 0.0,
        roughness: 0.4,
      }),
    );

    this.eyeGlow = this.track(
      new THREE.MeshStandardMaterial({
        color: 0xff3b22,
        emissive: 0xff3b22,
        emissiveIntensity: 2.5,
        metalness: 0.0,
        roughness: 0.35,
      }),
    );

    // Emissive buckle material is mutated dynamically during the boss belt slam.
    this.buckleGlow = this.track(
      new THREE.MeshStandardMaterial({
        color: 0xd49b4b,
        emissive: 0xffae42,
        emissiveIntensity: 0.6,
        metalness: 0.75,
        roughness: 0.38,
      }),
    );
  }

  private track(material: THREE.MeshStandardMaterial): THREE.MeshStandardMaterial {
    this.materials.push(material);
    return material;
  }

  dispose(): void {
    for (const material of this.materials) {
      material.dispose();
    }
    this.materials.length = 0;
  }
}
