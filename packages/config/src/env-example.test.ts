import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv as parseDotenvText } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  agentEnvSchema,
  apiEnvSchema,
  databaseEnvSchema,
  findWorkspaceRoot,
  mcpServerEnvSchema,
  parseEnv,
  webEnvSchema,
} from './index.js';

/*
 * Keeps the repository-root .env.example in sync with the schemas: every
 * documented name exists in a schema, every agent variable is documented, and
 * the example values parse to exactly the schema defaults.
 */

const root = findWorkspaceRoot(import.meta.dirname);
if (!root) throw new Error('workspace root not found');
const example = parseDotenvText(readFileSync(join(root, '.env.example'), 'utf8'));

// Obviously fake values for the variables that have no usable placeholder.
const FAKE = {
  DATABASE_URL: 'postgresql://twiggy:twiggy@localhost:5432/twiggy_test',
  AUTH_SECRET: 'test-secret-0123456789abcdefghijklmnopqrstuv',
  ANTHROPIC_API_KEY: 'test-key-not-real',
};

const keysOf = (schema: { shape: Record<string, unknown> }) => Object.keys(schema.shape);

describe('.env.example', () => {
  it('documents only variables that a schema actually reads', () => {
    const known = new Set(
      [agentEnvSchema, apiEnvSchema, mcpServerEnvSchema, databaseEnvSchema, webEnvSchema].flatMap(
        keysOf,
      ),
    );
    expect(Object.keys(example).filter((k) => !known.has(k))).toEqual([]);
  });

  it('documents every variable of the agent schema', () => {
    expect(keysOf(agentEnvSchema).filter((k) => !(k in example))).toEqual([]);
  });

  it('example values parse, and equal the schema defaults (agent)', () => {
    const fromExample = parseEnv('agent', agentEnvSchema, { ...example, ...FAKE });
    const defaults = parseEnv('agent', agentEnvSchema, FAKE);
    expect(fromExample).toEqual(defaults);
    expect(fromExample.CORS_ORIGINS).toBeUndefined();
    expect(fromExample.TRUST_PROXY).toBe(false);
  });

  it('example values parse for the api and the MCP server too', () => {
    expect(() => parseEnv('api', apiEnvSchema, { ...example, ...FAKE })).not.toThrow();
    expect(() => parseEnv('mcp-server', mcpServerEnvSchema, { ...example, ...FAKE })).not.toThrow();
  });

  it('contains no real credentials: secret-bearing values are empty or placeholders', () => {
    expect(example.ANTHROPIC_API_KEY).toBe('');
    expect(example.OPENROUTER_API_KEY).toBe('');
    expect(example.GOOGLE_API_KEY).toBe('');
    expect(example.GOOGLE_BILLING_TIER).toBe('');
    expect(example.AUTH_SECRET).toMatch(/replace-with/);
    expect(example.DATABASE_URL).toBe(
      'postgresql://USER:PASSWORD@HOST:5432/DATABASE?sslmode=require',
    );
    // The placeholder secret is rejected, so it can never be used by accident.
    expect(() => parseEnv('agent', agentEnvSchema, { ...example, ANTHROPIC_API_KEY: 'x' })).toThrow(
      /AUTH_SECRET/,
    );
  });
});
