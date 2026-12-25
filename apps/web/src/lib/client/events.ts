import { z } from 'zod';
import type { AgentEvent } from '../types';
import type { RawSseEvent } from './sse';

/*
 * The SSE stream is untrusted input: each event is validated against the
 * agent's documented contract (docs/API_CONTRACT.md §9.4) before the UI uses
 * it. Unknown or malformed events are dropped (and reported to the caller).
 * Tool `data` stays `unknown` here and is narrowed where it is rendered.
 */

const s = z.string();
const n = z.number();
const EventSchemas = {
  message_start: z.object({ conversationId: s, turnId: s, replayed: z.boolean() }),
  text_delta: z.object({ text: s }),
  tool_call_start: z.object({ toolCallId: s, name: s, input: z.record(s, z.unknown()) }),
  tool_call_result: z.object({
    toolCallId: s,
    name: s,
    ok: z.boolean(),
    data: z.unknown().optional(),
    error: z.object({ code: s, message: s }).optional(),
  }),
  tool_call_blocked: z.object({ toolCallId: s, name: s, code: s, message: s }),
  preview_ready: z.object({
    confirmationId: s,
    totalPaise: n,
    totalRupees: s,
    expiresAt: s,
    requiresHighValueApproval: z.boolean(),
  }),
  approval_required: z.object({
    reason: z.literal('HIGH_VALUE_ORDER'),
    confirmationId: s,
    totalPaise: n,
    totalRupees: s,
    thresholdRupees: z.literal('2000.00'),
    expiresAt: s,
    approve: z.object({
      method: z.literal('POST'),
      path: z.literal('/api/v1/orders/approve-high-value'),
      body: z.object({ confirmationId: s }),
    }),
  }),
  clarification_required: z.object({ question: s }),
  order_completed: z.object({ orderId: s, status: s, totalRupees: s.nullable() }),
  error: z.object({ code: s, message: s }),
  message_end: z.object({
    turnId: s,
    status: z.enum(['completed', 'failed', 'cancelled', 'replayed']),
  }),
} as const;

export type AgentEventType = AgentEvent['type'];
export const AGENT_EVENT_TYPES = Object.keys(EventSchemas) as AgentEventType[];

// Compile-time check that this list matches the agent's event union exactly.
type MissingHere = Exclude<AgentEventType, keyof typeof EventSchemas>;
type ExtraHere = Exclude<keyof typeof EventSchemas, AgentEventType>;
const _exhaustive: [MissingHere, ExtraHere] extends [never, never] ? true : never = true;
void _exhaustive;

export function toAgentEvent(raw: RawSseEvent): AgentEvent | null {
  const schema = (EventSchemas as Record<string, z.ZodType>)[raw.event];
  if (!schema) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw.data);
  } catch {
    return null;
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) return null;
  return { type: raw.event, ...(parsed.data as object) } as AgentEvent;
}
