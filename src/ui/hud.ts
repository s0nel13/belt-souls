/// <reference types="vite/client" />
import { clamp, clampDelta, WEAPON_CONFIGS } from '../core/constants';
import type { HudSnapshot, InteractableKind } from '../core/types';
import './styles.css';

const INTERACT_FALLBACK: Readonly<Record<InteractableKind, string>> = Object.freeze({
  bonfire: 'Отдохнуть у костра',
  weapon_rack: 'Сменить оружие',
  fog_gate: 'Войти в туман',
  summoner: 'Призвать фантома',
});

const BOSS_DEFAULT_NAME = 'Надзиратель';
const HP_TRAIL_HOLD_SEC = 0.32;
const HP_TRAIL_DRAIN_PER_SEC = 0.45;

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function finitePositive(value: number, fallback: number): number {
  const safe = finiteOr(value, fallback);
  return safe > 0 ? safe : fallback;
}

function createDiv(className: string): HTMLDivElement {
  const el = document.createElement('div');
  el.className = className;
  return el;
}

function createSpan(className: string, text?: string): HTMLSpanElement {
  const el = document.createElement('span');
  el.className = className;
  if (text !== undefined) {
    el.textContent = text;
  }
  return el;
}

/**
 * Minimalist dark-fantasy Souls HUD mounted on top of the WebGL canvas.
 * All layers use `pointer-events: none` so Pointer Lock never gets blocked.
 */
export class SoulsHud {
  private readonly container: HTMLDivElement;
  private readonly hpFill: HTMLDivElement;
  private readonly hpTrail: HTMLDivElement;
  private readonly hpValue: HTMLSpanElement;
  private readonly staminaFill: HTMLDivElement;
  private readonly weaponKey: HTMLSpanElement;
  private readonly weaponLabel: HTMLSpanElement;
  private readonly estusSlot: HTMLDivElement;
  private readonly estusLabel: HTMLSpanElement;
  private readonly soulsValue: HTMLSpanElement;
  private readonly interactPrompt: HTMLDivElement;
  private readonly interactKey: HTMLSpanElement;
  private readonly interactLabel: HTMLSpanElement;
  private readonly hintToast: HTMLDivElement;
  private readonly bossBar: HTMLDivElement;
  private readonly bossName: HTMLSpanElement;
  private readonly bossPhase: HTMLSpanElement;
  private readonly bossFill: HTMLDivElement;
  private readonly lockOn: HTMLDivElement;

  private explicitVisible = true;
  private phaseVisible = true;

  private trailRatio = 1;
  private previousHpRatio = 1;
  private trailHoldSec = 0;

  private renderedHpRatio = -1;
  private renderedTrailRatio = -1;
  private renderedStaminaRatio = -1;
  private renderedBossRatio = -1;
  private renderedHpText = '';
  private lastWeaponKey = '';
  private lastWeaponLabel = '';
  private lastEstusText = '';
  private estusEmpty = false;
  private lastSoulsText = '';
  private lastPromptText = '';
  private promptVisible = false;
  private promptLocked = false;
  private lastHintText = '';
  private hintVisible = false;
  private bossVisible = false;
  private bossPhaseTwo = false;
  private lastBossName = '';
  private lockVisible = false;
  private lastLockX = Number.NaN;
  private lastLockY = Number.NaN;

  constructor(root: HTMLElement) {
    this.container = createDiv('souls-hud');

    // ---------------------------------------------------------------------
    // Top-left: vitals, quick slots
    // ---------------------------------------------------------------------
    const vitals = createDiv('souls-hud__vitals');

    const hpRow = createDiv('vitals-row');
    const hpLabel = createSpan('vitals-row__label', 'Жизнь');
    this.hpValue = createSpan('vitals-row__value', '100 / 100');
    hpRow.append(hpLabel, this.hpValue);

    const hpMeter = createDiv('meter meter--hp');
    this.hpTrail = createDiv('meter__trail');
    this.hpFill = createDiv('meter__fill');
    hpMeter.append(this.hpTrail, this.hpFill);

    const staminaMeter = createDiv('meter meter--stamina');
    staminaMeter.setAttribute('aria-label', 'Выносливость');
    this.staminaFill = createDiv('meter__fill');
    staminaMeter.append(this.staminaFill);

    const quickSlots = createDiv('quick-slots');

    const weaponSlot = createDiv('quick-slot quick-slot--weapon');
    this.weaponKey = createSpan('quick-slot__key', '[1]');
    this.weaponLabel = createSpan('quick-slot__label', WEAPON_CONFIGS.sword.nameRu);
    weaponSlot.append(this.weaponKey, this.weaponLabel);

    this.estusSlot = createDiv('quick-slot quick-slot--estus');
    const estusKey = createSpan('quick-slot__key', '[R]');
    this.estusLabel = createSpan('quick-slot__label', 'Фляга: 3 / 3');
    this.estusSlot.append(estusKey, this.estusLabel);

    quickSlots.append(weaponSlot, this.estusSlot);
    vitals.append(hpRow, hpMeter, staminaMeter, quickSlots);

    // ---------------------------------------------------------------------
    // Bottom-right: souls counter
    // ---------------------------------------------------------------------
    const soulsCounter = createDiv('souls-hud__souls');
    const soulsLabel = createSpan('souls-counter__label', 'Души');
    this.soulsValue = createSpan('souls-counter__value', '0');
    soulsCounter.append(soulsLabel, this.soulsValue);

    // ---------------------------------------------------------------------
    // Bottom-center: interaction prompt + boss HP bar
    // ---------------------------------------------------------------------
    const bottom = createDiv('souls-hud__bottom');

    this.interactPrompt = createDiv('interact-prompt');
    this.interactPrompt.hidden = true;
    this.interactKey = createSpan('interact-prompt__key', '[E]');
    this.interactLabel = createSpan('interact-prompt__text', '');
    this.interactPrompt.append(this.interactKey, this.interactLabel);

    this.bossBar = createDiv('boss-bar');
    this.bossBar.hidden = true;

    const bossHeader = createDiv('boss-bar__header');
    this.bossName = createSpan('boss-bar__name', BOSS_DEFAULT_NAME);
    this.bossPhase = createSpan('boss-bar__phase', 'ФАЗА II');
    this.bossPhase.hidden = true;
    bossHeader.append(this.bossName, this.bossPhase);

    const bossTrack = createDiv('boss-bar__track');
    this.bossFill = createDiv('boss-bar__fill');
    bossTrack.append(this.bossFill);

    this.bossBar.append(bossHeader, bossTrack);
    bottom.append(this.interactPrompt, this.bossBar);

    // ---------------------------------------------------------------------
    // Hint toast (upper-center dark-fantasy banner)
    // ---------------------------------------------------------------------
    this.hintToast = createDiv('souls-hint');
    this.hintToast.setAttribute('role', 'status');
    this.hintToast.setAttribute('aria-live', 'polite');
    this.hintToast.hidden = true;

    // ---------------------------------------------------------------------
    // Lock-on reticle
    // ---------------------------------------------------------------------
    this.lockOn = createDiv('lock-on');
    this.lockOn.hidden = true;
    const lockRing = createSpan('lock-on__ring');
    lockRing.setAttribute('aria-hidden', 'true');
    const lockDot = createSpan('lock-on__dot');
    lockDot.setAttribute('aria-hidden', 'true');
    this.lockOn.append(lockRing, lockDot);

    this.container.append(vitals, soulsCounter, bottom, this.hintToast, this.lockOn);
    root.appendChild(this.container);
  }

  update(snapshot: HudSnapshot, dt: number): void {
    const safeDt = clampDelta(dt);

    const phaseVisible = snapshot.gamePhase === 'PLAYING';
    if (phaseVisible !== this.phaseVisible) {
      this.phaseVisible = phaseVisible;
      this.applyVisibility();
    }

    // ---- Player HP + delayed amber trail --------------------------------
    const maxHp = finitePositive(snapshot.maxHp, 1);
    const hp = clamp(finiteOr(snapshot.hp, 0), 0, maxHp);
    const hpRatio = hp / maxHp;

    if (hpRatio < this.previousHpRatio - 1e-4) {
      this.trailHoldSec = HP_TRAIL_HOLD_SEC;
    }
    this.previousHpRatio = hpRatio;

    if (hpRatio >= this.trailRatio) {
      this.trailRatio = hpRatio;
    } else if (this.trailHoldSec > 0) {
      this.trailHoldSec = Math.max(0, this.trailHoldSec - safeDt);
    } else {
      this.trailRatio = Math.max(hpRatio, this.trailRatio - safeDt * HP_TRAIL_DRAIN_PER_SEC);
    }

    const hpRounded = Math.round(hpRatio * 1000) / 1000;
    if (hpRounded !== this.renderedHpRatio) {
      this.renderedHpRatio = hpRounded;
      this.hpFill.style.transform = `scaleX(${hpRounded})`;
    }

    const trailRounded = Math.round(clamp(this.trailRatio, 0, 1) * 1000) / 1000;
    if (trailRounded !== this.renderedTrailRatio) {
      this.renderedTrailRatio = trailRounded;
      this.hpTrail.style.transform = `scaleX(${trailRounded})`;
    }

    const hpText = `${Math.max(0, Math.ceil(hp))} / ${Math.max(0, Math.round(maxHp))}`;
    if (hpText !== this.renderedHpText) {
      this.renderedHpText = hpText;
      this.hpValue.textContent = hpText;
    }

    // ---- Player stamina -------------------------------------------------
    const maxStamina = finitePositive(snapshot.maxStamina, 1);
    const stamina = clamp(finiteOr(snapshot.stamina, 0), 0, maxStamina);
    const staminaRounded = Math.round((stamina / maxStamina) * 1000) / 1000;
    if (staminaRounded !== this.renderedStaminaRatio) {
      this.renderedStaminaRatio = staminaRounded;
      this.staminaFill.style.transform = `scaleX(${staminaRounded})`;
    }

    // ---- Active weapon quick slot --------------------------------------
    const weaponKey = snapshot.activeWeapon === 'hammer' ? '[2]' : '[1]';
    if (weaponKey !== this.lastWeaponKey) {
      this.lastWeaponKey = weaponKey;
      this.weaponKey.textContent = weaponKey;
    }
    const weaponConfig = WEAPON_CONFIGS[snapshot.activeWeapon];
    const weaponName = weaponConfig ? weaponConfig.nameRu : WEAPON_CONFIGS.sword.nameRu;
    if (weaponName !== this.lastWeaponLabel) {
      this.lastWeaponLabel = weaponName;
      this.weaponLabel.textContent = weaponName;
    }

    // ---- Estus flask quick slot ----------------------------------------
    const estusCharges = Math.max(0, Math.ceil(finiteOr(snapshot.estusCharges, 0)));
    const maxEstus = Math.max(0, Math.round(finiteOr(snapshot.maxEstus, 0)));
    const estusText = `Фляга: ${estusCharges} / ${maxEstus}`;
    if (estusText !== this.lastEstusText) {
      this.lastEstusText = estusText;
      this.estusLabel.textContent = estusText;
    }
    const estusEmpty = estusCharges <= 0;
    if (estusEmpty !== this.estusEmpty) {
      this.estusEmpty = estusEmpty;
      this.estusSlot.classList.toggle('is-empty', estusEmpty);
    }

    // ---- Souls counter --------------------------------------------------
    const souls = Math.max(0, Math.round(finiteOr(snapshot.souls, 0)));
    const soulsText = souls.toString();
    if (soulsText !== this.lastSoulsText) {
      this.lastSoulsText = soulsText;
      this.soulsValue.textContent = soulsText;
    }

    // ---- Lock-on reticle ------------------------------------------------
    const lock = snapshot.lockOnScreen;
    const lockVisible =
      lock !== null && lock.visible === true && Number.isFinite(lock.x) && Number.isFinite(lock.y);
    if (lockVisible !== this.lockVisible) {
      this.lockVisible = lockVisible;
      this.lockOn.hidden = !lockVisible;
    }
    if (lockVisible && lock !== null) {
      const lx = Math.round(lock.x * 100) / 100;
      const ly = Math.round(lock.y * 100) / 100;
      if (lx !== this.lastLockX || ly !== this.lastLockY) {
        this.lastLockX = lx;
        this.lastLockY = ly;
        this.lockOn.style.transform = `translate3d(${lx}px, ${ly}px, 0)`;
      }
    }

    // ---- Interaction prompt --------------------------------------------
    const prompt = snapshot.interactPrompt;
    const promptVisible = prompt !== null;
    if (promptVisible !== this.promptVisible) {
      this.promptVisible = promptVisible;
      this.interactPrompt.hidden = !promptVisible;
    }
    if (prompt !== null) {
      const rawLabel = typeof prompt.labelRu === 'string' ? prompt.labelRu.trim() : '';
      const fallback = INTERACT_FALLBACK[prompt.kind] ?? 'Взаимодействовать';
      const promptText = rawLabel.length > 0 ? rawLabel : fallback;
      if (promptText !== this.lastPromptText) {
        this.lastPromptText = promptText;
        this.interactLabel.textContent = promptText;
      }
      const locked =
        prompt.kind === 'fog_gate' && promptText.startsWith('Туман запечатан');
      if (locked !== this.promptLocked) {
        this.promptLocked = locked;
        this.interactPrompt.classList.toggle('is-locked', locked);
        this.interactKey.hidden = locked;
      }
    }

    // ---- Hint toast -----------------------------------------------------
    const rawHint = snapshot.hintMessageRu;
    const hintText = typeof rawHint === 'string' ? rawHint.trim() : '';
    const hintVisible = hintText.length > 0;
    if (hintVisible !== this.hintVisible) {
      this.hintVisible = hintVisible;
      this.hintToast.hidden = !hintVisible;
    }
    if (hintText !== this.lastHintText) {
      this.lastHintText = hintText;
      this.hintToast.textContent = hintText;
    }

    // ---- Boss HP bar ----------------------------------------------------
    const bossVisible = snapshot.bossVisible === true;
    if (bossVisible !== this.bossVisible) {
      this.bossVisible = bossVisible;
      this.bossBar.hidden = !bossVisible;
    }
    if (bossVisible) {
      const rawName = typeof snapshot.bossNameRu === 'string' ? snapshot.bossNameRu.trim() : '';
      const bossNameText = rawName.length > 0 ? rawName : BOSS_DEFAULT_NAME;
      if (bossNameText !== this.lastBossName) {
        this.lastBossName = bossNameText;
        this.bossName.textContent = bossNameText;
      }

      const phaseTwo = snapshot.bossPhase === 2;
      if (phaseTwo !== this.bossPhaseTwo) {
        this.bossPhaseTwo = phaseTwo;
        this.bossPhase.hidden = !phaseTwo;
      }

      const bossMaxHp = finitePositive(snapshot.bossMaxHp, 1);
      const bossHp = clamp(finiteOr(snapshot.bossHp, 0), 0, bossMaxHp);
      const bossRounded = Math.round((bossHp / bossMaxHp) * 1000) / 1000;
      if (bossRounded !== this.renderedBossRatio) {
        this.renderedBossRatio = bossRounded;
        this.bossFill.style.transform = `scaleX(${bossRounded})`;
      }
    }
  }

  setVisible(visible: boolean): void {
    const next = visible === true;
    if (next === this.explicitVisible) {
      return;
    }
    this.explicitVisible = next;
    this.applyVisibility();
  }

  dispose(): void {
    this.container.remove();
  }

  private applyVisibility(): void {
    const show = this.explicitVisible && this.phaseVisible;
    if (this.container.hidden === show) {
      this.container.hidden = !show;
    }
  }
}
