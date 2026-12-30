import * as THREE from 'three';
import type { LoadedAssets } from './assets';
import type { ProceduralTextures } from './textures';

/**
 * Shared dark-fantasy PBR material library. Materials are created once and
 * reused across meshes; procedural maps are owned by ProceduralTextures.
 * When external Poly Haven textures are loaded, applyLoadedAssets upgrades
 * the shared library in place while keeping procedural fallbacks intact.
 */
export class MaterialLibrary {
  readonly wornSteel: THREE.MeshStandardMaterial;
  readonly darkSteel: THREE.MeshStandardMaterial;
  readonly ancientStone: THREE.MeshStandardMaterial;
  readonly stoneTrim: THREE.MeshStandardMaterial;
  readonly cobblestoneFloor: THREE.MeshStandardMaterial;
  readonly cloakBurgundy: THREE.MeshStandardMaterial;
  readonly cloakCharcoal: THREE.MeshStandardMaterial;
  readonly agedLeather: THREE.MeshStandardMaterial;
  readonly woodProp: THREE.MeshStandardMaterial;
  readonly bannerCloth: THREE.MeshStandardMaterial;
  readonly coalBed: THREE.MeshStandardMaterial;
  readonly emberGlow: THREE.MeshStandardMaterial;
  readonly eyeGlow: THREE.MeshStandardMaterial;
  readonly buckleGlow: THREE.MeshStandardMaterial;

  private readonly materials: THREE.MeshStandardMaterial[] = [];

  constructor(textures: ProceduralTextures) {
    this.wornSteel = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x7c828c,
        metalness: 0.72,
        roughness: 0.48,
        roughnessMap: textures.steelRoughness,
        normalMap: textures.steelNormal,
        normalScale: new THREE.Vector2(0.85, 0.85),
        envMapIntensity: 0.65,
      }),
    );

    this.darkSteel = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x464b54,
        metalness: 0.78,
        roughness: 0.44,
        roughnessMap: textures.steelRoughness,
        normalMap: textures.steelNormal,
        normalScale: new THREE.Vector2(0.9, 0.9),
        envMapIntensity: 0.65,
      }),
    );

    this.ancientStone = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x8c8780,
        metalness: 0.0,
        roughness: 0.88,
        map: textures.stoneAlbedo,
        roughnessMap: textures.stoneRoughness,
        normalMap: textures.stoneNormal,
        normalScale: new THREE.Vector2(1.35, 1.35),
        envMapIntensity: 0.32,
      }),
    );

    this.stoneTrim = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x9b968e,
        metalness: 0.04,
        roughness: 0.82,
        map: textures.stoneAlbedo,
        roughnessMap: textures.stoneRoughness,
        normalMap: textures.stoneNormal,
        normalScale: new THREE.Vector2(1.1, 1.1),
        envMapIntensity: 0.36,
      }),
    );

    this.cobblestoneFloor = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x8e9299,
        metalness: 0.08,
        roughness: 0.58,
        map: textures.stoneAlbedo,
        roughnessMap: textures.stoneRoughness,
        normalMap: textures.stoneNormal,
        normalScale: new THREE.Vector2(1.4, 1.4),
        envMapIntensity: 0.55,
      }),
    );

    this.cloakBurgundy = this.track(
      new THREE.MeshStandardMaterial({
        color: 0x5a1c20,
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
        color: 0x242830,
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
        color: 0x5c4636,
        metalness: 0.0,
        roughness: 0.88,
        bumpMap: textures.leatherBump,
        bumpScale: 0.04,
        envMapIntensity: 0.3,
      }),
    );

    this.bannerCloth = this.track(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        metalness: 0.04,
        roughness: 0.88,
        side: THREE.DoubleSide,
        map: textures.bannerAlbedo,
        roughnessMap: textures.clothRoughness,
        bumpMap: textures.clothBump,
        bumpScale: 0.035,
        envMapIntensity: 0.42,
      }),
    );

    this.coalBed = this.track(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        map: textures.coalAlbedo,
        emissive: 0xff7020,
        emissiveMap: textures.coalEmissive,
        emissiveIntensity: 1.55,
        roughness: 0.94,
        metalness: 0.05,
        envMapIntensity: 0.15,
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

  applyLoadedAssets(assets: LoadedAssets): void {
    const cobblestone = assets.textures.cobblestone;
    const castleBrick = assets.textures.castleBrick;
    const rustyMetal = assets.textures.rustyMetal;

    // Wet cobblestone floor catches warm firelight sheen.
    this.cobblestoneFloor.map = cobblestone.diffuse ?? this.cobblestoneFloor.map;
    this.cobblestoneFloor.normalMap = cobblestone.normal ?? this.cobblestoneFloor.normalMap;
    this.cobblestoneFloor.roughnessMap =
      cobblestone.roughness ?? this.cobblestoneFloor.roughnessMap;
    this.cobblestoneFloor.aoMap = cobblestone.ao ?? this.cobblestoneFloor.aoMap;
    this.cobblestoneFloor.color.setHex(0x8e9299);
    this.cobblestoneFloor.roughness = 0.58;
    this.cobblestoneFloor.metalness = 0.08;
    this.cobblestoneFloor.normalScale.set(1.4, 1.4);
    this.cobblestoneFloor.aoMapIntensity = 0.85;
    this.cobblestoneFloor.envMapIntensity = 0.55;
    this.cobblestoneFloor.needsUpdate = true;

    // Medieval castle stone blocks.
    this.ancientStone.map = castleBrick.diffuse ?? this.ancientStone.map;
    this.ancientStone.normalMap = castleBrick.normal ?? this.ancientStone.normalMap;
    this.ancientStone.roughnessMap = castleBrick.roughness ?? this.ancientStone.roughnessMap;
    this.ancientStone.aoMap = castleBrick.ao ?? this.ancientStone.aoMap;
    this.ancientStone.color.setHex(0x8c8780);
    this.ancientStone.roughness = 0.88;
    this.ancientStone.metalness = 0.0;
    this.ancientStone.normalScale.set(1.35, 1.35);
    this.ancientStone.aoMapIntensity = 0.8;
    this.ancientStone.envMapIntensity = 0.32;
    this.ancientStone.needsUpdate = true;

    // Trim uses the same castle stone with a slightly lighter cut.
    this.stoneTrim.map = castleBrick.diffuse ?? this.stoneTrim.map;
    this.stoneTrim.normalMap = castleBrick.normal ?? this.stoneTrim.normalMap;
    this.stoneTrim.roughnessMap = castleBrick.roughness ?? this.stoneTrim.roughnessMap;
    this.stoneTrim.aoMap = castleBrick.ao ?? this.stoneTrim.aoMap;
    this.stoneTrim.color.setHex(0x9b968e);
    this.stoneTrim.roughness = 0.82;
    this.stoneTrim.normalScale.set(1.1, 1.1);
    this.stoneTrim.envMapIntensity = 0.36;
    this.stoneTrim.needsUpdate = true;

    // Dark weathered iron — never chrome.
    const applyRustyMetal = (
      material: THREE.MeshStandardMaterial,
      colorHex: number,
      metalness: number,
      roughness: number,
    ): void => {
      material.map = rustyMetal.diffuse ?? material.map;
      material.normalMap = rustyMetal.normal ?? material.normalMap;
      material.roughnessMap = rustyMetal.roughness ?? material.roughnessMap;
      material.color.setHex(colorHex);
      material.metalness = metalness;
      material.roughness = roughness;
      material.envMapIntensity = 0.65;
      material.needsUpdate = true;
    };

    applyRustyMetal(this.wornSteel, 0x7c828c, 0.72, 0.48);
    applyRustyMetal(this.darkSteel, 0x464b54, 0.78, 0.44);

    // Distressed brown leather belt with real grain, creases and AO.
    const leather = assets.textures.leather;
    this.agedLeather.map = leather.diffuse ?? this.agedLeather.map;
    this.agedLeather.normalMap = leather.normal ?? this.agedLeather.normalMap;
    this.agedLeather.roughnessMap = leather.roughness ?? this.agedLeather.roughnessMap;
    this.agedLeather.aoMap = leather.ao ?? this.agedLeather.aoMap;
    this.agedLeather.color.setHex(0x6b4732);
    this.agedLeather.roughness = 0.78;
    this.agedLeather.metalness = 0.05;
    this.agedLeather.normalScale.set(1.4, 1.4);
    this.agedLeather.aoMapIntensity = 0.85;
    this.agedLeather.envMapIntensity = 0.45;
    this.agedLeather.needsUpdate = true;

    // Aged weathered oak planks PBR for crates and weapon rack.
    const wood = assets.textures.wood;
    this.woodProp.map = wood.diffuse ?? this.woodProp.map;
    this.woodProp.normalMap = wood.normal ?? this.woodProp.normalMap;
    this.woodProp.roughnessMap = wood.roughness ?? this.woodProp.roughnessMap;
    this.woodProp.aoMap = wood.ao ?? this.woodProp.aoMap;
    this.woodProp.color.setHex(0x8c735a);
    this.woodProp.roughness = 0.86;
    this.woodProp.metalness = 0.0;
    this.woodProp.normalScale.set(1.25, 1.25);
    this.woodProp.aoMapIntensity = 0.85;
    this.woodProp.envMapIntensity = 0.36;
    this.woodProp.needsUpdate = true;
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
