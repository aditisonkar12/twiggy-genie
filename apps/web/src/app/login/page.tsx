import { Suspense } from 'react';
import { EvaluationForm, LoginForm } from '@/components/auth/auth-forms';

export const metadata = { title: 'Sign in · Twiggy Genie' };

export default function LoginPage() {
  return (
    <main className="auth-page">
      <div className="card auth-card">
        <span className="brand">
          <span className="brand-mark" aria-hidden="true">
            🧞
          </span>
          Twiggy Genie
        </span>
        <div>
          <h1 style={{ fontSize: 22 }}>Welcome back</h1>
          <p className="muted" style={{ margin: '4px 0 0' }}>
            Sign in and tell Genie what you’re craving.
          </p>
        </div>
        <Suspense>
          <LoginForm />
        </Suspense>
        <div className="divider">or</div>
        <details>
          <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
            Try it without an account
          </summary>
          <div style={{ marginTop: 12 }}>
            <Suspense>
              <EvaluationForm />
            </Suspense>
          </div>
        </details>
      </div>
    </main>
  );
}
