'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toAgentEvent } from '../client/events';
import { ApiError, agent, errorFrom } from '../client/http';
import { readSse } from '../client/sse';
import type { AgentEvent, ConversationView, PendingPreviewState } from '../types';
import {
  applyEvent,
  markInterrupted,
  markNotSent,
  newTurn,
  type Turn,
  turnsFromHistory,
} from './model';

/*
 * Drives one conversation: loads its stored history, sends messages, reads
 * the SSE reply and keeps the turn list in sync. The server is the source of
 * truth: after every reply the conversation state (pending preview) is
 * re-read, and the caller reconciles the cart.
 */

export function newClientMessageId(): string {
  return `m-${crypto.randomUUID()}`;
}

export interface ChatCallbacks {
  /** Every validated event, as it arrives (cart reconciliation, order refresh). */
  onEvent?: (event: AgentEvent) => void;
  /** A reply finished (any status). */
  onTurnEnd?: (turn: Turn) => void;
  /** A conversation was created for the first message. */
  onConversationCreated?: (conversationId: string) => void;
}

export interface SendOptions {
  /** Re-send an existing turn with the SAME id: the agent replays it if it was stored (never runs twice). */
  retryOf?: string;
  /** Sent after the user approved a > ₹2,000 order via the approval endpoint. */
  approvalConfirmationId?: string;
}

export function useChat(conversationId: string | null, callbacks: ChatCallbacks = {}) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [pendingPreview, setPendingPreview] = useState<PendingPreviewState | null>(null);
  const [historyState, setHistoryState] = useState<'idle' | 'loading' | 'ready' | 'error'>(
    conversationId ? 'loading' : 'ready',
  );
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const activeId = useRef<string | null>(conversationId);
  const controller = useRef<AbortController | null>(null);
  const cb = useRef(callbacks);
  cb.current = callbacks;

  const refreshState = useCallback(async (id: string) => {
    try {
      const view = await agent<ConversationView>(`conversations/${id}`);
      if (activeId.current === id) setPendingPreview(view.state.pendingPreview);
    } catch {
      /* the next reply re-reads it */
    }
  }, []);

  /** A conversation created by this hook for its first message (already on screen: no reload). */
  const createdHere = useRef<string | null>(null);

  // Load stored history when the conversation changes.
  useEffect(() => {
    if (conversationId && conversationId === createdHere.current) return;
    createdHere.current = null;
    activeId.current = conversationId;
    controller.current?.abort();
    if (!conversationId) {
      setTurns([]);
      setPendingPreview(null);
      setHistoryState('ready');
      return;
    }
    const abort = new AbortController();
    setHistoryState('loading');
    setHistoryError(null);
    agent<ConversationView>(`conversations/${conversationId}`, { signal: abort.signal })
      .then((view) => {
        setTurns(turnsFromHistory(view.messages));
        setPendingPreview(view.state.pendingPreview);
        setHistoryState('ready');
      })
      .catch((error: unknown) => {
        if (abort.signal.aborted) return;
        setHistoryState('error');
        setHistoryError(
          error instanceof ApiError ? error.message : 'Could not load this conversation.',
        );
      });
    return () => abort.abort();
  }, [conversationId]);

  // Abort an in-flight reply when the component unmounts.
  useEffect(() => () => controller.current?.abort(), []);

  const turnsRef = useRef<Turn[]>(turns);
  turnsRef.current = turns;

  const send = useCallback(
    async (text: string, options: SendOptions = {}): Promise<void> => {
      if (busy) return;
      const message = text.trim();
      if (!message) return;
      setBusy(true);

      // The turn is tracked locally and committed to state on every change.
      const existing = options.retryOf
        ? turnsRef.current.find((t) => t.clientMessageId === options.retryOf)
        : undefined;
      let current: Turn = existing
        ? { ...existing, status: 'sending', sendError: undefined }
        : newTurn(newClientMessageId(), message, options.approvalConfirmationId);
      const clientMessageId = current.clientMessageId;
      const approvalId = current.approvalConfirmationId;
      const commit = (next: Turn) => {
        current = next;
        setTurns((all) =>
          all.some((t) => t.clientMessageId === clientMessageId)
            ? all.map((t) => (t.clientMessageId === clientMessageId ? next : t))
            : [...all, next],
        );
      };
      commit(current);

      let id = activeId.current;
      try {
        if (!id) {
          const created = await agent<{ conversationId: string }>('conversations', {
            method: 'POST',
          });
          id = created.conversationId;
          activeId.current = id;
          createdHere.current = id;
          cb.current.onConversationCreated?.(id);
        }
        const abort = new AbortController();
        controller.current = abort;
        let response: Response;
        try {
          response = await fetch(`/bff/agent/conversations/${id}/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
            body: JSON.stringify({
              message: current.userText,
              clientMessageId,
              ...(approvalId ? { approval: { confirmationId: approvalId } } : {}),
            }),
            credentials: 'same-origin',
            cache: 'no-store',
            signal: abort.signal,
          });
        } catch {
          if (abort.signal.aborted) return;
          throw new ApiError(
            0,
            'NETWORK_ERROR',
            'You appear to be offline. Your message was kept; retry when you are back online.',
          );
        }
        if (
          !response.ok ||
          !response.headers.get('content-type')?.startsWith('text/event-stream') ||
          !response.body
        ) {
          throw response.ok
            ? new ApiError(502, 'BAD_STREAM', 'Genie sent an unexpected response.')
            : await errorFrom(response);
        }

        let ended = false;
        try {
          for await (const raw of readSse(response.body)) {
            const event = toAgentEvent(raw);
            if (!event) continue;
            if (event.type === 'message_end') ended = true;
            commit(applyEvent(current, event));
            cb.current.onEvent?.(event);
          }
        } catch {
          /* the connection dropped mid-stream: handled below */
        }
        if (!ended) commit(markInterrupted(current));
      } catch (error) {
        const e =
          error instanceof ApiError
            ? error
            : new ApiError(0, 'NETWORK_ERROR', 'Something went wrong. Your message was kept.');
        commit(markNotSent(current, e));
      } finally {
        controller.current = null;
        setBusy(false);
        if (id) await refreshState(id);
        cb.current.onTurnEnd?.(current);
      }
    },
    [busy, refreshState],
  );

  /** Removes a turn that was never accepted by the server (so its text can be edited and re-sent). */
  const discard = useCallback((clientMessageId: string) => {
    setTurns((all) =>
      all.filter((t) => !(t.clientMessageId === clientMessageId && t.status === 'not_sent')),
    );
  }, []);

  return { turns, pendingPreview, historyState, historyError, busy, send, discard };
}
