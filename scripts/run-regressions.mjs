#!/usr/bin/env node
/**
 * Menjalankan suite regresi Mode A / Mode B / Studio / Song Request yang relevan
 * untuk perubahan runtime background. Keluar dengan kode non-nol bila ada suite gagal.
 *
 * Pemakaian: node scripts/run-regressions.mjs
 */
import { readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const testDir = join(repoRoot, 'src/services/__tests__');

// Prefiks suite yang menyentuh ownership event, Mode B, Studio, dan Song Request.
const PREFIXES = [
  'liveEvent',
  'modeB',
  'songRequest',
  'youtubeMusicSongRequest',
  'soundboardReliability',
  'nativeStreamingBridge',
  'tiktokConnector',
  'studio',
  'preset',
];

const files = readdirSync(testDir)
  .filter((name) => name.endsWith('.test.ts') && PREFIXES.some((prefix) => name.startsWith(prefix)))
  .sort();

if (files.length === 0) {
  console.error('Tidak ada suite regresi yang ditemukan — periksa folder tes.');
  process.exit(1);
}

let passed = 0;
for (const name of files) {
  const target = join(testDir, name);
  process.stdout.write(`== ${name}\n`);
  try {
    execFileSync('tsx', [target], { stdio: 'inherit', cwd: repoRoot });
    passed += 1;
  } catch {
    console.error(`FAILED_SUITE ${name}`);
    process.exit(1);
  }
}

console.log(`ALL_REGRESSION_SUITES_PASSED suites=${passed}`);
