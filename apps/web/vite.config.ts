import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  build: { chunkSizeWarningLimit: 1500 },
  server: {
    port: 5173,
    // In development the SPA talks to the API through this proxy (same origin, cookie auth).
    proxy: { '/v1': { target: process.env.API_URL ?? 'http://localhost:3000', changeOrigin: false } },
  },
});
