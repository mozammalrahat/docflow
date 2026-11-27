import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The SPA always calls `/api/*`; in dev Vite proxies it, in Docker nginx does (docker/nginx.conf).
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: process.env.API_URL ?? 'http://localhost:3000',
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
    },
  },
});
