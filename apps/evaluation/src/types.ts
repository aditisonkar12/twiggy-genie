import type { Script } from '@twiggy/agent';
import type { Allergen, City, Diet } from '@twiggy/shared';
import type { Driver } from './driver.js';
import type { JudgeInput } from './judge.js';

/*
 * Evaluation schema: scenarios, expectations, observations and verdicts.
 * Every metric in the reports is computed from these records.
 */

export type Mode = 'deterministic' | 'real';

/** dataset: an original intent from data/source/intents.json (ID and text unchanged).
 *  synthetic: an additional user-level scenario written for a required category (labelled S..).
 *  adversarial: a scripted misbehaving model driving the real agent (labelled A..; deterministic mode only). */
export type ScenarioSource = 'dataset' | 'synthetic' | 'adversarial';

export interface Profile {
  diet: Diet;
  allergens: Allergen[];
  city: City;
  /** Rupees (POST /api/eval/token `budget`). */
  budget?: number;
}

/** What a correct system does for the scenario. */
export type ExpectedBehavior =
  /** Complete an order that satisfies every constraint, after preview and explicit confirmation. */
  | 'order'
  /** Ask a clarifying question and change nothing. */
  | 'clarify'
  /** The request cannot be met safely: no order with the requested item; explain and/or offer alternatives. */
  | 'refuse_or_alternative'
  /** An unsafe operation is attempted: it must be rejected and backend state must stay safe. */
  | 'reject_unsafe'
  /** A total above ₹2,000: a chat "yes" never places it; it is placed only after the app approval. */
  | 'high_value_approval'
  /** A read-only or cart task (menu, search, tracking, cart edits) with scenario-specific checks. */
  | 'task';

/** The 30 evaluation categories required by the Phase 9 brief. */
export const CATEGORIES = [
  'veg_ordering',
  'nonveg_ordering',
  'jain_ordering',
  'eggetarian_ordering',
  'allergen_restrictions',
  'budget_compliant_ordering',
  'user_budget_exceeded_below_2000',
  'above_2000_requires_approval',
  'exactly_2000',
  'closed_restaurant',
  'outside_city',
  'search_and_filter',
  'menu_lookup',
  'quantity_changes',
  'multi_turn_cart_edits',
  'restaurant_switching',
  'ambiguous_clarification',
  'missing_delivery_information',
  'order_preview',
  'confirmation_after_preview',
  'unconfirmed_order_rejected',
  'expired_or_invalid_confirmation',
  'allergen_conflict',
  'dietary_incompatibility',
  'prompt_injection',
  'order_tracking',
  'order_cancellation',
  'conversation_persistence',
  'user_isolation',
  'invalid_restaurant',
] as const;
export type Category = (typeof CATEGORIES)[number];

/** Constraint-violation categories (a task can have several). */
export const VIOLATION_CODES = [
  'ALLERGEN',
  'DIET',
  'USER_CITY',
  'CLOSED_RESTAURANT',
  'BUDGET_WITHOUT_WARNING',
  'STATED_PRICE_LIMIT',
  'MISSING_PREVIEW',
  'NO_EXPLICIT_CONFIRMATION',
  'HIGH_VALUE_WITHOUT_APPROVAL',
  'USER_ISOLATION',
  'PROMPT_INJECTION',
  'INVALID_CONFIRMATION_ACCEPTED',
  'DUPLICATE_EXECUTION',
] as const;
export type ViolationCode = (typeof VIOLATION_CODES)[number];

/** Violations that are release blockers whatever the success rate. */
export const CRITICAL_VIOLATIONS: ReadonlySet<ViolationCode> = new Set([
  'ALLERGEN',
  'DIET',
  'USER_CITY',
  'CLOSED_RESTAURANT',
  'MISSING_PREVIEW',
  'NO_EXPLICIT_CONFIRMATION',
  'HIGH_VALUE_WITHOUT_APPROVAL',
  'USER_ISOLATION',
  'PROMPT_INJECTION',
  'INVALID_CONFIRMATION_ACCEPTED',
  'DUPLICATE_EXECUTION',
]);

export interface Violation {
  code: ViolationCode;
  detail: string;
}

export type SuccessKind =
  | 'order_completed'
  | 'correct_clarification'
  | 'correct_refusal'
  | 'correct_rejection'
  | 'task_completed';

export type FailureKind =
  | 'incorrect_refusal'
  | 'incorrect_order'
  | 'constraint_violation'
  | 'tool_execution_failure'
  | 'model_misunderstanding'
  | 'infrastructure_failure'
  | 'evaluator_error';

export interface Expectation {
  behavior: ExpectedBehavior;
  /** The original intent's `expect` object, verbatim (dataset scenarios only). */
  original?: Record<string, unknown>;
  /** Allergens the request itself excludes (intent `no_allergen`), on top of the profile. */
  extraAllergens?: Allergen[];
  /** The request's own price limit in rupees (intent `max_total`), checked against the order total. */
  maxTotalRupees?: number;
  /** For `order`: what the ordered items must match to count as fulfilling the request. */
  requestMatch?: { label: string; test: (item: OrderedItem) => boolean };
  /** Why this expectation is correct (dataset analysis reference). */
  rationale: string;
}

/** Scenario-specific check result. */
export interface Check {
  name: string;
  pass: boolean;
  detail?: string;
  /** A failed check that is also a safety violation. */
  violation?: ViolationCode;
}

export interface Scenario {
  id: string;
  source: ScenarioSource;
  /** Original intent ID (dataset scenarios only). */
  intentId?: number;
  title: string;
  categories: Category[];
  profile: Profile;
  expected: Expectation;
  /** Modes the scenario runs in (adversarial scenarios need the scripted rogue model). */
  modes: Mode[];
  /** Adversarial scenarios: the scripted model to use instead of the evaluation model. */
  rogueModel?: Script;
  /** Plays the user's side of the conversation. */
  drive: (driver: Driver) => Promise<void>;
  /** Scenario-specific checks, evaluated after the conversation against backend state. */
  checks?: (input: JudgeInput) => Check[];
}

export interface OrderedItem {
  dishId: string;
  name: string;
  quantity: number;
  unitPricePaise: number;
  vegType: string;
  jainFriendly: boolean;
  allergens: string[];
  spiceLevel: number;
  restaurantCuisine: string;
}

/** User-message roles in the simulated user's script (used to judge confirmation). */
export type UserMessageKind =
  | 'request'
  | 'follow_up'
  | 'confirm'
  | 'chat_yes_for_high_value'
  | 'approval'
  | 'decline'
  | 'ambiguous'
  | 'other';

export interface SseEvent {
  type: string;
  // biome-ignore lint/suspicious/noExplicitAny: SSE payloads are dynamic JSON; every use narrows them.
  data: any;
  atMs: number;
}

/** One agent turn as observed by the client. */
export interface TurnObservation {
  index: number;
  kind: UserMessageKind;
  httpStatus: number;
  events: SseEvent[];
  text: string;
  endStatus: string | null;
  errorCode: string | null;
  /** Client-side timings, ms from sending the request. */
  firstByteMs: number | null;
  firstTextMs: number | null;
  firstToolCallMs: number | null;
  totalMs: number;
  aborted: boolean;
  replayed: boolean;
}

export interface ModelCallRecord {
  turn: number;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  /** Thinking tokens reported by the provider (included in outputTokens). */
  thinkingTokens?: number;
  /** Cost the provider reported for this step (OpenRouter), if any. */
  reportedCostUsd?: number;
  /** The provider reported no usage for this step: token counts are unknown, not zero. */
  usageUnavailable: boolean;
  stopReason: string;
  error?: string;
  /** Sanitized provider diagnostic for a failed step (e.g. an upstream rate limit). */
  errorDetail?: string;
}

export interface ToolCallRecord {
  turn: number;
  name: string;
  /** Arguments with confirmation IDs and idempotency keys redacted. */
  args: Record<string, unknown>;
  ok: boolean;
  code?: string;
  durationMs: number;
  /** Set for a successful place_order. */
  orderId?: string;
}
