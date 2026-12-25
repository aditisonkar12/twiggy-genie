import type { User } from '@twiggy/database';
import { normalizeUserAllergens } from '@twiggy/guardrails';
import {
  EVAL_TOKEN_PATH,
  EvalTokenRequestSchema,
  LoginRequestSchema,
  SignupRequestSchema,
} from '@twiggy/shared';
import type { FastifyInstance } from 'fastify';
import {
  hashBearerToken,
  hashPassword,
  issueToken,
  readBearerToken,
  verifyAgainstDummy,
  verifyPassword,
} from '../auth.js';
import type { AppDeps } from '../deps.js';
import { apiError, parseInput } from '../errors.js';
import { API_TRANSACTION_OPTIONS } from '../transactions.js';
import { toProfile } from './account.js';

/** Validates raw allergen labels with the Phase 3 rule (no aliases). */
export function allergensOrThrow(labels: unknown): string[] {
  const normalized = normalizeUserAllergens(labels);
  if (!normalized.ok) {
    throw apiError(
      'VALIDATION_ERROR',
      'Unsupported allergen label.',
      { field: 'allergens' },
      normalized.violations,
    );
  }
  return normalized.allergens;
}

export async function publicRoutes(app: FastifyInstance, deps: AppDeps): Promise<void> {
  /**
   * POST /api/eval/token: competition contract.
   * Creates a FRESH evaluation user (+ empty cart) and returns exactly {"token": "..."}.
   */
  app.post(
    EVAL_TOKEN_PATH,
    { config: { rateLimit: { max: deps.rateLimits.evalTokenPerMinute, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const body = parseInput(EvalTokenRequestSchema, request.body);
      const allergens = allergensOrThrow(body.allergens);
      const now = deps.now();
      const token = await deps.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            isEvaluationUser: true,
            city: body.city,
            diet: body.diet,
            allergens,
            defaultBudgetPaise: body.budget ?? null,
          },
        });
        await tx.cart.create({ data: { userId: user.id } });
        const issued = await issueToken(tx, {
          userId: user.id,
          purpose: 'evaluation',
          authSecret: deps.authSecret,
          ttlSeconds: deps.evalTokenTtlSeconds,
          now,
        });
        return issued.token;
      }, API_TRANSACTION_OPTIONS);
      // Exactly one field. Nothing else (no user ID, expiry or hash) is returned.
      return reply.code(200).send({ token });
    },
  );

  const authLimit = {
    config: { rateLimit: { max: deps.rateLimits.authPerMinute, timeWindow: '1 minute' } },
  };

  /** POST /api/auth/signup: creates a registered user and returns a session token. */
  app.post('/api/auth/signup', authLimit, async (request, reply) => {
    const body = parseInput(SignupRequestSchema, request.body);
    const allergens = allergensOrThrow(body.allergens);
    const passwordHash = await hashPassword(body.password);
    const now = deps.now();
    let user: User;
    let session: { token: string; expiresAt: Date };
    try {
      ({ user, session } = await deps.prisma.$transaction(async (tx) => {
        const created = await tx.user.create({
          data: {
            email: body.email,
            passwordHash,
            name: body.name ?? null,
            city: body.city,
            diet: body.diet,
            allergens,
            defaultBudgetPaise: body.budget ?? null,
            isEvaluationUser: false,
          },
        });
        await tx.cart.create({ data: { userId: created.id } });
        const issued = await issueToken(tx, {
          userId: created.id,
          purpose: 'session',
          authSecret: deps.authSecret,
          ttlSeconds: deps.sessionTtlSeconds,
          now,
        });
        return { user: created, session: issued };
      }, API_TRANSACTION_OPTIONS));
    } catch (error) {
      if ((error as { code?: string }).code === 'P2002') {
        throw apiError('EMAIL_TAKEN', 'An account with this email already exists.');
      }
      throw error;
    }
    return reply.code(201).send({
      token: session.token,
      tokenType: 'Bearer',
      expiresAt: session.expiresAt.toISOString(),
      user: toProfile(user),
    });
  });

  /** POST /api/auth/login: same 401 for unknown email and wrong password. */
  app.post('/api/auth/login', authLimit, async (request, reply) => {
    const body = parseInput(LoginRequestSchema, request.body);
    const user = await deps.prisma.user.findUnique({ where: { email: body.email } });
    const valid = user?.passwordHash
      ? await verifyPassword(user.passwordHash, body.password)
      : false;
    if (!user?.passwordHash) await verifyAgainstDummy(body.password);
    if (!user || !valid) throw apiError('INVALID_CREDENTIALS', 'Email or password is incorrect.');
    const session = await issueToken(deps.prisma, {
      userId: user.id,
      purpose: 'session',
      authSecret: deps.authSecret,
      ttlSeconds: deps.sessionTtlSeconds,
      now: deps.now(),
    });
    return reply.code(200).send({
      token: session.token,
      tokenType: 'Bearer',
      expiresAt: session.expiresAt.toISOString(),
      user: toProfile(user),
    });
  });

  /**
   * POST /api/auth/logout: revokes the presented token. Idempotent: an already
   * revoked, expired or unknown token also gets 204, revealing nothing.
   */
  app.post('/api/auth/logout', authLimit, async (request, reply) => {
    const token = readBearerToken(request);
    if (token) {
      await deps.prisma.accessToken.updateMany({
        where: { tokenHash: hashBearerToken(deps.authSecret, token), revokedAt: null },
        data: { revokedAt: deps.now() },
      });
    }
    return reply.code(204).send();
  });
}
