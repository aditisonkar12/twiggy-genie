import { act, fireEvent, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { cartView, order, PROFILE } from '@/testing/data';
import { jsonResponse, mockFetch } from '@/testing/fetch-mock';
import { renderInApp } from '@/testing/render';
import { OrderDetail } from './order-detail';
import { OrdersList } from './orders-list';

vi.mock('@/lib/client/navigate', () => ({ navigate: vi.fn() }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const OID = '11111111-2222-4333-8444-555555555555';
const base = (routes: Parameters<typeof mockFetch>[0]) =>
  mockFetch({
    'GET /bff/api/users/me': () => jsonResponse(200, PROFILE),
    'GET /bff/api/cart': () => jsonResponse(200, cartView([])),
    'GET /bff/agent/conversations': () => jsonResponse(200, { conversations: [] }),
    ...routes,
  });

describe('orders', () => {
  it("lists the user's orders with status and total", async () => {
    base({ 'GET /bff/api/orders': () => jsonResponse(200, { orders: [order('PLACED', true)] }) });
    renderInApp(<OrdersList />);
    const link = await screen.findByRole('link', { name: /Chaat Hub 1/ });
    expect(link).toHaveAttribute('href', `/orders/${OID}`);
    expect(link).toHaveTextContent('₹686');
    expect(link).toHaveTextContent('Placed');
  });

  it('shows an empty state', async () => {
    base({ 'GET /bff/api/orders': () => jsonResponse(200, { orders: [] }) });
    renderInApp(<OrdersList />);
    expect(await screen.findByText('No orders yet')).toBeInTheDocument();
  });

  it('order detail shows the real status: only reached steps are marked, nothing is simulated', async () => {
    base({ [`GET /bff/api/orders/${OID}/track`]: () => jsonResponse(200, order('PLACED', true)) });
    renderInApp(<OrderDetail orderId={OID} />);
    expect(await screen.findByTestId('order-status')).toHaveTextContent('Placed');
    const timeline = screen.getByRole('region', { name: 'Order status' });
    expect(timeline.querySelectorAll('.dot.current')).toHaveLength(1);
    expect(timeline.querySelectorAll('.dot.done')).toHaveLength(0);
    expect(within(timeline).getByText('Delivered')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Order summary' })).toHaveTextContent(
      'Mysore Masala Dosa',
    );
  });

  it('cancels only after confirming, and shows the backend result', async () => {
    const f = base({
      [`GET /bff/api/orders/${OID}/track`]: () => jsonResponse(200, order('PLACED', true)),
      [`POST /bff/api/orders/${OID}/cancel`]: () => jsonResponse(200, order('CANCELLED', false)),
    });
    renderInApp(<OrderDetail orderId={OID} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel order' }));
    expect(f.sent('POST', `/bff/api/orders/${OID}/cancel`)).toHaveLength(0);
    const dialog = screen.getByRole('dialog', { name: 'Cancel this order?' });
    fireEvent.change(within(dialog).getByLabelText(/Reason/), {
      target: { value: 'Changed my mind' },
    });
    await act(async () =>
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel order' })),
    );
    expect(await screen.findByTestId('order-status')).toHaveTextContent('Cancelled');
    expect(f.sent('POST', `/bff/api/orders/${OID}/cancel`)[0]?.body).toEqual({
      reason: 'Changed my mind',
    });
    expect(screen.queryByRole('button', { name: 'Cancel order' })).toBeNull();
  });

  it('reports ORDER_NOT_CANCELLABLE', async () => {
    base({
      [`GET /bff/api/orders/${OID}/track`]: () => jsonResponse(200, order('PLACED', true)),
      [`POST /bff/api/orders/${OID}/cancel`]: () =>
        jsonResponse(409, { error: { code: 'ORDER_NOT_CANCELLABLE', message: 'not cancellable' } }),
    });
    renderInApp(<OrderDetail orderId={OID} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel order' }));
    await act(async () =>
      fireEvent.click(
        within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel order' }),
      ),
    );
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent(
      'can no longer be cancelled',
    );
  });

  it("another user's (or unknown) order is shown as not found", async () => {
    base({
      [`GET /bff/api/orders/${OID}/track`]: () =>
        jsonResponse(404, { error: { code: 'ORDER_NOT_FOUND', message: 'Order not found.' } }),
    });
    renderInApp(<OrderDetail orderId={OID} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Order not found.');
  });
});
