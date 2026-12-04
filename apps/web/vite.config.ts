import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import Components from 'unplugin-vue-components/vite';
import { ElementPlusResolver } from 'unplugin-vue-components/resolvers';

export default defineConfig({
  plugins: [
    vue(),
    // Element Plus components (and their CSS) are bundled only where a view uses
    // them, instead of the whole library in the first download.
    Components({ resolvers: [ElementPlusResolver({ importStyle: 'css', directives: true })], dts: false }),
  ],
  build: {
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        // Library code changes rarely: keep it in its own cached files.
        manualChunks(id) {
          if (id.includes('node_modules/@element-plus/icons-vue')) return 'icons';
          if (/node_modules\/(@vue|vue|vue-router)\//.test(id)) return 'vue';
        },
      },
    },
  },
  server: {
    port: 5173,
    // In development the SPA talks to the API through this proxy (same origin, cookie auth).
    proxy: { '/v1': { target: process.env.API_URL ?? 'http://localhost:3000', changeOrigin: false } },
  },
});
