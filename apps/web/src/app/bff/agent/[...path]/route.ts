import { serverConfig } from '@/lib/server/config';
import { proxyAgent } from '@/lib/server/upstream';

// Chat replies are Server-Sent Event streams that can last tens of seconds.
// Vercel Hobby allows up to 300 s per function invocation, including streaming.
export const runtime = 'nodejs';
export const maxDuration = 300;

type Ctx = { params: Promise<{ path: string[] }> };

async function handle(request: Request, ctx: Ctx) {
  const { path } = await ctx.params;
  return proxyAgent(serverConfig(), request, path.map(encodeURIComponent).join('/'));
}

export const GET = handle;
export const POST = handle;
