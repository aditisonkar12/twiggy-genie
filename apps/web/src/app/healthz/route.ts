// Liveness check for the web app (no session needed; reveals nothing).
export const dynamic = 'force-dynamic';

export function GET() {
  return Response.json(
    { status: 'ok', service: 'web' },
    { headers: { 'cache-control': 'no-store' } },
  );
}
