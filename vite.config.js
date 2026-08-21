import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  server: { port: 8301, strictPort: true },
  preview: { port: 8301, strictPort: true },
});
