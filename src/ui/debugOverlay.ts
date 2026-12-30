import * as THREE from 'three';
import type { DebugSnapshot } from '../core/types';
import type {
  DevCheatCallbacks,
  DevCheatState,
  DevCheatsPanel,
} from './devCheats';

export interface DebugHitboxDescriptor {
  readonly id: string;
  readonly kind: 'cylinder' | 'arc';
  readonly x: number;
  readonly z: number;
  readonly radius: number;
  readonly height?: number;
  readonly yaw?: number;
  readonly arcDeg?: number;
  readonly colorHex: number;
}

const CYLINDER_POOL_SIZE = 16;
const ARC_POOL_SIZE = 6;
const CYLINDER_SEGMENTS = 32;
const CYLINDER_RIBS = 8;
const CYLINDER_MAX_VERTS = CYLINDER_SEGMENTS * 4 + CYLINDER_RIBS * 2;
const ARC_MAX_SEGMENTS = 48;
const ARC_MAX_VERTS = 1 + (ARC_MAX_SEGMENTS + 1) + 1;
const WIRE_BASE_Y = 0.06;
const WIRE_ARC_Y = 0.075;
const TAU = Math.PI * 2;
const MAX_DYNAMIC_LIGHTS = 4;
const ROW_COUNT = 7;

interface CylinderSlot {
  readonly mesh: THREE.LineSegments;
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.LineBasicMaterial;
  readonly positions: Float32Array;
  readonly attribute: THREE.BufferAttribute;
  colorHex: number;
}

interface ArcSlot {
  readonly line: THREE.Line;
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.LineBasicMaterial;
  readonly positions: Float32Array;
  readonly attribute: THREE.BufferAttribute;
  colorHex: number;
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return value < min ? min : value > max ? max : value;
}

function formatInt(value: number): string {
  return Math.max(0, Math.round(finiteOr(value, 0))).toString();
}

function formatFixed(value: number, digits: number): string {
  return finiteOr(value, 0).toFixed(digits);
}

function normalizeColorHex(value: number, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.trunc(value) & 0xffffff;
}

function createRow(): HTMLDivElement {
  const row = document.createElement('div');
  row.className = 'souls-debug__row';
  return row;
}

/**
 * F1 debug overlay: corner telemetry panel + pooled 3D wireframe hitboxes,
 * attack arcs and the boss belt AoE sector. Zero per-frame geometry
 * creation/disposal; buffers are updated in place.
 */
export class DebugOverlay {
  readonly group: THREE.Group;

  private readonly container: HTMLDivElement;
  private readonly panel: HTMLDivElement;
  private readonly lineFps: HTMLDivElement;
  private readonly lineLights: HTMLDivElement;
  private readonly linePlayer: HTMLDivElement;
  private readonly lineBoss: HTMLDivElement;
  private readonly lineAttack: HTMLDivElement;
  private readonly lineHold: HTMLDivElement;
  private readonly lineHeal: HTMLDivElement;
  private readonly bloomButton: HTMLButtonElement;
  private readonly onToggleBloom: (() => void) | undefined;
  private devPanel: DevCheatsPanel | null = null;
  private lastDevState: Readonly<DevCheatState> | null = null;
  private disposed = false;
  private readonly abort = new AbortController();

  private readonly cylinderSlots: readonly CylinderSlot[];
  private readonly arcSlots: readonly ArcSlot[];

  private readonly lineTexts: string[] = new Array<string>(ROW_COUNT).fill('');
  private enabled = false;
  private lightsWarning = false;
  private renderedHealState: 'none' | 'triggered' | 'skipped' = 'none';
  private lastBloomText = '';

  constructor(
    root: HTMLElement,
    onToggleBloom?: () => void,
    devCallbacks?: DevCheatCallbacks,
  ) {
    this.onToggleBloom = onToggleBloom;

    this.container = document.createElement('div');
    this.container.className = 'souls-debug';

    this.panel = document.createElement('div');
    this.panel.className = 'souls-debug__panel';
    this.panel.hidden = true;

    const title = document.createElement('div');
    title.className = 'souls-debug__title';
    title.textContent = 'F1 · ОТЛАДКА';

    this.lineFps = createRow();
    this.lineLights = createRow();
    this.linePlayer = createRow();
    this.lineBoss = createRow();
    this.lineAttack = createRow();
    this.lineHold = createRow();
    this.lineHeal = createRow();

    this.bloomButton = document.createElement('button');
    this.bloomButton.type = 'button';
    this.bloomButton.className = 'souls-debug__bloom-btn';
    this.bloomButton.textContent = 'Bloom: ВКЛ';
    this.bloomButton.setAttribute('aria-pressed', 'true');
    this.bloomButton.addEventListener(
      'click',
      () => {
        if (this.onToggleBloom) {
          this.onToggleBloom();
        }
      },
      { signal: this.abort.signal },
    );

    this.panel.append(
      title,
      this.lineFps,
      this.lineLights,
      this.linePlayer,
      this.lineBoss,
      this.lineAttack,
      this.lineHold,
      this.lineHeal,
      this.bloomButton,
    );
    if (__DEV_CHEATS__ && devCallbacks) {
      void import('./devCheats').then(({ DevCheatsPanel: Panel }) => {
        if (this.disposed) return;
        this.devPanel = new Panel(this.panel, devCallbacks);
        if (this.lastDevState) {
          this.devPanel.syncState(this.lastDevState);
        }
      });
    }
    this.container.append(this.panel);
    root.appendChild(this.container);

    // ---------------------------------------------------------------------
    // Pre-allocated 3D wireframe pools
    // ---------------------------------------------------------------------
    this.group = new THREE.Group();
    this.group.name = 'SoulsDebugHitboxes';
    this.group.visible = false;

    const cylinderSlots: CylinderSlot[] = [];
    for (let i = 0; i < CYLINDER_POOL_SIZE; i++) {
      const geometry = new THREE.BufferGeometry();
      const positions = new Float32Array(CYLINDER_MAX_VERTS * 3);
      const attribute = new THREE.BufferAttribute(positions, 3);
      attribute.setUsage(THREE.DynamicDrawUsage);
      geometry.setAttribute('position', attribute);
      geometry.setDrawRange(0, CYLINDER_SEGMENTS * 2);

      const material = new THREE.LineBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.9,
        depthTest: false,
        depthWrite: false,
      });
      material.toneMapped = false;

      const mesh = new THREE.LineSegments(geometry, material);
      mesh.frustumCulled = false;
      mesh.renderOrder = 900 + i;
      mesh.visible = false;
      this.group.add(mesh);
      cylinderSlots.push({ mesh, geometry, material, positions, attribute, colorHex: -1 });
    }
    this.cylinderSlots = cylinderSlots;

    const arcSlots: ArcSlot[] = [];
    for (let i = 0; i < ARC_POOL_SIZE; i++) {
      const geometry = new THREE.BufferGeometry();
      const positions = new Float32Array(ARC_MAX_VERTS * 3);
      const attribute = new THREE.BufferAttribute(positions, 3);
      attribute.setUsage(THREE.DynamicDrawUsage);
      geometry.setAttribute('position', attribute);
      geometry.setDrawRange(0, 0);

      const material = new THREE.LineBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.92,
        depthTest: false,
        depthWrite: false,
      });
      material.toneMapped = false;

      const line = new THREE.Line(geometry, material);
      line.frustumCulled = false;
      line.renderOrder = 920 + i;
      line.visible = false;
      this.group.add(line);
      arcSlots.push({ line, geometry, material, positions, attribute, colorHex: -1 });
    }
    this.arcSlots = arcSlots;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    const next = enabled === true;
    if (next === this.enabled) {
      return;
    }
    this.enabled = next;
    this.panel.hidden = !next;
    this.group.visible = next;
    if (next) {
      this.lineTexts.fill('');
      this.lastBloomText = '';
    }
  }

  toggle(): boolean {
    this.setEnabled(!this.enabled);
    return this.enabled;
  }

  update(snapshot: DebugSnapshot, hitboxes: readonly DebugHitboxDescriptor[]): void {
    if (!this.enabled) {
      return;
    }
    this.updatePanel(snapshot);
    this.updateHitboxes(hitboxes);
  }

  syncDevCheats(state: Readonly<DevCheatState>): void {
    if (!__DEV_CHEATS__) return;
    this.lastDevState = state;
    this.devPanel?.syncState(state);
  }

  handleDevKeyDown(event: KeyboardEvent): boolean {
    if (!__DEV_CHEATS__ || !this.enabled || !this.devPanel) return false;
    return this.devPanel.handleKeyDown(event);
  }

  dispose(): void {
    this.disposed = true;
    this.devPanel?.dispose();
    this.devPanel = null;
    this.abort.abort();
    for (const slot of this.cylinderSlots) {
      slot.geometry.dispose();
      slot.material.dispose();
    }
    for (const slot of this.arcSlots) {
      slot.geometry.dispose();
      slot.material.dispose();
    }
    this.group.clear();
    this.group.removeFromParent();
    this.container.remove();
  }

  private updatePanel(snapshot: DebugSnapshot): void {
    const fps = Math.max(0, Math.round(finiteOr(snapshot.fps, 0)));
    this.writeLine(0, this.lineFps, `FPS: ${fps}`);

    const lights = Math.max(0, Math.round(finiteOr(snapshot.activeDynamicLights, 0)));
    this.writeLine(1, this.lineLights, `Свет: ${lights} / ${MAX_DYNAMIC_LIGHTS}`);
    const warning = lights > MAX_DYNAMIC_LIGHTS;
    if (warning !== this.lightsWarning) {
      this.lightsWarning = warning;
      this.lineLights.classList.toggle('is-warning', warning);
    }

    const px = finiteOr(snapshot.playerPos.x, 0);
    const pz = finiteOr(snapshot.playerPos.z, 0);
    this.writeLine(
      2,
      this.linePlayer,
      `Игрок: ${snapshot.playerState} | ${px.toFixed(2)}, ${pz.toFixed(2)}`,
    );

    const telemetry = snapshot.bossTelemetry;
    this.writeLine(
      3,
      this.lineBoss,
      `Босс: ${telemetry.state} | Фаза ${telemetry.phase} | HP ${formatInt(telemetry.hp)}/${formatInt(
        telemetry.maxHp,
      )} | Poise ${formatInt(telemetry.poise)}/${formatInt(telemetry.maxPoise)}`,
    );

    const attackName = telemetry.activeAttack === null ? '—' : telemetry.activeAttack;
    this.writeLine(
      4,
      this.lineAttack,
      `Атака: ${attackName} | Belt: ${telemetry.beltPhase}`,
    );

    this.writeLine(
      5,
      this.lineHold,
      `RANDOM_HOLD: ${formatFixed(telemetry.currentHoldSec, 2)} с (прошло ${formatFixed(
        telemetry.holdElapsedSec,
        2,
      )} с)`,
    );

    let healText = '—';
    let healState: 'none' | 'triggered' | 'skipped' = 'none';
    const lastHeal = telemetry.lastHealPunish;
    if (lastHeal !== null) {
      const rawFormatted = typeof lastHeal.formatted === 'string' ? lastHeal.formatted.trim() : '';
      healText =
        rawFormatted.length > 0
          ? rawFormatted
          : `Roll: ${formatFixed(lastHeal.roll, 2)} -> ${
              lastHeal.triggered ? 'TRIGGERED' : 'SKIPPED'
            }`;
      healState = lastHeal.triggered ? 'triggered' : 'skipped';
    }
    this.writeLine(6, this.lineHeal, `HEAL_PUNISH: ${healText}`);
    if (healState !== this.renderedHealState) {
      this.renderedHealState = healState;
      this.lineHeal.classList.toggle('is-triggered', healState === 'triggered');
      this.lineHeal.classList.toggle('is-skipped', healState === 'skipped');
    }

    const bloomText = `Bloom: ${snapshot.bloomEnabled ? 'ВКЛ' : 'ВЫКЛ'}`;
    if (bloomText !== this.lastBloomText) {
      this.lastBloomText = bloomText;
      this.bloomButton.textContent = bloomText;
      this.bloomButton.setAttribute('aria-pressed', snapshot.bloomEnabled ? 'true' : 'false');
    }
  }

  private writeLine(index: number, el: HTMLElement, text: string): void {
    if (this.lineTexts[index] !== text) {
      this.lineTexts[index] = text;
      el.textContent = text;
    }
  }

  private updateHitboxes(hitboxes: readonly DebugHitboxDescriptor[]): void {
    let cylinderIndex = 0;
    let arcIndex = 0;

    for (let i = 0; i < hitboxes.length; i++) {
      const hitbox = hitboxes[i];
      if (hitbox.kind === 'cylinder') {
        if (cylinderIndex >= CYLINDER_POOL_SIZE) {
          continue;
        }
        const slot = this.cylinderSlots[cylinderIndex];
        cylinderIndex++;
        this.writeCylinder(slot, hitbox);
      } else if (hitbox.kind === 'arc') {
        if (arcIndex >= ARC_POOL_SIZE) {
          continue;
        }
        const slot = this.arcSlots[arcIndex];
        arcIndex++;
        this.writeArc(slot, hitbox);
      }
    }

    for (let i = cylinderIndex; i < CYLINDER_POOL_SIZE; i++) {
      const slot = this.cylinderSlots[i];
      if (slot.mesh.visible) {
        slot.mesh.visible = false;
      }
    }
    for (let i = arcIndex; i < ARC_POOL_SIZE; i++) {
      const slot = this.arcSlots[i];
      if (slot.line.visible) {
        slot.line.visible = false;
      }
    }
  }

  private writeCylinder(slot: CylinderSlot, hitbox: DebugHitboxDescriptor): void {
    const x = finiteOr(hitbox.x, 0);
    const z = finiteOr(hitbox.z, 0);
    const radius = Math.max(0.05, finiteOr(hitbox.radius, 0.05));
    const height =
      hitbox.height !== undefined ? Math.max(0, finiteOr(hitbox.height, 0)) : 0;
    const positions = slot.positions;
    const baseY = WIRE_BASE_Y;

    let ptr = 0;
    for (let i = 0; i < CYLINDER_SEGMENTS; i++) {
      const a0 = (i / CYLINDER_SEGMENTS) * TAU;
      const a1 = ((i + 1) / CYLINDER_SEGMENTS) * TAU;
      positions[ptr++] = x + Math.cos(a0) * radius;
      positions[ptr++] = baseY;
      positions[ptr++] = z + Math.sin(a0) * radius;
      positions[ptr++] = x + Math.cos(a1) * radius;
      positions[ptr++] = baseY;
      positions[ptr++] = z + Math.sin(a1) * radius;
    }

    let vertexCount = CYLINDER_SEGMENTS * 2;
    if (height > 0.01) {
      const topY = baseY + height;
      for (let i = 0; i < CYLINDER_SEGMENTS; i++) {
        const a0 = (i / CYLINDER_SEGMENTS) * TAU;
        const a1 = ((i + 1) / CYLINDER_SEGMENTS) * TAU;
        positions[ptr++] = x + Math.cos(a0) * radius;
        positions[ptr++] = topY;
        positions[ptr++] = z + Math.sin(a0) * radius;
        positions[ptr++] = x + Math.cos(a1) * radius;
        positions[ptr++] = topY;
        positions[ptr++] = z + Math.sin(a1) * radius;
      }
      for (let r = 0; r < CYLINDER_RIBS; r++) {
        const angle = (r / CYLINDER_RIBS) * TAU;
        const px = x + Math.cos(angle) * radius;
        const pz = z + Math.sin(angle) * radius;
        positions[ptr++] = px;
        positions[ptr++] = baseY;
        positions[ptr++] = pz;
        positions[ptr++] = px;
        positions[ptr++] = topY;
        positions[ptr++] = pz;
      }
      vertexCount = CYLINDER_MAX_VERTS;
    }

    slot.geometry.setDrawRange(0, vertexCount);
    slot.attribute.needsUpdate = true;
    this.applyColor(slot, hitbox.colorHex);
    slot.mesh.visible = true;
  }

  private writeArc(slot: ArcSlot, hitbox: DebugHitboxDescriptor): void {
    const x = finiteOr(hitbox.x, 0);
    const z = finiteOr(hitbox.z, 0);
    const radius = Math.max(0.05, finiteOr(hitbox.radius, 0.05));
    const yaw = finiteOr(hitbox.yaw ?? 0, 0);
    const arcDeg = clampNumber(finiteOr(hitbox.arcDeg ?? 180, 180), 1, 360);
    const arcRad = (arcDeg * Math.PI) / 180;
    const half = arcRad * 0.5;
    const segments = Math.min(
      ARC_MAX_SEGMENTS,
      Math.max(4, Math.ceil((arcRad / TAU) * ARC_MAX_SEGMENTS)),
    );
    const positions = slot.positions;
    const y = WIRE_ARC_Y;

    let ptr = 0;
    positions[ptr++] = x;
    positions[ptr++] = y;
    positions[ptr++] = z;
    for (let i = 0; i <= segments; i++) {
      const angle = yaw - half + (arcRad * i) / segments;
      positions[ptr++] = x + Math.sin(angle) * radius;
      positions[ptr++] = y;
      positions[ptr++] = z + Math.cos(angle) * radius;
    }
    positions[ptr++] = x;
    positions[ptr++] = y;
    positions[ptr++] = z;

    slot.geometry.setDrawRange(0, segments + 3);
    slot.attribute.needsUpdate = true;
    this.applyColor(slot, hitbox.colorHex);
    slot.line.visible = true;
  }

  private applyColor(
    slot: CylinderSlot | ArcSlot,
    colorHex: number,
  ): void {
    const color = normalizeColorHex(colorHex, 0xffffff);
    if (slot.colorHex !== color) {
      slot.colorHex = color;
      slot.material.color.setHex(color);
    }
  }
}
