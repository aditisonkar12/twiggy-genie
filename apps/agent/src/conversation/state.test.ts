import { describe, expect, it } from 'vitest';
import type { StoredMessage, ToolResultsContent } from './messages.js';
import { parseStored } from './messages.js';
import { buildHistory, deriveState } from './state.js';

const at = new Date('2026-12-25T06:30:00Z');
let n = 0;
const user = (text: string): StoredMessage => ({
  role: 'user',
  content: { kind: 'user', text, clientMessageId: `m${n++}` },
  createdAt: at,
});
const assistant = (
  text: string,
  calls: { id: string; name: string; input?: Record<string, unknown> }[] = [],
  status?: 'completed' | 'failed',
): StoredMessage => ({
  role: 'assistant',
  content: {
    kind: 'assistant',
    turnId: 't',
    text,
    toolCalls: calls.map((c) => ({ ...c, input: c.input ?? {} })),
    ...(status ? { status } : {}),
  },
  createdAt: at,
});
const tools = (results: ToolResultsContent['results']): StoredMessage => ({
  role: 'tool',
  content: { kind: 'tool_results', turnId: 't', results },
  createdAt: at,
});
const preview = (id: string, extra: Record<string, unknown> = {}) =>
  tools([
    {
      toolCallId: `c_${id}`,
      name: 'preview_order',
      ok: true,
      text: `Preview ready.\n<untrusted-data source="tool" label="preview_order">\n{}\n</untrusted-data>`,
      facts: {
        confirmationId: id,
        totalPaise: 68_600,
        totalRupees: '686.00',
        requiresHighValueApproval: false,
        expiresAt: '2026-12-25T06:35:00Z',
        ...extra,
      },
    },
  ]);

describe('deriveState', () => {
  it('tracks the latest preview, the turn it was shown in, and marks it stale after a cart change', () => {
    const h = [
      user('checkout'),
      assistant('', [{ id: 'c_tgc_1', name: 'preview_order' }]),
      preview('tgc_1'),
      assistant('Shall I place it?', [], 'completed'),
    ];
    expect(deriveState(h).pendingPreview).toMatchObject({
      confirmationId: 'tgc_1',
      userTurn: 1,
      stale: false,
    });
    const changed = [
      ...h,
      user('make it two'),
      assistant('', [{ id: 'a1', name: 'add_to_cart' }]),
      tools([{ toolCallId: 'a1', name: 'add_to_cart', ok: true, text: 'ok' }]),
    ];
    expect(deriveState(changed)).toMatchObject({ userTurns: 2, pendingPreview: { stale: true } });
    // A failed cart change does not invalidate the preview.
    const failed = [
      ...h,
      user('add D0010'),
      tools([
        {
          toolCallId: 'a2',
          name: 'add_to_cart',
          ok: false,
          code: 'ALLERGEN_CONFLICT',
          text: 'ERROR',
        },
      ]),
    ];
    expect(deriveState(failed).pendingPreview?.stale).toBe(false);
    // A newer preview replaces the older one.
    expect(deriveState([...changed, preview('tgc_2')]).pendingPreview).toMatchObject({
      confirmationId: 'tgc_2',
      userTurn: 2,
      stale: false,
    });
  });

  it('clears the preview on placement and marks it stale on change-related placement errors', () => {
    const h = [user('checkout'), preview('tgc_1'), user('yes')];
    const placed = [
      ...h,
      tools([
        {
          toolCallId: 'p',
          name: 'place_order',
          ok: true,
          text: 'ok',
          facts: { orderId: 'o1', status: 'PLACED' },
        },
      ]),
    ];
    expect(deriveState(placed)).toMatchObject({
      pendingPreview: null,
      lastOrder: { orderId: 'o1', status: 'PLACED' },
    });
    for (const code of [
      'CART_CHANGED',
      'PRICE_CHANGED',
      'CONFIRMATION_EXPIRED',
      'CONFIRMATION_CONSUMED',
    ]) {
      const s = deriveState([
        ...h,
        tools([{ toolCallId: 'p', name: 'place_order', ok: false, code, text: 'ERROR' }]),
      ]);
      expect(s.pendingPreview?.stale).toBe(true);
    }
    // Approval still pending is not a change: the preview stays usable.
    const pending = deriveState([
      ...h,
      tools([
        {
          toolCallId: 'p',
          name: 'place_order',
          ok: false,
          code: 'HIGH_VALUE_APPROVAL_REQUIRED',
          text: 'ERROR',
        },
      ]),
    ]);
    expect(pending.pendingPreview?.stale).toBe(false);
  });

  it('ignores policy-blocked calls; a restaurant conflict is answerable only in the next user message', () => {
    const blocked = deriveState([
      user('x'),
      tools([
        {
          toolCallId: 'p',
          name: 'place_order',
          ok: false,
          blocked: true,
          code: 'PREVIEW_REQUIRED',
          text: 'BLOCKED',
        },
      ]),
    ]);
    expect(blocked.lastOrder).toBeNull();
    const conflict = [
      user('add D0601'),
      tools([
        {
          toolCallId: 'a',
          name: 'add_to_cart',
          ok: false,
          code: 'CART_RESTAURANT_CONFLICT',
          text: 'ERROR',
        },
      ]),
    ];
    // The flag describes the previous turn: it is set for the message that answers the conflict.
    expect(deriveState(conflict).restaurantConflictPending).toBe(false);
    expect(deriveState([...conflict, user('yes')]).restaurantConflictPending).toBe(true);
    expect(deriveState([...conflict, user('yes'), user('again')]).restaurantConflictPending).toBe(
      false,
    );
  });
});

describe('buildHistory', () => {
  const longResult = (id: string) =>
    tools([
      {
        toolCallId: id,
        name: 'get_menu',
        ok: true,
        text: `Menu of R001 (25 dishes).\n<untrusted-data source="tool" label="get_menu">\n{"long":"${'x'.repeat(500)}"}\n</untrusted-data>`,
      },
    ]);

  it('keeps calls and results paired, shortens older results, and drops whole old turns at user boundaries', () => {
    const h: StoredMessage[] = [];
    for (let i = 1; i <= 5; i++)
      h.push(
        user(`turn ${i}`),
        assistant('', [{ id: `c${i}`, name: 'get_menu' }]),
        longResult(`c${i}`),
        assistant(`reply ${i}`, [], 'completed'),
      );
    const out = buildHistory(h, { maxTurns: 3, fullTurns: 1 });
    const userTexts = out.flatMap((m) =>
      m.parts.flatMap((p) => (p.type === 'text' && m.role === 'user' ? [p.text] : [])),
    );
    expect(userTexts).toEqual(['turn 3', 'turn 4', 'turn 5']);
    const results = out.flatMap((m) =>
      m.parts.flatMap((p) => (p.type === 'tool_result' ? [p] : [])),
    );
    expect(results.map((r) => r.toolCallId)).toEqual(['c3', 'c4', 'c5']);
    expect(results[0]?.content).toMatch(/^Menu of R001 \(25 dishes\)\.\n\[Older result shortened/);
    expect(results[0]?.content).not.toContain('untrusted-data');
    expect(results[2]?.content).toContain('<untrusted-data');
    expect(out.every((m) => m.providerReplay === undefined)).toBe(true);
  });

  it('removes tool calls that never got a result (failed or cancelled turn)', () => {
    const h = [
      user('hi'),
      assistant('Looking…', [{ id: 'lost', name: 'search_restaurants' }]),
      user('hello again'),
    ];
    const out = buildHistory(h, { maxTurns: 10, fullTurns: 2 });
    expect(out.flatMap((m) => m.parts).some((p) => p.type === 'tool_call')).toBe(false);
    expect(out[1]).toEqual({ role: 'assistant', parts: [{ type: 'text', text: 'Looking…' }] });
  });
});

describe('parseStored', () => {
  it('skips rows that do not match the persisted shapes (never trusted)', () => {
    expect(
      parseStored({ role: 'user', content: { kind: 'user', text: 'hi' }, createdAt: at }),
    ).toBeNull();
    expect(parseStored({ role: 'system', content: {}, createdAt: at })).toBeNull();
    expect(
      parseStored({
        role: 'assistant',
        content: { kind: 'assistant', turnId: 't', text: 'x', toolCalls: [], thinking: 'secret' },
        createdAt: at,
      })?.content,
    ).not.toHaveProperty('thinking');
  });
});
