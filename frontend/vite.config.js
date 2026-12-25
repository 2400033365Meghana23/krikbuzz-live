// Vite config for Krikbuzz Live frontend.
// Proxies /api and /ws requests to the Express + ws backend on port 4000 during local dev,
// avoiding CORS headaches and matching production same-origin routing.

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:4000',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://localhost:4000',
        ws: true,
      },
    },
  },
});
