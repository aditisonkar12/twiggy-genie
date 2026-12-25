import type { PrismaClient } from '@twiggy/database';
import {
  type AssistantContent,
  parseStored,
  type StoredMessage,
  type ToolResultsContent,
  type UserContent,
} from './messages.js';

/*
 * Conversation persistence (the ONLY source of truth for conversation state).
 * Every read and write is scoped by the authenticated user ID: a conversation
 * that belongs to someone else is indistinguishable from one that does not exist.
 */

export interface ConversationSummary {
  conversationId: string;
  createdAt: string;
  updatedAt: string;
  /** First user message, truncated (the user's own text). */
  title: string | null;
}

export class ConversationStore {
  constructor(private readonly prisma: PrismaClient) {}

  async create(userId: string): Promise<{ conversationId: string; createdAt: string }> {
    const row = await this.prisma.conversation.create({ data: { userId } });
    return { conversationId: row.id, createdAt: row.createdAt.toISOString() };
  }

  /** Returns the conversation only if it belongs to `userId`. */
  async findOwned(userId: string, conversationId: string): Promise<{ id: string } | null> {
    if (!/^[0-9a-f-]{36}$/i.test(conversationId)) return null;
    return this.prisma.conversation.findFirst({
      where: { id: conversationId, userId },
      select: { id: true },
    });
  }

  async list(userId: string, limit = 20): Promise<ConversationSummary[]> {
    const rows = await this.prisma.conversation.findMany({
      where: { userId },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: Math.min(Math.max(limit, 1), 50),
      include: {
        messages: {
          where: { role: 'user' },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: 1,
        },
      },
    });
    return rows.map((r) => {
      const first = r.messages[0] ? parseStored(r.messages[0]) : null;
      const text = first?.role === 'user' ? first.content.text : null;
      return {
        conversationId: r.id,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
        title: text ? text.slice(0, 80) : null,
      };
    });
  }

  /** All messages of an OWNED conversation, oldest first. Unparseable rows are skipped. */
  async load(conversationId: string): Promise<StoredMessage[]> {
    const rows = await this.prisma.conversationMessage.findMany({
      where: { conversationId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(parseStored).filter((m): m is StoredMessage => m !== null);
  }

  /**
   * Persists records in order with ONE multi-row INSERT (atomic: all rows or
   * none, and no interactive transaction holding a pooled connection).
   */
  async append(
    conversationId: string,
    records: (
      | { role: 'user'; content: UserContent }
      | { role: 'assistant'; content: AssistantContent }
      | { role: 'tool'; content: ToolResultsContent }
    )[],
  ): Promise<void> {
    if (records.length === 0) return;
    const base = Date.now();
    await this.prisma.conversationMessage.createMany({
      data: records.map((r, i) => ({
        conversationId,
        role: r.role,
        content: r.content as object,
        // Explicit, strictly increasing timestamps keep the order stable.
        createdAt: new Date(base + i),
      })),
    });
    // Recency for the conversation list only; never part of the conversation state.
    await this.prisma.conversation
      .update({
        where: { id: conversationId },
        data: { updatedAt: new Date(base + records.length) },
      })
      .catch(() => undefined);
  }
}
