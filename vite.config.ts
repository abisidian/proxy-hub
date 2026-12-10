import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Vite 构建配置
 * 前端源码位于 web/，构建产物输出至 dist/，由后端 Node 服务统一托管。
 */
export default defineConfig({
  root: path.resolve(__dirname, 'web'),
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'web/src'),
    },
  },
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3801',
        changeOrigin: true,
      },
      '/sub': {
        target: 'http://127.0.0.1:3801',
        changeOrigin: true,
      },
      '/vendor': {
        target: 'http://127.0.0.1:3801',
        changeOrigin: true,
      },
    },
  },
});
