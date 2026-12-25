import type { LlmMessage } from '../llm/types.js';
import type { StoredMessage, ToolFacts } from './messages.js';

/*
 * Conversation state is DERIVED from the persisted tool results; it is never
 * kept in memory between requests. The derivation is deterministic, so the
 * same history always yields the same state.
 */

export interface PendingPreview {
  confirmationId: string;
  totalPaise: number;
  totalRupees: string;
  requiresHighValueApproval: boolean;
  expiresAt: string;
  /** Index of the user turn in which the preview was produced. */
  userTurn: number;
  /** True once the cart changed, the preview was superseded, or placement reported a change. */
  stale: boolean;
}

export interface ConversationState {
  /** Number of user turns persisted so far. */
  userTurns: number;
  pendingPreview: PendingPreview | null;
  lastOrder: { orderId: string; status: string } | null;
  /** The PREVIOUS user turn's last add_to_cart returned CART_RESTAURANT_CONFLICT (so this message may be the answer). */
  restaurantConflictPending: boolean;
}

/** Placement failures that mean the preview can no longer be used. */
const STALE_PLACEMENT_CODES = new Set([
  'CART_CHANGED',
  'PRICE_CHANGED',
  'ADDRESS_CHANGED',
  'RESTRICTIONS_CHANGED',
  'CONFIRMATION_EXPIRED',
  'CONFIRMATION_CONSUMED',
  'CONFIRMATION_INVALIDATED',
  'CONFIRMATION_INVALID',
]);

export function deriveState(history: StoredMessage[]): ConversationState {
  const state: ConversationState = {
    userTurns: 0,
    pendingPreview: null,
    lastOrder: null,
    restaurantConflictPending: false,
  };
  let conflictThisTurn = false;
  for (const message of history) {
    if (message.role === 'user') {
      state.userTurns += 1;
      state.restaurantConflictPending = conflictThisTurn;
      conflictThisTurn = false;
      continue;
    }
    if (message.role !== 'tool') continue;
    for (const r of message.content.results) {
      if (r.blocked) continue;
      const f: ToolFacts = r.facts ?? {};
      if (r.name === 'preview_order' && r.ok && f.confirmationId) {
        state.pendingPreview = {
          confirmationId: f.confirmationId,
          totalPaise: f.totalPaise ?? 0,
          totalRupees: f.totalRupees ?? '',
          requiresHighValueApproval: f.requiresHighValueApproval === true,
          expiresAt: f.expiresAt ?? '',
          userTurn: state.userTurns,
          stale: false,
        };
      } else if (r.name === 'add_to_cart') {
        if (r.ok && state.pendingPreview) state.pendingPreview.stale = true;
        conflictThisTurn = !r.ok && r.code === 'CART_RESTAURANT_CONFLICT';
      } else if (r.name === 'place_order') {
        if (r.ok && f.orderId) {
          state.lastOrder = { orderId: f.orderId, status: f.status ?? 'PLACED' };
          state.pendingPreview = null;
        } else if (!r.ok && r.code && STALE_PLACEMENT_CODES.has(r.code) && state.pendingPreview) {
          state.pendingPreview.stale = true;
        }
      } else if ((r.name === 'cancel_order' || r.name === 'track_order') && r.ok && f.orderId) {
        state.lastOrder = {
          orderId: f.orderId,
          status: f.status ?? state.lastOrder?.status ?? 'UNKNOWN',
        };
      }
    }
  }
  return state;
}

/** Extracts the facts worth persisting from a successful tool result. */
export function factsFrom(name: string, data: unknown): ToolFacts | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const d = data as Record<string, unknown>;
  if (name === 'preview_order') {
    return {
      confirmationId: typeof d.confirmationId === 'string' ? d.confirmationId : undefined,
      totalPaise: typeof d.totalPaise === 'number' ? d.totalPaise : undefined,
      totalRupees: typeof d.totalRupees === 'string' ? d.totalRupees : undefined,
      requiresHighValueApproval: d.requiresHighValueApproval === true,
      expiresAt: typeof d.expiresAt === 'string' ? d.expiresAt : undefined,
    };
  }
  if (name === 'place_order' || name === 'track_order' || name === 'cancel_order') {
    return {
      orderId: typeof d.orderId === 'string' ? d.orderId : undefined,
      status: typeof d.status === 'string' ? d.status : undefined,
      totalPaise: typeof d.totalPaise === 'number' ? d.totalPaise : undefined,
      totalRupees: typeof d.totalRupees === 'string' ? d.totalRupees : undefined,
    };
  }
  return undefined;
}

/** First line of a tool result: the server's trusted summary (no catalog text). */
function summaryOnly(text: string): string {
  const firstLine = text.split('\n')[0] ?? '';
  return `${firstLine}\n[Older result shortened. Call the tool again if you need current details.]`;
}

/**
 * Builds the model context from persisted history (no thinking blocks, ever).
 * - Keeps the last `maxTurns` user turns (older turns are dropped whole, at a
 *   user-message boundary, so tool calls and results always stay paired).
 * - Tool outputs of turns other than the most recent `fullTurns` are shortened
 *   to their trusted summary line to bound context size.
 * - Unpaired tool calls (from a failed or cancelled turn) are removed.
 */
export function buildHistory(
  history: StoredMessage[],
  options: { maxTurns: number; fullTurns: number },
): LlmMessage[] {
  const userIdx = history.flatMap((m, i) => (m.role === 'user' ? [i] : []));
  const startIdx =
    userIdx.length > options.maxTurns ? (userIdx[userIdx.length - options.maxTurns] ?? 0) : 0;
  const kept = history.slice(startIdx);
  const fullFrom =
    userIdx.length > options.fullTurns
      ? (userIdx[userIdx.length - options.fullTurns] ?? 0) - startIdx
      : 0;

  const answered = new Set<string>();
  for (const m of kept)
    if (m.role === 'tool') for (const r of m.content.results) answered.add(r.toolCallId);

  const out: LlmMessage[] = [];
  kept.forEach((m, i) => {
    if (m.role === 'user') {
      out.push({ role: 'user', parts: [{ type: 'text', text: m.content.text }] });
    } else if (m.role === 'assistant') {
      const parts: LlmMessage['parts'] = [];
      if (m.content.text) parts.push({ type: 'text', text: m.content.text });
      for (const call of m.content.toolCalls) {
        if (answered.has(call.id))
          parts.push({ type: 'tool_call', id: call.id, name: call.name, input: call.input });
      }
      if (parts.length > 0) out.push({ role: 'assistant', parts });
    } else {
      out.push({
        role: 'user',
        parts: m.content.results.map((r) => ({
          type: 'tool_result' as const,
          toolCallId: r.toolCallId,
          content: i >= fullFrom ? r.text : summaryOnly(r.text),
          isError: !r.ok,
        })),
      });
    }
  });
  return out;
}
