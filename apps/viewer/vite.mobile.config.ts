import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

// No Tauri IPC or runtime web assets are included. Build a signed-in-app
// frontend with the same transport/input modules as the desktop viewer.
export default defineConfig({
  root: fileURLToPath(new URL('./src/mobile', import.meta.url)),
  base: './',
  build: {
    target: 'chrome100',
    outDir: fileURLToPath(new URL('../mobile/modules/breeze-viewer/android/build/manual-viewer-assets/breeze-viewer', import.meta.url)),
    emptyOutDir: true,
    assetsInlineLimit: 0,
  },
});
