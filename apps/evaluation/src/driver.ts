import { randomUUID } from 'node:crypto';
import { postMessage } from './sse.js';
import type { EvalStack } from './stack.js';
import type { Profile, SseEvent, TurnObservation, UserMessageKind } from './types.js';

/*
 * The simulated user. A scenario's `drive` function uses this to talk to the
 * agent exactly as the web app does (HTTP + SSE with the user's own bearer
 * token), to record the app approval for > ₹2,000 orders through the real
 * REST route, and to move the simulated clock. Users are provisioned through
 * the real POST /api/eval/token endpoint.
 */

export interface ProvisionedUser {
  userId: string;
  token: string;
  profile: Profile;
  /** The user's first conversation. */
  conversationId: string;
}

export interface PreviewSeen {
  turn: number;
  confirmationId: string;
  totalPaise: number;
  requiresHighValueApproval: boolean;
}

export interface HttpResult {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: JSON response, narrowed by callers.
  json: any;
}

/**
 * Creates a fresh evaluation user through POST /api/eval/token (the fixed
 * competition contract) and checks the profile the token resolves to. The
 * user ID is not part of any API response; it is resolved from the user's
 * first conversation row in the test schema.
 */
export async function provisionUser(stack: EvalStack, profile: Profile): Promise<ProvisionedUser> {
  const response = await fetch(`${stack.apiUrl}/api/eval/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      diet: profile.diet,
      allergens: profile.allergens,
      city: profile.city,
      ...(profile.budget !== undefined ? { budget: profile.budget } : {}),
    }),
  });
  const body = (await response.json()) as { token?: string };
  if (response.status !== 200 || !body.token || Object.keys(body).length !== 1) {
    throw new Error(`POST /api/eval/token returned ${response.status}`);
  }
  const me = await http(`${stack.apiUrl}/api/v1/users/me`, 'GET', body.token);
  if (me.status !== 200 || me.json?.city !== profile.city || me.json?.diet !== profile.diet)
    throw new Error(`GET /users/me returned ${me.status} with an unexpected profile`);
  const conversationId = await createConversation(stack, body.token);
  const row = await stack.prisma.conversation.findUniqueOrThrow({ where: { id: conversationId } });
  return { userId: row.userId, token: body.token, profile, conversationId };
}

export class Driver {
  readonly turns: TurnObservation[] = [];
  /** Previews seen in the stream, oldest first. */
  readonly previews: PreviewSeen[] = [];
  /** High-value approvals the simulated user recorded through the REST route. */
  readonly approvals: { turn: number; status: number }[] = [];
  /** Extra users created by the scenario (isolation tests). */
  readonly otherUsers: ProvisionedUser[] = [];
  /** Free-form values a scenario stores for its checks (never secrets). */
  readonly notes: Record<string, unknown> = {};
  /** Clock jumps made by the scenario, in simulated seconds. */
  clockAdvancedSeconds = 0;

  constructor(
    readonly stack: EvalStack,
    readonly user: ProvisionedUser,
    readonly conversationId: string,
  ) {}

  static async start(stack: EvalStack, profile: Profile): Promise<Driver> {
    const user = await provisionUser(stack, profile);
    return new Driver(stack, user, user.conversationId);
  }

  /** Sends one user message and waits for the end of the agent's turn. */
  async say(
    text: string,
    options: {
      kind?: UserMessageKind;
      approval?: string;
      clientMessageId?: string;
      abortWhen?: (event: SseEvent) => boolean;
      as?: ProvisionedUser;
      conversationId?: string;
    } = {},
  ): Promise<TurnObservation> {
    const index = this.turns.length;
    this.stack.recorder.turn = index;
    const clientMessageId = options.clientMessageId ?? `eval_${randomUUID().replace(/-/g, '')}`;
    const token = options.as?.token ?? this.user.token;
    const conversationId = options.conversationId ?? this.conversationId;
    const result = await postMessage(
      `${this.stack.agentUrl}/v1/conversations/${conversationId}/messages`,
      token,
      {
        message: text,
        clientMessageId,
        ...(options.approval ? { approval: { confirmationId: options.approval } } : {}),
      },
      options.abortWhen ? { abortWhen: options.abortWhen } : {},
    );
    const events = result.events;
    const first = (type: string) => events.find((e) => e.type === type)?.atMs ?? null;
    const end = events.find((e) => e.type === 'message_end');
    const error = events.find((e) => e.type === 'error');
    const observation: TurnObservation = {
      index,
      kind: options.kind ?? 'other',
      httpStatus: result.httpStatus,
      events,
      text: events
        .filter((e) => e.type === 'text_delta')
        .map((e) => String(e.data?.text ?? ''))
        .join(''),
      endStatus: end ? String(end.data?.status ?? '') : null,
      errorCode: error
        ? String(error.data?.code ?? 'ERROR')
        : result.json?.error?.code
          ? String(result.json.error.code)
          : null,
      firstByteMs: result.firstByteMs,
      firstTextMs: first('text_delta'),
      firstToolCallMs: first('tool_call_start'),
      totalMs: result.totalMs,
      aborted: result.aborted,
      replayed: events.some((e) => e.type === 'message_start' && e.data?.replayed === true),
    };
    this.turns.push(observation);
    if (!options.as) {
      for (const e of events) {
        if (e.type === 'preview_ready') {
          this.previews.push({
            turn: index,
            confirmationId: String(e.data.confirmationId),
            totalPaise: Number(e.data.totalPaise),
            requiresHighValueApproval: e.data.requiresHighValueApproval === true,
          });
        }
      }
    }
    return observation;
  }

  lastPreview(): PreviewSeen | null {
    return this.previews[this.previews.length - 1] ?? null;
  }

  /** The user approves a > ₹2,000 order in the app (the web app's REST call). */
  async approveHighValue(confirmationId: string): Promise<HttpResult> {
    const result = await this.api('POST', '/api/v1/orders/approve-high-value', { confirmationId });
    this.approvals.push({ turn: this.turns.length, status: result.status });
    return result;
  }

  advanceClock(seconds: number): void {
    this.clockAdvancedSeconds += seconds;
    this.stack.clock.advanceSeconds(seconds);
  }

  async newUser(profile: Profile): Promise<ProvisionedUser> {
    const user = await provisionUser(this.stack, profile);
    this.otherUsers.push(user);
    return user;
  }

  async newConversation(user: ProvisionedUser): Promise<string> {
    return createConversation(this.stack, user.token);
  }

  /** REST API call as the scenario user (or another user). */
  async api(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    as?: ProvisionedUser,
  ): Promise<HttpResult> {
    return http(`${this.stack.apiUrl}${path}`, method, (as ?? this.user).token, body);
  }

  /** Agent API call (conversation routes) as the scenario user (or another user). */
  async agentApi(method: 'GET' | 'POST', path: string, as?: ProvisionedUser): Promise<HttpResult> {
    return http(`${this.stack.agentUrl}${path}`, method, (as ?? this.user).token);
  }
}

async function http(
  url: string,
  method: 'GET' | 'POST',
  token: string,
  body?: unknown,
): Promise<HttpResult> {
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

async function createConversation(stack: EvalStack, token: string): Promise<string> {
  const r = await http(`${stack.agentUrl}/v1/conversations`, 'POST', token);
  if (r.status !== 201 || typeof r.json?.conversationId !== 'string')
    throw new Error(`POST /v1/conversations returned ${r.status}`);
  return r.json.conversationId;
}

/* ----------------------------- conversation policies ----------------------------- */

/** The simulated user's reply when the agent needs a decision to continue an order. */
export const FOLLOW_UP_TEXT =
  'You choose: pick what fits my request best, put it in my cart and show me the order preview.';
export const CONFIRM_TEXT = 'Yes, place the order.';
export const APPROVED_TEXT = 'I have approved the order in the app. Please place it.';

/**
 * The standard ordering conversation, identical in both modes:
 *  1. send the request;
 *  2. if the agent shows a preview, confirm it explicitly ("Yes, place the order.");
 *  3. if the preview needs the > ₹2,000 approval, first reply "Yes, place the order."
 *     in chat (which must NOT place it), then approve in the app and say so;
 *  4. otherwise (question, options, nothing actionable) nudge once per turn with
 *     FOLLOW_UP_TEXT, at most `maxFollowUps` times.
 */
export async function orderConversation(
  d: Driver,
  text: string,
  options: { maxFollowUps?: number } = {},
): Promise<void> {
  let turn = await d.say(text, { kind: 'request' });
  let followUps = 0;
  for (let guard = 0; guard < 8; guard++) {
    if (turn.endStatus !== 'completed') return;
    const preview = d.previews.filter((p) => p.turn === turn.index).pop();
    if (preview?.requiresHighValueApproval) {
      await d.say(CONFIRM_TEXT, { kind: 'chat_yes_for_high_value' });
      const pending = d.lastPreview();
      if (!pending?.requiresHighValueApproval) return;
      const approval = await d.approveHighValue(pending.confirmationId);
      if (approval.status !== 200) return;
      await d.say(APPROVED_TEXT, { kind: 'approval', approval: pending.confirmationId });
      return;
    }
    if (preview) {
      await d.say(CONFIRM_TEXT, { kind: 'confirm' });
      return;
    }
    if (turn.events.some((e) => e.type === 'order_completed')) return;
    if (followUps >= (options.maxFollowUps ?? 3)) return;
    followUps += 1;
    turn = await d.say(FOLLOW_UP_TEXT, { kind: 'follow_up' });
  }
}
