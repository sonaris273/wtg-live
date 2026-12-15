import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    target: 'es2022',
    outDir: 'dist',
    assetsDir: 'assets',
    sourcemap: false,
    modulePreload: { polyfill: false },
    // Two pages: the presentation (index.html) and the admin area (admin.html, deviation 27). The admin
    // code is its own entry, so presenters and guests never download it.
    rollupOptions: { input: { main: 'index.html', admin: 'admin.html' } },
  },
  server: {
    proxy: {
      '/ws': { target: 'ws://127.0.0.1:8080', ws: true },
      '/api': 'http://127.0.0.1:8080',
      '/media': 'http://127.0.0.1:8080',
    },
  },
});
