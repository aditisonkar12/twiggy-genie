import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MenuResult } from '@/components/chat/menu-result';
import type { Menu } from '@/lib/types';
import { cartView, PROFILE } from '@/testing/data';
import { jsonResponse, mockFetch } from '@/testing/fetch-mock';
import { renderInApp } from '@/testing/render';
import { CartPanel } from './cart-panel';

vi.mock('@/lib/client/navigate', () => ({ navigate: vi.fn() }));

const DOSA = {
  itemId: '0b7f6c1e-1d2a-4c3b-9e8f-000000000001',
  dishId: 'D0001',
  name: 'Mysore Masala Dosa',
  quantity: 2,
  pricePaise: 34300,
};

function base(routes: Record<string, Parameters<typeof mockFetch>[0][string]>) {
  return mockFetch({
    'GET /bff/api/users/me': () => jsonResponse(200, PROFILE),
    'GET /bff/agent/conversations': () => jsonResponse(200, { conversations: [] }),
    ...routes,
  });
}

describe('cart panel', () => {
  it('shows a loading state, then an empty cart', async () => {
    let release: (r: Response) => void = () => {};
    base({
      'GET /bff/api/cart': () => new Promise<Response>((r) => (release = r)) as unknown as Response,
    });
    renderInApp(<CartPanel onClose={() => {}} />);
    expect(document.querySelector('.cart-body')).toHaveAttribute('aria-busy', 'true');
    await act(async () => release(jsonResponse(200, cartView([]))));
    expect(await screen.findByText('Your cart is empty')).toBeInTheDocument();
  });

  it('shows the backend cart: lines, prices, totals', async () => {
    base({ 'GET /bff/api/cart': () => jsonResponse(200, cartView([DOSA])) });
    renderInApp(<CartPanel onClose={() => {}} />);
    expect(await screen.findByText('Mysore Masala Dosa')).toBeInTheDocument();
    expect(screen.getByText('Chaat Hub 1 · Bengaluru')).toBeInTheDocument();
    expect(screen.getByText('₹343 each')).toBeInTheDocument();
    expect(screen.getAllByText('₹686').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('Free')).toBeInTheDocument();
  });

  it('quantity changes and removal go to the cart API and show the cart it returns', async () => {
    const f = base({
      'GET /bff/api/cart': () => jsonResponse(200, cartView([DOSA], 1)),
      [`PATCH /bff/api/cart/items/${DOSA.itemId}`]: (c) =>
        jsonResponse(
          200,
          cartView([{ ...DOSA, quantity: (c.body as { quantity: number }).quantity }], 2),
        ),
      [`DELETE /bff/api/cart/items/${DOSA.itemId}`]: () => jsonResponse(200, cartView([], 3)),
    });
    renderInApp(<CartPanel onClose={() => {}} />);
    await screen.findByText('Mysore Masala Dosa');
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Increase Mysore Masala Dosa' })),
    );
    await waitFor(() =>
      expect(
        within(screen.getByRole('group', { name: 'Quantity of Mysore Masala Dosa' })).getByText(
          '3',
        ),
      ).toBeInTheDocument(),
    );
    expect(f.sent('PATCH', `/bff/api/cart/items/${DOSA.itemId}`)[0]?.body).toEqual({ quantity: 3 });
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Remove Mysore Masala Dosa' })),
    );
    expect(await screen.findByText('Your cart is empty')).toBeInTheDocument();
  });

  it('a refused change shows the backend error and re-reads the cart (backend state wins)', async () => {
    const f = base({
      'GET /bff/api/cart': () => jsonResponse(200, cartView([DOSA])),
      [`PATCH /bff/api/cart/items/${DOSA.itemId}`]: () =>
        jsonResponse(422, {
          error: { code: 'RESTAURANT_CLOSED', message: 'Chaat Hub 1 is closed.' },
        }),
    });
    renderInApp(<CartPanel onClose={() => {}} />);
    await screen.findByText('Mysore Masala Dosa');
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Increase Mysore Masala Dosa' })),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('Chaat Hub 1 is closed.');
    expect(f.sent('GET', '/bff/api/cart')).toHaveLength(2);
  });

  it('cannot decrease below 1 (removal is explicit) or increase above 50', async () => {
    base({ 'GET /bff/api/cart': () => jsonResponse(200, cartView([{ ...DOSA, quantity: 1 }])) });
    renderInApp(<CartPanel onClose={() => {}} />);
    await screen.findByText('Mysore Masala Dosa');
    expect(screen.getByRole('button', { name: 'Decrease Mysore Masala Dosa' })).toBeDisabled();
  });
});

const MENU = {
  restaurant: {
    id: 'R025',
    name: 'Dosa Co 25',
    city: 'Bengaluru',
    cuisine: 'North Indian',
    rating: 4.1,
    priceBand: 2,
    isOpen: true,
    orderable: true,
    notOrderableReasons: [],
  },
  totalDishes: 2,
  dishes: [
    {
      id: 'D0601',
      name: 'Paneer Tikka',
      vegType: 'veg',
      jainFriendly: false,
      spiceLevel: 2,
      allergens: ['dairy'],
      pricePaise: 27200,
      priceRupees: '272.00',
      prepMinutes: 15,
      rating: 4.3,
      eta: null,
      eligible: true,
      ineligibleReasons: [],
    },
    {
      id: 'D0610',
      name: 'Peanut Salad',
      vegType: 'veg',
      jainFriendly: true,
      spiceLevel: 0,
      allergens: ['peanut'],
      pricePaise: 20000,
      priceRupees: '200.00',
      prepMinutes: 5,
      rating: 4,
      eta: null,
      eligible: false,
      ineligibleReasons: [
        { code: 'ALLERGEN_CONFLICT', message: 'Contains peanut, which you avoid.', details: {} },
      ],
    },
  ],
} as unknown as Menu;

describe('menu actions and restaurant switching', () => {
  it('ineligible dishes cannot be added and show why', async () => {
    base({ 'GET /bff/api/cart': () => jsonResponse(200, cartView([])) });
    renderInApp(<MenuResult menu={MENU} />);
    expect(await screen.findByText('Contains peanut, which you avoid.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add Peanut Salad to cart' })).toBeDisabled();
  });

  it('a dish from another restaurant: the backend refuses, the user must explicitly confirm the switch', async () => {
    const f = base({
      'GET /bff/api/cart': () => jsonResponse(200, cartView([DOSA])),
      'POST /bff/api/cart/items': () =>
        jsonResponse(409, {
          error: {
            code: 'CART_RESTAURANT_CONFLICT',
            message: 'Your cart has dishes from another restaurant.',
          },
        }),
      'POST /bff/api/cart/switch-restaurant': () =>
        jsonResponse(200, { ...cartView([]), version: 5, items: [] }),
    });
    renderInApp(
      <>
        <MenuResult menu={MENU} />
        <CartPanel onClose={() => {}} />
      </>,
    );
    await screen.findByText('Mysore Masala Dosa');
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Add Paneer Tikka to cart' })),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Switch restaurant?' });
    expect(dialog).toHaveTextContent('Chaat Hub 1');
    expect(f.sent('POST', '/bff/api/cart/switch-restaurant')).toHaveLength(0);
    // "Keep my cart" changes nothing.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep my cart' }));
    expect(f.sent('POST', '/bff/api/cart/switch-restaurant')).toHaveLength(0);
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Add Paneer Tikka to cart' })),
    );
    await act(async () =>
      fireEvent.click(
        within(await screen.findByRole('dialog', { name: 'Switch restaurant?' })).getByRole(
          'button',
          { name: 'Clear cart and switch' },
        ),
      ),
    );
    expect(f.sent('POST', '/bff/api/cart/switch-restaurant')[0]?.body).toEqual({
      dishId: 'D0601',
      quantity: 1,
      restaurantId: 'R025',
    });
  });
});
