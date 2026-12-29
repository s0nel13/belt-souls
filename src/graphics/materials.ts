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
        color: 0x3b414a,
        metalness: 0.78,
        roughness: 0.52,
        roughnessMap: textures.steelRoughness,
        bumpMap: textures.steelBump,
        bumpScale: 0.03,
      }),
    );

    this.darkSteel = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x252a33,
        metalness: 0.82,
        roughness: 0.44,
        roughnessMap: textures.steelRoughness,
        bumpMap: textures.steelBump,
        bumpScale: 0.03,
      }),
    );

    this.ancientStone = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x272b33,
        metalness: 0.0,
        roughness: 0.92,
        map: textures.stoneAlbedo,
        roughnessMap: textures.stoneRoughness,
        bumpMap: textures.stoneBump,
        bumpScale: 0.04,
      }),
    );

    this.stoneTrim = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x363c48,
        metalness: 0.05,
        roughness: 0.86,
        roughnessMap: textures.stoneRoughness,
        bumpMap: textures.stoneBump,
        bumpScale: 0.03,
      }),
    );

    this.cloakBurgundy = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x3f181a,
        metalness: 0.05,
        roughness: 0.88,
        side: THREE.DoubleSide,
        roughnessMap: textures.clothRoughness,
        bumpMap: textures.clothBump,
        bumpScale: 0.025,
      }),
    );

    this.cloakCharcoal = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x1a1c20,
        metalness: 0.05,
        roughness: 0.88,
        side: THREE.DoubleSide,
        roughnessMap: textures.clothRoughness,
        bumpMap: textures.clothBump,
        bumpScale: 0.025,
      }),
    );

    this.agedLeather = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x2e1e16,
        metalness: 0.08,
        roughness: 0.85,
        bumpMap: textures.leatherBump,
        bumpScale: 0.03,
      }),
    );

    this.woodProp = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x3a291e,
        metalness: 0.0,
        roughness: 0.92,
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
        emissiveIntensity: 0.5,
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
