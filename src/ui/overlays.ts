import type { GamePhase, SettingsState } from '../core/types';

export interface OverlayCallbacks {
  readonly onStartGame: () => void;
  readonly onResume: () => void;
  readonly onRestart: () => void;
  readonly onSettingsChange: (patch: Partial<SettingsState>) => void;
}

interface ControlRow {
  readonly keys: string;
  readonly action: string;
}

const CONTROL_ROWS: readonly ControlRow[] = Object.freeze([
  Object.freeze({ keys: 'WASD', action: 'движение' }),
  Object.freeze({ keys: 'Shift', action: 'бег' }),
  Object.freeze({ keys: 'Space', action: 'перекат' }),
  Object.freeze({ keys: 'ЛКМ / ПКМ', action: 'лёгкая / сильная атака' }),
  Object.freeze({ keys: 'R', action: 'фляга лечения' }),
  Object.freeze({ keys: '1 / 2', action: 'смена оружия' }),
  Object.freeze({ keys: 'Tab / СКМ', action: 'захват цели' }),
  Object.freeze({ keys: 'E', action: 'взаимодействие' }),
  Object.freeze({ keys: 'Esc', action: 'пауза' }),
  Object.freeze({ keys: 'F1', action: 'отладка' }),
]);

const VOLUME_MIN = 0;
const VOLUME_MAX = 1;
const SENSITIVITY_MIN = 0.3;
const SENSITIVITY_MAX = 2.5;

function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== undefined) {
    el.textContent = text;
  }
  return el;
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return value < min ? min : value > max ? max : value;
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function formatVolume(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function formatSensitivity(value: number): string {
  return value.toFixed(2);
}

/**
 * Russian title / pause menus with live settings, plus the classic English
 * `YOU DIED` and `VICTORY ACHIEVED` cinematic banners.
 */
export class GameOverlays {
  private readonly container: HTMLDivElement;
  private readonly titleScreen: HTMLElement;
  private readonly pausedScreen: HTMLElement;
  private readonly diedScreen: HTMLElement;
  private readonly victoryScreen: HTMLElement;

  private readonly bloomCheckbox: HTMLInputElement;
  private readonly mutedCheckbox: HTMLInputElement;
  private readonly volumeInput: HTMLInputElement;
  private readonly volumeValue: HTMLSpanElement;
  private readonly sensitivityInput: HTMLInputElement;
  private readonly sensitivityValue: HTMLSpanElement;

  private readonly abort = new AbortController();

  private phase: GamePhase | null = null;
  private lastBloom: boolean | null = null;
  private lastMuted: boolean | null = null;
  private lastVolume = Number.NaN;
  private lastSensitivity = Number.NaN;

  constructor(root: HTMLElement, callbacks: OverlayCallbacks) {
    const signal = this.abort.signal;
    this.container = createEl('div', 'souls-overlays');

    // ---------------------------------------------------------------------
    // TITLE screen (click anywhere or on the button to start)
    // ---------------------------------------------------------------------
    this.titleScreen = createEl('section', 'overlay overlay--title');
    this.titleScreen.setAttribute('aria-label', 'Главное меню');

    const titlePanel = createEl('div', 'overlay__panel overlay__panel--title');
    const titleHeading = createEl('h1', 'game-title', 'Дорога к Боссу с Ремнём');
    const titleDivider = createEl('div', 'overlay__divider');
    titleDivider.setAttribute('aria-hidden', 'true');

    const controlsCard = createEl('div', 'controls-card');
    for (const row of CONTROL_ROWS) {
      const rowEl = createEl('div', 'controls-card__row');
      const keyEl = createEl('kbd', 'controls-card__key', row.keys);
      const actionEl = createEl('span', 'controls-card__action', row.action);
      rowEl.append(keyEl, actionEl);
      controlsCard.append(rowEl);
    }

    const startButton = createEl('button', 'souls-btn souls-btn--primary', 'Начать путь');
    startButton.type = 'button';

    titlePanel.append(titleHeading, titleDivider, controlsCard, startButton);
    this.titleScreen.append(titlePanel);

    this.titleScreen.addEventListener(
      'click',
      () => {
        if (this.phase === 'TITLE') {
          callbacks.onStartGame();
        }
      },
      { signal },
    );

    // ---------------------------------------------------------------------
    // PAUSED screen
    // ---------------------------------------------------------------------
    this.pausedScreen = createEl('section', 'overlay overlay--paused');
    this.pausedScreen.setAttribute('aria-label', 'Пауза');

    const pausePanel = createEl('div', 'overlay__panel overlay__panel--paused');
    const pauseHeading = createEl('h2', 'overlay__heading', 'Пауза');
    const pauseDivider = createEl('div', 'overlay__divider');
    pauseDivider.setAttribute('aria-hidden', 'true');

    const pauseActions = createEl('div', 'overlay__actions');
    const resumeButton = createEl('button', 'souls-btn souls-btn--primary', 'Продолжить');
    resumeButton.type = 'button';
    const pauseRestartButton = createEl('button', 'souls-btn', 'Сбросить у костра');
    pauseRestartButton.type = 'button';
    pauseActions.append(resumeButton, pauseRestartButton);

    resumeButton.addEventListener(
      'click',
      () => {
        callbacks.onResume();
      },
      { signal },
    );
    pauseRestartButton.addEventListener(
      'click',
      () => {
        callbacks.onRestart();
      },
      { signal },
    );

    const settingsFieldset = createEl('fieldset', 'settings');
    const settingsLegend = createEl('legend', 'settings__legend', 'Настройки');
    settingsFieldset.append(settingsLegend);

    // HDR Bloom checkbox
    const bloomRow = createEl('label', 'setting setting--toggle');
    const bloomLabel = createEl('span', 'setting__label', 'HDR Bloom');
    this.bloomCheckbox = createEl('input', 'souls-checkbox');
    this.bloomCheckbox.type = 'checkbox';
    this.bloomCheckbox.setAttribute('data-setting', 'bloomEnabled');
    bloomRow.append(bloomLabel, this.bloomCheckbox);
    this.bloomCheckbox.addEventListener(
      'change',
      () => {
        const checked = this.bloomCheckbox.checked;
        this.lastBloom = checked;
        callbacks.onSettingsChange({ bloomEnabled: checked });
      },
      { signal },
    );

    // Mute checkbox
    const mutedRow = createEl('label', 'setting setting--toggle');
    const mutedLabel = createEl('span', 'setting__label', 'Без звука');
    this.mutedCheckbox = createEl('input', 'souls-checkbox');
    this.mutedCheckbox.type = 'checkbox';
    this.mutedCheckbox.setAttribute('data-setting', 'muted');
    mutedRow.append(mutedLabel, this.mutedCheckbox);
    this.mutedCheckbox.addEventListener(
      'change',
      () => {
        const checked = this.mutedCheckbox.checked;
        this.lastMuted = checked;
        callbacks.onSettingsChange({ muted: checked });
      },
      { signal },
    );

    // Master volume slider
    const volumeRow = createEl('label', 'setting');
    const volumeHead = createEl('span', 'setting__head');
    const volumeLabel = createEl('span', 'setting__label', 'Громкость');
    this.volumeValue = createEl('span', 'setting__value', '70%');
    volumeHead.append(volumeLabel, this.volumeValue);
    this.volumeInput = createEl('input', 'souls-range');
    this.volumeInput.type = 'range';
    this.volumeInput.min = String(VOLUME_MIN);
    this.volumeInput.max = String(VOLUME_MAX);
    this.volumeInput.step = '0.01';
    this.volumeInput.value = '0.7';
    this.volumeInput.setAttribute('aria-label', 'Громкость');
    this.volumeInput.setAttribute('data-setting', 'masterVolume');
    volumeRow.append(volumeHead, this.volumeInput);
    this.volumeInput.addEventListener(
      'input',
      () => {
        const raw = Number.parseFloat(this.volumeInput.value);
        const value = clampNumber(finiteOr(raw, 0), VOLUME_MIN, VOLUME_MAX);
        this.lastVolume = value;
        this.volumeValue.textContent = formatVolume(value);
        callbacks.onSettingsChange({ masterVolume: value });
      },
      { signal },
    );

    // Mouse sensitivity slider
    const sensitivityRow = createEl('label', 'setting');
    const sensitivityHead = createEl('span', 'setting__head');
    const sensitivityLabel = createEl('span', 'setting__label', 'Чувствительность мыши');
    this.sensitivityValue = createEl('span', 'setting__value', '1.00');
    sensitivityHead.append(sensitivityLabel, this.sensitivityValue);
    this.sensitivityInput = createEl('input', 'souls-range');
    this.sensitivityInput.type = 'range';
    this.sensitivityInput.min = String(SENSITIVITY_MIN);
    this.sensitivityInput.max = String(SENSITIVITY_MAX);
    this.sensitivityInput.step = '0.01';
    this.sensitivityInput.value = '1';
    this.sensitivityInput.setAttribute('aria-label', 'Чувствительность мыши');
    this.sensitivityInput.setAttribute('data-setting', 'mouseSensitivity');
    sensitivityRow.append(sensitivityHead, this.sensitivityInput);
    this.sensitivityInput.addEventListener(
      'input',
      () => {
        const raw = Number.parseFloat(this.sensitivityInput.value);
        const value = clampNumber(finiteOr(raw, 1), SENSITIVITY_MIN, SENSITIVITY_MAX);
        this.lastSensitivity = value;
        this.sensitivityValue.textContent = formatSensitivity(value);
        callbacks.onSettingsChange({ mouseSensitivity: value });
      },
      { signal },
    );

    settingsFieldset.append(bloomRow, mutedRow, volumeRow, sensitivityRow);
    pausePanel.append(pauseHeading, pauseDivider, pauseActions, settingsFieldset);
    this.pausedScreen.append(pausePanel);

    // ---------------------------------------------------------------------
    // YOU DIED banner
    // ---------------------------------------------------------------------
    this.diedScreen = createEl('section', 'overlay overlay--died');
    this.diedScreen.setAttribute('aria-label', 'Вы погибли');

    const diedBanner = createEl('div', 'banner banner--died');
    const diedTitle = createEl('h2', 'banner__title', 'YOU DIED');
    diedBanner.append(diedTitle);

    const reviveButton = createEl('button', 'souls-btn souls-btn--primary', 'Возродиться у костра');
    reviveButton.type = 'button';
    reviveButton.addEventListener(
      'click',
      () => {
        callbacks.onRestart();
      },
      { signal },
    );
    this.diedScreen.append(diedBanner, reviveButton);

    // ---------------------------------------------------------------------
    // VICTORY banner
    // ---------------------------------------------------------------------
    this.victoryScreen = createEl('section', 'overlay overlay--victory');
    this.victoryScreen.setAttribute('aria-label', 'Победа');

    const victoryBanner = createEl('div', 'banner banner--victory');
    const victoryTitle = createEl('h2', 'banner__title', 'VICTORY ACHIEVED');
    const victorySubtitle = createEl('p', 'banner__subtitle', 'Надзиратель повержен');
    victoryBanner.append(victoryTitle, victorySubtitle);

    const replayButton = createEl('button', 'souls-btn souls-btn--primary', 'Пройти снова');
    replayButton.type = 'button';
    replayButton.addEventListener(
      'click',
      () => {
        callbacks.onRestart();
      },
      { signal },
    );
    this.victoryScreen.append(victoryBanner, replayButton);

    this.container.append(
      this.titleScreen,
      this.pausedScreen,
      this.diedScreen,
      this.victoryScreen,
    );
    root.appendChild(this.container);

    this.phase = 'TITLE';
    this.applyPhase();
  }

  setPhase(phase: GamePhase): void {
    if (phase === this.phase) {
      return;
    }
    this.phase = phase;
    this.applyPhase();
  }

  syncSettings(settings: SettingsState): void {
    const bloom = settings.bloomEnabled === true;
    if (bloom !== this.lastBloom) {
      this.lastBloom = bloom;
      this.bloomCheckbox.checked = bloom;
    }

    const muted = settings.muted === true;
    if (muted !== this.lastMuted) {
      this.lastMuted = muted;
      this.mutedCheckbox.checked = muted;
    }

    const volume = clampNumber(
      finiteOr(settings.masterVolume, 0.7),
      VOLUME_MIN,
      VOLUME_MAX,
    );
    const volumeRounded = Math.round(volume * 100) / 100;
    if (volumeRounded !== this.lastVolume) {
      this.lastVolume = volumeRounded;
      this.volumeInput.value = volumeRounded.toFixed(2);
      this.volumeValue.textContent = formatVolume(volumeRounded);
    }

    const sensitivity = clampNumber(
      finiteOr(settings.mouseSensitivity, 1),
      SENSITIVITY_MIN,
      SENSITIVITY_MAX,
    );
    const sensitivityRounded = Math.round(sensitivity * 100) / 100;
    if (sensitivityRounded !== this.lastSensitivity) {
      this.lastSensitivity = sensitivityRounded;
      this.sensitivityInput.value = sensitivityRounded.toFixed(2);
      this.sensitivityValue.textContent = formatSensitivity(sensitivityRounded);
    }
  }

  dispose(): void {
    this.abort.abort();
    this.container.remove();
  }

  private applyPhase(): void {
    this.titleScreen.hidden = this.phase !== 'TITLE';
    this.pausedScreen.hidden = this.phase !== 'PAUSED';
    this.diedScreen.hidden = this.phase !== 'YOU_DIED';
    this.victoryScreen.hidden = this.phase !== 'VICTORY';
  }
}
