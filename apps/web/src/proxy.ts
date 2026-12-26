import { type NextRequest, NextResponse } from 'next/server';
import { SESSION_COOKIE } from './lib/server/session';

/*
 * Optimistic routing only (cookie presence). Real authorization happens at the
 * API and the agent on every call; an invalid cookie gets a 401 there, which
 * clears the cookie and returns the user to /login.
 */
const PUBLIC = ['/login', '/signup'];

export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  const signedIn = request.cookies.has(SESSION_COOKIE);
  const isPublic = PUBLIC.includes(pathname);
  if (!signedIn && !isPublic) {
    const url = new URL('/login', request.url);
    if (pathname !== '/') url.searchParams.set('next', `${pathname}${search}`);
    return NextResponse.redirect(url);
  }
  if (signedIn && isPublic) return NextResponse.redirect(new URL('/', request.url));
  return NextResponse.next();
}

export const config = {
  // Everything except the BFF routes (they answer 401 themselves) and static assets.
  matcher: ['/((?!bff/|_next/|healthz$|favicon.ico|.*\\.(?:svg|png|jpg|ico|css|js)$).*)'],
};
