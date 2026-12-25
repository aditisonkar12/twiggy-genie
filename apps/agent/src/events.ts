import type { ServerResponse } from 'node:http';

/*
 * Server-Sent Events contract (docs/API_CONTRACT.md §9). Each event is
 *   id: <sequence>\nevent: <type>\ndata: <JSON>\n\n
 * Events of one turn are strictly ordered; `message_end` is always last.
 * Payloads never contain tokens, hashes, stack traces or model reasoning.
 */

export type AgentEvent =
  | { type: 'message_start'; conversationId: string; turnId: string; replayed: boolean }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call_start'; toolCallId: string; name: string; input: Record<string, unknown> }
  | {
      type: 'tool_call_result';
      toolCallId: string;
      name: string;
      ok: boolean;
      /** Structured tool output (success) for the UI. */
      data?: unknown;
      error?: { code: string; message: string };
    }
  | { type: 'tool_call_blocked'; toolCallId: string; name: string; code: string; message: string }
  | {
      type: 'preview_ready';
      confirmationId: string;
      totalPaise: number;
      totalRupees: string;
      expiresAt: string;
      requiresHighValueApproval: boolean;
    }
  | {
      type: 'approval_required';
      reason: 'HIGH_VALUE_ORDER';
      confirmationId: string;
      totalPaise: number;
      totalRupees: string;
      thresholdRupees: '2000.00';
      expiresAt: string;
      /** The authenticated REST call the UI makes after the user's explicit approval. */
      approve: {
        method: 'POST';
        path: '/api/v1/orders/approve-high-value';
        body: { confirmationId: string };
      };
    }
  | { type: 'clarification_required'; question: string }
  | { type: 'order_completed'; orderId: string; status: string; totalRupees: string | null }
  | { type: 'error'; code: string; message: string }
  | {
      type: 'message_end';
      turnId: string;
      status: 'completed' | 'failed' | 'cancelled' | 'replayed';
    };

export class SseWriter {
  private seq = 0;
  private closed = false;

  constructor(private readonly res: ServerResponse) {}

  open(headers: Record<string, string> = {}): void {
    this.res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
      ...headers,
    });
    // Comment line: flushes headers through proxies.
    this.res.write(': genie\n\n');
  }

  send(event: AgentEvent): void {
    if (this.closed || this.res.writableEnded || this.res.destroyed) return;
    this.seq += 1;
    const { type, ...payload } = event;
    this.res.write(`id: ${this.seq}\nevent: ${type}\ndata: ${JSON.stringify(payload)}\n\n`);
  }

  end(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.res.writableEnded) this.res.end();
  }
}
