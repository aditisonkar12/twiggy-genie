import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { CommerceError, Result } from '@twiggy/commerce';
import { serializeUntrustedData } from '@twiggy/guardrails';

/*
 * Every tool result has two parts:
 * - content: a short TRUSTED summary line written by us, followed by the full
 *   payload inside an <untrusted-data> block (serializeUntrustedData). The block
 *   is JSON with < > & escaped, so catalog text (restaurant/dish names,
 *   descriptions) can never pose as instructions or close the block.
 * - structuredContent: the same payload as typed JSON for programmatic clients.
 * Failures are real MCP tool errors (isError: true) with a stable code in the
 * text: "ERROR <CODE>: <message>" plus an <untrusted-data source="error"> JSON block.
 */

export function success<T extends object>(
  toolName: string,
  summary: string,
  data: T,
): CallToolResult {
  return {
    content: [{ type: 'text', text: `${summary}\n${serializeUntrustedData(toolName, data)}` }],
    structuredContent: data as Record<string, unknown>,
  };
}

/** Codes: every commerce/guardrail code, plus INTERNAL_ERROR for unexpected failures. */
export type ToolErrorCode = CommerceError['code'] | 'INTERNAL_ERROR';

export function failure(
  error: { code: ToolErrorCode; message: string } & Partial<
    Omit<CommerceError, 'code' | 'message'>
  >,
): CallToolResult {
  const payload = {
    error: {
      code: error.code,
      message: error.message,
      ...(error.details && Object.keys(error.details).length > 0 ? { details: error.details } : {}),
      ...(error.violations && error.violations.length > 0 ? { violations: error.violations } : {}),
    },
  };
  // No structuredContent on errors: MCP clients validate structuredContent
  // against the tool's (success) outputSchema even when isError is true, so a
  // structured error would make clients reject the result. The machine-readable
  // error is in the text block instead.
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: `ERROR ${error.code}: ${error.message}\n${serializeUntrustedData('error', payload)}`,
      },
    ],
  };
}

/** Maps a commerce Result to a tool result. */
export function fromResult<T extends object>(
  toolName: string,
  result: Result<T>,
  summarize: (data: T) => string,
): CallToolResult {
  return result.ok ? success(toolName, summarize(result.data), result.data) : failure(result.error);
}

const SENSITIVE = [
  /tg[ct]_[A-Za-z0-9_-]{20,}/g,
  /\b[0-9a-f]{40,}\b/gi,
  /\$argon2[^\s"']*/g,
  /postgres(ql)?:\/\/\S+/g,
];

/** Removes token-, hash- and URL-shaped strings before anything is logged. */
export function redact(text: string): string {
  return SENSITIVE.reduce((acc, pattern) => acc.replace(pattern, '[redacted]'), text);
}
