import { Game } from './core/game';
import { loadGameAssets, type LoadedAssets } from './graphics/assets';

const WEBGL_UNAVAILABLE_MESSAGE =
  'Не удалось запустить игру: ваш браузер не поддерживает WebGL2. Обновите браузер или включите аппаратное ускорение.';
const INIT_FAILURE_MESSAGE =
  'Не удалось запустить игру: произошла ошибка инициализации сцены. Попробуйте обновить страницу.';

interface LoadingScreen {
  readonly overlay: HTMLDivElement;
  setProgress(progress01: number, labelRu: string): void;
}

/**
 * Probe WebGL2 on a temporary offscreen canvas and release the probe context
 * before the real <canvas> is created, so THREE.WebGLRenderer always receives
 * a fresh untouched canvas.
 */
function supportsWebGL2(): boolean {
  try {
    const probe = document.createElement('canvas');
    probe.width = 1;
    probe.height = 1;
    const context = probe.getContext('webgl2');
    if (!context) {
      return false;
    }
    const loseContext = context.getExtension('WEBGL_lose_context');
    if (loseContext) {
      loseContext.loseContext();
    }
    return true;
  } catch {
    return false;
  }
}

function showFallback(root: HTMLElement, message: string): void {
  root.replaceChildren();
  const paragraph = document.createElement('p');
  paragraph.className = 'webgl-fallback';
  paragraph.setAttribute('role', 'alert');
  paragraph.textContent = message;
  root.append(paragraph);
}

function createLoadingOverlay(root: HTMLElement): LoadingScreen {
  const overlay = document.createElement('div');
  overlay.className = 'loading-overlay';
  overlay.setAttribute('role', 'status');
  overlay.setAttribute('aria-live', 'polite');
  overlay.style.cssText = [
    'position:absolute',
    'inset:0',
    'display:flex',
    'flex-direction:column',
    'align-items:center',
    'justify-content:center',
    'padding:24px',
    'box-sizing:border-box',
    'text-align:center',
    'background:radial-gradient(circle at 50% 40%, #1a1d27 0%, #0b0e15 58%, #05070b 100%)',
    'color:#e6e0d4',
    'font-family:Georgia, "Times New Roman", serif',
    'user-select:none',
  ].join(';');

  const title = document.createElement('h1');
  title.textContent = 'Дорога к Боссу с Ремнём';
  title.style.cssText = [
    'margin:0',
    'font-weight:400',
    'font-size:clamp(22px, 3.4vw, 42px)',
    'letter-spacing:0.08em',
    'color:#e8ddc2',
    'text-shadow:0 2px 24px rgba(0,0,0,0.85)',
  ].join(';');

  const divider = document.createElement('div');
  divider.style.cssText = [
    'margin-top:18px',
    'width:min(360px, 64vw)',
    'height:1px',
    'background:linear-gradient(90deg, transparent, rgba(196,150,82,0.6), transparent)',
  ].join(';');

  const track = document.createElement('div');
  track.style.cssText = [
    'margin-top:22px',
    'width:min(360px, 64vw)',
    'height:3px',
    'background:rgba(180,140,80,0.16)',
    'border:1px solid rgba(196,150,82,0.35)',
    'box-sizing:border-box',
    'overflow:hidden',
  ].join(';');

  const fill = document.createElement('div');
  fill.style.cssText = [
    'width:0%',
    'height:100%',
    'background:linear-gradient(90deg, #7c5a2b, #d8ad63, #f0d193)',
    'box-shadow:0 0 12px rgba(214,168,92,0.45)',
    'transition:width 0.18s ease-out',
  ].join(';');
  track.append(fill);

  const status = document.createElement('div');
  status.textContent = 'Загрузка ресурсов...';
  status.style.cssText = [
    'margin-top:14px',
    'min-height:1.4em',
    'font-size:14px',
    'letter-spacing:0.06em',
    'color:#a89d8a',
  ].join(';');

  overlay.append(title, divider, track, status);
  root.replaceChildren(overlay);

  return {
    overlay,
    setProgress(progress01: number, labelRu: string): void {
      const clamped = Number.isFinite(progress01)
        ? Math.min(1, Math.max(0, progress01))
        : 0;
      fill.style.width = `${(clamped * 100).toFixed(1)}%`;
      if (typeof labelRu === 'string' && labelRu.length > 0) {
        status.textContent = labelRu;
      }
    },
  };
}

export async function bootstrap(): Promise<Game | null> {
  const root = document.getElementById('app');
  if (!root) {
    return null;
  }

  if (!supportsWebGL2()) {
    showFallback(root, WEBGL_UNAVAILABLE_MESSAGE);
    return null;
  }

  const loading = createLoadingOverlay(root);
  let loadedAssets: LoadedAssets | null = null;

  try {
    loadedAssets = await loadGameAssets((progress01, labelRu) => {
      loading.setProgress(progress01, labelRu);
    });
    loading.setProgress(1, 'Ресурсы загружены');

    const canvas = document.createElement('canvas');
    canvas.id = 'game-canvas';
    canvas.setAttribute('aria-label', 'Игровая сцена');
    root.replaceChildren(canvas);

    const game = new Game(root, canvas, loadedAssets);
    game.start();
    return game;
  } catch (error) {
    console.error('Ошибка инициализации игры:', error);
    loadedAssets?.dispose();
    showFallback(root, INIT_FAILURE_MESSAGE);
    return null;
  }
}

let activeGame: Game | null = null;
let appUnloaded = false;

if (typeof document !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    appUnloaded = true;
    if (activeGame) {
      activeGame.dispose();
      activeGame = null;
    }
  });

  void bootstrap()
    .then((game) => {
      if (!game) return;
      if (appUnloaded) {
        game.dispose();
        return;
      }
      activeGame = game;
    })
    .catch((error: unknown) => {
      console.error('Не удалось запустить игру:', error);
    });
}
