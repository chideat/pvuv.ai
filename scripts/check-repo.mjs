#!/usr/bin/env node
/**
 * Repository hygiene & schema guard for public commits.
 *
 * Ensures tracked wrangler.toml files stay on PLACEHOLDER_* values, no
 * third-party beacon injections or private identifiers leak into public
 * assets, and migrations remain sequential.
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];

const TRACKED_TOMLS = [
  'wrangler.toml',
  'workers/ingest/wrangler.toml',
  'workers/consumer/wrangler.toml',
  'workers/api/wrangler.toml',
  'workers/console/wrangler.toml',
  'workers/cron/wrangler.toml',
  'workers/proxy/wrangler.toml',
];

for (const rel of TRACKED_TOMLS) {
  const full = path.join(ROOT, rel);
  if (!existsSync(full)) continue;
  const text = readFileSync(full, 'utf8');
  if (/\baccount_id\s*=\s*"(?!PLACEHOLDER_ACCOUNT_ID)[0-9a-f]{32}"/i.test(text)) {
    errors.push(`${rel}: real Cloudflare account_id detected (use wrangler.local.toml)`);
  }
  if (/\bdatabase_id\s*=\s*"(?!PLACEHOLDER_D1_DATABASE_ID)[0-9a-f-]{36}"/i.test(text)) {
    errors.push(`${rel}: real D1 database_id detected (use wrangler.local.toml)`);
  }
  if (/\bid\s*=\s*"(?!PLACEHOLDER_KV_)[0-9a-f]{32}"/i.test(text)) {
    errors.push(`${rel}: real KV namespace id detected (use wrangler.local.toml)`);
  }
  if (/\bGOOGLE_CLIENT_ID\s*=\s*"[^"]+\.apps\.googleusercontent\.com"/i.test(text)) {
    errors.push(`${rel}: real GOOGLE_CLIENT_ID detected (use wrangler.local.toml)`);
  }
  if (/\bADMIN_EMAILS\s*=\s*"(?!you@example\.com")[^"]+@[^"]+"/i.test(text)) {
    errors.push(`${rel}: real ADMIN_EMAILS detected (use wrangler.local.toml)`);
  }
}

// Verify public HTML/JS assets contain no injected Cloudflare Web Analytics beacon
const publicDir = path.join(ROOT, 'workers/console/public');
for (const entry of readdirSync(publicDir)) {
  if (!/\.(html|js|css)$/.test(entry)) continue;
  if (entry === 'f.js' || entry.startsWith('home.')) continue;
  const text = readFileSync(path.join(publicDir, entry), 'utf8');
  if (text.includes('static.cloudflareinsights.com/beacon.min.js')) {
    errors.push(`workers/console/public/${entry}: contains injected Cloudflare beacon script`);
  }
}

// Verify migrations are strictly sequential from 0001 onward
const migrations = readdirSync(path.join(ROOT, 'migrations'))
  .filter((f) => f.endsWith('.sql'))
  .sort();
if (migrations.length < 23) {
  errors.push(`migrations/: expected at least 23 migrations, found ${migrations.length}`);
}
migrations.forEach((name, idx) => {
  const expectedPrefix = String(idx + 1).padStart(4, '0') + '_';
  if (!name.startsWith(expectedPrefix)) {
    errors.push(`migrations/${name}: expected prefix ${expectedPrefix}`);
  }
});

if (errors.length > 0) {
  console.error('check:repo FAILED:');
  for (const err of errors) console.error('  -', err);
  process.exit(1);
}

console.log(`check:repo OK (${TRACKED_TOMLS.length} tomls, ${migrations.length} migrations, public assets clean)`);
