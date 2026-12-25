import { serverConfig } from '@/lib/server/config';
import { proxyApi } from '@/lib/server/upstream';

type Ctx = { params: Promise<{ path: string[] }> };

async function handle(request: Request, ctx: Ctx) {
  const { path } = await ctx.params;
  return proxyApi(serverConfig(), request, path.map(encodeURIComponent).join('/'));
}

export const GET = handle;
export const POST = handle;
export const PATCH = handle;
export const DELETE = handle;
