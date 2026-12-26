/*
 * Turns still running in this process. A turn keeps running after the client
 * disconnects (a started place_order must complete and be persisted), so a
 * serverless host must not end the invocation when the response closes. The
 * Vercel handler (vercel.ts) waits for these before returning.
 */
const running = new Set<Promise<unknown>>();

export function trackTurn<T>(work: Promise<T>): Promise<T> {
  running.add(work);
  void work.finally(() => running.delete(work)).catch(() => undefined);
  return work;
}

/** Resolves when every turn running now has settled. */
export async function settleRunningTurns(): Promise<void> {
  while (running.size > 0) await Promise.allSettled([...running]);
}
