import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { APPROVED_MESSAGE, CONFIRM_MESSAGE } from '@/lib/chat/messages';
import type { PendingPreviewState, PreviewResult } from '@/lib/types';
import { cartView, PROFILE, preview } from '@/testing/data';
import { type Call, jsonResponse, mockFetch, sseResponse } from '@/testing/fetch-mock';
import { renderInApp } from '@/testing/render';
import { ChatView } from './chat-view';

vi.mock('@/lib/client/navigate', () => ({ navigate: vi.fn() }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const CID = '0b7f6c1e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
const MESSAGES = `/bff/agent/conversations/${CID}/messages`;

type Ev = { event: string; data: unknown };
const start = (turnId = 't1', replayed = false): Ev => ({
  event: 'message_start',
  data: { conversationId: CID, turnId, replayed },
});
const text = (t: string): Ev => ({ event: 'text_delta', data: { text: t } });
const end = (status = 'completed', turnId = 't1'): Ev => ({
  event: 'message_end',
  data: { turnId, status },
});
const toolStart = (id: string, name: string, input: Record<string, unknown> = {}): Ev => ({
  event: 'tool_call_start',
  data: { toolCallId: id, name, input },
});
const toolOk = (id: string, name: string, data: unknown): Ev => ({
  event: 'tool_call_result',
  data: { toolCallId: id, name, ok: true, data },
});
const previewEvents = (p: PreviewResult): Ev[] => [
  toolStart('p1', 'preview_order'),
  toolOk('p1', 'preview_order', p),
  {
    event: 'preview_ready',
    data: {
      confirmationId: p.confirmationId,
      totalPaise: p.totalPaise,
      totalRupees: p.totalRupees,
      expiresAt: p.expiresAt,
      requiresHighValueApproval: p.requiresHighValueApproval,
    },
  },
];
const approvalEvent = (p: PreviewResult): Ev => ({
  event: 'approval_required',
  data: {
    reason: 'HIGH_VALUE_ORDER',
    confirmationId: p.confirmationId,
    totalPaise: p.totalPaise,
    totalRupees: p.totalRupees,
    thresholdRupees: '2000.00',
    expiresAt: p.expiresAt,
    approve: {
      method: 'POST',
      path: '/api/v1/orders/approve-high-value',
      body: { confirmationId: p.confirmationId },
    },
  },
});
const pendingOf = (p: PreviewResult): PendingPreviewState => ({
  confirmationId: p.confirmationId,
  totalPaise: p.totalPaise,
  totalRupees: p.totalRupees,
  requiresHighValueApproval: p.requiresHighValueApproval,
  expiresAt: p.expiresAt,
});

/**
 * Backend stand-in. `replies` answers successive POST .../messages calls;
 * `pending` is the server's pendingPreview returned by GET conversation.
 */
function backend(opts: {
  replies: ((call: Call) => Response)[];
  pending?: () => PendingPreviewState | null;
  history?: unknown[];
  approve?: (call: Call) => Response;
}) {
  let n = 0;
  return mockFetch({
    'GET /bff/api/users/me': () => jsonResponse(200, PROFILE),
    'GET /bff/api/cart': () =>
      jsonResponse(
        200,
        cartView([
          {
            itemId: 'i1',
            dishId: 'D0001',
            name: 'Mysore Masala Dosa',
            quantity: 2,
            pricePaise: 34300,
          },
        ]),
      ),
    'GET /bff/agent/conversations': () => jsonResponse(200, { conversations: [] }),
    'POST /bff/agent/conversations': () =>
      jsonResponse(201, { conversationId: CID, createdAt: '2026-12-25T06:00:00Z' }),
    [`GET /bff/agent/conversations/${CID}`]: () =>
      jsonResponse(200, {
        conversationId: CID,
        messages: opts.history ?? [],
        state: { pendingPreview: opts.pending?.() ?? null, lastOrder: null },
        inProgress: false,
      }),
    [`POST ${MESSAGES}`]: (call) => {
      const reply = opts.replies[n] ?? opts.replies[opts.replies.length - 1];
      n += 1;
      if (!reply) throw new Error('no reply');
      return reply(call);
    },
    'POST /bff/api/orders/approve-high-value': (call) =>
      opts.approve ? opts.approve(call) : jsonResponse(500, {}),
  });
}

async function say(message: string) {
  const box = screen.getByLabelText('Message Genie');
  fireEvent.change(box, { target: { value: message } });
  await act(async () => {
    fireEvent.keyDown(box, { key: 'Enter' });
  });
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('sending and streaming', () => {
  it('creates a conversation, streams text, shows real tool activity with results, and re-reads the cart', async () => {
    const f = backend({
      replies: [
        () =>
          sseResponse([
            start(),
            toolStart('s1', 'search_restaurants', {}),
            toolOk('s1', 'search_restaurants', {
              city: 'Bengaluru',
              total: 1,
              restaurants: [
                {
                  id: 'R001',
                  name: 'Chaat Hub 1',
                  city: 'Bengaluru',
                  cuisine: 'South Indian',
                  rating: 4.2,
                  priceBand: 2,
                  isOpen: true,
                  orderable: true,
                  notOrderableReasons: [],
                  matchingDishCount: 18,
                  lowestMatchingPriceRupees: '228.00',
                  eta: { totalMinutes: 34 },
                },
              ],
            }),
            text('I found '),
            text('1 restaurant.'),
            end(),
          ]),
      ],
    });
    renderInApp(<ChatView conversationId={null} />);
    await say('Find me good vegetarian restaurants nearby');

    expect(await screen.findByText('I found 1 restaurant.')).toBeInTheDocument();
    expect(screen.getByText('Find me good vegetarian restaurants nearby')).toBeInTheDocument();
    const tool = document.querySelector('[data-tool="search_restaurants"]');
    expect(tool).toHaveAttribute('data-status', 'ok');
    expect(tool).toHaveTextContent('Searched restaurants');
    expect(screen.getByRole('region', { name: '1 restaurants in Bengaluru' })).toHaveTextContent(
      'Chaat Hub 1',
    );
    expect(window.location.search).toBe(`?c=${CID}`);
    const body = f.sent('POST', MESSAGES)[0]?.body as { message: string; clientMessageId: string };
    expect(body.message).toBe('Find me good vegetarian restaurants nearby');
    expect(body.clientMessageId).toMatch(/^m-[0-9a-f-]{36}$/);
    await waitFor(() => expect(f.sent('GET', '/bff/api/cart').length).toBeGreaterThanOrEqual(2));
  });

  it('a running tool is shown as running until its result arrives; refusals show the backend reason', async () => {
    backend({
      replies: [
        () =>
          sseResponse([
            start(),
            toolStart('a1', 'add_to_cart', { dish_id: 'D0010' }),
            {
              event: 'tool_call_result',
              data: {
                toolCallId: 'a1',
                name: 'add_to_cart',
                ok: false,
                error: {
                  code: 'ALLERGEN_CONFLICT',
                  message: 'Dish D0010 contains peanut, which the user must avoid.',
                },
              },
            },
            text('Sorry, that dish contains peanut.'),
            end(),
          ]),
      ],
    });
    renderInApp(<ChatView conversationId={CID} />);
    await screen.findByText(/What are you craving/);
    await say('add the lemon rice');
    const tool = await waitFor(() => {
      const el = document.querySelector('[data-tool="add_to_cart"]');
      if (!el) throw new Error('no tool yet');
      return el;
    });
    await waitFor(() => expect(tool).toHaveAttribute('data-status', 'error'));
    expect(tool).toHaveTextContent('Cart update refused');
    expect(tool).toHaveTextContent('contains peanut');
    expect(tool).toHaveTextContent('ALLERGEN_CONFLICT');
  });

  it('a dropped stream is shown as interrupted; "Check again" resends the SAME message id (the agent replays, nothing runs twice)', async () => {
    const f = backend({
      replies: [
        () =>
          sseResponse([start(), toolStart('a1', 'add_to_cart', { dish_id: 'D0001' })], {
            cut: true,
          }),
        () =>
          sseResponse([start('t1', true), text('Added 1 Mysore Masala Dosa.'), end('replayed')]),
      ],
    });
    renderInApp(<ChatView conversationId={CID} />);
    await screen.findByText(/What are you craving/);
    await say('add a dosa');
    expect(
      await screen.findByText(/The connection was lost before Genie finished/),
    ).toBeInTheDocument();
    expect(document.querySelector('[data-tool="add_to_cart"]')).toHaveAttribute(
      'data-status',
      'error',
    );
    expect(
      screen.getByText(/connection was lost before this step reported back/),
    ).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Check again' })));
    expect(await screen.findByText('Added 1 Mysore Masala Dosa.')).toBeInTheDocument();
    const ids = f
      .sent('POST', MESSAGES)
      .map((c) => (c.body as { clientMessageId: string }).clientMessageId);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    // The replayed reply replaced the partial one: the user message appears once, the reply once.
    expect(screen.getAllByText('add a dosa')).toHaveLength(1);
    expect(screen.getAllByText('Added 1 Mysore Masala Dosa.')).toHaveLength(1);
  });

  it('a refused send keeps the message; Retry reuses its id; Edit puts the text back', async () => {
    const f = backend({
      replies: [
        () =>
          jsonResponse(409, {
            error: {
              code: 'CONVERSATION_BUSY',
              message: 'A reply is still being generated in this conversation.',
            },
          }),
        () => sseResponse([start(), text('Here you go.'), end()]),
      ],
    });
    renderInApp(<ChatView conversationId={CID} />);
    await screen.findByText(/What are you craving/);
    await say('show me my cart');
    expect(
      await screen.findByText(/Not sent: A reply is still being generated/),
    ).toBeInTheDocument();
    expect(screen.getByText('show me my cart')).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry' })));
    expect(await screen.findByText('Here you go.')).toBeInTheDocument();
    const ids = f
      .sent('POST', MESSAGES)
      .map((c) => (c.body as { clientMessageId: string }).clientMessageId);
    expect(ids[0]).toBe(ids[1]);
  });

  it('a validation error is not retryable; Edit restores the text into the composer', async () => {
    backend({
      replies: [
        () =>
          jsonResponse(400, {
            error: {
              code: 'VALIDATION_ERROR',
              message: 'message: must be at most 2000 characters',
            },
          }),
      ],
    });
    renderInApp(<ChatView conversationId={CID} />);
    await screen.findByText(/What are you craving/);
    await say('too long');
    expect(await screen.findByText(/Not sent: message: must be at most 2000/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByLabelText('Message Genie')).toHaveValue('too long');
  });

  it('Shift+Enter inserts a newline; only one message is in flight at a time', async () => {
    let release: (r: Response) => void = () => {};
    const f = backend({
      replies: [() => new Promise<Response>((r) => (release = r)) as unknown as Response],
    });
    renderInApp(<ChatView conversationId={CID} />);
    await screen.findByText(/What are you craving/);
    const box = screen.getByLabelText('Message Genie');
    fireEvent.change(box, { target: { value: 'line one' } });
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(f.sent('POST', MESSAGES)).toHaveLength(0);
    await say('first');
    await say('second');
    await waitFor(() => expect(f.sent('POST', MESSAGES)).toHaveLength(1));
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
    await act(async () => release(sseResponse([start(), text('ok'), end()])));
    expect(await screen.findByText('ok')).toBeInTheDocument();
  });

  it('restores stored history after a reload', async () => {
    backend({
      replies: [],
      history: [
        {
          role: 'user',
          text: 'add 2 D0001',
          clientMessageId: 'm-1',
          createdAt: '2026-12-25T06:00:00Z',
        },
        {
          role: 'assistant',
          turnId: 't1',
          text: '',
          toolCalls: [{ id: 'c1', name: 'add_to_cart' }],
          createdAt: '2026-12-25T06:00:01Z',
        },
        {
          role: 'tool',
          turnId: 't1',
          results: [{ toolCallId: 'c1', name: 'add_to_cart', ok: true }],
          createdAt: '2026-12-25T06:00:02Z',
        },
        {
          role: 'assistant',
          turnId: 't1',
          text: 'Your cart has 2 items, total ₹686.00.',
          toolCalls: [],
          status: 'completed',
          createdAt: '2026-12-25T06:00:03Z',
        },
      ],
    });
    renderInApp(<ChatView conversationId={CID} />);
    expect(await screen.findByText('Your cart has 2 items, total ₹686.00.')).toBeInTheDocument();
    expect(screen.getByText('add 2 D0001')).toBeInTheDocument();
    expect(document.querySelector('[data-tool="add_to_cart"]')).toHaveAttribute(
      'data-status',
      'ok',
    );
  });
});

describe('order preview and explicit confirmation', () => {
  it('shows the preview; nothing is placed until the user presses confirm, which sends an explicit confirmation for THAT preview', async () => {
    const p = preview('tgc_normal', 2);
    let pending: PendingPreviewState | null = null;
    const f = backend({
      pending: () => pending,
      replies: [
        () => {
          pending = pendingOf(p);
          return sseResponse([
            start(),
            ...previewEvents(p),
            text('Your order total is ₹686.00. Shall I place the order?'),
            { event: 'clarification_required', data: { question: 'Shall I place the order?' } },
            end(),
          ]);
        },
        () => {
          pending = null;
          return sseResponse([
            start('t2'),
            toolStart('o1', 'place_order', { confirmation_id: p.confirmationId }),
            toolOk('o1', 'place_order', {
              orderId: '11111111-2222-4333-8444-555555555555',
              status: 'PLACED',
              totalRupees: '686.00',
            }),
            {
              event: 'order_completed',
              data: {
                orderId: '11111111-2222-4333-8444-555555555555',
                status: 'PLACED',
                totalRupees: '686.00',
              },
            },
            text('Your order is placed.'),
            end('completed', 't2'),
          ]);
        },
      ],
    });
    renderInApp(<ChatView conversationId={CID} />);
    await screen.findByText(/What are you craving/);
    await say('checkout');

    const card = await screen.findByRole('region', { name: 'Order preview' });
    expect(card).toHaveTextContent('Not placed yet');
    expect(card).toHaveTextContent('Mysore Masala Dosa');
    expect(card).toHaveTextContent('₹686');
    expect(card).toHaveTextContent('Home');
    expect(card).toHaveTextContent('about 30 minutes');
    const confirm = await within(card).findByRole('button', { name: /Confirm and place order/ });
    // Nothing was sent after the preview.
    expect(f.sent('POST', MESSAGES)).toHaveLength(1);
    expect(f.calls.some((c) => c.url.includes('/orders') && c.method === 'POST')).toBe(false);

    await act(async () => fireEvent.click(confirm));
    expect(await screen.findByRole('region', { name: 'Order placed' })).toHaveTextContent(
      '11111111-2222-4333-8444-555555555555',
    );
    expect(f.sent('POST', MESSAGES)[1]?.body).toMatchObject({ message: CONFIRM_MESSAGE });
    // After placement the preview cannot be used again.
    expect(within(card).queryByRole('button', { name: /Confirm and place order/ })).toBeNull();
  });

  it('no confirm button when the server no longer holds the preview, when it expired, or after a newer preview', async () => {
    const expired = {
      ...preview('tgc_old', 1),
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    };
    backend({
      pending: () => pendingOf(expired),
      replies: [() => sseResponse([start(), ...previewEvents(expired), end()])],
    });
    renderInApp(<ChatView conversationId={CID} />);
    await screen.findByText(/What are you craving/);
    await say('checkout');
    const card = await screen.findByRole('region', { name: 'Order preview' });
    await waitFor(() => expect(card).toHaveTextContent('This preview has expired'));
    expect(within(card).queryByRole('button')).toBeNull();
  });

  it('a preview the server does not hold as pending (e.g. the cart changed through Genie) cannot be confirmed', async () => {
    const p = preview('tgc_stale', 1);
    backend({
      pending: () => null,
      replies: [() => sseResponse([start(), ...previewEvents(p), end()])],
    });
    renderInApp(<ChatView conversationId={CID} />);
    await screen.findByText(/What are you craving/);
    await say('checkout');
    const card = await screen.findByRole('region', { name: 'Order preview' });
    await waitFor(() => expect(card).toHaveTextContent('can no longer be used'));
    expect(within(card).queryByRole('button')).toBeNull();
  });

  it('exactly ₹2,000 is a normal order: confirm button, no approval step', async () => {
    const p = preview('tgc_2000', 1, 200000);
    expect(p.requiresHighValueApproval).toBe(false);
    backend({
      pending: () => pendingOf(p),
      replies: [() => sseResponse([start(), ...previewEvents(p), end()])],
    });
    renderInApp(<ChatView conversationId={CID} />);
    await screen.findByText(/What are you craving/);
    await say('checkout');
    const card = await screen.findByRole('region', { name: 'Order preview' });
    expect(
      await within(card).findByRole('button', { name: /Confirm and place order · ₹2000/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Approval required' })).toBeNull();
  });
});

describe('high-value approval (> ₹2,000)', () => {
  const p = preview('tgc_hv', 6); // 6 × ₹343 = ₹2,058

  it('approval_required shows an approval card; nothing is called until the user approves; then the backend approval is verified and Genie is told', async () => {
    let pending: PendingPreviewState | null = null;
    const f = backend({
      pending: () => pending,
      approve: (call) =>
        jsonResponse(200, {
          approved: true,
          totalPaise: p.totalPaise,
          totalRupees: p.totalRupees,
          expiresAt: p.expiresAt,
          echo: call.body,
        }),
      replies: [
        () => {
          pending = pendingOf(p);
          return sseResponse([
            start(),
            ...previewEvents(p),
            approvalEvent(p),
            text('This order needs your approval in the app.'),
            end(),
          ]);
        },
        () => {
          pending = null;
          return sseResponse([
            start('t2'),
            {
              event: 'order_completed',
              data: {
                orderId: '11111111-2222-4333-8444-555555555555',
                status: 'PLACED',
                totalRupees: '2058.00',
              },
            },
            text('Placed.'),
            end('completed', 't2'),
          ]);
        },
      ],
    });
    renderInApp(<ChatView conversationId={CID} />);
    await screen.findByText(/What are you craving/);
    await say('checkout');

    const card = await screen.findByRole('region', { name: 'Approval required' });
    expect(card).toHaveTextContent('₹2058');
    expect(card).toHaveTextContent('above the ₹2000 limit');
    expect(card).toHaveTextContent('Replying “yes” in the chat is not approval');
    const previewCard = screen.getByRole('region', { name: 'Order preview' });
    expect(within(previewCard).queryByRole('button')).toBeNull();
    expect(f.sent('POST', '/bff/api/orders/approve-high-value')).toHaveLength(0);

    fireEvent.click(await within(card).findByRole('button', { name: /Review and approve/ }));
    // Opening the dialog is not approval either.
    expect(f.sent('POST', '/bff/api/orders/approve-high-value')).toHaveLength(0);
    const dialog = screen.getByRole('dialog', { name: /Approve a ₹2058 order/ });
    await act(async () =>
      fireEvent.click(within(dialog).getByRole('button', { name: /Approve and place/ })),
    );

    expect(await screen.findByRole('region', { name: 'Order placed' })).toBeInTheDocument();
    expect(f.sent('POST', '/bff/api/orders/approve-high-value')).toEqual([
      expect.objectContaining({ body: { confirmationId: 'tgc_hv' } }),
    ]);
    const follow = f.sent('POST', MESSAGES)[1]?.body;
    expect(follow).toMatchObject({
      message: APPROVED_MESSAGE,
      approval: { confirmationId: 'tgc_hv' },
    });
    expect(screen.getByText('Sent with your recorded approval')).toBeInTheDocument();
  });

  it('a failed approval shows the reason and does NOT continue to placement', async () => {
    const f = backend({
      pending: () => pendingOf(p),
      approve: () =>
        jsonResponse(409, {
          error: { code: 'CART_CHANGED', message: 'The cart changed after the preview.' },
        }),
      replies: [() => sseResponse([start(), ...previewEvents(p), approvalEvent(p), end()])],
    });
    renderInApp(<ChatView conversationId={CID} />);
    await screen.findByText(/What are you craving/);
    await say('checkout');
    fireEvent.click(await screen.findByRole('button', { name: /Review and approve/ }));
    const dialog = screen.getByRole('dialog');
    await act(async () =>
      fireEvent.click(within(dialog).getByRole('button', { name: /Approve and place/ })),
    );
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'The cart changed after the preview. Ask Genie for a new preview. Nothing was placed.',
    );
    expect(f.sent('POST', MESSAGES)).toHaveLength(1);
  });

  it('an approval response that does not match the previewed amount is not trusted', async () => {
    const f = backend({
      pending: () => pendingOf(p),
      approve: () =>
        jsonResponse(200, {
          approved: true,
          totalPaise: 1,
          totalRupees: '0.01',
          expiresAt: p.expiresAt,
        }),
      replies: [() => sseResponse([start(), ...previewEvents(p), approvalEvent(p), end()])],
    });
    renderInApp(<ChatView conversationId={CID} />);
    await screen.findByText(/What are you craving/);
    await say('checkout');
    fireEvent.click(await screen.findByRole('button', { name: /Review and approve/ }));
    await act(async () =>
      fireEvent.click(
        within(screen.getByRole('dialog')).getByRole('button', { name: /Approve and place/ }),
      ),
    );
    expect(await screen.findByText(/could not be verified/)).toBeInTheDocument();
    expect(f.sent('POST', MESSAGES)).toHaveLength(1);
  });

  it('typing "yes" sends a normal chat message only (the approval endpoint is never called by chat)', async () => {
    const f = backend({
      pending: () => pendingOf(p),
      replies: [
        () => sseResponse([start(), ...previewEvents(p), approvalEvent(p), end()]),
        () =>
          sseResponse([
            start('t2'),
            toolStart('x', 'place_order', { confirmation_id: 'tgc_hv' }),
            {
              event: 'tool_call_blocked',
              data: {
                toolCallId: 'x',
                name: 'place_order',
                code: 'HIGH_VALUE_APPROVAL_PENDING',
                message: 'This order is above ₹2,000.',
              },
            },
            approvalEvent(p),
            end('completed', 't2'),
          ]),
      ],
    });
    renderInApp(<ChatView conversationId={CID} />);
    await screen.findByText(/What are you craving/);
    await say('checkout');
    await screen.findByRole('region', { name: 'Approval required' });
    await say('yes');
    await waitFor(() =>
      expect(document.querySelector('[data-tool="place_order"]')).toHaveAttribute(
        'data-status',
        'blocked',
      ),
    );
    expect(f.sent('POST', '/bff/api/orders/approve-high-value')).toHaveLength(0);
    expect(f.sent('POST', MESSAGES)[1]?.body).not.toHaveProperty('approval');
  });
});
