import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

const DEFAULT_API_PORT = 3000;

function resolveProxyTarget(env) {
  const explicitTarget = (env.VITE_API_PROXY_TARGET || '').trim();
  if (explicitTarget) {
    const parsed = new URL(explicitTarget);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Invalid VITE_API_PROXY_TARGET "${explicitTarget}". Use http:// or https://.`);
    }
    return parsed.origin;
  }
  const rawPort = String(env.API_PORT || env.PORT || DEFAULT_API_PORT).trim();
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid API_PORT/PORT "${rawPort}". Expected an integer between 1 and 65535.`);
  }
  return `http://127.0.0.1:${port}`;
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const apiTarget = resolveProxyTarget(env);
  const apiProxy = {
    '/api': { target: apiTarget, changeOrigin: false },
    '/uploads': { target: apiTarget, changeOrigin: false },
  };

  return {
    plugins: [react()],
    build: {
      rollupOptions: {
        output: {
          manualChunks: {
            react: ['react', 'react-dom', 'react-router-dom'],
            leaflet: ['leaflet', 'react-leaflet'],
            firebase: ['firebase/app', 'firebase/auth'],
            icons: ['lucide-react'],
          },
        },
      },
    },
    server: {
      host: '0.0.0.0',
      port: Number(env.VITE_PORT || DEFAULT_API_PORT),
      allowedHosts: 'all',
      proxy: apiProxy,
    },
    preview: {
      host: '0.0.0.0',
      port: Number(env.VITE_PORT || DEFAULT_API_PORT),
      allowedHosts: 'all',
      proxy: apiProxy,
    },
  };
});
