import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agentEnvSchema,
  apiEnvSchema,
  EnvValidationError,
  findWorkspaceRoot,
  loadRootEnvFile,
  mcpServerEnvSchema,
  parseEnv,
  webEnvSchema,
} from './index.js';

// Obviously fake test values; never real credentials.
const VALID_SECRET = 'test-secret-0123456789abcdefghijklmnopqrstuv';
const VALID_DB = 'postgresql://twiggy:twiggy@localhost:5432/twiggy_test';

describe('parseEnv', () => {
  it('applies documented defaults for optional variables', () => {
    const env = parseEnv('api', apiEnvSchema, {
      DATABASE_URL: VALID_DB,
      AUTH_SECRET: VALID_SECRET,
    });
    expect(env.API_PORT).toBe(4000);
    expect(env.BUSINESS_TIMEZONE).toBe('Asia/Kolkata');
    expect(env.ENFORCE_OPENING_HOURS).toBe(true);
    expect(env.CONFIRMATION_TTL_SECONDS).toBe(300);
    expect(env.DELIVERY_FEE_PAISE).toBe(0);
    expect(env.MCP_URL).toBe('http://localhost:4000/mcp');
  });

  it('names every missing required variable without leaking values', () => {
    let error: unknown;
    try {
      parseEnv('api', apiEnvSchema, { AUTH_SECRET: 'short-but-sensitive-value' });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(EnvValidationError);
    const message = (error as EnvValidationError).message;
    expect(message).toContain('DATABASE_URL: is required but not set');
    expect(message).toContain('AUTH_SECRET: must be at least 32 characters');
    expect(message).not.toContain('short-but-sensitive-value');
  });

  it('treats empty strings as unset', () => {
    expect(() =>
      parseEnv('api', apiEnvSchema, { DATABASE_URL: '  ', AUTH_SECRET: VALID_SECRET }),
    ).toThrow(/DATABASE_URL: is required but not set/);
  });

  it('rejects non-PostgreSQL database URLs', () => {
    expect(() =>
      parseEnv('api', apiEnvSchema, {
        DATABASE_URL: 'mysql://user:pass@localhost/db',
        AUTH_SECRET: VALID_SECRET,
      }),
    ).toThrow(/postgres/);
  });

  it('accepts Neon-style URLs with query parameters', () => {
    const env = parseEnv('api', apiEnvSchema, {
      DATABASE_URL:
        'postgresql://user:pass@ep-example-123.eu-central-1.aws.neon.tech/neondb?sslmode=require',
      AUTH_SECRET: VALID_SECRET,
    });
    expect(env.DATABASE_URL).toContain('sslmode=require');
  });

  it('rejects the .env.example placeholder secret', () => {
    expect(() =>
      parseEnv('api', apiEnvSchema, {
        DATABASE_URL: VALID_DB,
        AUTH_SECRET: 'replace-with-a-random-string-of-at-least-32-characters',
      }),
    ).toThrow(/placeholder/);
  });

  it('parses boolean and numeric strings strictly', () => {
    const env = parseEnv('api', apiEnvSchema, {
      DATABASE_URL: VALID_DB,
      AUTH_SECRET: VALID_SECRET,
      ENFORCE_OPENING_HOURS: 'false',
      API_PORT: '8080',
    });
    expect(env.ENFORCE_OPENING_HOURS).toBe(false);
    expect(env.API_PORT).toBe(8080);
    expect(() =>
      parseEnv('api', apiEnvSchema, {
        DATABASE_URL: VALID_DB,
        AUTH_SECRET: VALID_SECRET,
        API_PORT: '99999',
      }),
    ).toThrow(/API_PORT/);
  });

  it('rejects an invalid business time zone', () => {
    expect(() =>
      parseEnv('api', apiEnvSchema, {
        DATABASE_URL: VALID_DB,
        AUTH_SECRET: VALID_SECRET,
        BUSINESS_TIMEZONE: 'Mars/Olympus_Mons',
      }),
    ).toThrow(/BUSINESS_TIMEZONE/);
  });

  it('requires ANTHROPIC_API_KEY when the agent uses the anthropic provider', () => {
    const base = { DATABASE_URL: VALID_DB, AUTH_SECRET: VALID_SECRET };
    expect(() => parseEnv('agent', agentEnvSchema, base)).toThrow(
      /ANTHROPIC_API_KEY: is required when LLM_PROVIDER=anthropic/,
    );
    const env = parseEnv('agent', agentEnvSchema, { ...base, ANTHROPIC_API_KEY: 'test-key' });
    expect(env.LLM_MODEL).toBe('claude-opus-5-5');
  });

  it('selects the OpenRouter provider only with its own key and a pinned free model', () => {
    const base = { DATABASE_URL: VALID_DB, AUTH_SECRET: VALID_SECRET, LLM_PROVIDER: 'openrouter' };
    expect(() => parseEnv('agent', agentEnvSchema, base)).toThrow(
      /OPENROUTER_API_KEY: is required when LLM_PROVIDER=openrouter/,
    );
    // An Anthropic key does not satisfy the OpenRouter provider (and is not required by it).
    expect(() => parseEnv('agent', agentEnvSchema, { ...base, ANTHROPIC_API_KEY: 'x' })).toThrow(
      /OPENROUTER_API_KEY/,
    );
    const env = parseEnv('agent', agentEnvSchema, { ...base, OPENROUTER_API_KEY: 'test-key' });
    expect(env.LLM_PROVIDER).toBe('openrouter');
    expect(env.OPENROUTER_MODEL).toBe('z-ai/glm-5.3:free');
    expect(env.OPENROUTER_MIN_REQUEST_INTERVAL_MS).toBe(3_100);
    expect(() => parseEnv('agent', agentEnvSchema, { ...base, LLM_PROVIDER: 'openai' })).toThrow(
      /LLM_PROVIDER/,
    );
  });

  it('selects the Google provider only with its key, the pinned model and a free-tier attestation', () => {
    const base = { DATABASE_URL: VALID_DB, AUTH_SECRET: VALID_SECRET, LLM_PROVIDER: 'google' };
    expect(() => parseEnv('agent', agentEnvSchema, base)).toThrow(/GOOGLE_API_KEY: is required/);
    expect(() => parseEnv('agent', agentEnvSchema, { ...base, GOOGLE_API_KEY: 'k' })).toThrow(
      /GOOGLE_BILLING_TIER: must be set to free/,
    );
    const env = parseEnv('agent', agentEnvSchema, {
      ...base,
      GOOGLE_API_KEY: 'k',
      GOOGLE_BILLING_TIER: 'free',
    });
    expect(env.GOOGLE_MODEL).toBe('gemini-3.5-flash-lite');
    expect(env.GOOGLE_MIN_REQUEST_INTERVAL_MS).toBe(4_100);
    for (const model of [
      'gemini-3.6-flash',
      'gemini-4-carbon',
      'gemini-2.5-flash',
      'gemini-3.5-flash-lite-paid',
    ]) {
      expect(() =>
        parseEnv('agent', agentEnvSchema, {
          ...base,
          GOOGLE_API_KEY: 'k',
          GOOGLE_BILLING_TIER: 'free',
          GOOGLE_MODEL: model,
        }),
      ).toThrow(/GOOGLE_MODEL/);
    }
    for (const tier of ['paid', 'tier1', 'FREE ']) {
      expect(() =>
        parseEnv('agent', agentEnvSchema, {
          ...base,
          GOOGLE_API_KEY: 'k',
          GOOGLE_BILLING_TIER: tier,
        }),
      ).toThrow(/GOOGLE_BILLING_TIER/);
    }
  });

  it.each([
    'z-ai/glm-5.3', // paid variant: no :free suffix
    'anthropic/claude-opus-5.5',
    '~z-ai/glm-latest:free', // moving alias
    'openrouter/free', // OpenRouter's auto router
    'openrouter/auto',
    'glm-5.3:free', // no author
    'z-ai/glm-5.3:free:nitro',
  ])('rejects OPENROUTER_MODEL=%j (paid, unpinned or malformed)', (model) => {
    expect(() =>
      parseEnv('agent', agentEnvSchema, {
        DATABASE_URL: VALID_DB,
        AUTH_SECRET: VALID_SECRET,
        LLM_PROVIDER: 'openrouter',
        OPENROUTER_API_KEY: 'test-key',
        OPENROUTER_MODEL: model,
      }),
    ).toThrow(/OPENROUTER_MODEL/);
  });

  it('parses agent model and loop settings with safe defaults and bounds', () => {
    const base = {
      DATABASE_URL: VALID_DB,
      AUTH_SECRET: VALID_SECRET,
      ANTHROPIC_API_KEY: 'test-key',
    };
    const env = parseEnv('agent', agentEnvSchema, base);
    expect(env.LLM_MAX_TOKENS).toBe(16_000);
    expect(env.LLM_EFFORT).toBe('medium');
    expect(env.LLM_REFUSAL_FALLBACK).toBe(true);
    expect(env.AGENT_MAX_TOOL_STEPS).toBe(8);
    expect(env.MCP_TOOL_TIMEOUT_MS).toBe(30_000);
    expect(env.CORS_ORIGINS).toBeUndefined();
    const custom = parseEnv('agent', agentEnvSchema, {
      ...base,
      LLM_EFFORT: 'high',
      LLM_REFUSAL_FALLBACK: 'false',
      CORS_ORIGINS: 'http://localhost:3000',
    });
    expect(custom.LLM_EFFORT).toBe('high');
    expect(custom.LLM_REFUSAL_FALLBACK).toBe(false);
    expect(custom.CORS_ORIGINS).toEqual(['http://localhost:3000']);
    expect(() => parseEnv('agent', agentEnvSchema, { ...base, LLM_EFFORT: 'extreme' })).toThrow(
      /LLM_EFFORT/,
    );
    expect(() => parseEnv('agent', agentEnvSchema, { ...base, AGENT_MAX_TOOL_STEPS: '0' })).toThrow(
      /AGENT_MAX_TOOL_STEPS/,
    );
    expect(() => parseEnv('agent', agentEnvSchema, { ...base, LLM_MAX_TOKENS: '10' })).toThrow(
      /LLM_MAX_TOKENS/,
    );
  });

  it('reports the missing provider key together with other missing variables', () => {
    expect(() => parseEnv('agent', agentEnvSchema, {})).toThrow(
      /DATABASE_URL: is required[\s\S]*AUTH_SECRET: is required[\s\S]*ANTHROPIC_API_KEY: is required when LLM_PROVIDER=anthropic/,
    );
  });

  it('order lifecycle simulation: on_read by default, off allowed, anything else rejected', () => {
    const base = { DATABASE_URL: VALID_DB, AUTH_SECRET: VALID_SECRET };
    expect(parseEnv('api', apiEnvSchema, base).ORDER_LIFECYCLE_SIMULATION).toBe('on_read');
    expect(
      parseEnv('mcp-server', mcpServerEnvSchema, { ...base, ORDER_LIFECYCLE_SIMULATION: 'off' })
        .ORDER_LIFECYCLE_SIMULATION,
    ).toBe('off');
    expect(() =>
      parseEnv('api', apiEnvSchema, { ...base, ORDER_LIFECYCLE_SIMULATION: 'realtime' }),
    ).toThrow(/ORDER_LIFECYCLE_SIMULATION/);
  });

  it('parses API hardening settings (CORS list, proxy trust, rate limits)', () => {
    const base = { DATABASE_URL: VALID_DB, AUTH_SECRET: VALID_SECRET };
    const defaults = parseEnv('api', apiEnvSchema, base);
    expect(defaults.CORS_ORIGINS).toBeUndefined();
    expect(defaults).toMatchObject({
      TRUST_PROXY: false,
      RATE_LIMIT_GLOBAL_PER_MINUTE: 600,
      RATE_LIMIT_AUTH_PER_MINUTE: 10,
      RATE_LIMIT_EVAL_TOKEN_PER_MINUTE: 300,
    });
    const set = parseEnv('api', apiEnvSchema, {
      ...base,
      CORS_ORIGINS: 'http://localhost:3000, https://genie.example.com',
      TRUST_PROXY: 'true',
    });
    expect(set.CORS_ORIGINS).toEqual(['http://localhost:3000', 'https://genie.example.com']);
    expect(set.TRUST_PROXY).toBe(true);
    expect(() => parseEnv('api', apiEnvSchema, { ...base, CORS_ORIGINS: 'not a url' })).toThrow(
      /CORS_ORIGINS/,
    );
    expect(() =>
      parseEnv('api', apiEnvSchema, { ...base, RATE_LIMIT_AUTH_PER_MINUTE: '0' }),
    ).toThrow(/RATE_LIMIT_AUTH_PER_MINUTE/);
  });

  it('lets the web app start with defaults only', () => {
    expect(parseEnv('web', webEnvSchema, {}).API_URL).toBe('http://localhost:4000');
  });
});

describe('loadRootEnvFile', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function makeWorkspace(envContents?: string): { root: string; nested: string } {
    const root = mkdtempSync(join(tmpdir(), 'twiggy-config-'));
    dirs.push(root);
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages: []\n');
    if (envContents !== undefined) writeFileSync(join(root, '.env'), envContents);
    const nested = join(root, 'apps', 'api');
    mkdirSync(nested, { recursive: true });
    return { root, nested };
  }

  it('finds the workspace root from a nested directory', () => {
    const { root, nested } = makeWorkspace();
    expect(findWorkspaceRoot(nested)).toBe(root);
  });

  it('loads the root .env without overriding existing variables', () => {
    const { root, nested } = makeWorkspace('A=from-file\nB=from-file\n');
    const target: NodeJS.ProcessEnv = { A: 'from-platform' };
    expect(loadRootEnvFile({ cwd: nested, target })).toBe(join(root, '.env'));
    expect(target.A).toBe('from-platform');
    expect(target.B).toBe('from-file');
  });

  it('returns undefined when no .env exists', () => {
    const { nested } = makeWorkspace();
    expect(loadRootEnvFile({ cwd: nested, target: {} })).toBeUndefined();
  });
});
