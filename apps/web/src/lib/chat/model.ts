import type { AgentEvent, StoredMessageView } from '../types';

/*
 * Chat state: a list of turns (one user message + everything Genie did in
 * reply), built either live from SSE events or from the stored conversation.
 * Pure functions only; the hook in use-chat.ts drives them.
 */

export type ToolStatus = 'running' | 'ok' | 'error' | 'blocked';

export type Block =
  | { kind: 'text'; text: string }
  | {
      kind: 'tool';
      toolCallId: string;
      name: string;
      input: Record<string, unknown>;
      status: ToolStatus;
      code?: string;
      message?: string;
      /** Structured tool output (live turns only; stored history keeps a few facts). */
      data?: unknown;
      facts?: Record<string, unknown>;
    }
  | {
      kind: 'preview';
      confirmationId: string;
      totalPaise: number;
      totalRupees: string;
      expiresAt: string;
      requiresHighValueApproval: boolean;
    }
  | {
      kind: 'approval';
      confirmationId: string;
      totalPaise: number;
      totalRupees: string;
      thresholdRupees: string;
      expiresAt: string;
    }
  | { kind: 'order'; orderId: string; status: string; totalRupees: string | null }
  | { kind: 'clarification'; question: string }
  | { kind: 'error'; code: string; message: string };

export type TurnStatus =
  /** Request sent, no event yet. */
  | 'sending'
  | 'streaming'
  | 'completed'
  | 'failed'
  | 'cancelled'
  /** The stream ended without message_end (connection lost). */
  | 'interrupted'
  /** The request was refused before streaming (HTTP error / offline). The message may not exist on the server. */
  | 'not_sent'
  | 'replayed';

export interface Turn {
  /** Stable React key and the idempotency key of the message. */
  clientMessageId: string;
  userText: string;
  approvalConfirmationId?: string;
  turnId?: string;
  status: TurnStatus;
  replayed: boolean;
  blocks: Block[];
  /** Why a send failed (status not_sent). */
  sendError?: { code: string; message: string; retryable: boolean };
}

export function newTurn(
  clientMessageId: string,
  userText: string,
  approvalConfirmationId?: string,
): Turn {
  return {
    clientMessageId,
    userText,
    ...(approvalConfirmationId ? { approvalConfirmationId } : {}),
    status: 'sending',
    replayed: false,
    blocks: [],
  };
}

/** Applies one SSE event to a turn (returns a new object; never mutates). */
export function applyEvent(turn: Turn, event: AgentEvent): Turn {
  switch (event.type) {
    case 'message_start':
      // A replay re-sends the whole stored reply: start from a clean slate so nothing is duplicated.
      return {
        ...turn,
        turnId: event.turnId,
        replayed: event.replayed,
        status: 'streaming',
        blocks: [],
        sendError: undefined,
      };
    case 'text_delta': {
      const last = turn.blocks[turn.blocks.length - 1];
      if (last?.kind === 'text') {
        return {
          ...turn,
          blocks: [...turn.blocks.slice(0, -1), { kind: 'text', text: last.text + event.text }],
        };
      }
      return { ...turn, blocks: [...turn.blocks, { kind: 'text', text: event.text }] };
    }
    case 'tool_call_start':
      return {
        ...turn,
        blocks: [
          ...turn.blocks,
          {
            kind: 'tool',
            toolCallId: event.toolCallId,
            name: event.name,
            input: event.input,
            status: 'running',
          },
        ],
      };
    case 'tool_call_result':
      return updateTool(turn, event.toolCallId, (b) => ({
        ...b,
        status: event.ok ? 'ok' : 'error',
        ...(event.ok ? { data: event.data } : {}),
        ...(event.error ? { code: event.error.code, message: event.error.message } : {}),
      }));
    case 'tool_call_blocked':
      return updateTool(turn, event.toolCallId, (b) => ({
        ...b,
        status: 'blocked',
        code: event.code,
        message: event.message,
      }));
    case 'preview_ready':
      return {
        ...turn,
        blocks: [
          ...turn.blocks,
          {
            kind: 'preview',
            confirmationId: event.confirmationId,
            totalPaise: event.totalPaise,
            totalRupees: event.totalRupees,
            expiresAt: event.expiresAt,
            requiresHighValueApproval: event.requiresHighValueApproval,
          },
        ],
      };
    case 'approval_required':
      // One approval card per confirmation per turn (the agent may repeat the event).
      if (
        turn.blocks.some((b) => b.kind === 'approval' && b.confirmationId === event.confirmationId)
      )
        return turn;
      return {
        ...turn,
        blocks: [
          ...turn.blocks,
          {
            kind: 'approval',
            confirmationId: event.confirmationId,
            totalPaise: event.totalPaise,
            totalRupees: event.totalRupees,
            thresholdRupees: event.thresholdRupees,
            expiresAt: event.expiresAt,
          },
        ],
      };
    case 'clarification_required':
      return {
        ...turn,
        blocks: [...turn.blocks, { kind: 'clarification', question: event.question }],
      };
    case 'order_completed':
      return {
        ...turn,
        blocks: [
          ...turn.blocks,
          {
            kind: 'order',
            orderId: event.orderId,
            status: event.status,
            totalRupees: event.totalRupees,
          },
        ],
      };
    case 'error':
      return {
        ...turn,
        blocks: [...turn.blocks, { kind: 'error', code: event.code, message: event.message }],
      };
    case 'message_end':
      return { ...turn, status: event.status };
    default:
      return turn;
  }
}

function updateTool(
  turn: Turn,
  toolCallId: string,
  f: (b: Extract<Block, { kind: 'tool' }>) => Block,
): Turn {
  return {
    ...turn,
    blocks: turn.blocks.map((b) => (b.kind === 'tool' && b.toolCallId === toolCallId ? f(b) : b)),
  };
}

/** The stream closed before message_end. */
export function markInterrupted(turn: Turn): Turn {
  if (['completed', 'failed', 'cancelled', 'replayed'].includes(turn.status)) return turn;
  // Tools still "running" have an unknown outcome: never show them as done.
  return {
    ...turn,
    status: 'interrupted',
    blocks: turn.blocks.map((b) =>
      b.kind === 'tool' && b.status === 'running'
        ? {
            ...b,
            status: 'error',
            code: 'UNKNOWN_OUTCOME',
            message: 'The connection was lost before this step reported back.',
          }
        : b,
    ),
  };
}

const RETRYABLE = new Set([
  'NETWORK_ERROR',
  'SERVICE_UNAVAILABLE',
  'UPSTREAM_UNAVAILABLE',
  'CONVERSATION_BUSY',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
]);

export function markNotSent(
  turn: Turn,
  error: { status: number; code: string; message: string },
): Turn {
  return {
    ...turn,
    status: 'not_sent',
    sendError: {
      code: error.code,
      message: error.message,
      retryable: RETRYABLE.has(error.code) || error.status === 0 || error.status >= 500,
    },
  };
}

/**
 * Rebuilds turns from the stored conversation (GET /v1/conversations/:id).
 * Raw tool output is not stored for clients, so tools show name and outcome,
 * previews and orders show their stored facts.
 */
export function turnsFromHistory(messages: StoredMessageView[]): Turn[] {
  const turns: Turn[] = [];
  const results = new Map<
    string,
    Extract<StoredMessageView, { role: 'tool' }>['results'][number]
  >();
  for (const m of messages)
    if (m.role === 'tool') for (const r of m.results) results.set(r.toolCallId, r);

  for (const m of messages) {
    if (m.role === 'user') {
      turns.push({
        clientMessageId: m.clientMessageId,
        userText: m.text,
        status: 'completed',
        replayed: false,
        blocks: [],
      });
      continue;
    }
    const turn = turns[turns.length - 1];
    if (!turn) continue;
    if (m.role === 'assistant') {
      turn.turnId = m.turnId;
      if (m.text) turn.blocks.push({ kind: 'text', text: m.text });
      for (const call of m.toolCalls) {
        const r = results.get(call.id);
        turn.blocks.push({
          kind: 'tool',
          toolCallId: call.id,
          name: call.name,
          input: {},
          status: !r ? 'error' : r.blocked ? 'blocked' : r.ok ? 'ok' : 'error',
          ...(r?.code ? { code: r.code } : {}),
          ...(r?.facts ? { facts: r.facts } : {}),
          ...(!r ? { code: 'UNKNOWN_OUTCOME', message: 'This step did not report back.' } : {}),
        });
        const f = r?.facts ?? {};
        if (r?.ok && call.name === 'preview_order' && typeof f.confirmationId === 'string') {
          turn.blocks.push({
            kind: 'preview',
            confirmationId: f.confirmationId,
            totalPaise: typeof f.totalPaise === 'number' ? f.totalPaise : 0,
            totalRupees: typeof f.totalRupees === 'string' ? f.totalRupees : '',
            expiresAt: typeof f.expiresAt === 'string' ? f.expiresAt : '',
            requiresHighValueApproval: f.requiresHighValueApproval === true,
          });
          // approval_required events are not stored; a stored high-value preview implies one.
          if (f.requiresHighValueApproval === true) {
            turn.blocks.push({
              kind: 'approval',
              confirmationId: f.confirmationId,
              totalPaise: typeof f.totalPaise === 'number' ? f.totalPaise : 0,
              totalRupees: typeof f.totalRupees === 'string' ? f.totalRupees : '',
              thresholdRupees: '2000.00',
              expiresAt: typeof f.expiresAt === 'string' ? f.expiresAt : '',
            });
          }
        }
        if (r?.ok && call.name === 'place_order' && typeof f.orderId === 'string') {
          turn.blocks.push({
            kind: 'order',
            orderId: f.orderId,
            status: typeof f.status === 'string' ? f.status : 'PLACED',
            totalRupees: typeof f.totalRupees === 'string' ? f.totalRupees : null,
          });
        }
      }
      if (m.status) turn.status = m.status;
      if (m.status === 'failed') {
        turn.blocks.push({
          kind: 'error',
          code: m.errorCode ?? 'FAILED',
          message: 'Genie could not finish this reply.',
        });
      }
    }
  }
  return turns;
}

/** The newest preview shown in the conversation (only that one can ever be confirmed). */
export function latestPreviewId(turns: Turn[]): string | null {
  for (let t = turns.length - 1; t >= 0; t--) {
    const blocks = turns[t]?.blocks ?? [];
    for (let b = blocks.length - 1; b >= 0; b--) {
      const block = blocks[b];
      if (block?.kind === 'preview') return block.confirmationId;
    }
  }
  return null;
}

/** The structured preview_order result of the turn that produced `confirmationId` (live turns only). */
export function previewDetail(turn: Turn): unknown {
  const tool = [...turn.blocks]
    .reverse()
    .find((b) => b.kind === 'tool' && b.name === 'preview_order' && b.status === 'ok');
  return tool?.kind === 'tool' ? tool.data : undefined;
}
