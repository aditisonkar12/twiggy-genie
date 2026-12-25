import type { CommerceService } from '@twiggy/commerce';
import type { PrismaClient } from '@twiggy/database';

/** Everything route handlers need. Built once in buildApp(). */
export interface AppDeps {
  prisma: PrismaClient;
  commerce: CommerceService;
  authSecret: string;
  sessionTtlSeconds: number;
  evalTokenTtlSeconds: number;
  now: () => Date;
  rateLimits: { globalPerMinute: number; authPerMinute: number; evalTokenPerMinute: number };
}
