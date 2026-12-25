import { serverConfig } from '@/lib/server/config';
import { authenticate, bffError, logout } from '@/lib/server/upstream';

/** POST /bff/auth/{login|signup|eval|logout} */
export async function POST(request: Request, ctx: { params: Promise<{ action: string }> }) {
  const { action } = await ctx.params;
  const deps = serverConfig();
  if (action === 'logout') return logout(deps, request);
  if (action === 'login' || action === 'signup' || action === 'eval')
    return authenticate(deps, request, action);
  return bffError(404, 'NOT_FOUND', 'Route not found.');
}
