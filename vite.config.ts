import { defineConfig } from 'vite';

// Compile-time only: cannot be toggled from the browser (DevTools, URL, or storage).
// Off in default `npm run dev` and `npm run build`. Enable locally with `npm run dev:cheats`.
const enableDevCheats = process.env.MOYSOULS_DEV_CHEATS === '1';

export default defineConfig({
  base: './',
  define: {
    __DEV_CHEATS__: JSON.stringify(enableDevCheats),
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
  },
  build: {
    target: 'es2022',
    sourcemap: false,
  },
});
