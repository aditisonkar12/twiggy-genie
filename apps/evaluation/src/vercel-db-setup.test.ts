import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { findWorkspaceRoot } from '@twiggy/config';
import { describe, expect, it } from 'vitest';

/*
 * scripts/vercel-db-setup.mjs must never touch a database unless the build's
 * VERCEL_ENV equals the explicitly configured TWIGGY_DB_SETUP_TARGET. Only the
 * skip and refuse paths are exercised here (no database is contacted).
 */

const script = join(findWorkspaceRoot() ?? process.cwd(), 'scripts', 'vercel-db-setup.mjs');
const run = (env: Record<string, string>) => {
  const r = spawnSync(process.execPath, [script], {
    env: { PATH: process.env.PATH ?? '', ...env },
    encoding: 'utf8',
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
};

describe('vercel-db-setup guard', () => {
  it('skips when no target is configured (local builds, projects without setup)', () => {
    const r = run({ VERCEL_ENV: 'production', DATABASE_URL: 'postgresql://u:p@h/db' });
    expect(r).toMatchObject({ status: 0 });
    expect(r.out).toContain('skipped');
  });

  it('a preview target never runs in a production build, and vice versa', () => {
    expect(
      run({
        TWIGGY_DB_SETUP_TARGET: 'preview',
        VERCEL_ENV: 'production',
        DATABASE_URL: 'postgresql://u:p@h/db',
      }),
    ).toMatchObject({ status: 0 });
    expect(
      run({
        TWIGGY_DB_SETUP_TARGET: 'production',
        VERCEL_ENV: 'preview',
        DATABASE_URL: 'postgresql://u:p@h/db',
      }).out,
    ).toContain('does not match');
    expect(run({ TWIGGY_DB_SETUP_TARGET: 'preview' }).out).toContain('does not match');
  });

  it('refuses an unknown target or a matching target without DATABASE_URL (the build fails)', () => {
    expect(run({ TWIGGY_DB_SETUP_TARGET: 'staging', VERCEL_ENV: 'staging' }).status).toBe(1);
    const missing = run({ TWIGGY_DB_SETUP_TARGET: 'preview', VERCEL_ENV: 'preview' });
    expect(missing.status).toBe(1);
    expect(missing.out).toContain('DATABASE_URL is required');
  });

  it('never prints a connection string', () => {
    const r = run({
      TWIGGY_DB_SETUP_TARGET: 'production',
      VERCEL_ENV: 'preview',
      DATABASE_URL: 'postgresql://user:s3cret@host/db',
    });
    expect(r.out).not.toContain('s3cret');
  });
});
