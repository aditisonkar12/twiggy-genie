#!/usr/bin/env node
/*
 * Database setup during a Vercel build of the API project: apply migrations,
 * seed the catalog (insert-or-update only; never deletes) and verify it
 * against data/source (120 restaurants, 3,000 dishes).
 *
 * It runs ONLY when TWIGGY_DB_SETUP_TARGET equals VERCEL_ENV. Set
 * TWIGGY_DB_SETUP_TARGET=preview only on the Preview environment (preview
 * database) and TWIGGY_DB_SETUP_TARGET=production only on Production, after the
 * production database is approved. Any other build (local, missing or
 * mismatched target) skips it, so a preview build can never set up the
 * production database and vice versa. When it does run, any failure fails the
 * build. No connection string or secret is ever printed.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = process.env.TWIGGY_DB_SETUP_TARGET?.trim();
const vercelEnv = process.env.VERCEL_ENV?.trim();

if (!target) {
  console.log('[db-setup] skipped: TWIGGY_DB_SETUP_TARGET is not set for this environment.');
  process.exit(0);
}
if (target !== 'preview' && target !== 'production') {
  console.error('[db-setup] TWIGGY_DB_SETUP_TARGET must be "preview" or "production".');
  process.exit(1);
}
if (target !== vercelEnv) {
  console.log(
    `[db-setup] skipped: target "${target}" does not match this build's VERCEL_ENV "${vercelEnv ?? 'unset'}".`,
  );
  process.exit(0);
}
if (!process.env.DATABASE_URL?.trim()) {
  console.error('[db-setup] DATABASE_URL is required for the database setup of this environment.');
  process.exit(1);
}

for (const [label, script] of [
  ['apply migrations', 'db:migrate:deploy'],
  ['seed catalog (upsert only)', 'db:seed'],
  ['verify catalog against data/source', 'db:verify'],
]) {
  console.log(`[db-setup] ${target}: ${label} (pnpm ${script})`);
  const run = spawnSync('pnpm', [script], { cwd: root, stdio: 'inherit', env: process.env });
  if (run.status !== 0) {
    console.error(`[db-setup] ${label} failed; failing the build.`);
    process.exit(run.status ?? 1);
  }
}
console.log(`[db-setup] ${target}: database ready.`);
