import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

const API_TARGET = process.env.API_TARGET ?? 'http://127.0.0.1:8787';

export default defineConfig({
  plugins: [svelte()],
  server: {
    port: 5180,
    strictPort: false,
    proxy: {
      '/api': { target: API_TARGET, changeOrigin: true },
      '/api/v1/ws': { target: API_TARGET.replace('http', 'ws'), ws: true },
      '/api/v1/stream': { target: API_TARGET, changeOrigin: true },
    },
  },
  build: {
    target: 'es2022',
    cssCodeSplit: false,
    reportCompressedSize: true,
    rollupOptions: {
      output: {
        manualChunks: (id) => (id.includes('node_modules/leaflet') ? 'leaflet' : undefined),
      },
    },
  },
});
