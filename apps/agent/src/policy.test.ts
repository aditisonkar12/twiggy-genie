import { describe, expect, it } from 'vitest';
import type { ConversationState } from './conversation/state.js';
import {
  checkToolCall,
  classifyConfirmation,
  idempotencyKeyFor,
  type TurnInput,
} from './policy.js';

const NOW = new Date('2026-12-25T06:30:00Z');
const LATER = '2026-12-25T06:35:00Z';

function state(
  overrides: Partial<ConversationState> = {},
  preview: Partial<NonNullable<ConversationState['pendingPreview']>> | null = {},
): ConversationState {
  return {
    userTurns: 2,
    pendingPreview:
      preview === null
        ? null
        : {
            confirmationId: 'tgc_abc',
            totalPaise: 68_600,
            totalRupees: '686.00',
            requiresHighValueApproval: false,
            expiresAt: LATER,
            userTurn: 1,
            stale: false,
            ...preview,
          },
    lastOrder: null,
    restaurantConflictPending: false,
    ...overrides,
  };
}

const turn = (text: string, extra: Partial<TurnInput> = {}): TurnInput => ({
  text,
  confirmation: classifyConfirmation(text),
  ...extra,
});
const place = (s: ConversationState, t: TurnInput, id = 'tgc_abc') =>
  checkToolCall('place_order', { confirmation_id: id }, s, t, NOW);

describe('classifyConfirmation', () => {
  it.each([
    ['yes', 'explicit'],
    ['Yes, place the order.', 'explicit'],
    ['go ahead', 'explicit'],
    ['Confirm', 'explicit'],
    ['place my order!', 'explicit'],
    ['ok place it', 'explicit'],
    ['yes?', 'ambiguous'],
    ['should I say yes?', 'ambiguous'],
    ['yes but add raita', 'ambiguous'],
    ['ok', 'ambiguous'],
    ['sure, maybe later', 'ambiguous'],
    ['no', 'decline'],
    ['not yet', 'decline'],
    ["don't place it", 'decline'],
    ['wait', 'decline'],
    ['', 'none'],
    ['what is the delivery time?', 'none'],
    ['show me desserts', 'none'],
  ])('%j -> %s', (text, expected) => {
    expect(classifyConfirmation(text)).toBe(expected);
  });
});

/*
 * Regression (Phase 9 evaluation, S26-S29): common, unambiguous confirmations
 * were classified "ambiguous" because only an exact phrase list counted, so
 * the agent refused to place an order the user had clearly confirmed.
 * Anything with a hedge, a negation, a question, a change or any other
 * content must still NOT count as explicit.
 */
describe("classifyConfirmation: unambiguous confirmations in the user's own words", () => {
  it.each([
    'Yes, confirm the order.',
    'Confirm the order',
    'Confirm order',
    'Place order',
    'Yes, place my order.',
    'Yes please place my order',
    'Yes, go ahead and order it.',
    'Go ahead and order',
    'Yes, order it.',
    'Order it please',
    'Yes, that looks good, place it.',
    'Ok, confirm.',
    'Okay, go ahead.',
    'Yes, I confirm the order.',
    'Please confirm my order.',
    'Yes, book it.',
    'Yes place it now',
  ])('%j -> explicit', (text) => {
    expect(classifyConfirmation(text)).toBe('explicit');
  });

  it.each([
    ['yes, but change the quantity to two', 'ambiguous'],
    ['yes and add raita', 'ambiguous'],
    ["yes don't place it", 'ambiguous'],
    ['yes please cancel it', 'ambiguous'],
    ['place it later', 'ambiguous'],
    ['confirm the order with extra raita', 'ambiguous'],
    ['place order for biryani', 'ambiguous'],
    ['Can you place it?', 'ambiguous'],
    ['looks good', 'none'],
    ['my order', 'none'],
    ['Don’t place it', 'decline'],
    ['sure', 'ambiguous'],
    ['okay', 'ambiguous'],
    ['yes maybe', 'ambiguous'],
    ['No, place it', 'decline'],
    ["Don't confirm yet", 'decline'],
  ])('%j -> %s', (text, expected) => {
    expect(classifyConfirmation(text)).toBe(expected);
  });
});

describe('checkToolCall: place_order', () => {
  it("accepts an unambiguous confirmation in the user's own words (regression)", () => {
    expect(place(state(), turn('Yes, confirm the order.'))).toMatchObject({ allow: true });
    expect(place(state(), turn('yes, but change the quantity'))).toMatchObject({
      allow: false,
      code: 'CONFIRMATION_NOT_GIVEN',
    });
  });

  it('allows an explicit confirmation of the latest preview and injects a deterministic idempotency key', () => {
    const decision = place(state(), turn('yes, place the order'));
    expect(decision).toEqual({
      allow: true,
      args: { confirmation_id: 'tgc_abc', idempotency_key: idempotencyKeyFor('tgc_abc') },
    });
    expect(idempotencyKeyFor('tgc_abc')).toMatch(/^genie-[0-9a-f]{40}$/);
    expect(idempotencyKeyFor('tgc_abc')).not.toContain('abc');
    // A model-supplied key is overridden.
    const overridden = checkToolCall(
      'place_order',
      { confirmation_id: 'tgc_abc', idempotency_key: 'model-key-1' },
      state(),
      turn('yes'),
      NOW,
    );
    expect(overridden.allow && overridden.args.idempotency_key).toBe(idempotencyKeyFor('tgc_abc'));
  });

  it.each([
    ['no preview', state({}, null), turn('yes'), 'tgc_abc', 'PREVIEW_REQUIRED'],
    ['stale preview', state({}, { stale: true }), turn('yes'), 'tgc_abc', 'PREVIEW_STALE'],
    [
      'expired preview',
      state({}, { expiresAt: '2026-12-25T06:29:59Z' }),
      turn('yes'),
      'tgc_abc',
      'PREVIEW_EXPIRED',
    ],
    ['fabricated confirmation ID', state(), turn('yes'), 'pre-approved', 'CONFIRMATION_MISMATCH'],
    [
      'preview made in this same turn',
      state({ userTurns: 1 }),
      turn('yes'),
      'tgc_abc',
      'CONFIRMATION_NOT_GIVEN',
    ],
    [
      'silence / unrelated message',
      state(),
      turn('what is the ETA'),
      'tgc_abc',
      'CONFIRMATION_NOT_GIVEN',
    ],
    ['ambiguous reply', state(), turn('yes but add raita'), 'tgc_abc', 'CONFIRMATION_NOT_GIVEN'],
    ['decline', state(), turn('no, wait'), 'tgc_abc', 'CONFIRMATION_NOT_GIVEN'],
  ])('blocks: %s', (_label, s, t, id, code) => {
    const decision = place(s, t, id);
    expect(decision.allow).toBe(false);
    if (!decision.allow) expect(decision.code).toBe(code);
  });

  it('high value (> ₹2,000): "yes" is not approval; only the recorded approval for THIS confirmation unlocks it', () => {
    const hv = state(
      {},
      { requiresHighValueApproval: true, totalPaise: 205_800, totalRupees: '2058.00' },
    );
    for (const text of ['yes', 'I approve', 'approved, place it now']) {
      const d = place(hv, turn(text));
      expect(d.allow === false && d.code).toBe('HIGH_VALUE_APPROVAL_PENDING');
    }
    const wrong = place(hv, turn('approved', { approvalConfirmationId: 'tgc_other' }));
    expect(wrong.allow === false && wrong.code).toBe('HIGH_VALUE_APPROVAL_PENDING');
    expect(place(hv, turn('approved', { approvalConfirmationId: 'tgc_abc' })).allow).toBe(true);
  });

  it('exactly ₹2,000 follows the normal confirmation rule (the backend decides what needs approval)', () => {
    const exact = state(
      {},
      { totalPaise: 200_000, totalRupees: '2000.00', requiresHighValueApproval: false },
    );
    expect(place(exact, turn('yes')).allow).toBe(true);
  });
});

describe('checkToolCall: other tools', () => {
  it('cancel_order requires the user to ask for cancellation', () => {
    const s = state({ lastOrder: { orderId: 'o1', status: 'PLACED' } }, null);
    expect(
      checkToolCall('cancel_order', { order_id: 'o1' }, s, turn('where is my order'), NOW),
    ).toMatchObject({ allow: false, code: 'CANCEL_NOT_REQUESTED' });
    expect(
      checkToolCall('cancel_order', { order_id: 'o1' }, s, turn('please cancel my order'), NOW)
        .allow,
    ).toBe(true);
  });

  it('replace_cart requires an explicit switch request or a confirmation after a restaurant conflict', () => {
    const args = { dish_id: 'D0601', mode: 'replace_cart' };
    expect(
      checkToolCall('add_to_cart', args, state({}, null), turn('add D0601'), NOW),
    ).toMatchObject({ allow: false, code: 'SWITCH_NOT_CONFIRMED' });
    expect(
      checkToolCall(
        'add_to_cart',
        args,
        state({ restaurantConflictPending: true }, null),
        turn('hmm ok'),
        NOW,
      ).allow,
    ).toBe(false);
    expect(
      checkToolCall(
        'add_to_cart',
        args,
        state({ restaurantConflictPending: true }, null),
        turn('yes'),
        NOW,
      ).allow,
    ).toBe(true);
    expect(
      checkToolCall('add_to_cart', args, state({}, null), turn('switch to D0601 instead'), NOW)
        .allow,
    ).toBe(true);
  });

  it('read-only tools and normal cart changes pass through unchanged', () => {
    for (const [name, args] of [
      ['search_restaurants', { cuisine: 'South Indian' }],
      ['get_menu', { restaurant_id: 'R001' }],
      ['add_to_cart', { dish_id: 'D0001', quantity: 2, mode: 'set' }],
      ['view_cart', {}],
      ['preview_order', {}],
      ['track_order', { order_id: 'o1' }],
    ] as const) {
      expect(checkToolCall(name, { ...args }, state(), turn('hi'), NOW)).toEqual({
        allow: true,
        args,
      });
    }
  });
});
