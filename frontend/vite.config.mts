import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: '/',
  publicDir: false,
  server: {
    proxy: { '/api': process.env.CRM_DEV_BACKEND_URL ?? 'http://127.0.0.1:3000' },
  },
  build: {
    target: ['chrome111', 'edge111', 'firefox114', 'safari16.4', 'ios16.4'],
    outDir: 'dist',
    assetsDir: 'assets',
    sourcemap: false,
    // Keep the license for the bundled Unicode data in the distributed JavaScript.
    rolldownOptions: { output: { comments: { legal: true } } },
  },
});
