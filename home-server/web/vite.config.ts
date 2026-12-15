import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// Build output goes straight into home-server/public (the Go embed source).
// web/public/* (login page, theme CSS) is copied verbatim by Vite.
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: path.resolve(__dirname, '../public'),
    emptyOutDir: true,
    assetsDir: 'assets',
    sourcemap: false,
  },
});
