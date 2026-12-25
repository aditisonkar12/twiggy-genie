import { serverConfig } from '@/lib/server/config';
import { proxyAgent } from '@/lib/server/upstream';

type Ctx = { params: Promise<{ path: string[] }> };

async function handle(request: Request, ctx: Ctx) {
  const { path } = await ctx.params;
  return proxyAgent(serverConfig(), request, path.map(encodeURIComponent).join('/'));
}

export const GET = handle;
export const POST = handle;
