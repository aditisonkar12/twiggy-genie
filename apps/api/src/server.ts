import { EnvValidationError } from '@twiggy/config';
import { disconnectPrismaClient } from '@twiggy/database';
import { createApiFromEnv } from './runtime.js';

/* Long-running server (local development, `pnpm start`). On Vercel, vercel.ts is used instead. */

function create() {
  try {
    return createApiFromEnv();
  } catch (error) {
    if (error instanceof EnvValidationError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
}

const { app, env } = create();

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
    await disconnectPrismaClient();
    process.exit(0);
  } catch (error) {
    app.log.error(error, 'error during shutdown');
    process.exit(1);
  }
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

try {
  await app.listen({ host: env.HOST, port: env.API_PORT });
} catch (error) {
  app.log.error(error, 'failed to start');
  process.exit(1);
}
