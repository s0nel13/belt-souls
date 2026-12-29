import { Game } from './core/game';

const WEBGL_UNAVAILABLE_MESSAGE =
  'Не удалось запустить игру: ваш браузер не поддерживает WebGL2. Обновите браузер или включите аппаратное ускорение.';
const INIT_FAILURE_MESSAGE =
  'Не удалось запустить игру: произошла ошибка инициализации сцены. Попробуйте обновить страницу.';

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

export function bootstrap(): Game | null {
  const root = document.getElementById('app');
  if (!root) {
    return null;
  }

  if (!supportsWebGL2()) {
    showFallback(root, WEBGL_UNAVAILABLE_MESSAGE);
    return null;
  }

  const canvas = document.createElement('canvas');
  canvas.id = 'game-canvas';
  canvas.setAttribute('aria-label', 'Игровая сцена');
  root.replaceChildren(canvas);

  try {
    const game = new Game(root, canvas);
    game.start();
    return game;
  } catch (error) {
    console.error('Ошибка инициализации игры:', error);
    showFallback(root, INIT_FAILURE_MESSAGE);
    return null;
  }
}

let activeGame: Game | null = null;

if (typeof document !== 'undefined') {
  activeGame = bootstrap();
  if (activeGame) {
    window.addEventListener('beforeunload', () => {
      if (activeGame) {
        activeGame.dispose();
        activeGame = null;
      }
    });
  }
}
