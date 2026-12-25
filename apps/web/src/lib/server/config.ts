// Subpath imports: only the pure validation code is bundled (not the .env file loader).
import { parseEnv } from '@twiggy/config/parse-env';
import { webEnvSchema } from '@twiggy/config/schemas';

/*
 * Server-only configuration of the web app (backend-for-frontend). The root
 * .env is loaded by next.config.ts. The
 * browser never sees these URLs or any token: it talks only to this Next.js
 * server, which forwards to the API and the agent.
 */

export interface WebServerConfig {
  apiUrl: string;
  agentUrl: string;
  secureCookies: boolean;
  appUrl: string;
}

let cached: WebServerConfig | undefined;

export function serverConfig(): WebServerConfig {
  if (cached) return cached;
  const env = parseEnv('web', webEnvSchema);
  cached = {
    apiUrl: env.API_URL.replace(/\/+$/, ''),
    agentUrl: env.AGENT_URL.replace(/\/+$/, ''),
    secureCookies: env.NODE_ENV === 'production' && env.APP_URL.startsWith('https://'),
    appUrl: env.APP_URL,
  };
  return cached;
}
