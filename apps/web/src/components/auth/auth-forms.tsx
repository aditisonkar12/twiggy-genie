'use client';

import { CITIES } from '@twiggy/shared';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, useState } from 'react';
import { ApiError, request } from '@/lib/client/http';
import { navigate } from '@/lib/client/navigate';
import { PreferenceFields, type PreferenceValues, parseBudget } from './preference-fields';

/** Only same-site relative paths are followed after sign-in. */
export function safeNext(next: string | null): string {
  if (!next?.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return '/';
  return next;
}

function useAfterSignIn() {
  const params = useSearchParams();
  // Full navigation: the app starts with a clean state for this user.
  return () => navigate(safeNext(params.get('next')));
}

function messageOf(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'RATE_LIMITED')
      return 'Too many attempts. Please wait a minute and try again.';
    const v = error.violations[0]?.message;
    return v && error.code === 'VALIDATION_ERROR' ? `${error.message} ${v}` : error.message;
  }
  return 'Something went wrong. Please try again.';
}

export function LoginForm() {
  const params = useSearchParams();
  const done = useAfterSignIn();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!email.trim() || !password) {
      setError('Enter your email and password.');
      return;
    }
    setPending(true);
    setError(null);
    try {
      await request('/bff/auth/login', { method: 'POST', body: { email, password } });
      done();
    } catch (err) {
      setError(messageOf(err));
      setPending(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate aria-describedby={error ? 'login-error' : undefined}>
      {params.get('expired') ? (
        <div className="alert alert-info">Your session ended. Please sign in again.</div>
      ) : null}
      <div className="field">
        <label htmlFor="login-email">Email</label>
        <input
          id="login-email"
          className="input"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
        />
      </div>
      <div className="field">
        <label htmlFor="login-password">Password</label>
        <input
          id="login-password"
          className="input"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
        />
      </div>
      {error ? (
        <div id="login-error" className="alert alert-error" role="alert">
          {error}
        </div>
      ) : null}
      <button className="btn btn-primary btn-block" type="submit" disabled={pending}>
        {pending ? 'Signing in…' : 'Sign in'}
      </button>
      <p className="muted small" style={{ margin: 0, textAlign: 'center' }}>
        New to Twiggy? <Link href="/signup">Create an account</Link>
      </p>
    </form>
  );
}

const DEFAULT_PREFS: PreferenceValues = { city: CITIES[0], diet: 'veg', allergens: [], budget: '' };

export function SignupForm() {
  const done = useAfterSignIn();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [prefs, setPrefs] = useState<PreferenceValues>(DEFAULT_PREFS);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const next: Record<string, string> = {};
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) next.email = 'Enter a valid email address.';
    if (password.length < 8) next.password = 'Use at least 8 characters.';
    if (password.length > 128) next.password = 'Use at most 128 characters.';
    const budget = parseBudget(prefs.budget);
    if (budget === 'invalid')
      next.budget = 'Enter a positive amount in rupees (up to 2 decimals), or leave it empty.';
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setPending(true);
    setError(null);
    try {
      await request('/bff/auth/signup', {
        method: 'POST',
        body: {
          email: email.trim(),
          password,
          ...(name.trim() ? { name: name.trim() } : {}),
          city: prefs.city,
          diet: prefs.diet,
          allergens: prefs.allergens,
          ...(typeof budget === 'number' ? { budget } : {}),
        },
      });
      done();
    } catch (err) {
      setError(messageOf(err));
      setPending(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate>
      <div className="field">
        <label htmlFor="signup-name">Name (optional)</label>
        <input
          id="signup-name"
          className="input"
          autoComplete="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor="signup-email">Email</label>
        <input
          id="signup-email"
          className="input"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          aria-invalid={Boolean(errors.email)}
        />
        {errors.email ? <span className="field-error">{errors.email}</span> : null}
      </div>
      <div className="field">
        <label htmlFor="signup-password">Password</label>
        <input
          id="signup-password"
          className="input"
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          aria-invalid={Boolean(errors.password)}
        />
        {errors.password ? (
          <span className="field-error">{errors.password}</span>
        ) : (
          <span className="hint">At least 8 characters.</span>
        )}
      </div>
      <PreferenceFields idPrefix="signup" value={prefs} onChange={setPrefs} errors={errors} />
      {error ? (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      ) : null}
      <button className="btn btn-primary btn-block" type="submit" disabled={pending}>
        {pending ? 'Creating account…' : 'Create account'}
      </button>
      <p className="muted small" style={{ margin: 0, textAlign: 'center' }}>
        Already have an account? <Link href="/login">Sign in</Link>
      </p>
    </form>
  );
}

/**
 * Competition evaluation sign-in: POST /api/eval/token creates a fresh
 * evaluation user with these preferences (no email or password).
 */
export function EvaluationForm() {
  const done = useAfterSignIn();
  const [prefs, setPrefs] = useState<PreferenceValues>(DEFAULT_PREFS);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const budget = parseBudget(prefs.budget);
    if (budget === 'invalid') {
      setErrors({
        budget: 'Enter a positive amount in rupees (up to 2 decimals), or leave it empty.',
      });
      return;
    }
    setErrors({});
    setPending(true);
    setError(null);
    try {
      await request('/bff/auth/eval', {
        method: 'POST',
        body: {
          city: prefs.city,
          diet: prefs.diet,
          allergens: prefs.allergens,
          ...(typeof budget === 'number' ? { budget } : {}),
        },
      });
      done();
    } catch (err) {
      setError(messageOf(err));
      setPending(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate>
      <p className="muted small" style={{ margin: 0 }}>
        Creates a fresh evaluation user with these preferences, without an email or password (the
        competition evaluation flow).
      </p>
      <PreferenceFields idPrefix="eval" value={prefs} onChange={setPrefs} errors={errors} />
      {error ? (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      ) : null}
      <button className="btn btn-block" type="submit" disabled={pending}>
        {pending ? 'Starting…' : 'Continue as evaluation user'}
      </button>
    </form>
  );
}
