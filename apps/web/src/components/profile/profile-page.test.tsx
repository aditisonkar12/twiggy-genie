import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { cartView, PROFILE } from '@/testing/data';
import { jsonResponse, mockFetch } from '@/testing/fetch-mock';
import { renderInApp } from '@/testing/render';
import { ProfilePage } from './profile-page';

vi.mock('@/lib/client/navigate', () => ({ navigate: vi.fn() }));

function setup(
  patch: (body: unknown) => Response = (body) =>
    jsonResponse(200, { ...PROFILE, ...(body as object) }),
) {
  return mockFetch({
    'GET /bff/api/users/me': () => jsonResponse(200, PROFILE),
    'PATCH /bff/api/users/me': (c) => patch(c.body),
    'GET /bff/api/cart': () => jsonResponse(200, cartView([])),
    'GET /bff/agent/conversations': () => jsonResponse(200, { conversations: [] }),
    'GET /bff/api/users/me/addresses': () => jsonResponse(200, { addresses: [] }),
  });
}

describe('profile and preferences', () => {
  it('loads the current profile', async () => {
    setup();
    renderInApp(<ProfilePage />);
    expect(await screen.findByDisplayValue('Asha')).toBeInTheDocument();
    expect(screen.getByLabelText('City')).toHaveValue('Bengaluru');
    expect(screen.getByLabelText('Diet')).toHaveValue('veg');
    expect(screen.getByLabelText('Peanut')).toBeChecked();
    expect(screen.getByLabelText(/budget/i)).toHaveValue('500');
    expect(await screen.findByText(/No saved address/)).toBeInTheDocument();
  });

  it('saves only the changed fields and confirms; the cart is re-read (eligibility may change)', async () => {
    const f = setup();
    renderInApp(<ProfilePage />);
    await screen.findByDisplayValue('Asha');
    fireEvent.change(screen.getByLabelText('Diet'), { target: { value: 'jain' } });
    fireEvent.click(screen.getByLabelText('Dairy'));
    fireEvent.click(screen.getByRole('button', { name: 'Save preferences' }));
    expect(await screen.findByText(/Preferences saved/)).toBeInTheDocument();
    expect(f.sent('PATCH', '/bff/api/users/me')[0]?.body).toEqual({
      diet: 'jain',
      allergens: ['peanut', 'dairy'],
    });
    await waitFor(() => expect(f.sent('GET', '/bff/api/cart').length).toBeGreaterThanOrEqual(2));
  });

  it('clearing the budget sends null', async () => {
    const f = setup();
    renderInApp(<ProfilePage />);
    await screen.findByDisplayValue('Asha');
    fireEvent.change(screen.getByLabelText(/budget/i), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save preferences' }));
    await screen.findByText(/Preferences saved/);
    expect(f.sent('PATCH', '/bff/api/users/me')[0]?.body).toEqual({ budget: null });
  });

  it('shows validation errors without sending', async () => {
    const f = setup();
    renderInApp(<ProfilePage />);
    await screen.findByDisplayValue('Asha');
    fireEvent.change(screen.getByLabelText(/budget/i), { target: { value: '-5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save preferences' }));
    expect(await screen.findByText(/Enter a positive amount/)).toBeInTheDocument();
    expect(f.sent('PATCH', '/bff/api/users/me')).toHaveLength(0);
  });

  it('reports a failed update from the backend', async () => {
    setup(() =>
      jsonResponse(409, {
        error: {
          code: 'ADDRESS_CITY_CONFLICT',
          message: 'Your default address is outside the new city.',
        },
      }),
    );
    renderInApp(<ProfilePage />);
    await screen.findByDisplayValue('Asha');
    fireEvent.change(screen.getByLabelText('City'), { target: { value: 'Pune' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save preferences' }));
    expect(
      await screen.findByText('Your default address is outside the new city.'),
    ).toBeInTheDocument();
  });
});
