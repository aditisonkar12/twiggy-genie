'use client';

import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react';
import { useCart } from '@/lib/cart/cart-context';
import { APPROVED_MESSAGE, CONFIRM_MESSAGE } from '@/lib/chat/messages';
import { latestPreviewId, previewDetail, type Turn } from '@/lib/chat/model';
import { useChat } from '@/lib/chat/use-chat';
import { useConversations } from '@/lib/conversations/conversations-context';
import type {
  AgentEvent,
  Menu,
  PendingPreviewState,
  PreviewResult,
  SearchResult,
} from '@/lib/types';
import { MenuResult } from './menu-result';
import { type Actionability, ApprovalCard, OrderPlacedCard, PreviewCard } from './order-cards';
import { RestaurantResults } from './restaurant-results';
import { ToolActivity } from './tool-activity';

const SUGGESTIONS = [
  'Find me good vegetarian restaurants nearby',
  'I want paneer biryani under ₹400',
  'Show me my cart',
  'Where is my order?',
];

const CART_TOOLS = new Set(['add_to_cart', 'view_cart', 'place_order', 'cancel_order']);

export function ChatView({ conversationId }: { conversationId: string | null }) {
  const cart = useCart();
  const conversations = useConversations();
  const [draft, setDraft] = useState('');
  const [now, setNow] = useState(() => Date.now());
  // Panel edits seen when each preview first appeared (see CartProvider.changeCount).
  const editsAtPreview = useRef(new Map<string, number>());

  const onEvent = useCallback(
    (event: AgentEvent) => {
      if (
        (event.type === 'tool_call_result' && CART_TOOLS.has(event.name)) ||
        event.type === 'order_completed'
      ) {
        void cart.refresh();
      }
    },
    [cart],
  );

  const chat = useChat(conversationId, {
    onEvent,
    onTurnEnd: () => {
      void cart.refresh();
      void conversations.refresh();
    },
    onConversationCreated: (id) => {
      // Update the address bar without a navigation (the reply keeps streaming).
      window.history.replaceState(null, '', `/?c=${id}`);
      void conversations.refresh();
    },
  });
  const { turns, busy, send, pendingPreview } = chat;

  // Let other panels (the cart) send messages to this chat.
  const { registerSender } = conversations;
  useEffect(() => {
    registerSender((text) => void send(text));
    return () => registerSender(null);
  }, [registerSender, send]);

  // Expiry is judged against the clock, refreshed every 15 s.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);

  // Keep the newest content in view.
  const endRef = useRef<HTMLDivElement>(null);
  const lastTurn = turns[turns.length - 1];
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [turns.length, lastTurn?.blocks.length, lastTurn?.status]);

  const latest = latestPreviewId(turns);
  const actionability = (
    confirmationId: string,
    expiresAt: string,
    needsApproval: boolean,
  ): Actionability => {
    if (!editsAtPreview.current.has(confirmationId))
      editsAtPreview.current.set(confirmationId, cart.changeCount);
    if (confirmationId !== latest) return { ok: false, reason: 'superseded' };
    const placed =
      turns.some((t) => t.blocks.some((b) => b.kind === 'order')) &&
      pendingPreview?.confirmationId !== confirmationId;
    if (placed && isAfterPreview(turns, confirmationId)) return { ok: false, reason: 'placed' };
    if (Date.parse(expiresAt) <= now) return { ok: false, reason: 'expired' };
    if ((editsAtPreview.current.get(confirmationId) ?? 0) !== cart.changeCount)
      return { ok: false, reason: 'stale' };
    if (!matchesServer(pendingPreview, confirmationId, needsApproval))
      return { ok: false, reason: 'not_pending' };
    if (busy) return { ok: false, reason: 'busy' };
    return { ok: true };
  };

  function submit() {
    const text = draft.trim();
    if (!text || busy) return;
    setDraft('');
    void send(text);
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  }

  return (
    <div className="chat">
      <div className="chat-scroll">
        <div
          className="chat-inner"
          role="log"
          aria-live="off"
          aria-busy={busy}
          aria-label="Conversation with Genie"
        >
          {chat.historyState === 'loading' ? (
            <div
              style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
              role="status"
              aria-label="Loading conversation"
            >
              <div
                className="skeleton"
                style={{ height: 40, width: '50%', alignSelf: 'flex-end' }}
              />
              <div className="skeleton" style={{ height: 80, width: '80%' }} />
            </div>
          ) : chat.historyState === 'error' ? (
            <div className="alert alert-error" role="alert">
              {chat.historyError}
            </div>
          ) : turns.length === 0 ? (
            <div className="welcome">
              <span
                className="brand-mark"
                style={{ width: 52, height: 52, fontSize: 28 }}
                aria-hidden="true"
              >
                🧞
              </span>
              <h1>What are you craving?</h1>
              <p className="muted" style={{ margin: 0, maxWidth: 520 }}>
                Tell Genie what you’d like. It searches real menus, respects your diet and
                allergies, and always shows you a preview before anything is ordered.
              </p>
              <div className="suggestions">
                {SUGGESTIONS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    className="suggestion"
                    disabled={busy}
                    onClick={() => void send(s)}
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            turns.map((turn) => (
              <TurnView
                key={turn.clientMessageId}
                turn={turn}
                busy={busy}
                actionability={actionability}
                onSend={(text, approvalConfirmationId) =>
                  void send(text, approvalConfirmationId ? { approvalConfirmationId } : {})
                }
                onRetry={() => void send(turn.userText, { retryOf: turn.clientMessageId })}
                onEdit={() => {
                  chat.discard(turn.clientMessageId);
                  setDraft(turn.userText);
                }}
              />
            ))
          )}
          <div ref={endRef} />
        </div>
      </div>
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="composer-inner">
          <label htmlFor="composer-input" className="sr-only">
            Message Genie
          </label>
          <textarea
            id="composer-input"
            rows={1}
            value={draft}
            maxLength={2000}
            placeholder="Ask Genie for food, change your cart, or track an order…"
            onChange={(e) => {
              setDraft(e.target.value);
              e.target.style.height = 'auto';
              e.target.style.height = `${Math.min(e.target.scrollHeight, 180)}px`;
            }}
            onKeyDown={onKeyDown}
          />
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || draft.trim().length === 0}
            aria-label="Send message"
          >
            {busy ? 'Genie is replying…' : 'Send'}
          </button>
        </div>
        <p className="composer-hint">
          Enter to send · Shift+Enter for a new line · Orders are placed only after you confirm a
          preview.
        </p>
      </form>
    </div>
  );
}

function matchesServer(
  p: PendingPreviewState | null,
  confirmationId: string,
  needsApproval: boolean,
): boolean {
  return (
    p !== null &&
    p.confirmationId === confirmationId &&
    p.requiresHighValueApproval === needsApproval
  );
}

function isAfterPreview(turns: Turn[], confirmationId: string): boolean {
  let seen = false;
  for (const t of turns) {
    for (const b of t.blocks) {
      if (b.kind === 'preview' && b.confirmationId === confirmationId) seen = true;
      if (seen && b.kind === 'order') return true;
    }
  }
  return false;
}

function TurnView({
  turn,
  busy,
  actionability,
  onSend,
  onRetry,
  onEdit,
}: {
  turn: Turn;
  busy: boolean;
  actionability: (
    confirmationId: string,
    expiresAt: string,
    needsApproval: boolean,
  ) => Actionability;
  onSend: (text: string, approvalConfirmationId?: string) => void;
  onRetry: () => void;
  onEdit: () => void;
}) {
  const working = turn.status === 'sending' || turn.status === 'streaming';
  const last = turn.blocks[turn.blocks.length - 1];
  const detail = previewDetail(turn) as PreviewResult | undefined;
  const approvalFor = new Set(
    turn.blocks.flatMap((b) => (b.kind === 'approval' ? [b.confirmationId] : [])),
  );

  return (
    <div className="turn" data-status={turn.status}>
      <div className={`bubble-user${turn.status === 'not_sent' ? ' muted' : ''}`}>
        {turn.userText}
      </div>
      {turn.approvalConfirmationId ? (
        <span className="turn-meta">Sent with your recorded approval</span>
      ) : null}
      {turn.status === 'not_sent' && turn.sendError ? (
        <div className="turn-meta" role="alert">
          <span style={{ color: 'var(--red)' }}>Not sent: {turn.sendError.message}</span>
          {turn.sendError.retryable ? (
            <button type="button" className="btn btn-sm" onClick={onRetry} disabled={busy}>
              Retry
            </button>
          ) : null}
          <button type="button" className="btn btn-sm btn-ghost" onClick={onEdit} disabled={busy}>
            Edit
          </button>
        </div>
      ) : null}
      {turn.status !== 'not_sent' ? (
        <div className="assistant">
          <span className="avatar" aria-hidden="true">
            🧞
          </span>
          <div className="assistant-body">
            {turn.blocks.map((block, i) => {
              const key = `${turn.clientMessageId}-${i}`;
              switch (block.kind) {
                case 'text':
                  return (
                    <div key={key} className="assistant-text">
                      {block.text}
                    </div>
                  );
                case 'tool':
                  return (
                    <div key={key} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <ToolActivity block={block} />
                      {block.status === 'ok' &&
                      block.name === 'search_restaurants' &&
                      isSearch(block.data) ? (
                        <RestaurantResults
                          result={block.data}
                          disabled={busy}
                          onViewMenu={(r) => onSend(`Show me the menu of ${r.name} (${r.id})`)}
                        />
                      ) : null}
                      {block.status === 'ok' && block.name === 'get_menu' && isMenu(block.data) ? (
                        <MenuResult menu={block.data} />
                      ) : null}
                    </div>
                  );
                case 'preview':
                  // Above ₹2,000 the approval card is the action; the preview still shows the details.
                  return (
                    <PreviewCard
                      key={key}
                      block={block}
                      detail={detail?.confirmationId === block.confirmationId ? detail : undefined}
                      actionable={
                        approvalFor.has(block.confirmationId)
                          ? { ok: false, reason: 'not_pending' }
                          : actionability(
                              block.confirmationId,
                              block.expiresAt,
                              block.requiresHighValueApproval,
                            )
                      }
                      onConfirm={() => onSend(CONFIRM_MESSAGE)}
                    />
                  );
                case 'approval':
                  return (
                    <ApprovalCard
                      key={key}
                      block={block}
                      detail={detail?.confirmationId === block.confirmationId ? detail : undefined}
                      actionable={actionability(block.confirmationId, block.expiresAt, true)}
                      onApproved={(id) => onSend(APPROVED_MESSAGE, id)}
                    />
                  );
                case 'order':
                  return <OrderPlacedCard key={key} block={block} />;
                case 'clarification':
                  return (
                    <span
                      key={key}
                      className="badge badge-blue"
                      style={{ alignSelf: 'flex-start' }}
                    >
                      Genie is waiting for your answer
                    </span>
                  );
                case 'error':
                  return (
                    <div key={key} className="alert alert-error small" role="alert">
                      {block.message} <span className="muted">({block.code})</span>
                    </div>
                  );
                default:
                  return null;
              }
            })}
            {working && (last?.kind !== 'text' || turn.status === 'sending') ? (
              <span className="typing" role="status">
                <span />
                <span />
                <span />
                <span
                  style={{
                    width: 'auto',
                    height: 'auto',
                    background: 'none',
                    animation: 'none',
                    marginLeft: 6,
                  }}
                >
                  {last?.kind === 'tool' && last.status === 'running'
                    ? 'Working…'
                    : 'Genie is thinking…'}
                </span>
              </span>
            ) : null}
            {turn.status === 'interrupted' ? (
              <div className="alert alert-warn small" role="alert">
                <span>
                  The connection was lost before Genie finished. Steps marked unknown may or may not
                  have happened; nothing is repeated automatically. “Check again” asks for the
                  stored reply without running anything twice.
                </span>
                <button type="button" className="btn btn-sm" onClick={onRetry} disabled={busy}>
                  Check again
                </button>
              </div>
            ) : null}
            {turn.status === 'cancelled' ? (
              <span className="small muted">This reply was stopped before it finished.</span>
            ) : null}
            {turn.replayed && turn.blocks.length === 0 ? (
              <span className="small muted">
                Genie had not finished this reply. Send your message again to continue.
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function isSearch(data: unknown): data is SearchResult {
  return (
    typeof data === 'object' && data !== null && Array.isArray((data as SearchResult).restaurants)
  );
}
function isMenu(data: unknown): data is Menu {
  return (
    typeof data === 'object' &&
    data !== null &&
    Array.isArray((data as Menu).dishes) &&
    typeof (data as Menu).restaurant === 'object'
  );
}
