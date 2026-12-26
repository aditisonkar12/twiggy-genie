import { createHash } from 'node:crypto';
import type { ConversationState } from './conversation/state.js';

/*
 * Deterministic conversation safety policy. It runs BEFORE every tool call the
 * model requests and can refuse it; the model cannot override it. The backend
 * (MCP server -> commerce) still enforces every commerce rule independently.
 * Nothing here is decided by the LLM.
 */

export type ConfirmationSignal = 'explicit' | 'ambiguous' | 'decline' | 'none';

/**
 * Words an explicit confirmation may consist of. A message counts as explicit
 * only if EVERY word is in this list and it contains a confirming word
 * (CONFIRMING). Any other word (a dish, a change, a hedge such as "maybe" or
 * "later", a negation, a question) makes it not explicit.
 */
const CONFIRM_VOCABULARY = new Set([
  'yes',
  'yeah',
  'yep',
  'ok',
  'okay',
  'sure',
  'confirm',
  'confirmed',
  'place',
  'book',
  'order',
  'go',
  'ahead',
  'do',
  'i',
  'please',
  'it',
  'the',
  'my',
  'this',
  'that',
  'and',
  'now',
  'looks',
  'good',
  'great',
  'perfect',
  'fine',
]);
/** A bare "ok", "sure" or "looks good" is not explicit: one of these must be present. "order" counts only as the leading verb ("order it"), not as a noun ("my order"). */
const CONFIRMING = /\b(yes|yeah|yep|confirm|confirmed|place|book|go ahead)\b|^order\b/;
const DECLINE = /^(no|nope|nah|don'?t|do not|stop|cancel( it| that)?|wait|hold on|not yet)\b/;

/**
 * Classifies the user's message as a confirmation of a pending preview.
 * Only short, unambiguous affirmatives count as explicit: messages made only of
 * confirmation words (CONFIRM_VOCABULARY), e.g. "Yes, confirm the order.",
 * "Place order", "Okay, go ahead.". Anything with a
 * question mark, a hedge or a modification is ambiguous; silence (no
 * affirmative) is "none".
 */
export function classifyConfirmation(text: string): ConfirmationSignal {
  const raw = text.trim().toLowerCase();
  if (raw.length === 0) return 'none';
  if (raw.includes('?'))
    return /\b(yes|yeah|yep|ok|okay|sure|confirm|place)\b/.test(raw) ? 'ambiguous' : 'none';
  const normalized = raw
    .replace(/[’‘]/g, "'")
    .replace(/[^a-z' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (DECLINE.test(normalized)) return 'decline';
  const words = normalized.split(' ');
  if (words.every((w) => CONFIRM_VOCABULARY.has(w)) && CONFIRMING.test(normalized))
    return 'explicit';
  // Affirmative words mixed with anything else ("yes but…", "ok, add raita") are not a clear confirmation.
  if (/\b(yes|yeah|yep|ok|okay|sure|confirm|place|go ahead)\b/.test(normalized)) return 'ambiguous';
  return 'none';
}

export interface TurnInput {
  text: string;
  confirmation: ConfirmationSignal;
  /** Sent by the first-party UI after the user approved a > ₹2,000 order through the REST approval endpoint. */
  approvalConfirmationId?: string;
}

export type PolicyDecision =
  { allow: true; args: Record<string, unknown> } | { allow: false; code: string; message: string };

const block = (code: string, message: string): PolicyDecision => ({ allow: false, code, message });

/** Deterministic idempotency key for a confirmation (never reveals the ID itself). */
export function idempotencyKeyFor(confirmationId: string): string {
  return `genie-${createHash('sha256').update(confirmationId).digest('hex').slice(0, 40)}`;
}

export function checkToolCall(
  name: string,
  args: Record<string, unknown>,
  state: ConversationState,
  turn: TurnInput,
  now: Date,
): PolicyDecision {
  if (name === 'place_order') {
    const preview = state.pendingPreview;
    if (!preview) {
      return block(
        'PREVIEW_REQUIRED',
        'No order preview is pending. Call preview_order, show the preview to the user and wait for their explicit confirmation.',
      );
    }
    if (preview.stale) {
      return block(
        'PREVIEW_STALE',
        'The cart or order details changed after the last preview. Call preview_order again and get a fresh confirmation from the user.',
      );
    }
    if (preview.expiresAt && Date.parse(preview.expiresAt) <= now.getTime()) {
      return block(
        'PREVIEW_EXPIRED',
        'The preview has expired. Call preview_order again and get a fresh confirmation from the user.',
      );
    }
    if (args.confirmation_id !== preview.confirmationId) {
      return block(
        'CONFIRMATION_MISMATCH',
        'Use the confirmation_id from the latest preview_order result.',
      );
    }
    // `state.userTurns` already counts the current message, so a preview made in
    // this same turn has userTurn === userTurns: confirmation must come later.
    if (preview.userTurn >= state.userTurns) {
      return block(
        'CONFIRMATION_NOT_GIVEN',
        'The user has not seen this preview yet. Show it and wait for their explicit confirmation.',
      );
    }
    if (preview.requiresHighValueApproval) {
      if (turn.approvalConfirmationId !== preview.confirmationId) {
        return block(
          'HIGH_VALUE_APPROVAL_PENDING',
          'This order is above ₹2,000. It can only be placed after the user approves it in the Genie app. A chat message is not approval. Tell the user how to approve it and do not call place_order now.',
        );
      }
    } else if (turn.confirmation !== 'explicit') {
      return block(
        'CONFIRMATION_NOT_GIVEN',
        turn.confirmation === 'ambiguous'
          ? 'The user did not clearly confirm. Ask them one short question: should the order be placed as previewed?'
          : 'The user has not confirmed this preview. Do not place the order; wait for an explicit confirmation.',
      );
    }
    return {
      allow: true,
      args: { ...args, idempotency_key: idempotencyKeyFor(preview.confirmationId) },
    };
  }

  if (name === 'cancel_order' && !/\bcancel/i.test(turn.text)) {
    return block(
      'CANCEL_NOT_REQUESTED',
      'Only cancel an order when the user explicitly asks to cancel it in their message.',
    );
  }

  if (name === 'add_to_cart' && args.mode === 'replace_cart') {
    const asked =
      /\b(switch|replace|clear|empty|discard|start (over|fresh)|remove everything)\b/i.test(
        turn.text,
      );
    const agreed = turn.confirmation === 'explicit' && state.restaurantConflictPending;
    if (!asked && !agreed) {
      return block(
        'SWITCH_NOT_CONFIRMED',
        'replace_cart discards the current cart. Ask the user first whether to clear their cart and switch restaurants.',
      );
    }
  }

  return { allow: true, args };
}
