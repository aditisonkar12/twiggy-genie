import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseEnv as parseDotenvText } from 'node:util';

/** Walks up from `start` to the directory containing pnpm-workspace.yaml. */
export function findWorkspaceRoot(start: string = process.cwd()): string | undefined {
  let current = resolve(start);
  while (true) {
    if (existsSync(join(current, 'pnpm-workspace.yaml'))) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/**
 * Loads the repository-root .env file (if present) into `target`.
 * Variables that are already set are never overwritten, so values provided by
 * the hosting platform always take precedence over the file.
 *
 * Returns the path that was loaded, or undefined when no file exists
 * (the normal case in production deployments).
 */
export function loadRootEnvFile(
  options: { cwd?: string; filename?: string; target?: NodeJS.ProcessEnv } = {},
): string | undefined {
  const root = findWorkspaceRoot(options.cwd);
  if (!root) return undefined;

  const path = join(root, options.filename ?? '.env');
  if (!existsSync(path)) return undefined;

  const target = options.target ?? process.env;
  const parsed = parseDotenvText(readFileSync(path, 'utf8'));
  for (const [key, value] of Object.entries(parsed)) {
    if (target[key] === undefined && value !== undefined) target[key] = value;
  }
  return path;
}
