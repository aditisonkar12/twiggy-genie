import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findWorkspaceRoot, loadRootEnvFile, resolveMigrationDatabaseUrl } from '@twiggy/config';
import {
  createPrismaClient,
  dropTestSchemas,
  migrateTestSchema,
  newTestSchemaName,
  seedCatalog,
  sweepStaleTestSchemas,
  withSchema,
} from '@twiggy/database';
import { runSmoke } from './smoke.js';
import { schemaExists } from './stack.js';

/*
 * Runs the Vercel Function bundles produced by `vercel build` (in
 * apps/{api,agent}/.vercel/output) locally, then the deployment smoke test
 * against them. The bundles are copied OUTSIDE the repository first, so, as on
 * Vercel, no .env file is reachable and every setting comes from the process
 * environment. Database: a throwaway, migrated and seeded twiggy_test_*_vercel
 * schema, dropped at the end (also on failure). The agent uses the real Gemini
 * provider configured in the root .env (key passed via environment only, never
 * printed); pass --no-llm to skip the one chat message.
 */

const root = findWorkspaceRoot() ?? process.cwd();
const llm = !process.argv.includes('--no-llm');
const children: ChildProcess[] = [];

function bundle(app: 'api' | 'agent'): string {
  const func = join(root, 'apps', app, '.vercel', 'output', 'functions', 'api', 'index.func');
  if (!existsSync(func))
    throw new Error(`missing ${func}: run \`vercel build\` in apps/${app} first`);
  const out = mkdtempSync(join(tmpdir(), `twiggy-${app}-func-`));
  cpSync(func, out, { recursive: true, dereference: true });
  // A local `vercel build` lists dependency files in .vc-config.json filePathMap
  // instead of copying them; Vercel assembles them at deploy time. Do the same.
  const config = JSON.parse(readFileSync(join(func, '.vc-config.json'), 'utf8')) as {
    filePathMap?: Record<string, string>;
  };
  for (const [dest, source] of Object.entries(config.filePathMap ?? {})) {
    cpSync(join(root, source), join(out, dest), { recursive: true, verbatimSymlinks: true });
  }
  // Plain Node server around the function's default export (the Vercel handler).
  writeFileSync(
    join(out, 'serve.mjs'),
    `import http from 'node:http';
const { default: handler } = await import('./apps/${app}/api/index.mjs');
http.createServer((req, res) => { handler(req, res).catch(() => { res.statusCode = 500; res.end(); }); })
  .listen(Number(process.env.PORT), '127.0.0.1', () => console.log('ready'));`,
  );
  return out;
}

function start(dir: string, env: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['serve.mjs'], {
      cwd: dir,
      env: { PATH: process.env.PATH ?? '', ...env },
    });
    children.push(child);
    const timer = setTimeout(() => reject(new Error('bundle did not start')), 30_000);
    child.stdout.on('data', (d: Buffer) => {
      if (d.toString().includes('ready')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on('data', (d: Buffer) => {
      // Startup/config errors list variable NAMES only; print the first line.
      const line = d.toString().split('\n')[0] ?? '';
      if (/error|Error|invalid|required/.test(line))
        console.error(`[bundle] ${line.slice(0, 200)}`);
    });
    child.on('exit', (code) => reject(new Error(`bundle exited (${code})`)));
  });
}

async function main(): Promise<number> {
  loadRootEnvFile();
  const base = process.env.DATABASE_URL?.trim();
  if (!base) throw new Error('DATABASE_URL must be set (root .env) for the throwaway test schema');
  await sweepStaleTestSchemas(base);
  const schema = newTestSchemaName('vercel');
  const dirs: string[] = [];
  try {
    await migrateTestSchema(schema, resolveMigrationDatabaseUrl(process.env) ?? base);
    const seeder = createPrismaClient({ databaseUrl: withSchema(base, schema), maxConnections: 2 });
    try {
      await seedCatalog(seeder);
    } finally {
      await seeder.$disconnect();
    }
    const apiDir = bundle('api');
    const agentDir = bundle('agent');
    dirs.push(apiDir, agentDir);
    const apiPort = 4521;
    const agentPort = 4522;
    const appUrl = 'http://127.0.0.1:4520';
    const shared = {
      NODE_ENV: 'production',
      LOG_LEVEL: 'warn',
      DATABASE_URL: withSchema(base, schema),
      AUTH_SECRET: randomBytes(32).toString('hex'),
      APP_URL: appUrl,
      CORS_ORIGINS: appUrl,
      TRUST_PROXY: 'false', // local: no proxy in front (on Vercel: true, Vercel overwrites X-Forwarded-For)
    };
    await start(apiDir, { ...shared, PORT: String(apiPort) });
    await start(agentDir, {
      ...shared,
      PORT: String(agentPort),
      MCP_URL: `http://127.0.0.1:${apiPort}/mcp`,
      LLM_PROVIDER: 'google',
      GOOGLE_API_KEY: process.env.GOOGLE_API_KEY ?? '',
      GOOGLE_MODEL: process.env.GOOGLE_MODEL ?? 'gemini-3.5-flash-lite',
      GOOGLE_BILLING_TIER: process.env.GOOGLE_BILLING_TIER ?? '',
    });
    const results = await runSmoke({
      apiUrl: `http://127.0.0.1:${apiPort}`,
      agentUrl: `http://127.0.0.1:${agentPort}`,
      appUrl,
      llm,
    });
    for (const r of results)
      console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  [${r.detail}]` : ''}`);
    const failed = results.filter((r) => !r.pass).length;
    console.log(
      `\n${results.length - failed}/${results.length} checks passed against the built Vercel bundles`,
    );
    return failed > 0 ? 1 : 0;
  } finally {
    for (const c of children) c.kill('SIGTERM');
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    await dropTestSchemas(base, [schema]);
    console.log(`cleanup: schema dropped=${!(await schemaExists(base, schema))}`);
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(
      `smoke-bundles failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    for (const c of children) c.kill('SIGTERM');
    process.exit(1);
  },
);
