import fs from 'fs';
import path from 'path';

import {
  defaultDbPath,
  migrationsDir,
} from '@actual-app/core/default-filesystem';
import { peggyLoader } from '@actual-app/vite-plugin-peggy';
import { visualizer } from 'rollup-plugin-visualizer';
import { defineConfig } from 'vite';
import { configDefaults } from 'vitest/config';

const pkg = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf-8'),
);

const distDir = path.resolve(__dirname, 'dist');

function cleanOutputDirs() {
  return {
    name: 'clean-output-dirs',
    buildStart() {
      if (fs.existsSync(distDir)) fs.rmSync(distDir, { recursive: true });
    },
  };
}

// Like the api package: the Node build reads migrations + the default DB
// from disk relative to the bundle, so copy them next to it. pdf.js also
// lazy-imports its worker from the bundle directory.
function copyNodeRuntimeAssets() {
  return {
    name: 'copy-node-runtime-assets',
    closeBundle() {
      fs.cpSync(migrationsDir, path.join(distDir, 'migrations'), {
        recursive: true,
      });
      fs.copyFileSync(defaultDbPath, path.join(distDir, 'default-db.sqlite'));

      const workerPath = require.resolve(
        'pdfjs-dist/legacy/build/pdf.worker.mjs',
      );
      fs.copyFileSync(workerPath, path.join(distDir, 'pdf.worker.mjs'));
    },
  };
}

export default defineConfig({
  define: {
    __MCP_SERVER_VERSION__: JSON.stringify(pkg.version),
  },
  ssr: {
    // Bundle everything (including loot-core and @actual-app/api) so the
    // binary is self-contained; only the native SQLite module stays external.
    noExternal: true,
    external: ['better-sqlite3'],
    // The `api` condition picks loot-core's api-flavored platform modules
    // (node file system, in-process server) instead of browser flavors.
    resolve: { conditions: ['api'] },
    ...(process.env.VITEST ? { mainFields: ['module', 'main'] } : {}),
  },
  resolve: {
    // `development` resolves @actual-app/api (and its dependencies) from
    // source so the build can bundle them; `api` selects the node flavors.
    conditions: ['api', 'development'],
  },
  build: {
    ssr: true,
    target: 'node22',
    outDir: distDir,
    emptyOutDir: true,
    lib: {
      entry: path.resolve(__dirname, 'src/index.ts'),
      formats: ['cjs'],
    },
    rollupOptions: {
      output: {
        entryFileNames: 'index.cjs',
        banner: chunk => (chunk.isEntry ? '#!/usr/bin/env node' : ''),
      },
    },
  },
  plugins: [
    cleanOutputDirs(),
    peggyLoader(),
    copyNodeRuntimeAssets(),
    visualizer({ template: 'raw-data', filename: 'dist/stats.json' }),
  ],
  test: {
    globals: true,
    include: ['src/**/*.test.ts'],
    exclude: [...configDefaults.exclude, '**/node_modules/**', '**/dist/**'],
    // Each integration test boots a real budget file and runs migrations,
    // which is slow on busy runners.
    testTimeout: 20_000,
    hookTimeout: 20_000,
    maxWorkers: 2,
  },
});
