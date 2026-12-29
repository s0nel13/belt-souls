import * as THREE from 'three';
import { clamp, clampDelta } from '../core/constants';
import type { Vec3 } from '../core/types';
import type { ProceduralTextures } from './textures';

/**
 * Zero-allocation pooled VFX: one 240-instance spark/dust/blood/ember
 * InstancedMesh and a 48-quad FIFO blood decal ring buffer.
 */

const MAX_PARTICLES = 240;
const MAX_SPAWNS_PER_CALL = 48;
const MAX_DECALS = 48;
const TAU = Math.PI * 2;

function createCrossedQuadGeometry(): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  // Three orthogonal quads (XY, ZY, XZ) keep additive sprites visible from any angle.
  const planes: readonly (readonly [number, number, number, number, number, number])[] = [
    [1, 0, 0, 0, 1, 0], // XY
    [0, 0, 1, 0, 1, 0], // ZY
    [1, 0, 0, 0, 0, 1], // XZ
  ];
  for (const [ux, uy, uz, vx, vy, vz] of planes) {
    const base = positions.length / 3;
    const corners: readonly (readonly [number, number])[] = [
      [-0.5, -0.5],
      [0.5, -0.5],
      [0.5, 0.5],
      [-0.5, 0.5],
    ];
    for (const [cu, cv] of corners) {
      positions.push(ux * cu + vx * cv, uy * cu + vy * cv, uz * cu + vz * cv);
      uvs.push(cu + 0.5, cv + 0.5);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  return geometry;
}

export class VfxPools {
  readonly group: THREE.Group;

  private readonly particleMesh: THREE.InstancedMesh;
  private readonly particleGeometry: THREE.BufferGeometry;
  private readonly particleMaterial: THREE.MeshBasicMaterial;
  private readonly decalGeometry: THREE.PlaneGeometry;
  private readonly decalMaterial: THREE.MeshBasicMaterial;
  private readonly decals: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>[] = [];

  private readonly px = new Float32Array(MAX_PARTICLES);
  private readonly py = new Float32Array(MAX_PARTICLES);
  private readonly pz = new Float32Array(MAX_PARTICLES);
  private readonly vx = new Float32Array(MAX_PARTICLES);
  private readonly vy = new Float32Array(MAX_PARTICLES);
  private readonly vz = new Float32Array(MAX_PARTICLES);
  private readonly life = new Float32Array(MAX_PARTICLES);
  private readonly maxLife = new Float32Array(MAX_PARTICLES);
  private readonly size = new Float32Array(MAX_PARTICLES);
  private readonly gravity = new Float32Array(MAX_PARTICLES);
  private readonly drag = new Float32Array(MAX_PARTICLES);
  private readonly colorR = new Float32Array(MAX_PARTICLES);
  private readonly colorG = new Float32Array(MAX_PARTICLES);
  private readonly colorB = new Float32Array(MAX_PARTICLES);
  private particleCursor = 0;
  private decalCursor = 0;

  // Scratch objects reused every update.
  private readonly scratchPos = new THREE.Vector3();
  private readonly scratchScale = new THREE.Vector3();
  private readonly scratchQuat = new THREE.Quaternion();
  private readonly scratchMatrix = new THREE.Matrix4();
  private readonly scratchColor = new THREE.Color();
  private readonly zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
  private readonly black = new THREE.Color(0, 0, 0);

  constructor(textures: ProceduralTextures, scene?: THREE.Scene) {
    this.group = new THREE.Group();
    this.group.name = 'VfxPools';

    this.particleGeometry = createCrossedQuadGeometry();
    this.particleMaterial = new THREE.MeshBasicMaterial({
      map: textures.sparkTexture,
      color: 0xffffff,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: true,
      fog: false,
    });

    this.particleMesh = new THREE.InstancedMesh(
      this.particleGeometry,
      this.particleMaterial,
      MAX_PARTICLES,
    );
    this.particleMesh.name = 'VfxParticles';
    this.particleMesh.frustumCulled = false;
    this.particleMesh.castShadow = false;
    this.particleMesh.receiveShadow = false;
    this.particleMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    for (let i = 0; i < MAX_PARTICLES; i++) {
      this.particleMesh.setMatrixAt(i, this.zeroMatrix);
      this.particleMesh.setColorAt(i, this.black);
    }
    this.particleMesh.instanceMatrix.needsUpdate = true;
    if (this.particleMesh.instanceColor) {
      this.particleMesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      this.particleMesh.instanceColor.needsUpdate = true;
    }
    this.group.add(this.particleMesh);

    this.decalGeometry = new THREE.PlaneGeometry(1, 1);
    this.decalGeometry.rotateX(-Math.PI / 2);
    this.decalMaterial = new THREE.MeshBasicMaterial({
      map: textures.bloodDecalTexture,
      transparent: true,
      opacity: 0.86,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      side: THREE.DoubleSide,
    });

    for (let i = 0; i < MAX_DECALS; i++) {
      const mesh = new THREE.Mesh(this.decalGeometry, this.decalMaterial);
      mesh.name = `BloodDecal_${i}`;
      mesh.visible = false;
      mesh.renderOrder = 2;
      mesh.receiveShadow = false;
      mesh.castShadow = false;
      this.decals.push(mesh);
      this.group.add(mesh);
    }

    if (scene) {
      scene.add(this.group);
    }
  }

  addTo(scene: THREE.Scene): void {
    if (this.group.parent !== scene) {
      scene.add(this.group);
    }
  }

  private nextParticleIndex(): number {
    for (let n = 0; n < MAX_PARTICLES; n++) {
      const index = (this.particleCursor + n) % MAX_PARTICLES;
      if (this.life[index] <= 0) {
        this.particleCursor = (index + 1) % MAX_PARTICLES;
        return index;
      }
    }
    const index = this.particleCursor;
    this.particleCursor = (this.particleCursor + 1) % MAX_PARTICLES;
    return index;
  }

  private sanitizeCount(count: number): number {
    if (!Number.isFinite(count)) return 0;
    return clamp(Math.floor(count), 0, MAX_SPAWNS_PER_CALL);
  }

  private emit(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    lifeSec: number,
    particleSize: number,
    gravity: number,
    drag: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const i = this.nextParticleIndex();
    this.px[i] = x;
    this.py[i] = y;
    this.pz[i] = z;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.vz[i] = vz;
    this.life[i] = lifeSec;
    this.maxLife[i] = lifeSec;
    this.size[i] = particleSize;
    this.gravity[i] = gravity;
    this.drag[i] = drag;
    this.colorR[i] = r;
    this.colorG[i] = g;
    this.colorB[i] = b;
  }

  spawnSparks(pos: Vec3, count: number, colorHex = 0xffc27a): void {
    const total = this.sanitizeCount(count);
    const bx = Number.isFinite(pos.x) ? pos.x : 0;
    const by = Number.isFinite(pos.y) ? pos.y : 0;
    const bz = Number.isFinite(pos.z) ? pos.z : 0;
    const safeHex = Number.isFinite(colorHex) ? (Math.floor(colorHex) >>> 0) & 0xffffff : 0xffc27a;
    this.scratchColor.setHex(safeHex);
    const r = this.scratchColor.r * 2.1;
    const g = this.scratchColor.g * 2.1;
    const b = this.scratchColor.b * 2.1;

    for (let n = 0; n < total; n++) {
      const theta = Math.random() * TAU;
      const elevation = (Math.random() - 0.3) * 1.45;
      const speed = 2.2 + Math.random() * 4.6;
      const horizontal = Math.cos(elevation) * speed;
      const vX = Math.cos(theta) * horizontal;
      const vZ = Math.sin(theta) * horizontal;
      const vY = Math.sin(elevation) * speed + 1.1;
      const lifeSec = 0.32 + Math.random() * 0.42;
      const particleSize = 0.07 + Math.random() * 0.09;
      this.emit(
        bx + (Math.random() - 0.5) * 0.12,
        by + 0.05 + Math.random() * 0.1,
        bz + (Math.random() - 0.5) * 0.12,
        vX,
        vY,
        vZ,
        lifeSec,
        particleSize,
        -11,
        1.4,
        r,
        g,
        b,
      );
    }
  }

  spawnDust(pos: Vec3, count: number, radius = 0.6): void {
    const total = this.sanitizeCount(count);
    const bx = Number.isFinite(pos.x) ? pos.x : 0;
    const by = Number.isFinite(pos.y) ? pos.y : 0;
    const bz = Number.isFinite(pos.z) ? pos.z : 0;
    const spread = Number.isFinite(radius) ? clamp(radius, 0, 4) : 0.6;

    for (let n = 0; n < total; n++) {
      const angle = Math.random() * TAU;
      const dist = Math.sqrt(Math.random()) * spread;
      const x = bx + Math.cos(angle) * dist;
      const z = bz + Math.sin(angle) * dist;
      const y = by + 0.04 + Math.random() * 0.35;
      const outSpeed = 0.25 + Math.random() * 0.85;
      const lifeSec = 0.7 + Math.random() * 0.7;
      const particleSize = 0.24 + Math.random() * 0.3;
      this.emit(
        x,
        y,
        z,
        Math.cos(angle) * outSpeed,
        0.25 + Math.random() * 0.55,
        Math.sin(angle) * outSpeed,
        lifeSec,
        particleSize,
        -0.15,
        1.9,
        0.42,
        0.39,
        0.36,
      );
    }
  }

  spawnBloodBurst(pos: Vec3, awayDir: Vec3, count: number): void {
    const total = this.sanitizeCount(count);
    const bx = Number.isFinite(pos.x) ? pos.x : 0;
    const by = Number.isFinite(pos.y) ? pos.y : 0;
    const bz = Number.isFinite(pos.z) ? pos.z : 0;

    let ax = Number.isFinite(awayDir.x) ? awayDir.x : 0;
    let ay = Number.isFinite(awayDir.y) ? awayDir.y : 0.3;
    let az = Number.isFinite(awayDir.z) ? awayDir.z : 1;
    const len = Math.hypot(ax, ay, az);
    if (!Number.isFinite(len) || len < 1e-5) {
      ax = 0;
      ay = 0.4;
      az = 1;
    } else {
      ax /= len;
      ay /= len;
      az /= len;
    }

    for (let n = 0; n < total; n++) {
      const theta = Math.random() * TAU;
      const spread = 0.55 + Math.random() * 1.4;
      const speed = 1.8 + Math.random() * 2.8;
      const vX = ax * speed * 0.7 + Math.cos(theta) * spread;
      const vY = ay * speed * 0.55 + 0.9 + Math.random() * 1.5;
      const vZ = az * speed * 0.7 + Math.sin(theta) * spread;
      const lifeSec = 0.35 + Math.random() * 0.4;
      const particleSize = 0.045 + Math.random() * 0.06;
      this.emit(
        bx + (Math.random() - 0.5) * 0.14,
        by + 0.08 + Math.random() * 0.12,
        bz + (Math.random() - 0.5) * 0.14,
        vX,
        vY,
        vZ,
        lifeSec,
        particleSize,
        -13,
        0.7,
        1.3,
        0.035,
        0.045,
      );
    }
  }

  spawnEmbers(pos: Vec3, count: number): void {
    const total = this.sanitizeCount(count);
    const bx = Number.isFinite(pos.x) ? pos.x : 0;
    const by = Number.isFinite(pos.y) ? pos.y : 0;
    const bz = Number.isFinite(pos.z) ? pos.z : 0;

    for (let n = 0; n < total; n++) {
      const angle = Math.random() * TAU;
      const dist = Math.sqrt(Math.random()) * 0.42;
      const lifeSec = 1.1 + Math.random() * 1.1;
      const particleSize = 0.05 + Math.random() * 0.07;
      this.emit(
        bx + Math.cos(angle) * dist,
        by + 0.12 + Math.random() * 0.45,
        bz + Math.sin(angle) * dist,
        Math.cos(angle) * 0.28 * Math.random(),
        0.45 + Math.random() * 0.85,
        Math.sin(angle) * 0.28 * Math.random(),
        lifeSec,
        particleSize,
        0.12,
        0.55,
        1.25 * 1.65,
        0.16 * 1.65,
        0.03 * 1.65,
      );
    }
  }

  /** Golden-amber rising grace motes around the player when Estus heal triggers. */
  spawnHealBurst(pos: Vec3): void {
    const bx = Number.isFinite(pos.x) ? pos.x : 0;
    const by = Number.isFinite(pos.y) ? pos.y : 0;
    const bz = Number.isFinite(pos.z) ? pos.z : 0;
    const total = 34;

    for (let n = 0; n < total; n++) {
      const angle = (n / total) * TAU + Math.random() * 0.35;
      const radius = 0.28 + Math.random() * 0.48;
      const startY = by + 0.12 + Math.random() * 1.15;
      const swirlX = -Math.sin(angle) * (0.45 + Math.random() * 0.35);
      const swirlZ = Math.cos(angle) * (0.45 + Math.random() * 0.35);
      const warmGold = n % 3 !== 0;
      const r = warmGold ? 2.6 : 2.9;
      const g = warmGold ? 1.65 : 2.35;
      const b = warmGold ? 0.38 : 1.1;
      const lifeSec = 0.65 + Math.random() * 0.55;
      const particleSize = 0.055 + Math.random() * 0.075;
      this.emit(
        bx + Math.cos(angle) * radius,
        startY,
        bz + Math.sin(angle) * radius,
        swirlX,
        1.15 + Math.random() * 1.35,
        swirlZ,
        lifeSec,
        particleSize,
        0.55,
        1.15,
        r,
        g,
        b,
      );
    }
  }

  spawnBloodDecal(pos: Vec3, scale = 1): void {
    const x = Number.isFinite(pos.x) ? pos.x : 0;
    const y = Number.isFinite(pos.y) ? pos.y : 0;
    const z = Number.isFinite(pos.z) ? pos.z : 0;
    const baseScale = Number.isFinite(scale) ? clamp(scale, 0.35, 2.6) : 1;

    const index = this.decalCursor;
    this.decalCursor = (this.decalCursor + 1) % MAX_DECALS;
    const mesh = this.decals[index];
    if (!mesh) return;

    mesh.position.set(x, y + 0.018 + index * 0.00025, z);
    mesh.rotation.set(0, Math.random() * TAU, 0);
    mesh.scale.set(
      baseScale * (0.75 + Math.random() * 0.5),
      1,
      baseScale * (0.75 + Math.random() * 0.5),
    );
    mesh.visible = true;
  }

  clearDecals(): void {
    for (let i = 0; i < this.decals.length; i++) {
      const mesh = this.decals[i];
      if (mesh) mesh.visible = false;
    }
    this.decalCursor = 0;
  }

  update(dt: number): void {
    const step = clampDelta(dt);

    for (let i = 0; i < MAX_PARTICLES; i++) {
      const currentLife = this.life[i];
      if (currentLife <= 0) {
        this.particleMesh.setMatrixAt(i, this.zeroMatrix);
        this.particleMesh.setColorAt(i, this.black);
        continue;
      }

      const nextLife = currentLife - step;
      if (nextLife <= 0) {
        this.life[i] = 0;
        this.particleMesh.setMatrixAt(i, this.zeroMatrix);
        this.particleMesh.setColorAt(i, this.black);
        continue;
      }
      this.life[i] = nextLife;

      const dragFactor = Math.max(0, 1 - this.drag[i] * step);
      let vX = this.vx[i] * dragFactor;
      let vY = (this.vy[i] + this.gravity[i] * step) * dragFactor;
      let vZ = this.vz[i] * dragFactor;

      let x = this.px[i] + vX * step;
      let y = this.py[i] + vY * step;
      let z = this.pz[i] + vZ * step;

      if (y < 0.02) {
        y = 0.02;
        vY = Math.abs(vY) * 0.16;
        vX *= 0.62;
        vZ *= 0.62;
      }

      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        this.life[i] = 0;
        this.particleMesh.setMatrixAt(i, this.zeroMatrix);
        this.particleMesh.setColorAt(i, this.black);
        continue;
      }

      this.px[i] = x;
      this.py[i] = y;
      this.pz[i] = z;
      this.vx[i] = vX;
      this.vy[i] = vY;
      this.vz[i] = vZ;

      const lifeRatio = clamp(nextLife / Math.max(this.maxLife[i], 1e-4), 0, 1);
      const fade = lifeRatio < 0.4 ? lifeRatio / 0.4 : 1;
      const scale = this.size[i] * (0.55 + 0.45 * lifeRatio);

      this.scratchPos.set(x, y, z);
      this.scratchScale.set(scale, scale, scale);
      this.scratchMatrix.compose(this.scratchPos, this.scratchQuat, this.scratchScale);
      this.particleMesh.setMatrixAt(i, this.scratchMatrix);

      this.scratchColor.setRGB(
        this.colorR[i] * fade,
        this.colorG[i] * fade,
        this.colorB[i] * fade,
      );
      this.particleMesh.setColorAt(i, this.scratchColor);
    }

    this.particleMesh.instanceMatrix.needsUpdate = true;
    if (this.particleMesh.instanceColor) {
      this.particleMesh.instanceColor.needsUpdate = true;
    }
  }

  dispose(): void {
    if (this.group.parent) {
      this.group.parent.remove(this.group);
    }

    this.particleMesh.dispose();
    this.particleGeometry.dispose();
    this.particleMaterial.dispose();

    this.decalGeometry.dispose();
    this.decalMaterial.dispose();
    for (const mesh of this.decals) {
      this.group.remove(mesh);
    }
    this.decals.length = 0;
  }
}
