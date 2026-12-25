/*
 * The session cookie. It holds the API bearer token (a login session token or
 * an evaluation token) and is:
 *   HttpOnly  - unreadable by page JavaScript (no token in localStorage or JS)
 *   SameSite=Strict - never sent on cross-site requests (CSRF defence, with the
 *                     Origin check in upstream.ts)
 *   Secure    - in production over HTTPS
 *   Path=/    - every BFF route
 */

export const SESSION_COOKIE = 'genie_session';
const TOKEN_PATTERN = /^tgt_[A-Za-z0-9_-]{43}$/;

export function readSessionToken(request: Request): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === SESSION_COOKIE) {
      const value = decodeURIComponent(rest.join('='));
      return TOKEN_PATTERN.test(value) ? value : null;
    }
  }
  return null;
}

export function sessionCookie(
  token: string,
  options: { secure: boolean; expiresAt?: string | null },
): string {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (options.secure) parts.push('Secure');
  if (options.expiresAt) {
    const ms = Date.parse(options.expiresAt);
    if (Number.isFinite(ms)) parts.push(`Expires=${new Date(ms).toUTCString()}`);
  }
  return parts.join('; ');
}

export function clearedSessionCookie(options: { secure: boolean }): string {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}
