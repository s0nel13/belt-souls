import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';

/**
 * External CC0/MIT asset pipeline: Poly Haven 1K PBR texture sets and bundled
 * rigged/static glTF models. Every load is fail-safe (returns null on error) so
 * the procedural fallback path always remains available for headless tests.
 */

export interface PbrTextureSet {
  readonly diffuse: THREE.Texture | null;
  readonly normal: THREE.Texture | null;
  readonly roughness: THREE.Texture | null;
  readonly ao: THREE.Texture | null;
}

export interface LoadedAssets {
  readonly textures: {
    readonly cobblestone: PbrTextureSet;
    readonly castleBrick: PbrTextureSet;
    readonly rustyMetal: PbrTextureSet;
    readonly leather: PbrTextureSet;
    readonly wood: PbrTextureSet;
    readonly summonerFace: THREE.Texture | null;
    readonly summonerHair: THREE.Texture | null;
    readonly summonerHairNormal: THREE.Texture | null;
  };
  readonly models: {
    readonly paladinKnight: GLTF | null;
    readonly bossOverseer: GLTF | null;
  };
  readonly props: {
    readonly gothicStatue: GLTF | null;
    readonly brassCandleholders: GLTF | null;
    readonly kiteShield: GLTF | null;
  };
  dispose(): void;
}

export interface RiggedCharacterInstance {
  readonly root: THREE.Group;
  readonly model: THREE.Object3D;
  readonly mixer: THREE.AnimationMixer;
  readonly clips: Map<string, THREE.AnimationClip>;
  findBone(candidates: readonly string[]): THREE.Object3D | null;
  getClip(candidates: readonly string[]): THREE.AnimationClip | null;
  dispose(): void;
}

export interface CharacterMaterialTweaks {
  readonly colorTint?: number;
  readonly metalnessMax?: number;
  readonly roughnessMin?: number;
  readonly envMapIntensity?: number;
}

type TextureKey = 'cobblestone' | 'castleBrick' | 'rustyMetal' | 'leather' | 'wood';
type TextureSlot = keyof PbrTextureSet;
type ModelKey = 'paladinKnight' | 'bossOverseer';
type PropKey = 'gothicStatue' | 'brassCandleholders' | 'kiteShield';

const TEXTURE_KEYS: readonly TextureKey[] = [
  'cobblestone',
  'castleBrick',
  'rustyMetal',
  'leather',
  'wood',
];
const TEXTURE_SLOTS: readonly TextureSlot[] = ['diffuse', 'normal', 'roughness', 'ao'];
const TEXTURE_DIRS: Readonly<Record<TextureKey, string>> = {
  cobblestone: 'cobblestone',
  castleBrick: 'castle_brick',
  rustyMetal: 'rusty_metal',
  leather: 'leather',
  wood: 'wood',
};
const MODEL_SPECS: ReadonlyArray<{ readonly key: ModelKey; readonly url: string }> = [
  { key: 'paladinKnight', url: './assets/models/paladin_knight.glb' },
  { key: 'bossOverseer', url: './assets/models/boss_overseer.glb' },
];
const PROP_SPECS: ReadonlyArray<{ readonly key: PropKey; readonly url: string }> = [
  { key: 'gothicStatue', url: './assets/props/gothic_statue/gothic_statue_1k.gltf' },
  {
    key: 'brassCandleholders',
    url: './assets/props/brass_candleholders/brass_candleholders_1k.gltf',
  },
  { key: 'kiteShield', url: './assets/props/kite_shield/kite_shield_1k.gltf' },
];

const DEFAULT_MODEL_HEIGHT = 1.8;
const MIN_BOUNDS_DIMENSION = 0.01;
const MAX_BOUNDS_DIMENSION = 50;
const BOUNDS_VERTEX_SAMPLE_LIMIT = 20000;

function isFiniteVector(v: THREE.Vector3): boolean {
  return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
}

function isUsableBounds(box: THREE.Box3): boolean {
  if (box.isEmpty()) return false;
  if (!isFiniteVector(box.min) || !isFiniteVector(box.max)) return false;
  const size = box.getSize(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z);
  const minDim = Math.min(size.x, size.y, size.z);
  if (!Number.isFinite(maxDim) || !Number.isFinite(minDim)) return false;
  if (maxDim > MAX_BOUNDS_DIMENSION || maxDim < MIN_BOUNDS_DIMENSION) return false;
  return true;
}

function computeGeometryBounds(model: THREE.Object3D): THREE.Box3 {
  model.updateMatrixWorld(true);
  const box = new THREE.Box3();
  const vertex = new THREE.Vector3();
  model.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    const position = object.geometry.getAttribute('position');
    if (!position || position.count <= 0) return;
    const step = Math.max(1, Math.floor(position.count / BOUNDS_VERTEX_SAMPLE_LIMIT));
    for (let i = 0; i < position.count; i += step) {
      vertex.fromBufferAttribute(position, i);
      vertex.applyMatrix4(object.matrixWorld);
      if (isFiniteVector(vertex)) box.expandByPoint(vertex);
    }
  });
  return box;
}

function computeModelBounds(model: THREE.Object3D): THREE.Box3 {
  model.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(model);
  if (isUsableBounds(box)) return box;
  // Quantized / skinned meshes can occasionally report degenerate or huge
  // boxes from geometry bounds; fall back to scanning real vertex positions.
  const geometryBox = computeGeometryBounds(model);
  if (isUsableBounds(geometryBox)) return geometryBox;
  return new THREE.Box3(
    new THREE.Vector3(-0.5, 0, -0.5),
    new THREE.Vector3(0.5, 1, 0.5),
  );
}

function normalizeModelToHeight(
  source: THREE.Object3D,
  targetHeight: number,
): { readonly root: THREE.Group; readonly model: THREE.Object3D } {
  const desiredHeight =
    Number.isFinite(targetHeight) && targetHeight >= MIN_BOUNDS_DIMENSION
      ? targetHeight
      : DEFAULT_MODEL_HEIGHT;

  const model = SkeletonUtils.clone(source);
  const box = computeModelBounds(model);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const height = Number.isFinite(size.y) && size.y > 0.0001 ? size.y : 1;
  const scale = desiredHeight / height;

  const aligned = new THREE.Group();
  aligned.name = 'NormalizedModel';
  aligned.add(model);
  aligned.scale.setScalar(scale);
  aligned.position.set(-center.x * scale, -box.min.y * scale, -center.z * scale);

  const root = new THREE.Group();
  root.name = 'NormalizedRoot';
  root.add(aligned);
  root.updateMatrixWorld(true);
  return { root, model };
}

function cloneMaterialTree(
  mesh: THREE.Mesh,
  ownedMaterials: Set<THREE.Material>,
): void {
  const cloneOne = (material: THREE.Material): THREE.Material => {
    const cloned = material.clone();
    ownedMaterials.add(cloned);
    return cloned;
  };
  if (Array.isArray(mesh.material)) {
    mesh.material = mesh.material.map(cloneOne);
  } else {
    mesh.material = cloneOne(mesh.material);
  }
}

type MaterialTextureSlot =
  | 'map'
  | 'normalMap'
  | 'roughnessMap'
  | 'aoMap'
  | 'metalnessMap'
  | 'emissiveMap'
  | 'bumpMap'
  | 'alphaMap'
  | 'envMap';

const MATERIAL_TEXTURE_SLOTS: readonly MaterialTextureSlot[] = [
  'map',
  'normalMap',
  'roughnessMap',
  'aoMap',
  'metalnessMap',
  'emissiveMap',
  'bumpMap',
  'alphaMap',
  'envMap',
];

interface MaterialTextureCarrier {
  [key: string]: unknown;
}

async function loadTextureSafe(
  loader: THREE.TextureLoader,
  url: string,
  colorSpace: THREE.ColorSpace,
): Promise<THREE.Texture | null> {
  try {
    const texture = await loader.loadAsync(url);
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.anisotropy = 8;
    texture.colorSpace = colorSpace;
    texture.needsUpdate = true;
    return texture;
  } catch (error: unknown) {
    console.warn(`[assets] Не удалось загрузить текстуру: ${url}`, error);
    return null;
  }
}

async function loadGltfSafe(loader: GLTFLoader, url: string): Promise<GLTF | null> {
  try {
    return await loader.loadAsync(url);
  } catch (error: unknown) {
    console.warn(`[assets] Не удалось загрузить модель: ${url}`, error);
    return null;
  }
}

export async function loadGameAssets(
  onProgress?: (progress01: number, labelRu: string) => void,
): Promise<LoadedAssets> {
  const textureLoader = new THREE.TextureLoader();
  const gltfLoader = new GLTFLoader();
  gltfLoader.setMeshoptDecoder(MeshoptDecoder);

  const rawTextures: Record<TextureKey, Record<TextureSlot, THREE.Texture | null>> = {
    cobblestone: { diffuse: null, normal: null, roughness: null, ao: null },
    castleBrick: { diffuse: null, normal: null, roughness: null, ao: null },
    rustyMetal: { diffuse: null, normal: null, roughness: null, ao: null },
    leather: { diffuse: null, normal: null, roughness: null, ao: null },
    wood: { diffuse: null, normal: null, roughness: null, ao: null },
  };
  const rawModels: Record<ModelKey, GLTF | null> = {
    paladinKnight: null,
    bossOverseer: null,
  };
  const rawProps: Record<PropKey, GLTF | null> = {
    gothicStatue: null,
    brassCandleholders: null,
    kiteShield: null,
  };

  const totalTasks =
    TEXTURE_KEYS.length * TEXTURE_SLOTS.length + 3 + MODEL_SPECS.length + PROP_SPECS.length;
  let completed = 0;

  const report = (labelRu: string): void => {
    completed += 1;
    if (!onProgress || totalTasks <= 0) return;
    const progress = Math.min(1, Math.max(0, completed / totalTasks));
    try {
      onProgress(progress, labelRu);
    } catch {
      // Progress callbacks must never break asset loading.
    }
  };

  if (onProgress) {
    try {
      onProgress(0, 'Загрузка ресурсов...');
    } catch {
      // Ignore callback failures.
    }
  }

  const tasks: Array<Promise<void>> = [];

  for (const key of TEXTURE_KEYS) {
    for (const slot of TEXTURE_SLOTS) {
      const url = `./assets/textures/${TEXTURE_DIRS[key]}/${slot}.jpg`;
      const colorSpace =
        slot === 'diffuse' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      tasks.push(
        loadTextureSafe(textureLoader, url, colorSpace)
          .then((texture) => {
            rawTextures[key][slot] = texture;
          })
          .finally(() => {
            report('Загрузка текстур...');
          }),
      );
    }
  }

  let summonerFaceTexture: THREE.Texture | null = null;
  tasks.push(
    loadTextureSafe(
      textureLoader,
      './assets/textures/npc_summoner_face.png',
      THREE.SRGBColorSpace,
    )
      .then((texture) => {
        if (texture) {
          texture.wrapS = THREE.ClampToEdgeWrapping;
          texture.wrapT = THREE.ClampToEdgeWrapping;
          texture.colorSpace = THREE.SRGBColorSpace;
          texture.anisotropy = 4;
          texture.needsUpdate = true;
        }
        summonerFaceTexture = texture;
      })
      .finally(() => {
        report('Загрузка текстур...');
      }),
  );

  let summonerHairTexture: THREE.Texture | null = null;
  tasks.push(
    loadTextureSafe(
      textureLoader,
      './assets/textures/npc_summoner_hair.png',
      THREE.SRGBColorSpace,
    )
      .then((texture) => {
        if (texture) {
          texture.wrapS = THREE.RepeatWrapping;
          texture.wrapT = THREE.RepeatWrapping;
          texture.colorSpace = THREE.SRGBColorSpace;
          texture.anisotropy = 4;
          texture.needsUpdate = true;
        }
        summonerHairTexture = texture;
      })
      .finally(() => {
        report('Загрузка текстур...');
      }),
  );

  let summonerHairNormalTexture: THREE.Texture | null = null;
  tasks.push(
    loadTextureSafe(
      textureLoader,
      './assets/textures/npc_summoner_hair_normal.png',
      THREE.NoColorSpace,
    )
      .then((texture) => {
        if (texture) {
          texture.wrapS = THREE.RepeatWrapping;
          texture.wrapT = THREE.RepeatWrapping;
          texture.colorSpace = THREE.NoColorSpace;
          texture.anisotropy = 4;
          texture.needsUpdate = true;
        }
        summonerHairNormalTexture = texture;
      })
      .finally(() => {
        report('Загрузка текстур...');
      }),
  );

  for (const spec of MODEL_SPECS) {
    tasks.push(
      loadGltfSafe(gltfLoader, spec.url)
        .then((gltf) => {
          rawModels[spec.key] = gltf;
        })
        .finally(() => {
          report('Загрузка моделей...');
        }),
    );
  }

  for (const spec of PROP_SPECS) {
    tasks.push(
      loadGltfSafe(gltfLoader, spec.url)
        .then((gltf) => {
          rawProps[spec.key] = gltf;
        })
        .finally(() => {
          report('Загрузка реквизита...');
        }),
    );
  }

  await Promise.allSettled(tasks);

  if (onProgress) {
    try {
      onProgress(1, 'Ресурсы загружены');
    } catch {
      // Ignore callback failures.
    }
  }

  const toSet = (key: TextureKey): PbrTextureSet => ({
    diffuse: rawTextures[key].diffuse,
    normal: rawTextures[key].normal,
    roughness: rawTextures[key].roughness,
    ao: rawTextures[key].ao,
  });

  const assets: LoadedAssets = {
    textures: {
      cobblestone: toSet('cobblestone'),
      castleBrick: toSet('castleBrick'),
      rustyMetal: toSet('rustyMetal'),
      leather: toSet('leather'),
      wood: toSet('wood'),
      summonerFace: summonerFaceTexture,
      summonerHair: summonerHairTexture,
      summonerHairNormal: summonerHairNormalTexture,
    },
    models: {
      paladinKnight: rawModels.paladinKnight,
      bossOverseer: rawModels.bossOverseer,
    },
    props: {
      gothicStatue: rawProps.gothicStatue,
      brassCandleholders: rawProps.brassCandleholders,
      kiteShield: rawProps.kiteShield,
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;

      const disposeTexture = (texture: THREE.Texture | null): void => {
        if (!texture || disposedTextures.has(texture)) return;
        disposedTextures.add(texture);
        texture.dispose();
      };

      const disposePbrSet = (set: PbrTextureSet): void => {
        disposeTexture(set.diffuse);
        disposeTexture(set.normal);
        disposeTexture(set.roughness);
        disposeTexture(set.ao);
      };

      disposePbrSet(assets.textures.cobblestone);
      disposePbrSet(assets.textures.castleBrick);
      disposePbrSet(assets.textures.rustyMetal);
      disposePbrSet(assets.textures.leather);
      disposePbrSet(assets.textures.wood);
      disposeTexture(assets.textures.summonerFace);
      disposeTexture(assets.textures.summonerHair);
      disposeTexture(assets.textures.summonerHairNormal);

      const disposeMaterial = (material: THREE.Material): void => {
        if (disposedMaterials.has(material)) return;
        disposedMaterials.add(material);
        const carrier = material as unknown as MaterialTextureCarrier;
        for (const slot of MATERIAL_TEXTURE_SLOTS) {
          const value = carrier[slot];
          if (value instanceof THREE.Texture) disposeTexture(value);
        }
        material.dispose();
      };

      const disposeMesh = (mesh: THREE.Mesh): void => {
        if (!disposedGeometries.has(mesh.geometry)) {
          disposedGeometries.add(mesh.geometry);
          mesh.geometry.dispose();
        }
        if (Array.isArray(mesh.material)) {
          for (const material of mesh.material) disposeMaterial(material);
        } else {
          disposeMaterial(mesh.material);
        }
      };

      const disposeScene = (gltf: GLTF | null): void => {
        if (!gltf) return;
        if (disposedScenes.has(gltf.scene)) return;
        disposedScenes.add(gltf.scene);
        gltf.scene.traverse((object) => {
          if (object instanceof THREE.Mesh) disposeMesh(object);
        });
      };

      disposeScene(assets.models.paladinKnight);
      disposeScene(assets.models.bossOverseer);
      disposeScene(assets.props.gothicStatue);
      disposeScene(assets.props.brassCandleholders);
      disposeScene(assets.props.kiteShield);
    },
  };

  const disposedScenes = new Set<THREE.Object3D>();
  const disposedGeometries = new Set<THREE.BufferGeometry>();
  const disposedMaterials = new Set<THREE.Material>();
  const disposedTextures = new Set<THREE.Texture>();
  let disposed = false;

  return assets;
}

function normalizeNodeKey(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

function findNamedNode(
  model: THREE.Object3D,
  candidates: readonly string[],
  preferBone: boolean,
): THREE.Object3D | null {
  const rawNeedles = candidates
    .map((candidate) => candidate.trim())
    .filter((candidate) => candidate.length > 0);
  if (rawNeedles.length === 0) return null;

  const nodes: THREE.Object3D[] = [];
  model.traverse((object) => {
    if (object.name.length > 0) nodes.push(object);
  });

  const isPreferred = (node: THREE.Object3D): boolean =>
    preferBone ? node instanceof THREE.Bone : node instanceof THREE.Bone;

  // Exact matches: both literal lowercased names and GLTFLoader-sanitized keys
  // (e.g. "DEF-hand.R" -> "DEF-handR", "handslot.r" -> "handslotr").
  for (const candidate of rawNeedles) {
    const lower = candidate.toLowerCase();
    const key = normalizeNodeKey(candidate);
    let fallback: THREE.Object3D | null = null;
    for (const node of nodes) {
      const nodeLower = node.name.toLowerCase();
      const matches =
        nodeLower === lower || (key.length > 0 && normalizeNodeKey(node.name) === key);
      if (!matches) continue;
      if (isPreferred(node)) return node;
      if (!fallback) fallback = node;
    }
    if (fallback) return fallback;
  }

  // Substring matches on normalized keys so punctuation-insensitive names work.
  for (const candidate of rawNeedles) {
    const key = normalizeNodeKey(candidate);
    if (key.length === 0) continue;
    let fallback: THREE.Object3D | null = null;
    for (const node of nodes) {
      if (!normalizeNodeKey(node.name).includes(key)) continue;
      if (isPreferred(node)) return node;
      if (!fallback) fallback = node;
    }
    if (fallback) return fallback;
  }

  return null;
}

export function cloneRiggedCharacter(
  gltf: GLTF,
  targetHeight: number,
  materialTweaks?: CharacterMaterialTweaks,
): RiggedCharacterInstance {
  const { root, model } = normalizeModelToHeight(gltf.scene, targetHeight);
  const ownedMaterials = new Set<THREE.Material>();

  const metalnessMax =
    materialTweaks?.metalnessMax !== undefined && Number.isFinite(materialTweaks.metalnessMax)
      ? materialTweaks.metalnessMax
      : 0.72;
  const roughnessMin =
    materialTweaks?.roughnessMin !== undefined && Number.isFinite(materialTweaks.roughnessMin)
      ? materialTweaks.roughnessMin
      : 0.38;
  const envMapIntensity =
    materialTweaks?.envMapIntensity !== undefined &&
    Number.isFinite(materialTweaks.envMapIntensity)
      ? materialTweaks.envMapIntensity
      : 0.55;
  const colorTint =
    materialTweaks?.colorTint !== undefined && Number.isFinite(materialTweaks.colorTint)
      ? new THREE.Color(materialTweaks.colorTint)
      : null;

  model.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    object.castShadow = true;
    object.receiveShadow = true;
    object.frustumCulled = false;
    cloneMaterialTree(object, ownedMaterials);

    const applyTweaks = (material: THREE.Material): void => {
      if (!(material instanceof THREE.MeshStandardMaterial)) return;
      if (colorTint) material.color.multiply(colorTint);
      const currentMetalness = Number.isFinite(material.metalness)
        ? material.metalness
        : metalnessMax;
      material.metalness = Math.min(currentMetalness, metalnessMax);
      const currentRoughness = Number.isFinite(material.roughness)
        ? material.roughness
        : roughnessMin;
      material.roughness = Math.max(currentRoughness, roughnessMin);
      material.envMapIntensity = envMapIntensity;
      material.needsUpdate = true;
    };

    if (Array.isArray(object.material)) {
      for (const material of object.material) applyTweaks(material);
    } else {
      applyTweaks(object.material);
    }
  });

  const clips = new Map<string, THREE.AnimationClip>();
  for (let i = 0; i < gltf.animations.length; i++) {
    const clip = gltf.animations[i];
    if (!clip) continue;
    if (clip.name.length > 0) {
      clips.set(clip.name, clip);
    } else {
      clips.set(`clip_${i}`, clip);
    }
  }

  const mixer = new THREE.AnimationMixer(model);
  let disposed = false;

  const findBone = (candidates: readonly string[]): THREE.Object3D | null =>
    findNamedNode(model, candidates, true);

  const getClip = (candidates: readonly string[]): THREE.AnimationClip | null => {
    const needles = candidates
      .map((candidate) => candidate.trim().toLowerCase())
      .filter((candidate) => candidate.length > 0);
    if (needles.length === 0) return null;
    const values = Array.from(clips.values());
    for (const needle of needles) {
      for (const clip of values) {
        if (clip.name.toLowerCase() === needle) return clip;
      }
    }
    for (const needle of needles) {
      for (const clip of values) {
        if (clip.name.toLowerCase().includes(needle)) return clip;
      }
    }
    return null;
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    mixer.stopAllAction();
    mixer.uncacheRoot(model);
    for (const material of ownedMaterials) {
      material.dispose();
    }
    ownedMaterials.clear();
    root.removeFromParent();
  };

  return { root, model, mixer, clips, findBone, getClip, dispose };
}

export function cloneStaticProp(gltf: GLTF, targetHeight: number): THREE.Group {
  const { root, model } = normalizeModelToHeight(gltf.scene, targetHeight);
  root.name = gltf.scene.name.length > 0 ? gltf.scene.name : 'StaticProp';
  const ownedMaterials = new Set<THREE.Material>();

  model.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    object.castShadow = true;
    object.receiveShadow = true;
    object.frustumCulled = false;
    cloneMaterialTree(object, ownedMaterials);

    const applyPropTweaks = (material: THREE.Material): void => {
      if (!(material instanceof THREE.MeshStandardMaterial)) return;
      const currentEnv = Number.isFinite(material.envMapIntensity)
        ? material.envMapIntensity
        : 0.6;
      material.envMapIntensity = Math.min(currentEnv, 0.6);
      material.needsUpdate = true;
    };

    if (Array.isArray(object.material)) {
      for (const material of object.material) applyPropTweaks(material);
    } else {
      applyPropTweaks(object.material);
    }
  });

  return root;
}
