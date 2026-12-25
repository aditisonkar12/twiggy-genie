import { z } from 'zod';

/*
 * Environment schemas, composed per service. Every variable is documented in
 * the repository-root .env.example. Validation happens only when a service
 * entry point calls parseEnv(); importing this module never reads the
 * environment, so typecheck/build/test run without real secrets.
 */

const PLACEHOLDER_PATTERN = /replace[-_ ]?with|change[-_ ]?me|your[-_ ]/i;

const port = z.coerce.number().int().min(1).max(65535);
const positiveSeconds = z.coerce.number().int().positive();

const postgresUrl = z.url({
  protocol: /^postgres(ql)?$/,
  error: 'must be a postgres:// or postgresql:// connection URL',
});

const secret = z
  .string()
  .min(32, 'must be at least 32 characters')
  .refine((value) => !PLACEHOLDER_PATTERN.test(value), {
    message: 'still contains the .env.example placeholder; generate a real secret',
  });

const timeZone = z.string().refine(
  (value) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  },
  { message: 'must be a valid IANA time zone such as Asia/Kolkata' },
);

export const runtimeShape = {
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  HOST: z.string().min(1).default('0.0.0.0'),
};

export const urlShape = {
  APP_URL: z.url().default('http://localhost:3000'),
  API_URL: z.url().default('http://localhost:4000'),
  MCP_URL: z.url().default('http://localhost:4000/mcp'),
  AGENT_URL: z.url().default('http://localhost:4100'),
};

export const databaseShape = {
  DATABASE_URL: postgresUrl,
  DIRECT_DATABASE_URL: postgresUrl.optional(),
};

export const authShape = {
  AUTH_SECRET: secret,
  SESSION_TTL_SECONDS: positiveSeconds.default(7 * 24 * 60 * 60),
  EVAL_TOKEN_TTL_SECONDS: positiveSeconds.default(24 * 60 * 60),
};

export const commerceShape = {
  BUSINESS_TIMEZONE: timeZone.default('Asia/Kolkata'),
  ENFORCE_OPENING_HOURS: z.stringbool().default(true),
  CONFIRMATION_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),
  DELIVERY_FEE_PAISE: z.coerce.number().int().min(0).default(0),
  ORDER_STATUS_STEP_SECONDS: positiveSeconds.default(60),
  /**
   * on_read: an order's simulated status advances one step every
   * ORDER_STATUS_STEP_SECONDS after placement, applied when it is tracked,
   * listed or cancelled. off: status stays PLACED unless cancelled.
   */
  ORDER_LIFECYCLE_SIMULATION: z.enum(['off', 'on_read']).default('on_read'),
};

export const llmShape = {
  LLM_PROVIDER: z.enum(['anthropic']).default('anthropic'),
  LLM_MODEL: z.string().min(1).default('claude-opus-5-5'),
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
};

/** Shared by the REST API and the agent (both are called from the browser). */
export const httpShape = {
  /** Comma-separated browser origins allowed by CORS. Defaults to APP_URL. */
  CORS_ORIGINS: z
    .string()
    .optional()
    .transform((v) =>
      v
        ? v
            .split(',')
            .map((o) => o.trim())
            .filter(Boolean)
        : undefined,
    )
    .pipe(z.array(z.url()).optional()),
  /** Trust X-Forwarded-For from a reverse proxy (set true behind a hosting proxy). */
  TRUST_PROXY: z.stringbool().default(false),
};

/*
 * Model controls. Current Claude models reject sampling parameters
 * (temperature/top_p/top_k), so there is deliberately no LLM_TEMPERATURE:
 * LLM_EFFORT and LLM_MAX_TOKENS are the controls.
 */
export const agentShape = {
  LLM_MAX_TOKENS: z.coerce.number().int().min(1024).max(128_000).default(16_000),
  LLM_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('medium'),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(600_000).default(120_000),
  /** Retries of the model call itself (never of tool calls). */
  LLM_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  LLM_REFUSAL_FALLBACK: z.stringbool().default(true),
  /** Maximum model steps (tool rounds) per user message. */
  AGENT_MAX_TOOL_STEPS: z.coerce.number().int().min(1).max(20).default(8),
  /** User turns of history sent to the model. */
  AGENT_HISTORY_TURNS: z.coerce.number().int().min(2).max(100).default(20),
  MCP_TOOL_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
  RATE_LIMIT_AGENT_PER_MINUTE: z.coerce.number().int().positive().default(60),
};

export const apiEnvSchema = z.object({
  ...runtimeShape,
  ...urlShape,
  ...databaseShape,
  ...authShape,
  ...commerceShape,
  API_PORT: port.default(4000),
  ...httpShape,
  RATE_LIMIT_GLOBAL_PER_MINUTE: z.coerce.number().int().positive().default(600),
  RATE_LIMIT_AUTH_PER_MINUTE: z.coerce.number().int().positive().default(10),
  RATE_LIMIT_EVAL_TOKEN_PER_MINUTE: z.coerce.number().int().positive().default(300),
});

export const mcpServerEnvSchema = z.object({
  ...runtimeShape,
  ...urlShape,
  ...databaseShape,
  ...authShape,
  ...commerceShape,
  MCP_PORT: port.default(4001),
});

export const agentEnvSchema = z
  .object({
    ...runtimeShape,
    ...urlShape,
    ...databaseShape,
    ...authShape,
    ...llmShape,
    ...httpShape,
    ...agentShape,
    AGENT_PORT: port.default(4100),
  })
  .refine((env) => env.LLM_PROVIDER !== 'anthropic' || Boolean(env.ANTHROPIC_API_KEY), {
    path: ['ANTHROPIC_API_KEY'],
    message: 'is required when LLM_PROVIDER=anthropic',
    // Run even when other variables are invalid, so every problem is reported at once.
    when: (payload) => typeof payload.value === 'object' && payload.value !== null,
  });

/** Environment needed by packages/database (client, seed, verification). */
export const databaseEnvSchema = z.object({
  NODE_ENV: runtimeShape.NODE_ENV,
  LOG_LEVEL: runtimeShape.LOG_LEVEL,
  ...databaseShape,
});

export const webEnvSchema = z.object({
  NODE_ENV: runtimeShape.NODE_ENV,
  APP_URL: urlShape.APP_URL,
  API_URL: urlShape.API_URL,
  AGENT_URL: urlShape.AGENT_URL,
});

export type DatabaseEnv = z.infer<typeof databaseEnvSchema>;
export type ApiEnv = z.infer<typeof apiEnvSchema>;
export type McpServerEnv = z.infer<typeof mcpServerEnvSchema>;
export type AgentEnv = z.infer<typeof agentEnvSchema>;
export type WebEnv = z.infer<typeof webEnvSchema>;
