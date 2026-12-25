import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js';
import { parseUntrustedDataBlock } from '@twiggy/guardrails';
import { MCP_TOOL_NAMES, type McpToolName } from '@twiggy/shared';
import type { ToolSpec } from '../llm/types.js';

/*
 * The agent's only commerce interface: the Twiggy MCP server over Streamable
 * HTTP. One client per chat request, carrying THAT user's bearer token; it is
 * closed when the request ends and never shared between users. The MCP server
 * verifies the token again on every call.
 */

/** Tools that change state. They are never retried automatically. */
export const STATE_CHANGING_TOOLS: ReadonlySet<McpToolName> = new Set([
  'add_to_cart',
  'preview_order',
  'place_order',
  'cancel_order',
]);

export interface ToolOutcome {
  ok: boolean;
  /** Text exactly as returned by the MCP server (trusted summary + <untrusted-data> block). */
  text: string;
  /** structuredContent on success; the parsed error payload on failure. */
  data: unknown;
  error?: { code: string; message: string; details?: unknown };
}

export class McpUnavailableError extends Error {
  override readonly name = 'McpUnavailableError';
}

export interface McpToolClient {
  tools: ToolSpec[];
  instructions: string;
  /** Validates arguments against the advertised schema, then calls the tool. */
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolOutcome>;
  close(): Promise<void>;
}

type ErrorPayload = { error?: { code?: string; message?: string; details?: unknown } };

const validator = new AjvJsonSchemaValidator();

function sanitizeSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = schema;
  return rest;
}

export async function connectMcp(options: {
  url: string;
  token: string;
  timeoutMs: number;
}): Promise<McpToolClient> {
  const client = new Client({ name: 'twiggy-genie-agent', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(options.url), {
    requestInit: { headers: { Authorization: `Bearer ${options.token}` } },
  });
  try {
    await client.connect(transport, { timeout: options.timeoutMs });
  } catch {
    throw new McpUnavailableError('The ordering service is unavailable.');
  }

  const listed = (await client.listTools(undefined, { timeout: options.timeoutMs })).tools;
  const names = listed.map((t) => t.name);
  if (names.length !== MCP_TOOL_NAMES.length || MCP_TOOL_NAMES.some((n) => !names.includes(n))) {
    await client.close();
    throw new McpUnavailableError(
      'The ordering service did not advertise the expected eight tools.',
    );
  }
  // Keep the contract order so the tool list is byte-identical on every turn.
  const ordered = MCP_TOOL_NAMES.map(
    (n) => listed.find((t) => t.name === n) as (typeof listed)[number],
  );
  const tools: ToolSpec[] = ordered.map((t) => ({
    name: t.name,
    description: t.description ?? '',
    inputSchema: sanitizeSchema(t.inputSchema as Record<string, unknown>),
  }));
  const validators = new Map(
    ordered.map((t) => [t.name, validator.getValidator(t.inputSchema as never)]),
  );

  const invoke = async (
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolOutcome> => {
    const result = await client.callTool({ name, arguments: args }, undefined, {
      timeout: options.timeoutMs,
      ...(signal ? { signal } : {}),
    });
    const text = ((result.content ?? []) as { type: string; text?: string }[])
      .map((c) => c.text ?? '')
      .join('\n');
    if (result.isError) {
      const start = text.indexOf('<untrusted-data');
      let payload: ErrorPayload | null = null;
      try {
        payload =
          start >= 0 ? (parseUntrustedDataBlock(text.slice(start)).data as ErrorPayload) : null;
      } catch {
        payload = null;
      }
      const code = payload?.error?.code ?? 'TOOL_ERROR';
      const message = payload?.error?.message ?? (text.split('\n')[0] || 'The tool call failed.');
      return {
        ok: false,
        text,
        data: payload,
        error: { code, message, details: payload?.error?.details },
      };
    }
    return { ok: true, text, data: result.structuredContent ?? null };
  };

  return {
    tools,
    instructions: client.getInstructions() ?? '',
    async call(name, args, signal) {
      if (!(MCP_TOOL_NAMES as readonly string[]).includes(name)) {
        return localError('UNKNOWN_TOOL', `There is no tool named ${name}.`);
      }
      const check = validators.get(name)?.(args);
      if (check && !check.valid) {
        return localError(
          'INVALID_ARGUMENTS',
          `Invalid arguments for ${name}: ${check.errorMessage ?? 'schema mismatch'}`,
        );
      }
      try {
        return await invoke(name, args, signal);
      } catch (error) {
        // Transport failure (not a tool error). Only read-only tools are retried, once.
        if (!STATE_CHANGING_TOOLS.has(name as McpToolName) && !signal?.aborted) {
          try {
            return await invoke(name, args, signal);
          } catch {
            /* fall through */
          }
        }
        if (signal?.aborted) return localError('CANCELLED', 'The request was cancelled.');
        void error;
        return localError(
          'TOOL_UNAVAILABLE',
          STATE_CHANGING_TOOLS.has(name as McpToolName)
            ? `${name} could not be confirmed (the ordering service did not respond). It was not retried; check with view_cart or track_order before trying again.`
            : `${name} is temporarily unavailable.`,
        );
      }
    },
    close: () => client.close(),
  };
}

function localError(code: string, message: string): ToolOutcome {
  return {
    ok: false,
    text: `ERROR ${code}: ${message}`,
    data: null,
    error: { code, message },
  };
}
