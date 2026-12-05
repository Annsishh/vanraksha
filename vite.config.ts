import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig, loadEnv} from 'vite';

export default defineConfig(({mode}) => {
  const env = loadEnv(mode, '.', '');
  return {
    plugins: [react(), tailwindcss()],
    define: {
      'process.env.GEMINI_API_KEY': JSON.stringify(env.GEMINI_API_KEY),
      // Phone app: airplane-mode QR transfer is hidden unless switched on (mobile-app/src/lib/features.ts)
      __QR_TRANSFER_ENABLED__: JSON.stringify((process.env.QR_TRANSFER_ENABLED ?? env.QR_TRANSFER_ENABLED) === 'true'),
    },
    build: {
      rollupOptions: {
        // Two pages: the website and the ranger phone app (served at /mobile-app/)
        input: {
          main: path.resolve(__dirname, 'index.html'),
          field: path.resolve(__dirname, 'mobile-app/index.html'),
        },
        output: {
          // Heavy libraries in their own cacheable chunks
          manualChunks: {
            charts: ['recharts'],
            map: ['leaflet', 'react-leaflet'],
            pdf: ['jspdf'],
            motion: ['motion'],
          },
        },
      },
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modifyâfile watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
    },
  };
});
