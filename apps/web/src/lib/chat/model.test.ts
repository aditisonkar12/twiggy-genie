import { describe, expect, it } from 'vitest';
import type { AgentEvent, StoredMessageView } from '../types';
import {
  applyEvent,
  latestPreviewId,
  markInterrupted,
  markNotSent,
  newTurn,
  type Turn,
  turnsFromHistory,
} from './model';

const run = (events: AgentEvent[], start: Turn = newTurn('m-1', 'add a dosa')) =>
  events.reduce(applyEvent, start);
const start: AgentEvent = {
  type: 'message_start',
  conversationId: 'c',
  turnId: 't1',
  replayed: false,
};

describe('applyEvent', () => {
  it('streams text, then tool activity in order, and finishes on message_end', () => {
    const t = run([
      start,
      { type: 'text_delta', text: 'Adding ' },
      { type: 'text_delta', text: 'it.' },
      {
        type: 'tool_call_start',
        toolCallId: 'x',
        name: 'add_to_cart',
        input: { dish_id: 'D0001' },
      },
      {
        type: 'tool_call_result',
        toolCallId: 'x',
        name: 'add_to_cart',
        ok: true,
        data: { itemCount: 1 },
      },
      { type: 'text_delta', text: 'Done.' },
      { type: 'message_end', turnId: 't1', status: 'completed' },
    ]);
    expect(t.status).toBe('completed');
    expect(t.blocks).toEqual([
      { kind: 'text', text: 'Adding it.' },
      {
        kind: 'tool',
        toolCallId: 'x',
        name: 'add_to_cart',
        input: { dish_id: 'D0001' },
        status: 'ok',
        data: { itemCount: 1 },
      },
      { kind: 'text', text: 'Done.' },
    ]);
  });

  it('a tool stays "running" until the backend reports; errors and blocks keep their codes', () => {
    let t = run([
      start,
      { type: 'tool_call_start', toolCallId: 'x', name: 'add_to_cart', input: {} },
    ]);
    expect(t.blocks[0]).toMatchObject({ status: 'running' });
    t = applyEvent(t, {
      type: 'tool_call_result',
      toolCallId: 'x',
      name: 'add_to_cart',
      ok: false,
      error: { code: 'ALLERGEN_CONFLICT', message: 'Contains peanut' },
    });
    expect(t.blocks[0]).toMatchObject({
      status: 'error',
      code: 'ALLERGEN_CONFLICT',
      message: 'Contains peanut',
    });
    expect(t.blocks[0]).not.toHaveProperty('data');
    const b = run([
      start,
      { type: 'tool_call_start', toolCallId: 'p', name: 'place_order', input: {} },
      {
        type: 'tool_call_blocked',
        toolCallId: 'p',
        name: 'place_order',
        code: 'CONFIRMATION_NOT_GIVEN',
        message: 'not confirmed',
      },
    ]);
    expect(b.blocks[0]).toMatchObject({ status: 'blocked', code: 'CONFIRMATION_NOT_GIVEN' });
  });

  it('a replay starts from a clean slate, so a retried message never shows its reply twice', () => {
    const first = run([
      start,
      { type: 'text_delta', text: 'Your order is placed.' },
      { type: 'order_completed', orderId: 'o1', status: 'PLACED', totalRupees: '686.00' },
    ]);
    const replay = run(
      [
        { type: 'message_start', conversationId: 'c', turnId: 't1', replayed: true },
        { type: 'text_delta', text: 'Your order is placed.' },
        { type: 'order_completed', orderId: 'o1', status: 'PLACED', totalRupees: '686.00' },
        { type: 'message_end', turnId: 't1', status: 'replayed' },
      ],
      first,
    );
    expect(replay.blocks.filter((b) => b.kind === 'order')).toHaveLength(1);
    expect(replay.blocks.filter((b) => b.kind === 'text')).toEqual([
      { kind: 'text', text: 'Your order is placed.' },
    ]);
    expect(replay).toMatchObject({ status: 'replayed', replayed: true });
  });

  it('keeps one approval card per confirmation even if the event repeats', () => {
    const approval: AgentEvent = {
      type: 'approval_required',
      reason: 'HIGH_VALUE_ORDER',
      confirmationId: 'tgc_1',
      totalPaise: 205800,
      totalRupees: '2058.00',
      thresholdRupees: '2000.00',
      expiresAt: 'x',
      approve: {
        method: 'POST',
        path: '/api/v1/orders/approve-high-value',
        body: { confirmationId: 'tgc_1' },
      },
    };
    expect(
      run([start, approval, approval]).blocks.filter((b) => b.kind === 'approval'),
    ).toHaveLength(1);
  });
});

describe('failure states', () => {
  it('an interrupted stream marks unfinished tools as unknown, never as done', () => {
    const t = markInterrupted(
      run([start, { type: 'tool_call_start', toolCallId: 'x', name: 'place_order', input: {} }]),
    );
    expect(t.status).toBe('interrupted');
    expect(t.blocks[0]).toMatchObject({ status: 'error', code: 'UNKNOWN_OUTCOME' });
    // A finished turn is never downgraded.
    expect(markInterrupted({ ...t, status: 'completed' }).status).toBe('completed');
  });

  it('a refused send keeps the message and says whether a retry is safe', () => {
    const t = newTurn('m-2', 'hello');
    expect(
      markNotSent(t, { status: 409, code: 'CONVERSATION_BUSY', message: 'busy' }).sendError,
    ).toEqual({ code: 'CONVERSATION_BUSY', message: 'busy', retryable: true });
    expect(
      markNotSent(t, { status: 0, code: 'NETWORK_ERROR', message: 'offline' }).sendError?.retryable,
    ).toBe(true);
    expect(
      markNotSent(t, { status: 400, code: 'VALIDATION_ERROR', message: 'too long' }).sendError
        ?.retryable,
    ).toBe(false);
    expect(
      markNotSent(t, { status: 400, code: 'VALIDATION_ERROR', message: 'too long' }).userText,
    ).toBe('hello');
  });
});

describe('turnsFromHistory', () => {
  const at = '2026-12-25T10:00:00Z';
  const history: StoredMessageView[] = [
    { role: 'user', text: 'add 6 dosas', clientMessageId: 'm-a', createdAt: at },
    {
      role: 'assistant',
      turnId: 't1',
      text: '',
      toolCalls: [{ id: 'c1', name: 'add_to_cart' }],
      createdAt: at,
    },
    {
      role: 'tool',
      turnId: 't1',
      results: [{ toolCallId: 'c1', name: 'add_to_cart', ok: true }],
      createdAt: at,
    },
    {
      role: 'assistant',
      turnId: 't1',
      text: 'Added.',
      toolCalls: [],
      status: 'completed',
      createdAt: at,
    },
    { role: 'user', text: 'checkout', clientMessageId: 'm-b', createdAt: at },
    {
      role: 'assistant',
      turnId: 't2',
      text: '',
      toolCalls: [{ id: 'c2', name: 'preview_order' }],
      createdAt: at,
    },
    {
      role: 'tool',
      turnId: 't2',
      results: [
        {
          toolCallId: 'c2',
          name: 'preview_order',
          ok: true,
          facts: {
            confirmationId: 'tgc_hv',
            totalPaise: 205800,
            totalRupees: '2058.00',
            requiresHighValueApproval: true,
            expiresAt: at,
          },
        },
      ],
      createdAt: at,
    },
    {
      role: 'assistant',
      turnId: 't2',
      text: 'Needs approval.',
      toolCalls: [],
      status: 'completed',
      createdAt: at,
    },
    { role: 'user', text: 'hello', clientMessageId: 'm-c', createdAt: at },
    {
      role: 'assistant',
      turnId: 't3',
      text: '',
      toolCalls: [],
      status: 'failed',
      errorCode: 'LLM_TIMEOUT',
      createdAt: at,
    },
  ];

  it('rebuilds turns with tool outcomes, previews and (for > ₹2,000) the approval action', () => {
    const turns = turnsFromHistory(history);
    expect(turns.map((t) => t.userText)).toEqual(['add 6 dosas', 'checkout', 'hello']);
    expect(turns[0]?.blocks).toEqual([
      { kind: 'tool', toolCallId: 'c1', name: 'add_to_cart', input: {}, status: 'ok' },
      { kind: 'text', text: 'Added.' },
    ]);
    expect(turns[1]?.blocks.map((b) => b.kind)).toEqual(['tool', 'preview', 'approval', 'text']);
    expect(turns[1]?.blocks[2]).toMatchObject({
      kind: 'approval',
      confirmationId: 'tgc_hv',
      totalPaise: 205800,
    });
    expect(turns[2]).toMatchObject({
      status: 'failed',
      blocks: [{ kind: 'error', code: 'LLM_TIMEOUT' }],
    });
    expect(latestPreviewId(turns)).toBe('tgc_hv');
  });

  it('a tool call without a stored result is shown as an unknown outcome', () => {
    const turns = turnsFromHistory([
      { role: 'user', text: 'x', clientMessageId: 'm-x', createdAt: at },
      {
        role: 'assistant',
        turnId: 't',
        text: '',
        toolCalls: [{ id: 'lost', name: 'add_to_cart' }],
        status: 'cancelled',
        createdAt: at,
      },
    ]);
    expect(turns[0]?.blocks[0]).toMatchObject({ status: 'error', code: 'UNKNOWN_OUTCOME' });
  });
});
