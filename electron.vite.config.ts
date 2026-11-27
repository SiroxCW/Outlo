import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';

const shared = { '@shared': resolve('src/shared') };

export default defineConfig({
  main: {
    resolve: { alias: shared },
  },
  preload: {
    resolve: { alias: shared },
    // The window's preload, and the one of the web views. Each has to stand alone in a sandbox.
    build: {
      isolatedEntries: true,
      rollupOptions: {
        input: { index: resolve('src/preload/index.ts'), web: resolve('src/preload/web.ts') },
      },
    },
  },
  renderer: {
    resolve: { alias: { ...shared, '@renderer': resolve('src/renderer/src') } },
    plugins: [react()],
  },
});
