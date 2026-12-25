/**
 * Options for the API routes' own interactive transactions (signup,
 * evaluation tokens, address changes).
 *
 * `maxWait` bounds how long Prisma waits to obtain a pooled connection and
 * BEGIN. Its default (2 s) was exceeded in practice (HTTP 500, P2028 "Unable
 * to start a transaction in the given time"): against the remote database a
 * new TLS connection measured ~0.75-0.95 s on a healthy network and takes
 * longer on a degraded one or while the database compute wakes up, and a
 * connection can also be briefly unavailable while other requests hold it.
 * 10 s covers that with margin and still fails in bounded time. Commerce uses
 * the same mechanism with 15 s (packages/commerce TX_OPTIONS).
 * `timeout` (how long the transaction may run once started) keeps Prisma's
 * default: these transactions are a few statements long.
 */
export const API_TRANSACTION_OPTIONS = { maxWait: 10_000 } as const;
