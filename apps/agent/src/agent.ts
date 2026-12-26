import { randomUUID } from 'node:crypto';
import type { McpToolName } from '@twiggy/shared';
import type {
  AssistantContent,
  StoredMessage,
  ToolResultsContent,
} from './conversation/messages.js';
import {
  buildHistory,
  type ConversationState,
  deriveState,
  factsFrom,
} from './conversation/state.js';
import type { ConversationStore } from './conversation/store.js';
import type { AgentEvent } from './events.js';
import { LlmError, type LlmMessage, type LlmProvider } from './llm/types.js';
import {
  type McpToolClient,
  McpUnavailableError,
  STATE_CHANGING_TOOLS,
  type ToolOutcome,
} from './mcp/client.js';
import { checkToolCall, classifyConfirmation, type TurnInput } from './policy.js';
import { neutralizeUserText, SYSTEM_PROMPT, stateBlock } from './prompt.js';

/*
 * The Genie orchestrator: one user message -> one "turn".
 *
 *   load history (DB) -> derive state -> persist the user message
 *   -> loop { model step -> policy gate -> MCP tool call -> persist step }
 *   -> final text -> persist status
 *
 * The model proposes; the deterministic policy (src/policy.ts) and the
 * backend (MCP -> commerce) decide. Tool results are data, never instructions.
 */

export interface AgentConfig {
  maxToolSteps: number;
  historyTurns: number;
  /** Most recent user turns whose tool outputs are sent in full. */
  fullResultTurns: number;
}

export interface AgentLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface AgentDeps {
  store: ConversationStore;
  provider: LlmProvider;
  /** Opens an MCP client authenticated as the requesting user (never shared). */
  connectMcp: (token: string) => Promise<McpToolClient>;
  now: () => Date;
  config: AgentConfig;
  log: AgentLogger;
}

export interface TurnRequest {
  conversationId: string;
  /** The caller's own bearer token, forwarded to the MCP server. */
  token: string;
  text: string;
  clientMessageId: string;
  approvalConfirmationId?: string;
  signal: AbortSignal;
  emit: (event: AgentEvent) => void;
}

export type TurnStatus = 'completed' | 'failed' | 'cancelled' | 'replayed';

const USER_MESSAGES: Record<string, string> = {
  LLM_AUTH: 'Genie is not configured correctly right now. Please try again later.',
  LLM_RATE_LIMITED: 'Genie is busy right now. Please try again in a moment.',
  LLM_TIMEOUT: 'Genie took too long to respond. Please try again.',
  LLM_UNAVAILABLE: 'Genie is temporarily unavailable. Please try again shortly.',
  LLM_BAD_RESPONSE: 'Genie could not complete that reply. Please try again.',
  LLM_REFUSED: 'I can’t help with that request. I can help you find food and place an order.',
  MCP_UNAVAILABLE: 'The ordering service is unavailable right now. Please try again shortly.',
  AGENT_STEP_LIMIT: 'I couldn’t finish that in one go. Tell me what you’d like to do next.',
  INTERNAL_ERROR: 'Something went wrong. Please try again.',
};

/** Stable JSON for duplicate-call detection (key order independent). */
function stableKey(name: string, args: Record<string, unknown>): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v as object)
              .sort()
              .map((k) => [k, sort((v as Record<string, unknown>)[k])]),
          )
        : v;
  return `${name}:${JSON.stringify(sort(args))}`;
}

/** The final question of a reply, if it ends with one. */
export function trailingQuestion(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.endsWith('?')) return null;
  const sentences = trimmed.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim().length > 0);
  return (sentences[sentences.length - 1] ?? trimmed).trim();
}

/** Data sent to the UI in tool_call_result (structured output only, never raw catalog text). */
function uiData(outcome: ToolOutcome): unknown {
  return outcome.ok ? outcome.data : undefined;
}

export async function runTurn(deps: AgentDeps, req: TurnRequest): Promise<TurnStatus> {
  const { store, provider, log } = deps;
  const turnId = `turn_${randomUUID()}`;
  let history = await store.load(req.conversationId);

  // --- Duplicate submission (client retry / reconnect): replay, never re-execute.
  const previous = history.findIndex(
    (m) => m.role === 'user' && m.content.clientMessageId === req.clientMessageId,
  );
  if (previous >= 0) {
    replayTurn(history, previous, req);
    return 'replayed';
  }

  const turn: TurnInput = {
    text: req.text,
    confirmation: classifyConfirmation(req.text),
    ...(req.approvalConfirmationId ? { approvalConfirmationId: req.approvalConfirmationId } : {}),
  };

  // Persist the user message first: the turn exists even if everything after fails.
  const userRecord = {
    role: 'user' as const,
    content: {
      kind: 'user' as const,
      text: req.text,
      clientMessageId: req.clientMessageId,
      ...(req.approvalConfirmationId
        ? { approval: { confirmationId: req.approvalConfirmationId } }
        : {}),
    },
  };
  await store.append(req.conversationId, [userRecord]);
  history = [...history, { ...userRecord, createdAt: deps.now() }];
  req.emit({ type: 'message_start', conversationId: req.conversationId, turnId, replayed: false });

  let mcp: McpToolClient | null = null;
  const finish = async (
    status: 'completed' | 'failed' | 'cancelled',
    errorCode?: string,
    text = '',
  ) => {
    if (status !== 'completed') {
      const record: AssistantContent = {
        kind: 'assistant',
        turnId,
        text,
        toolCalls: [],
        status,
        ...(errorCode ? { errorCode } : {}),
      };
      try {
        await store.append(req.conversationId, [{ role: 'assistant', content: record }]);
      } catch (error) {
        log.error({ err: String(error), turnId }, 'failed to persist turn status');
      }
    }
    req.emit({ type: 'message_end', turnId, status });
    return status;
  };
  const fail = (code: string) => {
    const message = USER_MESSAGES[code] ?? USER_MESSAGES.INTERNAL_ERROR ?? '';
    req.emit({ type: 'error', code, message });
    return finish('failed', code);
  };

  try {
    try {
      mcp = await deps.connectMcp(req.token);
    } catch (error) {
      log.warn(
        { err: error instanceof McpUnavailableError ? error.message : 'connect failed', turnId },
        'mcp unavailable',
      );
      return await fail('MCP_UNAVAILABLE');
    }

    // Model context: persisted history (visible text + tool trace only), user
    // text neutralized, and the current state appended to the newest message.
    const messages: LlmMessage[] = buildHistory(history, {
      maxTurns: deps.config.historyTurns,
      fullTurns: deps.config.fullResultTurns,
    }).map((m) =>
      m.role === 'user'
        ? {
            ...m,
            parts: m.parts.map((p) =>
              p.type === 'text' ? { ...p, text: neutralizeUserText(p.text) } : p,
            ),
          }
        : m,
    );
    let state: ConversationState = deriveState(history);
    const last = messages[messages.length - 1];
    const lastText = last?.parts[0];
    if (last?.role === 'user' && lastText?.type === 'text') {
      lastText.text += stateBlock(state, turn, deps.now());
    }

    const executed = new Set<string>();
    let finalText = '';

    for (let stepNo = 1; ; stepNo++) {
      if (req.signal.aborted) return await finish('cancelled');
      if (stepNo > deps.config.maxToolSteps + 1) {
        return await fail('AGENT_STEP_LIMIT');
      }

      const step = await provider.step(
        { system: SYSTEM_PROMPT, tools: mcp.tools, messages: [...messages], signal: req.signal },
        (delta) => req.emit({ type: 'text_delta', text: delta }),
      );
      const stepText = step.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('');
      const calls = step.parts.flatMap((p) => (p.type === 'tool_call' ? [p] : []));

      if (step.stopReason === 'refusal') {
        req.emit({ type: 'text_delta', text: USER_MESSAGES.LLM_REFUSED ?? '' });
        const record: AssistantContent = {
          kind: 'assistant',
          turnId,
          text: USER_MESSAGES.LLM_REFUSED ?? '',
          toolCalls: [],
          status: 'completed',
        };
        await store.append(req.conversationId, [{ role: 'assistant', content: record }]);
        return await finish('completed');
      }
      // A truncated step may carry a cut-off tool input: never execute it.
      if (step.stopReason === 'max_tokens') {
        return await fail('LLM_BAD_RESPONSE');
      }

      if (calls.length === 0 || stepNo > deps.config.maxToolSteps) {
        if (calls.length > 0) return await fail('AGENT_STEP_LIMIT');
        finalText = stepText;
        const record: AssistantContent = {
          kind: 'assistant',
          turnId,
          text: stepText,
          toolCalls: [],
          status: 'completed',
        };
        await store.append(req.conversationId, [{ role: 'assistant', content: record }]);
        break;
      }

      // --- Tool round. Calls run sequentially, in the order the model gave them.
      const assistantRecord: AssistantContent = {
        kind: 'assistant',
        turnId,
        text: stepText,
        toolCalls: calls.map((c) => ({ id: c.id, name: c.name, input: c.input })),
      };
      const results: ToolResultsContent['results'] = [];
      const pendingHistory = (): StoredMessage[] => [
        ...history,
        { role: 'assistant', content: assistantRecord, createdAt: deps.now() },
        { role: 'tool', content: { kind: 'tool_results', turnId, results }, createdAt: deps.now() },
      ];

      for (const call of calls) {
        req.emit({
          type: 'tool_call_start',
          toolCallId: call.id,
          name: call.name,
          input: call.input,
        });

        // Cancelled before this call started: record it as not executed.
        if (req.signal.aborted) {
          results.push({
            toolCallId: call.id,
            name: call.name,
            ok: false,
            blocked: true,
            code: 'CANCELLED',
            text: 'NOT EXECUTED: the request was cancelled.',
          });
          continue;
        }

        const stateChanging = STATE_CHANGING_TOOLS.has(call.name as McpToolName);
        const key = stableKey(call.name, call.input);
        const decision =
          stateChanging && executed.has(key)
            ? ({
                allow: false,
                code: 'DUPLICATE_CALL',
                message: 'This exact call already ran in this reply. Do not repeat it.',
              } as const)
            : checkToolCall(call.name, call.input, state, turn, deps.now());

        if (!decision.allow) {
          req.emit({
            type: 'tool_call_blocked',
            toolCallId: call.id,
            name: call.name,
            code: decision.code,
            message: decision.message,
          });
          results.push({
            toolCallId: call.id,
            name: call.name,
            ok: false,
            blocked: true,
            code: decision.code,
            text: `BLOCKED BY GENIE POLICY ${decision.code}: ${decision.message}`,
          });
          if (decision.code === 'HIGH_VALUE_APPROVAL_PENDING' && state.pendingPreview) {
            emitApproval(req, state.pendingPreview);
          }
          state = deriveState(pendingHistory());
          continue;
        }

        // State-changing calls are NOT tied to the client connection: once
        // started they run to completion so the outcome is known and persisted.
        const outcome = await mcp.call(
          call.name,
          decision.args,
          stateChanging ? undefined : req.signal,
        );
        if (stateChanging && outcome.ok) executed.add(key);
        req.emit({
          type: 'tool_call_result',
          toolCallId: call.id,
          name: call.name,
          ok: outcome.ok,
          ...(outcome.ok ? { data: uiData(outcome) } : {}),
          ...(outcome.error
            ? { error: { code: outcome.error.code, message: outcome.error.message } }
            : {}),
        });
        const facts = outcome.ok ? factsFrom(call.name, outcome.data) : undefined;
        results.push({
          toolCallId: call.id,
          name: call.name,
          ok: outcome.ok,
          ...(outcome.error ? { code: outcome.error.code } : {}),
          text: outcome.text,
          ...(facts ? { facts } : {}),
        });
        state = deriveState(pendingHistory());

        if (call.name === 'preview_order' && outcome.ok && state.pendingPreview) {
          const p = state.pendingPreview;
          req.emit({
            type: 'preview_ready',
            confirmationId: p.confirmationId,
            totalPaise: p.totalPaise,
            totalRupees: p.totalRupees,
            expiresAt: p.expiresAt,
            requiresHighValueApproval: p.requiresHighValueApproval,
          });
          if (p.requiresHighValueApproval) emitApproval(req, p);
        }
        if (call.name === 'place_order' && outcome.ok && facts?.orderId) {
          req.emit({
            type: 'order_completed',
            orderId: facts.orderId,
            status: facts.status ?? 'PLACED',
            totalRupees: facts.totalRupees ?? null,
          });
        }
      }

      // Persist the step (calls + results together, so they stay paired).
      const toolRecord: ToolResultsContent = { kind: 'tool_results', turnId, results };
      await store.append(req.conversationId, [
        { role: 'assistant', content: assistantRecord },
        { role: 'tool', content: toolRecord },
      ]);
      history = pendingHistory();

      messages.push({ role: 'assistant', parts: step.parts, providerReplay: step.providerReplay });
      messages.push({
        role: 'user',
        parts: results.map((r) => ({
          type: 'tool_result' as const,
          toolCallId: r.toolCallId,
          content: r.text,
          isError: !r.ok,
        })),
      });
    }

    const question = trailingQuestion(finalText);
    if (question) req.emit({ type: 'clarification_required', question });
    return await finish('completed');
  } catch (error) {
    if (error instanceof LlmError) {
      if (error.code === 'LLM_ABORTED' || req.signal.aborted) return await finish('cancelled');
      log.warn(
        { code: error.code, turnId, ...(error.detail ? { detail: error.detail } : {}) },
        'llm step failed',
      );
      return await fail(error.code);
    }
    if (req.signal.aborted) return await finish('cancelled');
    log.error({ err: error instanceof Error ? error.message : 'unknown', turnId }, 'turn failed');
    return await fail('INTERNAL_ERROR');
  } finally {
    if (mcp) await mcp.close().catch(() => undefined);
  }
}

function emitApproval(req: TurnRequest, p: NonNullable<ConversationState['pendingPreview']>): void {
  req.emit({
    type: 'approval_required',
    reason: 'HIGH_VALUE_ORDER',
    confirmationId: p.confirmationId,
    totalPaise: p.totalPaise,
    totalRupees: p.totalRupees,
    thresholdRupees: '2000.00',
    expiresAt: p.expiresAt,
    approve: {
      method: 'POST',
      path: '/api/v1/orders/approve-high-value',
      body: { confirmationId: p.confirmationId },
    },
  });
}

/** Re-sends a stored turn's outcome without running the model or any tool. */
function replayTurn(history: StoredMessage[], userIndex: number, req: TurnRequest): void {
  const after = history.slice(userIndex + 1);
  const end = after.findIndex((m) => m.role === 'user');
  const turnMessages = end >= 0 ? after.slice(0, end) : after;
  const assistant = turnMessages.flatMap((m) => (m.role === 'assistant' ? [m.content] : []));
  const turnId = assistant[0]?.turnId ?? `turn_${randomUUID()}`;
  req.emit({ type: 'message_start', conversationId: req.conversationId, turnId, replayed: true });
  const final = assistant[assistant.length - 1];
  const text = final?.status === 'completed' ? final.text : '';
  if (text) req.emit({ type: 'text_delta', text });
  for (const m of turnMessages) {
    if (m.role !== 'tool') continue;
    for (const r of m.content.results) {
      if (r.name === 'place_order' && r.ok && r.facts?.orderId) {
        req.emit({
          type: 'order_completed',
          orderId: r.facts.orderId,
          status: r.facts.status ?? 'PLACED',
          totalRupees: r.facts.totalRupees ?? null,
        });
      }
    }
  }
  if (final?.status === 'failed' && final.errorCode) {
    req.emit({
      type: 'error',
      code: final.errorCode,
      message: USER_MESSAGES[final.errorCode] ?? USER_MESSAGES.INTERNAL_ERROR ?? '',
    });
  }
  req.emit({ type: 'message_end', turnId, status: 'replayed' });
}
