import { Suspense } from 'react';
import { SignupForm } from '@/components/auth/auth-forms';

export const metadata = { title: 'Create account · Twiggy Genie' };

export default function SignupPage() {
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
          <h1 style={{ fontSize: 22 }}>Create your account</h1>
          <p className="muted" style={{ margin: '4px 0 0' }}>
            Your diet and allergies are applied to every search and order.
          </p>
        </div>
        <Suspense>
          <SignupForm />
        </Suspense>
      </div>
    </main>
  );
}
