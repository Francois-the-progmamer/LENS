import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const apiProxy = {
  '/api': 'http://127.0.0.1:3000',
  '/uploads': 'http://127.0.0.1:3000',
};

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 3000,
    allowedHosts: 'all',
    proxy: apiProxy,
  },
  preview: {
    host: '0.0.0.0',
    port: 3000,
    allowedHosts: 'all',
    proxy: apiProxy,
  },
});
