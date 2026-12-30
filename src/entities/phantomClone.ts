import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clamp, clampDelta } from '../core/constants';
import type { Vec3 } from '../core/types';
import { cloneRiggedCharacter, type RiggedCharacterInstance } from '../graphics/assets';
import type { VfxPools } from '../graphics/pools';
import { EXECUTION_TIMINGS } from '../combat/summoner';

/**
 * Ghostly translucent copy of the player knight («Фантом»).
 *
 * Clones `paladin_knight.glb` via `cloneRiggedCharacter` and assigns its own
 * translucent ice-blue emissive `MeshStandardMaterial` so player materials and
 * `MaterialLibrary` are never mutated. Native Three.js skeletal skinning works
 * seamlessly with zero custom vertex shader risk and zero new dynamic lights.
 */

const PHANTOM_HEIGHT = 1.82;
const PHANTOM_TARGET_OPACITY = 0.56;

type PhantomPhase = 'HIDDEN' | 'FADE_IN' | 'IDLE' | 'FADE_OUT';

export class PhantomClone {
  readonly group = new THREE.Group();

  private readonly pools: VfxPools;
  private rig: RiggedCharacterInstance | null = null;
  private ghostMaterials: THREE.MeshStandardMaterial[] = [];
  private fallbackMesh: THREE.Mesh | null = null;
  private fallbackGeo: THREE.BufferGeometry | null = null;
  private phase: PhantomPhase = 'HIDDEN';
  private phaseElapsed = 0;
  private opacity = 0;
  private elapsedSec = 0;
  private mistTimer = 0;
  private basePos = new THREE.Vector3();
  private readonly scratchVfx = new THREE.Vector3();

  constructor(pools: VfxPools) {
    this.pools = pools;
    this.group.name = 'SummonedPhantomClone';
    this.group.visible = false;
  }

  attachGltfModel(gltf: GLTF | null): void {
    this.disposeRig();
    if (!gltf) {
      // Headless / fallback capsule ghost if GLTF unavailable.
      const geo = new THREE.CapsuleGeometry(0.32, 1.15, 6, 12);
      const mat = this.createGhostMaterial();
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.y = 0.9;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      this.group.add(mesh);
      this.fallbackGeo = geo;
      this.fallbackMesh = mesh;
      this.ghostMaterials.push(mat);
      return;
    }

    const rig = cloneRiggedCharacter(gltf, PHANTOM_HEIGHT, {
      colorTint: 0xa8d8ff,
      metalnessMax: 0.25,
      roughnessMin: 0.55,
      envMapIntensity: 0.35,
    });
    this.rig = rig;
    rig.root.position.set(0, 0, 0);
    rig.root.rotation.set(0, 0, 0);

    rig.model.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      object.castShadow = false;
      object.receiveShadow = false;
      const ghostMat = this.createGhostMaterial();
      object.material = ghostMat;
      this.ghostMaterials.push(ghostMat);
    });

    const idleClip = rig.getClip(['Idle_Combat', 'Idle']);
    if (idleClip) {
      const action = rig.mixer.clipAction(idleClip);
      action.setLoop(THREE.LoopRepeat, Infinity);
      action.timeScale = 0.72;
      action.play();
    }

    this.group.add(rig.root);
    this.applyOpacity(0);
  }

  private createGhostMaterial(): THREE.MeshStandardMaterial {
    return new THREE.MeshStandardMaterial({
      name: 'PhantomGhostMaterial',
      color: 0xaadfff,
      emissive: 0x6ec2ff,
      emissiveIntensity: 1.25,
      roughness: 0.35,
      metalness: 0.12,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      envMapIntensity: 0.4,
    });
  }

  spawnNear(pos: Vec3, faceTarget: Vec3): void {
    this.basePos.set(pos.x, pos.y, pos.z);
    this.group.position.copy(this.basePos);
    const dx = faceTarget.x - pos.x;
    const dz = faceTarget.z - pos.z;
    if (Math.hypot(dx, dz) > 1e-4) {
      this.group.rotation.y = Math.atan2(dx, dz);
    }
    this.phase = 'FADE_IN';
    this.phaseElapsed = 0;
    this.mistTimer = 0;
    this.group.visible = true;
    this.applyOpacity(0.02);

    this.scratchVfx.set(pos.x, pos.y + 0.85, pos.z);
    this.pools.spawnSparks(this.scratchVfx, 22, 0xa8e4ff);
    this.pools.spawnDust(this.scratchVfx, 14, 1.4);
  }

  beginDissolve(): void {
    if (this.phase === 'HIDDEN' || this.phase === 'FADE_OUT') return;
    this.phase = 'FADE_OUT';
    this.phaseElapsed = 0;
    this.scratchVfx.set(this.basePos.x, this.basePos.y + 0.9, this.basePos.z);
    this.pools.spawnSparks(this.scratchVfx, 16, 0x9ad8ff);
  }

  isVisible(): boolean {
    return this.group.visible && this.phase !== 'HIDDEN';
  }

  hide(): void {
    this.phase = 'HIDDEN';
    this.phaseElapsed = 0;
    this.group.visible = false;
    this.applyOpacity(0);
  }

  update(rawDt: number): void {
    if (this.phase === 'HIDDEN') return;
    const dt = clampDelta(rawDt);
    this.elapsedSec += dt;
    this.phaseElapsed += dt;

    if (this.rig) {
      this.rig.mixer.update(dt);
    }

    // Subtle spectral float above the cobblestones.
    const bob = Math.sin(this.elapsedSec * 2.1) * 0.055;
    this.group.position.set(this.basePos.x, this.basePos.y + bob + 0.05, this.basePos.z);

    if (this.phase === 'FADE_IN') {
      const t = clamp(this.phaseElapsed / EXECUTION_TIMINGS.PHANTOM_FADE_IN_SEC, 0, 1);
      this.applyOpacity(t * t * PHANTOM_TARGET_OPACITY);
      this.mistTimer -= dt;
      if (this.mistTimer <= 0) {
        this.mistTimer = 0.14;
        this.scratchVfx.set(
          this.basePos.x + Math.sin(this.elapsedSec * 4.3) * 0.35,
          this.basePos.y + 0.25 + t * 0.85,
          this.basePos.z + Math.cos(this.elapsedSec * 3.7) * 0.35,
        );
        this.pools.spawnSparks(this.scratchVfx, 2, 0xbfe8ff);
      }
      if (this.phaseElapsed >= EXECUTION_TIMINGS.PHANTOM_FADE_IN_SEC) {
        this.phase = 'IDLE';
        this.phaseElapsed = 0;
        this.applyOpacity(PHANTOM_TARGET_OPACITY);
      }
    } else if (this.phase === 'IDLE') {
      const pulse = 0.9 + 0.1 * Math.sin(this.elapsedSec * 3.2);
      this.applyOpacity(PHANTOM_TARGET_OPACITY * pulse);
    } else if (this.phase === 'FADE_OUT') {
      const t = clamp(this.phaseElapsed / EXECUTION_TIMINGS.PHANTOM_FADE_OUT_SEC, 0, 1);
      this.applyOpacity(PHANTOM_TARGET_OPACITY * (1 - t));
      if (this.phaseElapsed >= EXECUTION_TIMINGS.PHANTOM_FADE_OUT_SEC) {
        this.hide();
      }
    }
  }

  private applyOpacity(value: number): void {
    this.opacity = clamp(value, 0, 1);
    for (let i = 0; i < this.ghostMaterials.length; i++) {
      const mat = this.ghostMaterials[i];
      if (!mat) continue;
      mat.opacity = this.opacity;
      mat.emissiveIntensity = 0.6 + this.opacity * 1.35;
    }
  }

  private disposeRig(): void {
    if (this.rig) {
      this.rig.dispose();
      this.rig = null;
    }
    if (this.fallbackMesh) {
      this.fallbackMesh.removeFromParent();
      this.fallbackMesh = null;
    }
    if (this.fallbackGeo) {
      this.fallbackGeo.dispose();
      this.fallbackGeo = null;
    }
    for (let i = 0; i < this.ghostMaterials.length; i++) {
      this.ghostMaterials[i]?.dispose();
    }
    this.ghostMaterials.length = 0;
  }

  dispose(): void {
    this.hide();
    this.disposeRig();
    this.group.removeFromParent();
  }
}
