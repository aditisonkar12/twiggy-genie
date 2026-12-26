import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { type AgentDeps, runTurn } from './agent.js';
import type { StoredMessage } from './conversation/messages.js';
import { deriveState } from './conversation/state.js';
import { SseWriter } from './events.js';
import { trackTurn } from './inflight.js';

/*
 * Agent HTTP routes (docs/API_CONTRACT.md §9). Every route here runs behind
 * the bearer-token hook in app.ts; `request.genie` is the ONLY source of the
 * user's identity. A user ID in a body, query or header is never read.
 */

export interface GenieAuth {
  userId: string;
  /** The caller's own token, forwarded to the MCP server for this request only. */
  token: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    genie: GenieAuth | null;
  }
}

export class AgentHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const notFound = () => new AgentHttpError(404, 'NOT_FOUND', 'Conversation not found.');

const MessageBody = z.strictObject({
  message: z
    .string()
    .trim()
    .min(1, 'must not be empty')
    .max(2000, 'must be at most 2000 characters'),
  /** Client-generated ID for this message. Re-sending the same ID replays the stored reply. */
  clientMessageId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,64}$/, 'must be 8-64 characters of A-Z a-z 0-9 _ -'),
  /** Sent by the Genie UI after the user approved a > ₹2,000 order via POST /api/v1/orders/approve-high-value. */
  approval: z.strictObject({ confirmationId: z.string().min(1).max(100) }).optional(),
});

const ListQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20) });

function auth(request: FastifyRequest): GenieAuth {
  if (!request.genie)
    throw new AgentHttpError(401, 'UNAUTHORIZED', 'A valid bearer token is required.');
  return request.genie;
}

function idParam(request: FastifyRequest): string {
  return (request.params as { id?: string }).id ?? '';
}

/** Client view of stored messages: visible text and tool outcomes, no raw tool output. */
function present(messages: StoredMessage[]) {
  return messages.map((m) => {
    if (m.role === 'user') {
      return {
        role: 'user' as const,
        text: m.content.text,
        clientMessageId: m.content.clientMessageId,
        createdAt: m.createdAt.toISOString(),
      };
    }
    if (m.role === 'assistant') {
      return {
        role: 'assistant' as const,
        turnId: m.content.turnId,
        text: m.content.text,
        toolCalls: m.content.toolCalls.map((c) => ({ id: c.id, name: c.name })),
        ...(m.content.status ? { status: m.content.status } : {}),
        ...(m.content.errorCode ? { errorCode: m.content.errorCode } : {}),
        createdAt: m.createdAt.toISOString(),
      };
    }
    return {
      role: 'tool' as const,
      turnId: m.content.turnId,
      results: m.content.results.map((r) => ({
        toolCallId: r.toolCallId,
        name: r.name,
        ok: r.ok,
        ...(r.blocked ? { blocked: true } : {}),
        ...(r.code ? { code: r.code } : {}),
        ...(r.facts ? { facts: r.facts } : {}),
      })),
      createdAt: m.createdAt.toISOString(),
    };
  });
}

export function registerConversationRoutes(app: FastifyInstance, deps: AgentDeps): void {
  /** Conversations with a turn in progress (per process). */
  const busy = new Set<string>();

  app.post('/v1/conversations', async (request, reply) => {
    const { userId } = auth(request);
    const created = await deps.store.create(userId);
    return reply.code(201).send(created);
  });

  app.get('/v1/conversations', async (request) => {
    const { userId } = auth(request);
    const query = ListQuery.safeParse(request.query ?? {});
    if (!query.success)
      throw new AgentHttpError(400, 'VALIDATION_ERROR', 'limit must be an integer from 1 to 50.');
    return { conversations: await deps.store.list(userId, query.data.limit) };
  });

  app.get('/v1/conversations/:id', async (request) => {
    const { userId } = auth(request);
    const id = idParam(request);
    if (!(await deps.store.findOwned(userId, id))) throw notFound();
    const history = await deps.store.load(id);
    const state = deriveState(history);
    const now = deps.now().getTime();
    const p = state.pendingPreview;
    return {
      conversationId: id,
      messages: present(history),
      state: {
        pendingPreview:
          p && !p.stale && (!p.expiresAt || Date.parse(p.expiresAt) > now)
            ? {
                confirmationId: p.confirmationId,
                totalPaise: p.totalPaise,
                totalRupees: p.totalRupees,
                requiresHighValueApproval: p.requiresHighValueApproval,
                expiresAt: p.expiresAt,
              }
            : null,
        lastOrder: state.lastOrder,
      },
      inProgress: busy.has(id),
    };
  });

  app.post(
    '/v1/conversations/:id/messages',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { userId, token } = auth(request);
      const id = idParam(request);
      const body = MessageBody.safeParse(request.body ?? {});
      if (!body.success) {
        const issue = body.error.issues[0];
        throw new AgentHttpError(
          400,
          'VALIDATION_ERROR',
          `${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'invalid'}`,
        );
      }
      if (!(await deps.store.findOwned(userId, id))) throw notFound();
      if (busy.has(id)) {
        throw new AgentHttpError(
          409,
          'CONVERSATION_BUSY',
          'A reply is still being generated in this conversation. Wait for it to finish.',
        );
      }
      busy.add(id);

      const controller = new AbortController();
      const res = reply.raw;
      // The response closes when the client disconnects (or when we end it).
      res.on('close', () => {
        if (!res.writableFinished) controller.abort();
      });

      reply.hijack();
      const writer = new SseWriter(res);
      // Headers set by hooks (CORS, request ID) must be copied: hijack bypasses them.
      const inherited: Record<string, string> = {};
      for (const [k, v] of Object.entries(reply.getHeaders()))
        if (typeof v === 'string') inherited[k] = v;
      writer.open({ ...inherited, 'x-request-id': request.id });

      await trackTurn(
        (async () => {
          try {
            const status = await runTurn(deps, {
              conversationId: id,
              token,
              text: body.data.message,
              clientMessageId: body.data.clientMessageId,
              ...(body.data.approval
                ? { approvalConfirmationId: body.data.approval.confirmationId }
                : {}),
              signal: controller.signal,
              emit: (event) => writer.send(event),
            });
            request.log.info({ conversationId: id, status }, 'turn finished');
          } catch (error) {
            // Persistence failures before/around the turn: report on the open stream.
            request.log.error(
              { err: error instanceof Error ? error.message : 'unknown' },
              'turn crashed',
            );
            writer.send({
              type: 'error',
              code: 'INTERNAL_ERROR',
              message: 'Something went wrong. Please try again.',
            });
            writer.send({ type: 'message_end', turnId: '', status: 'failed' });
          } finally {
            busy.delete(id);
            writer.end();
          }
        })(),
      );
    },
  );
}
