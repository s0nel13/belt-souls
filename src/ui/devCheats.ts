import './devCheats.css';

/**
 * Isolated developer cheat controls mounted inside the F1 DebugOverlay.
 *
 * COMPILE-TIME GATED:
 * Controlled exclusively by `__DEV_CHEATS__` defined in `vite.config.ts`
 * (`process.env.MOYSOULS_DEV_CHEATS === '1'`).
 * - Default `npm run dev` & `npm run build`: `__DEV_CHEATS__ === false`, so this
 *   entire module and `devCheats.css` are dead-code eliminated out of `dist/` and
 *   cannot be re-enabled from the browser.
 * - Restore locally anytime with: `npm run dev:cheats` (or `npm run build:cheats`).
 */

export const DEV_CHEATS_ENABLED = __DEV_CHEATS__;

export interface DevCheatState {
  godMode: boolean;
  infiniteStamina: boolean;
  oneShotMode: boolean;
  bypassFogLock: boolean;
}

export interface DevCheatCallbacks {
  readonly onToggleGodMode: () => void;
  readonly onToggleInfiniteStamina: () => void;
  readonly onToggleOneShot: () => void;
  readonly onFullHeal: () => void;
  readonly onTeleportToFog: () => void;
  readonly onBossPhase2: () => void;
  readonly onKillMobs: () => void;
  readonly onToggleBypassFogLock: () => void;
}

export function createDefaultDevCheatState(): DevCheatState {
  return {
    godMode: false,
    infiniteStamina: false,
    oneShotMode: false,
    bypassFogLock: false,
  };
}

export class DevCheatsPanel {
  private readonly root: HTMLDivElement;
  private readonly godBtn: HTMLButtonElement;
  private readonly stamBtn: HTMLButtonElement;
  private readonly dmgBtn: HTMLButtonElement;
  private readonly fogBypassBtn: HTMLButtonElement;
  private readonly callbacks: DevCheatCallbacks;
  private readonly abort = new AbortController();

  constructor(parent: HTMLElement, callbacks: DevCheatCallbacks) {
    this.callbacks = callbacks;
    this.root = document.createElement('div');
    this.root.className = 'souls-debug__dev';

    const header = document.createElement('div');
    header.className = 'souls-debug__dev-title';
    header.textContent = 'DEV-ИНСТРУМЕНТЫ (Esc — курсор, или F2–F10)';

    const grid = document.createElement('div');
    grid.className = 'souls-debug__dev-grid';

    this.godBtn = this.makeButton('[F2] Бессмертие: ВЫКЛ', () => callbacks.onToggleGodMode());
    this.stamBtn = this.makeButton('[F3] Беск. стамина: ВЫКЛ', () =>
      callbacks.onToggleInfiniteStamina(),
    );
    this.dmgBtn = this.makeButton('[F4] 10x урон: ВЫКЛ', () => callbacks.onToggleOneShot());
    this.fogBypassBtn = this.makeButton('[F10] Обход тумана: ВЫКЛ', () =>
      callbacks.onToggleBypassFogLock(),
    );
    const healBtn = this.makeButton('[F6] Полный хил + фляги', () => callbacks.onFullHeal());
    const tpBtn = this.makeButton('[F7] ТП к туману', () => callbacks.onTeleportToFog());
    const phase2Btn = this.makeButton('[F8] Босс → Фаза II', () => callbacks.onBossPhase2());
    const killMobsBtn = this.makeButton('[F9] Убить всех мобов', () => callbacks.onKillMobs());

    grid.append(
      this.godBtn,
      this.stamBtn,
      this.dmgBtn,
      healBtn,
      tpBtn,
      phase2Btn,
      killMobsBtn,
      this.fogBypassBtn,
    );
    this.root.append(header, grid);
    parent.appendChild(this.root);
  }

  private makeButton(label: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'souls-debug__dev-btn';
    btn.textContent = label;
    btn.addEventListener(
      'click',
      (event) => {
        event.stopPropagation();
        onClick();
        btn.blur();
      },
      { signal: this.abort.signal },
    );
    return btn;
  }

  syncState(state: Readonly<DevCheatState>): void {
    this.updateToggleButton(this.godBtn, '[F2] Бессмертие', state.godMode);
    this.updateToggleButton(this.stamBtn, '[F3] Беск. стамина', state.infiniteStamina);
    this.updateToggleButton(this.dmgBtn, '[F4] 10x урон', state.oneShotMode);
    this.updateToggleButton(this.fogBypassBtn, '[F10] Обход тумана', state.bypassFogLock);
  }

  private updateToggleButton(btn: HTMLButtonElement, prefix: string, active: boolean): void {
    const nextText = `${prefix}: ${active ? 'ВКЛ' : 'ВЫКЛ'}`;
    if (btn.textContent !== nextText) {
      btn.textContent = nextText;
    }
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }

  handleKeyDown(event: KeyboardEvent): boolean {
    if (!__DEV_CHEATS__ || event.repeat) return false;
    switch (event.code) {
      case 'F2':
        event.preventDefault();
        this.callbacks.onToggleGodMode();
        return true;
      case 'F3':
        event.preventDefault();
        this.callbacks.onToggleInfiniteStamina();
        return true;
      case 'F4':
        event.preventDefault();
        this.callbacks.onToggleOneShot();
        return true;
      case 'F6':
        event.preventDefault();
        this.callbacks.onFullHeal();
        return true;
      case 'F7':
        event.preventDefault();
        this.callbacks.onTeleportToFog();
        return true;
      case 'F8':
        event.preventDefault();
        this.callbacks.onBossPhase2();
        return true;
      case 'F9':
        event.preventDefault();
        this.callbacks.onKillMobs();
        return true;
      case 'F10':
        event.preventDefault();
        this.callbacks.onToggleBypassFogLock();
        return true;
      default:
        return false;
    }
  }

  dispose(): void {
    this.abort.abort();
    this.root.remove();
  }
}
