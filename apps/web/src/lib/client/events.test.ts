import { describe, expect, it } from 'vitest';
import { AGENT_EVENT_TYPES, toAgentEvent } from './events';

const raw = (event: string, data: unknown) => ({ id: '1', event, data: JSON.stringify(data) });

describe('toAgentEvent (SSE events are untrusted input)', () => {
  it('knows exactly the eleven event types of the agent contract', () => {
    expect([...AGENT_EVENT_TYPES].sort()).toEqual(
      [
        'approval_required',
        'clarification_required',
        'error',
        'message_end',
        'message_start',
        'order_completed',
        'preview_ready',
        'text_delta',
        'tool_call_blocked',
        'tool_call_result',
        'tool_call_start',
      ].sort(),
    );
  });

  it('accepts payloads in the documented shapes', () => {
    expect(
      toAgentEvent(raw('message_start', { conversationId: 'c', turnId: 't', replayed: false })),
    ).toEqual({
      type: 'message_start',
      conversationId: 'c',
      turnId: 't',
      replayed: false,
    });
    expect(
      toAgentEvent(
        raw('approval_required', {
          reason: 'HIGH_VALUE_ORDER',
          confirmationId: 'tgc_x',
          totalPaise: 205800,
          totalRupees: '2058.00',
          thresholdRupees: '2000.00',
          expiresAt: '2026-12-25T10:00:00Z',
          approve: {
            method: 'POST',
            path: '/api/v1/orders/approve-high-value',
            body: { confirmationId: 'tgc_x' },
          },
        }),
      )?.type,
    ).toBe('approval_required');
    expect(
      toAgentEvent(
        raw('tool_call_result', {
          toolCallId: 'a',
          name: 'get_menu',
          ok: true,
          data: { dishes: [] },
        }),
      )?.type,
    ).toBe('tool_call_result');
  });

  it('drops unknown events, invalid JSON and malformed payloads', () => {
    expect(toAgentEvent(raw('surprise', {}))).toBeNull();
    expect(toAgentEvent({ id: null, event: 'text_delta', data: '{not json' })).toBeNull();
    expect(toAgentEvent(raw('text_delta', { text: 5 }))).toBeNull();
    // An approval event pointing anywhere but the real endpoint is rejected.
    expect(
      toAgentEvent(
        raw('approval_required', {
          reason: 'HIGH_VALUE_ORDER',
          confirmationId: 'x',
          totalPaise: 1,
          totalRupees: '0.01',
          thresholdRupees: '2000.00',
          expiresAt: 'x',
          approve: { method: 'POST', path: '/evil', body: { confirmationId: 'x' } },
        }),
      ),
    ).toBeNull();
    expect(toAgentEvent(raw('message_end', { turnId: 't', status: 'done' }))).toBeNull();
  });
});
