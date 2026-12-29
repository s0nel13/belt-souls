import { PLAYER_CONSTANTS } from './constants';
import type { WeaponId } from './types';

/**
 * Buffered player actions. `InputBuffer` is pure TypeScript and runs in Node;
 * `InputManager` owns browser keyboard/mouse + Pointer Lock listeners.
 */

export type InputAction = 'ROLL' | 'ATTACK_LIGHT' | 'ATTACK_HEAVY' | 'HEAL';

interface BufferedEntry {
  action: InputAction;
  remainingSec: number;
}

const MAX_BUFFERED_ENTRIES = 6;

/**
 * Timestamp-free, update-driven input buffer. Each entry lives for `windowSec`
 * seconds of simulated time; `consume` only removes an allowed action so a
 * disallowed button press remains available for a later state.
 */
export class InputBuffer {
  readonly windowSec: number;
  private readonly entries: BufferedEntry[] = [];

  constructor(windowSec: number = PLAYER_CONSTANTS.INPUT_BUFFER_SEC) {
    const safe =
      Number.isFinite(windowSec) && windowSec > 0
        ? windowSec
        : PLAYER_CONSTANTS.INPUT_BUFFER_SEC;
    this.windowSec = safe;
  }

  push(action: InputAction): void {
    this.pruneExpired();
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (entry && entry.action === action) {
        entry.remainingSec = this.windowSec;
        return;
      }
    }
    if (this.entries.length >= MAX_BUFFERED_ENTRIES) {
      this.entries.shift();
    }
    this.entries.push({ action, remainingSec: this.windowSec });
  }

  update(dt: number): void {
    if (!Number.isFinite(dt) || dt <= 0) return;
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (entry) entry.remainingSec -= dt;
    }
    this.pruneExpired();
  }

  consume(allowed: readonly InputAction[]): InputAction | null {
    this.pruneExpired();
    if (allowed.length === 0) return null;
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (!entry) continue;
      for (let j = 0; j < allowed.length; j++) {
        if (allowed[j] === entry.action) {
          this.entries.splice(i, 1);
          return entry.action;
        }
      }
    }
    return null;
  }

  peek(): InputAction | null {
    this.pruneExpired();
    const first = this.entries[0];
    return first ? first.action : null;
  }

  clear(): void {
    this.entries.length = 0;
  }

  private pruneExpired(): void {
    let write = 0;
    for (let read = 0; read < this.entries.length; read++) {
      const entry = this.entries[read];
      if (entry && entry.remainingSec > 0) {
        this.entries[write] = entry;
        write++;
      }
    }
    this.entries.length = write;
  }
}

const POINTER_SENSITIVITY_PIXELS = 1;

/**
 * Browser keyboard/mouse input with pointer lock. Listeners are only attached
 * by `attach(canvas, ...)`, so constructing this class in Node is safe.
 */
export class InputManager {
  readonly buffer: InputBuffer;

  private readonly keysDown = new Set<string>();
  private readonly moveAxesOut = { x: 0, y: 0 };
  private readonly mouseDeltaOut = { dx: 0, dy: 0 };

  private canvas: HTMLCanvasElement | null = null;
  private onPointerLockChangeCb: ((locked: boolean) => void) | null = null;
  private listenersAttached = false;
  private pointerLocked = false;

  private mouseDx = 0;
  private mouseDy = 0;
  private interactQueued = false;
  private lockOnQueued = false;
  private debugQueued = false;
  private weaponSwapQueued: WeaponId | null = null;

  constructor(bufferWindowSec: number = PLAYER_CONSTANTS.INPUT_BUFFER_SEC) {
    this.buffer = new InputBuffer(bufferWindowSec);
  }

  attach(canvas: HTMLCanvasElement, onPointerLockChange?: (locked: boolean) => void): void {
    this.detachListeners();
    this.canvas = canvas;
    this.onPointerLockChangeCb = onPointerLockChange ?? null;
    this.pointerLocked =
      typeof document !== 'undefined' && document.pointerLockElement === canvas;

    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this.handleKeyDown);
      window.addEventListener('keyup', this.handleKeyUp);
      window.addEventListener('blur', this.handleBlur);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('mousemove', this.handleMouseMove);
      document.addEventListener('pointerlockchange', this.handlePointerLockChange);
      document.addEventListener('pointerlockerror', this.handlePointerLockError);
    }
    canvas.addEventListener('mousedown', this.handleMouseDown);
    canvas.addEventListener('contextmenu', this.handleContextMenu);
    this.listenersAttached = true;
  }

  requestPointerLock(): void {
    const canvas = this.canvas;
    if (!canvas) return;
    if (typeof document !== 'undefined' && document.pointerLockElement === canvas) {
      this.pointerLocked = true;
      return;
    }
    try {
      const result: unknown = canvas.requestPointerLock();
      if (result instanceof Promise) {
        result.catch(() => {
          /* Pointer lock can reject without a user gesture; ignore. */
        });
      }
    } catch {
      /* Ignore unavailable pointer lock (headless / insecure context). */
    }
  }

  exitPointerLock(): void {
    if (typeof document === 'undefined') return;
    try {
      if (document.pointerLockElement) {
        document.exitPointerLock();
      }
    } catch {
      /* Ignore. */
    }
  }

  isPointerLocked(): boolean {
    return this.pointerLocked;
  }

  getMoveAxes(): { x: number; y: number } {
    let x = 0;
    let y = 0;
    if (this.keysDown.has('KeyD')) x += 1;
    if (this.keysDown.has('KeyA')) x -= 1;
    if (this.keysDown.has('KeyW')) y += 1;
    if (this.keysDown.has('KeyS')) y -= 1;
    this.moveAxesOut.x = Number.isFinite(x) ? x : 0;
    this.moveAxesOut.y = Number.isFinite(y) ? y : 0;
    return this.moveAxesOut;
  }

  isSprinting(): boolean {
    return this.keysDown.has('ShiftLeft') || this.keysDown.has('ShiftRight');
  }

  /** Advance the buffered action timers. Player.update calls this once per frame. */
  update(dt: number): void {
    this.buffer.update(dt);
  }

  pushAction(action: InputAction): void {
    this.buffer.push(action);
  }

  consumeBufferedAction(allowed: readonly InputAction[]): InputAction | null {
    return this.buffer.consume(allowed);
  }

  peekBufferedAction(): InputAction | null {
    return this.buffer.peek();
  }

  consumeInteract(): boolean {
    const value = this.interactQueued;
    this.interactQueued = false;
    return value;
  }

  consumeWeaponSwap(): WeaponId | null {
    const value = this.weaponSwapQueued;
    this.weaponSwapQueued = null;
    return value;
  }

  consumeLockOnToggle(): boolean {
    const value = this.lockOnQueued;
    this.lockOnQueued = false;
    return value;
  }

  consumeDebugToggle(): boolean {
    const value = this.debugQueued;
    this.debugQueued = false;
    return value;
  }

  consumeMouseDelta(): { dx: number; dy: number } {
    this.mouseDeltaOut.dx = this.mouseDx * POINTER_SENSITIVITY_PIXELS;
    this.mouseDeltaOut.dy = this.mouseDy * POINTER_SENSITIVITY_PIXELS;
    this.mouseDx = 0;
    this.mouseDy = 0;
    return this.mouseDeltaOut;
  }

  reset(): void {
    this.keysDown.clear();
    this.buffer.clear();
    this.mouseDx = 0;
    this.mouseDy = 0;
    this.interactQueued = false;
    this.lockOnQueued = false;
    this.debugQueued = false;
    this.weaponSwapQueued = null;
  }

  dispose(): void {
    this.detachListeners();
    this.reset();
    this.canvas = null;
    this.onPointerLockChangeCb = null;
    this.pointerLocked = false;
  }

  private detachListeners(): void {
    if (!this.listenersAttached) return;
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.handleKeyDown);
      window.removeEventListener('keyup', this.handleKeyUp);
      window.removeEventListener('blur', this.handleBlur);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('mousemove', this.handleMouseMove);
      document.removeEventListener('pointerlockchange', this.handlePointerLockChange);
      document.removeEventListener('pointerlockerror', this.handlePointerLockError);
    }
    if (this.canvas) {
      this.canvas.removeEventListener('mousedown', this.handleMouseDown);
      this.canvas.removeEventListener('contextmenu', this.handleContextMenu);
    }
    this.listenersAttached = false;
  }

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    this.keysDown.add(event.code);
    if (event.repeat) return;

    switch (event.code) {
      case 'Space':
        event.preventDefault();
        this.buffer.push('ROLL');
        break;
      case 'KeyR':
        this.buffer.push('HEAL');
        break;
      case 'KeyE':
        this.interactQueued = true;
        break;
      case 'Digit1':
        this.weaponSwapQueued = 'sword';
        break;
      case 'Digit2':
        this.weaponSwapQueued = 'hammer';
        break;
      case 'Tab':
        event.preventDefault();
        this.lockOnQueued = true;
        break;
      case 'F1':
        event.preventDefault();
        this.debugQueued = true;
        break;
      default:
        break;
    }
  };

  private readonly handleKeyUp = (event: KeyboardEvent): void => {
    this.keysDown.delete(event.code);
  };

  private readonly handleBlur = (): void => {
    this.keysDown.clear();
  };

  private readonly handleMouseDown = (event: MouseEvent): void => {
    if (!this.pointerLocked) {
      // Silently re-acquire Pointer Lock if Chromium's post-Esc cooldown rejected
      // the lock request made from the Pause menu button click.
      this.requestPointerLock();
    }
    if (event.button === 0) {
      this.buffer.push('ATTACK_LIGHT');
    } else if (event.button === 1) {
      event.preventDefault();
      this.lockOnQueued = true;
    } else if (event.button === 2) {
      event.preventDefault();
      this.buffer.push('ATTACK_HEAVY');
    }
  };

  private readonly handleContextMenu = (event: MouseEvent): void => {
    event.preventDefault();
  };

  private readonly handleMouseMove = (event: MouseEvent): void => {
    if (!this.pointerLocked) return;
    const dx = Number.isFinite(event.movementX) ? event.movementX : 0;
    const dy = Number.isFinite(event.movementY) ? event.movementY : 0;
    this.mouseDx += dx;
    this.mouseDy += dy;
    if (Math.abs(this.mouseDx) > 1e5) this.mouseDx = 0;
    if (Math.abs(this.mouseDy) > 1e5) this.mouseDy = 0;
  };

  private readonly handlePointerLockChange = (): void => {
    const prevLocked = this.pointerLocked;
    const locked = typeof document !== 'undefined' && document.pointerLockElement === this.canvas;
    this.pointerLocked = locked;
    // Only notify on real lock transitions (e.g. true -> false when pressing Esc
    // in gameplay), never on redundant false -> false events.
    if (locked !== prevLocked && this.onPointerLockChangeCb) {
      this.onPointerLockChangeCb(locked);
    }
  };

  private readonly handlePointerLockError = (): void => {
    // A failed requestPointerLock (e.g. Chromium's ~1.3 s post-Esc cooldown when
    // clicking Resume or Reset at Bonfire) must NOT simulate exiting an active
    // lock and re-open the Pause menu.
    this.pointerLocked =
      typeof document !== 'undefined' && document.pointerLockElement === this.canvas;
  };
}
