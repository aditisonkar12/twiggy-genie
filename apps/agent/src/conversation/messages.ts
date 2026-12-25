import { z } from 'zod';

/*
 * Shapes persisted in conversation_messages.content (JSON). The schema's
 * `role` column carries user / assistant / tool. Only visible text, tool calls
 * and tool results are stored: no model reasoning, no provider objects.
 */

export const UserContentSchema = z.object({
  kind: z.literal('user'),
  text: z.string(),
  clientMessageId: z.string(),
  approval: z.object({ confirmationId: z.string() }).optional(),
});

export const AssistantContentSchema = z.object({
  kind: z.literal('assistant'),
  turnId: z.string(),
  text: z.string(),
  toolCalls: z.array(
    z.object({ id: z.string(), name: z.string(), input: z.record(z.string(), z.unknown()) }),
  ),
  /** Set on the last assistant record of a turn. */
  status: z.enum(['completed', 'failed', 'cancelled']).optional(),
  errorCode: z.string().optional(),
});

/** Facts the agent derives state from (no secrets beyond the user's own confirmation ID). */
export const ToolFactsSchema = z
  .object({
    confirmationId: z.string().optional(),
    totalPaise: z.number().optional(),
    totalRupees: z.string().optional(),
    requiresHighValueApproval: z.boolean().optional(),
    expiresAt: z.string().optional(),
    orderId: z.string().optional(),
    status: z.string().optional(),
  })
  .partial();

export const ToolResultsContentSchema = z.object({
  kind: z.literal('tool_results'),
  turnId: z.string(),
  results: z.array(
    z.object({
      toolCallId: z.string(),
      name: z.string(),
      ok: z.boolean(),
      /** True when the agent policy refused the call; the MCP server was not called. */
      blocked: z.boolean().optional(),
      code: z.string().optional(),
      /** Exactly what the model saw for this result. */
      text: z.string(),
      facts: ToolFactsSchema.optional(),
    }),
  ),
});

export type UserContent = z.infer<typeof UserContentSchema>;
export type AssistantContent = z.infer<typeof AssistantContentSchema>;
export type ToolResultsContent = z.infer<typeof ToolResultsContentSchema>;
export type ToolFacts = z.infer<typeof ToolFactsSchema>;

export type StoredMessage =
  | { role: 'user'; content: UserContent; createdAt: Date }
  | { role: 'assistant'; content: AssistantContent; createdAt: Date }
  | { role: 'tool'; content: ToolResultsContent; createdAt: Date };

/** Parses a database row; rows that do not match the expected shapes are skipped (never trusted). */
export function parseStored(row: {
  role: string;
  content: unknown;
  createdAt: Date;
}): StoredMessage | null {
  if (row.role === 'user') {
    const r = UserContentSchema.safeParse(row.content);
    return r.success ? { role: 'user', content: r.data, createdAt: row.createdAt } : null;
  }
  if (row.role === 'assistant') {
    const r = AssistantContentSchema.safeParse(row.content);
    return r.success ? { role: 'assistant', content: r.data, createdAt: row.createdAt } : null;
  }
  if (row.role === 'tool') {
    const r = ToolResultsContentSchema.safeParse(row.content);
    return r.success ? { role: 'tool', content: r.data, createdAt: row.createdAt } : null;
  }
  return null;
}
