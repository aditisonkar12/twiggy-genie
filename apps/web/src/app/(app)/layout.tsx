import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { AppShell } from '@/components/shell/app-shell';
import { SESSION_COOKIE } from '@/lib/server/session';

/** Every page in this group requires a session (the API re-checks the token on every call). */
export default async function AppLayout({ children }: { children: ReactNode }) {
  if (!(await cookies()).has(SESSION_COOKIE)) redirect('/login');
  return <AppShell>{children}</AppShell>;
}
