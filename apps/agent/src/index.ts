/** Public surface of @twiggy/agent (used by tests, the Phase 8 web app types and the Phase 9 evaluation harness). */
export {
  type AgentConfig,
  type AgentDeps,
  runTurn,
  type TurnRequest,
  type TurnStatus,
} from './agent.js';
export { type AgentAppOptions, buildApp, DEFAULT_AGENT_CONFIG, SERVICE_NAME } from './app.js';
export type { AgentEvent } from './events.js';
export { createAnthropicProvider } from './llm/anthropic.js';
export {
  type ConfiguredProvider,
  createConfiguredProvider,
  type ProviderSettings,
} from './llm/factory.js';
export {
  createGoogleProvider,
  GOOGLE_FREE_TIER_MODEL,
  GoogleConfigError,
} from './llm/google.js';
export {
  createMockProvider,
  type MockProvider,
  type Script,
  type ScriptContext,
  type ScriptStep,
} from './llm/mock.js';
export {
  createOpenRouterProvider,
  createVerifiedOpenRouterProvider,
  type FreeModelVerification,
  OPENROUTER_BASE_URL,
  ProviderConfigError,
  verifyFreeModel,
} from './llm/openrouter.js';
export {
  LlmError,
  type LlmMessage,
  type LlmProvider,
  type LlmRequest,
  type LlmStep,
  type ToolSpec,
} from './llm/types.js';
export {
  connectMcp,
  type McpToolClient,
  STATE_CHANGING_TOOLS,
  type ToolOutcome,
} from './mcp/client.js';
