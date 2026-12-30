/// <reference types="vite/client" />

/**
 * Compile-time flag injected by Vite (`vite.config.ts`).
 * Strictly `false` in release builds and default `npm run dev`.
 * Enable locally via `npm run dev:cheats` (MOYSOULS_DEV_CHEATS=1).
 * Cannot be toggled from browser DevTools, URL parameters, or storage.
 */
declare const __DEV_CHEATS__: boolean;
