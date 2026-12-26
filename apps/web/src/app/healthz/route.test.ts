// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { config } from '../../proxy';
import { GET } from './route';

/*
 * /healthz is a liveness check for the deployed web app: public, uncached and
 * revealing nothing. The sign-in redirect (proxy.ts) must not apply to it,
 * while every other page stays protected.
 */

describe('/healthz', () => {
  it('answers ok, uncached, with nothing sensitive', async () => {
    const response = GET();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: 'ok', service: 'web' });
  });

  it('is excluded from the sign-in redirect; pages are not', () => {
    // Next.js treats the matcher as a path regular expression.
    const matcher = new RegExp(`^${config.matcher[0]}$`);
    expect(matcher.test('/healthz')).toBe(false);
    expect(matcher.test('/bff/api/cart')).toBe(false);
    for (const page of ['/', '/orders', '/profile', '/healthzz', '/healthz/x', '/login'])
      expect(matcher.test(page)).toBe(true);
  });
});
