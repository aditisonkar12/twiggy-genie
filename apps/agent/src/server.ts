import { EnvValidationError } from '@twiggy/config';
import { disconnectPrismaClient } from '@twiggy/database';
import { createAgentFromEnv } from './runtime.js';

/* Long-running server (local development, `pnpm start`). On Vercel, vercel.ts is used instead. */

async function create() {
  try {
    return await createAgentFromEnv();
  } catch (error) {
    console.error(
      error instanceof EnvValidationError
        ? error.message
        : `agent: ${error instanceof Error ? error.message : 'provider setup failed'}`,
    );
    process.exit(1);
  }
}

const { app, env, provider } = await create();

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
    await disconnectPrismaClient();
    process.exit(0);
  } catch (error) {
    app.log.error(
      { err: error instanceof Error ? error.message : 'unknown' },
      'error during shutdown',
    );
    process.exit(1);
  }
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

try {
  app.log.info({ provider: provider.name, model: provider.model }, 'starting agent');
  await app.listen({ host: env.HOST, port: env.AGENT_PORT });
} catch (error) {
  app.log.error({ err: error instanceof Error ? error.message : 'unknown' }, 'failed to start');
  process.exit(1);
}
