const WEBGL_UNAVAILABLE_MESSAGE =
  'Не удалось запустить игру: ваш браузер не поддерживает WebGL2. Обновите браузер или включите аппаратное ускорение.';

export interface BootstrapHandle {
  readonly root: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly gl: WebGL2RenderingContext;
}

function supportsWebGL2(): boolean {
  const probe = document.createElement('canvas');
  const context = probe.getContext('webgl2');
  if (!context) {
    return false;
  }
  const loseContext = context.getExtension('WEBGL_lose_context');
  if (loseContext) {
    loseContext.loseContext();
  }
  return true;
}

function showWebGLFallback(root: HTMLElement): void {
  root.replaceChildren();
  const message = document.createElement('p');
  message.className = 'webgl-fallback';
  message.setAttribute('role', 'alert');
  message.textContent = WEBGL_UNAVAILABLE_MESSAGE;
  root.append(message);
}

export function bootstrap(): BootstrapHandle | null {
  const root = document.getElementById('app');
  if (!root) {
    throw new Error('Не найден корневой элемент #app.');
  }

  if (!supportsWebGL2()) {
    showWebGLFallback(root);
    return null;
  }

  const canvas = document.createElement('canvas');
  canvas.id = 'game-canvas';
  canvas.setAttribute('aria-label', 'Игровая сцена');

  const gl = canvas.getContext('webgl2', {
    antialias: true,
    alpha: false,
    powerPreference: 'high-performance',
  });

  if (!gl) {
    showWebGLFallback(root);
    return null;
  }

  root.replaceChildren(canvas);

  // Upcoming Game module will take ownership of this canvas and its WebGL2 context.
  return { root, canvas, gl };
}

const app = bootstrap();
if (app) {
  app.gl.clearColor(0.035, 0.047, 0.071, 1);
  app.gl.clear(app.gl.COLOR_BUFFER_BIT);
}
