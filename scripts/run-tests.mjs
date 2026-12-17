#!/usr/bin/env node
/**
 * Bundles TypeScript test files with esbuild and runs them via Node's built-in
 * test runner (`node --test`). Zero extra devDependencies required.
 */

import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = mkdtempSync(path.join(tmpdir(), 'pvuv-tests-'));
const outFile = path.join(outDir, 'pvuv.test.mjs');

try {
  await build({
    entryPoints: [path.join(ROOT, 'tests/pvuv.test.ts')],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['node:*', 'cloudflare:workers'],
  });

  const res = spawnSync(process.execPath, ['--test', outFile], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  process.exit(res.status ?? 1);
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
