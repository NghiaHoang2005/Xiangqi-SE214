import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
import type { ProxyOptions } from 'vite';

function directIngressProxy(ws = false): ProxyOptions {
  return {
    target: 'http://localhost:3000',
    ws,
    configure(proxy) {
      // Vite is a direct development ingress; replace untrusted client forwarding headers.
      const setClientIp = (
        request: import('node:http').ClientRequest,
        incoming: import('node:http').IncomingMessage,
      ) => {
        request.setHeader('X-Forwarded-For', incoming.socket.remoteAddress ?? '');
      };
      proxy.on('proxyReq', setClientIp);
      proxy.on('proxyReqWs', setClientIp);
    },
  };
}

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Dev only: proxy /api and /socket.io to the NestJS backend.
    proxy: {
      '/api': directIngressProxy(),
      '/socket.io': directIngressProxy(true),
    },
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
