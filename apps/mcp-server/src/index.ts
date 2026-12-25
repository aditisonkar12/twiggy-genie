// Public API of @twiggy/mcp-server (mounted by the REST API at /mcp).
export { buildMcpApp, type McpAppOptions, SERVICE_NAME } from './app.js';
export { type McpEndpointDeps, registerMcpEndpoint } from './endpoint.js';
export {
  createTwiggyMcpServer,
  REGISTERED_TOOL_NAMES,
  SERVER_INSTRUCTIONS,
  type ToolContext,
} from './tools.js';
