import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse, mockFetch } from '@/testing/fetch-mock';
import { EvaluationForm, LoginForm, SignupForm, safeNext } from './auth-forms';

const navigate = vi.fn();
vi.mock('@/lib/client/navigate', () => ({ navigate: (url: string) => navigate(url) }));
let search = new URLSearchParams();
vi.mock('next/navigation', () => ({ useSearchParams: () => search }));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

beforeEach(() => {
  navigate.mockReset();
  search = new URLSearchParams();
});

const type = (label: RegExp | string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('login', () => {
  it('signs in through the BFF and opens the app (no token handled in the browser)', async () => {
    const f = mockFetch({
      'POST /bff/auth/login': () => jsonResponse(200, { authenticated: true, user: {} }),
    });
    render(<LoginForm />);
    type(/email/i, 'asha@example.com');
    type(/password/i, 'correct horse');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(f.sent('POST', '/bff/auth/login')[0]?.body).toEqual({
      email: 'asha@example.com',
      password: 'correct horse',
    });
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
  });

  it('returns to the page that required sign-in, but only same-site paths', async () => {
    search = new URLSearchParams('next=/orders');
    mockFetch({ 'POST /bff/auth/login': () => jsonResponse(200, { authenticated: true }) });
    render(<LoginForm />);
    type(/email/i, 'a@b.co');
    type(/password/i, 'x');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/orders'));
    expect(safeNext('//evil.example')).toBe('/');
    expect(safeNext('https://evil.example')).toBe('/');
    expect(safeNext('/\\evil')).toBe('/');
    expect(safeNext(null)).toBe('/');
  });

  it('shows the backend error and stays on the page', async () => {
    mockFetch({
      'POST /bff/auth/login': () =>
        jsonResponse(401, {
          error: { code: 'INVALID_CREDENTIALS', message: 'Email or password is incorrect.' },
        }),
    });
    render(<LoginForm />);
    type(/email/i, 'a@b.co');
    type(/password/i, 'wrong');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Email or password is incorrect.');
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Sign in' })).not.toBeDisabled();
  });

  it('disables the button while the request is pending', async () => {
    let resolve: (r: Response) => void = () => {};
    mockFetch({ 'POST /bff/auth/login': () => new Promise<Response>((r) => (resolve = r)) });
    render(<LoginForm />);
    type(/email/i, 'a@b.co');
    type(/password/i, 'x');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('button', { name: 'Signing in…' })).toBeDisabled();
    resolve(jsonResponse(200, { authenticated: true }));
    await waitFor(() => expect(navigate).toHaveBeenCalled());
  });
});

describe('signup', () => {
  it('validates before sending', async () => {
    const f = mockFetch({});
    render(<SignupForm />);
    type(/^email/i, 'not-an-email');
    type(/^password/i, 'short');
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText('Enter a valid email address.')).toBeInTheDocument();
    expect(screen.getByText('Use at least 8 characters.')).toBeInTheDocument();
    expect(f.calls).toHaveLength(0);
  });

  it('creates the account with diet, allergens, city and budget', async () => {
    const f = mockFetch({
      'POST /bff/auth/signup': () => jsonResponse(201, { authenticated: true }),
    });
    render(<SignupForm />);
    type(/name/i, 'Asha');
    type(/^email/i, 'asha@example.com');
    type(/^password/i, 'long enough pw');
    fireEvent.change(screen.getByLabelText('City'), { target: { value: 'Pune' } });
    fireEvent.change(screen.getByLabelText('Diet'), { target: { value: 'jain' } });
    fireEvent.click(screen.getByLabelText('Peanut'));
    type(/budget/i, '450');
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(f.sent('POST', '/bff/auth/signup')[0]?.body).toEqual({
      email: 'asha@example.com',
      password: 'long enough pw',
      name: 'Asha',
      city: 'Pune',
      diet: 'jain',
      allergens: ['peanut'],
      budget: 450,
    });
  });

  it('reports EMAIL_TAKEN from the backend', async () => {
    mockFetch({
      'POST /bff/auth/signup': () =>
        jsonResponse(409, {
          error: { code: 'EMAIL_TAKEN', message: 'An account with this email already exists.' },
        }),
    });
    render(<SignupForm />);
    type(/^email/i, 'asha@example.com');
    type(/^password/i, 'long enough pw');
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already exists');
  });
});

describe('evaluation sign-in', () => {
  it('uses the evaluation-token flow with the chosen preferences', async () => {
    const f = mockFetch({
      'POST /bff/auth/eval': () => jsonResponse(200, { authenticated: true }),
    });
    render(<EvaluationForm />);
    fireEvent.change(screen.getByLabelText('Diet'), { target: { value: 'eggetarian' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue as evaluation user' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
    expect(f.sent('POST', '/bff/auth/eval')[0]?.body).toEqual({
      city: 'Bengaluru',
      diet: 'eggetarian',
      allergens: [],
    });
  });
});
