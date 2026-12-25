import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { parseAuthorizationHeader, type VerifyDeps, verifyBearerToken } from '@twiggy/auth';
import type { CommerceService } from '@twiggy/commerce';
import { MCP_PATH } from '@twiggy/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { createTwiggyMcpServer } from './tools.js';

/*
 * The /mcp endpoint: MCP Streamable HTTP, STATELESS.
 *
 * Every POST is authenticated on its own with the shared @twiggy/auth
 * verification (same token table and checks as the REST API). A fresh
 * McpServer + transport is created for that one request with the tools bound
 * to the authenticated user, and both are closed when the response ends.
 * There are no MCP sessions (no Mcp-Session-Id), so no state, identity or
 * cart can carry over between requests or between users.
 *
 * GET (server-initiated SSE stream) and DELETE (session termination) are not
 * offered in stateless mode: 405.
 *
 * The same function is mounted by the standalone MCP server and by the REST
 * API (MCP_URL), so both expose identical behaviour.
 */

export interface McpEndpointDeps extends VerifyDeps {
  commerce: CommerceService;
}

function jsonRpcError(
  reply: FastifyReply,
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
) {
  for (const [name, value] of Object.entries(headers)) reply.header(name, value);
  return reply
    .code(status)
    .header('content-type', 'application/json')
    .header('cache-control', 'no-store')
    .send({ jsonrpc: '2.0', error: { code, message }, id: null });
}

export function registerMcpEndpoint(
  app: FastifyInstance,
  deps: McpEndpointDeps,
  path: string = MCP_PATH,
): void {
  app.post(path, async (request, reply) => {
    const auth = await verifyBearerToken(
      deps,
      parseAuthorizationHeader(request.headers.authorization),
    );
    if (!auth) {
      return jsonRpcError(reply, 401, -32001, 'Unauthorized: a valid bearer token is required.', {
        'www-authenticate': 'Bearer',
      });
    }

    const server = createTwiggyMcpServer({
      userId: auth.userId,
      commerce: deps.commerce,
      logError: (message, fields) => request.log.error(fields, message),
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    reply.hijack();
    reply.raw.setHeader('cache-control', 'no-store');
    reply.raw.setHeader('x-content-type-options', 'nosniff');
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch (error) {
      request.log.error({ errName: (error as Error)?.name }, 'mcp request failed');
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'content-type': 'application/json' });
        reply.raw.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal server error' },
            id: null,
          }),
        );
      }
    }
  });

  const notAllowed = async (_request: unknown, reply: FastifyReply) =>
    jsonRpcError(
      reply,
      405,
      -32000,
      'Method not allowed: this MCP server is stateless; use POST.',
      { allow: 'POST' },
    );
  app.get(path, notAllowed);
  app.delete(path, notAllowed);
}
