import { createCommerceConfig } from '@twiggy/commerce';
import { createPrismaClient, type PrismaClient } from '@twiggy/database';
import type { FastifyInstance, FastifyServerOptions, InjectOptions } from 'fastify';
import { describe, expect, inject } from 'vitest';
import { type ApiOptions, buildApp } from '../app.js';

/** Obviously fake secret for tests only. */
export const TEST_SECRET = 'api-test-secret-not-a-real-key-0123456789abcdef';
export const TEST_ORIGIN = 'http://localhost:3000';

const databaseUrl = inject('apiDatabaseUrl');
export const describeDb = databaseUrl ? describe : describe.skip;

export function testPrisma(maxConnections = 6): PrismaClient {
  if (!databaseUrl) throw new Error('No API test database configured');
  return createPrismaClient({ databaseUrl, maxConnections });
}

export const ist = (hhmm: string, date = '2026-12-25'): Date =>
  new Date(`${date}T${hhmm}:00+05:30`);

export class TestClock {
  constructor(private current: Date) {}
  now = (): Date => new Date(this.current.getTime());
  set(at: Date): void {
    this.current = new Date(at.getTime());
  }
  advanceSeconds(seconds: number): void {
    this.current = new Date(this.current.getTime() + seconds * 1000);
  }
}

export const SESSION_TTL = 3600;
export const EVAL_TTL = 7200;

export function buildTestApp(
  prisma: PrismaClient,
  options: {
    at?: Date;
    rateLimits?: ApiOptions['rateLimits'];
    logger?: FastifyServerOptions['logger'];
  } = {},
) {
  const clock = new TestClock(options.at ?? ist('12:00'));
  const app = buildApp({
    prisma,
    commerce: createCommerceConfig({ authSecret: TEST_SECRET }),
    authSecret: TEST_SECRET,
    sessionTtlSeconds: SESSION_TTL,
    evalTokenTtlSeconds: EVAL_TTL,
    corsOrigins: [TEST_ORIGIN],
    rateLimits: {
      globalPerMinute: 100_000,
      authPerMinute: 100_000,
      evalTokenPerMinute: 100_000,
      ...options.rateLimits,
    },
    now: clock.now,
    logger: options.logger ?? false,
  });
  return { app, clock };
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export interface Call {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: test helper over arbitrary JSON; every use is asserted.
  body: any;
  headers: Record<string, unknown>;
  raw: string;
}

export async function call(app: FastifyInstance, options: InjectOptions): Promise<Call> {
  const response = await app.inject(options);
  let body: unknown = null;
  try {
    body = response.body ? JSON.parse(response.body) : null;
  } catch {
    body = response.body;
  }
  return { status: response.statusCode, body, headers: response.headers, raw: response.body };
}

export const DEFAULT_EVAL_PROFILE = {
  diet: 'veg',
  allergens: ['peanut'],
  city: 'Bengaluru',
  budget: 500,
};

/** Creates an evaluation user through the real endpoint and returns its token. */
export async function evalToken(
  app: FastifyInstance,
  profile: Record<string, unknown> = DEFAULT_EVAL_PROFILE,
): Promise<string> {
  const response = await call(app, { method: 'POST', url: '/api/eval/token', payload: profile });
  expect(response.status).toBe(200);
  return response.body.token as string;
}

let counter = 0;
export function uniqueEmail(prefix = 'user'): string {
  counter += 1;
  return `${prefix}.${Date.now().toString(36)}.${counter}@example.com`;
}

export async function signup(app: FastifyInstance, overrides: Record<string, unknown> = {}) {
  const payload = {
    email: uniqueEmail(),
    password: 'correct horse battery staple',
    name: 'Test User',
    city: 'Bengaluru',
    diet: 'veg',
    allergens: ['peanut'],
    ...overrides,
  };
  const response = await call(app, { method: 'POST', url: '/api/auth/signup', payload });
  expect(response.status).toBe(201);
  return {
    token: response.body.token as string,
    email: payload.email as string,
    password: payload.password as string,
  };
}
