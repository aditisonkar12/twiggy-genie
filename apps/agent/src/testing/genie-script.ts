import type { Script, ScriptContext, ScriptStep } from '../llm/mock.js';

/*
 * A deterministic stand-in for the language model, used by the conversation
 * tests. It reads only what a real model would see (the user text, the
 * <genie_state> block, earlier tool calls and this turn's tool results) and
 * maps phrases to the tool calls a well-behaved model would make. It proves
 * the orchestration, policy, MCP and persistence around the model; it does
 * not claim to measure the real model's language understanding.
 */

export interface GenieStateView {
  pendingPreview: {
    confirmationId: string;
    totalRupees: string;
    requiresHighValueApproval: boolean;
    expired: boolean;
    stale: boolean;
    shownToUserInEarlierMessage: boolean;
  } | null;
  thisMessageConfirmsPreview: 'explicit' | 'ambiguous' | 'decline' | 'none' | 'not_applicable';
  highValueApprovalRecorded: boolean;
  lastOrder: { orderId: string; status: string } | null;
}

export function genieState(ctx: ScriptContext): GenieStateView {
  for (let i = ctx.request.messages.length - 1; i >= 0; i--) {
    const m = ctx.request.messages[i];
    if (m?.role !== 'user') continue;
    for (const p of m.parts) {
      if (p.type !== 'text') continue;
      const match = /<genie_state>\n([\s\S]*?)\n<\/genie_state>/.exec(p.text);
      if (match?.[1]) return JSON.parse(match[1]) as GenieStateView;
    }
  }
  throw new Error('no <genie_state> block in the request');
}

const WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};
const num = (s: string | undefined): number | undefined =>
  s === undefined ? undefined : (WORDS[s] ?? (/^\d+$/.test(s) ? Number(s) : undefined));

export const call = (name: string, input: Record<string, unknown> = {}): ScriptStep => ({
  toolCalls: [{ name, input }],
});

/** Dish IDs currently in the cart according to this conversation's successful add_to_cart calls. */
export function cartDishes(ctx: ScriptContext): string[] {
  const ok = new Map<string, boolean>();
  for (const m of ctx.request.messages)
    for (const p of m.parts) if (p.type === 'tool_result') ok.set(p.toolCallId, !p.isError);
  let cart: string[] = [];
  for (const m of ctx.request.messages) {
    for (const p of m.parts) {
      if (p.type !== 'tool_call' || p.name !== 'add_to_cart' || ok.get(p.id) !== true) continue;
      const dish = String(p.input.dish_id);
      const mode = p.input.mode ?? 'add';
      if (mode === 'replace_cart') cart = [dish];
      else if (mode === 'remove') cart = cart.filter((d) => d !== dish);
      else if (!cart.includes(dish)) cart.push(dish);
    }
  }
  return cart;
}

function codeOf(content: string): string {
  return (
    /^(?:ERROR|BLOCKED BY GENIE POLICY|NOT EXECUTED:?) ?([A-Z_]+)?/.exec(content)?.[1] ?? 'ERROR'
  );
}

/** Reply after this turn's tool results. */
function followUp(ctx: ScriptContext): ScriptStep {
  const last = ctx.turnToolResults[ctx.turnToolResults.length - 1];
  if (!last) return { text: 'What would you like to eat today?' };
  // biome-ignore lint/suspicious/noExplicitAny: tool payloads are dynamic JSON.
  const data = ctx.lastData(last.name) as any;
  if (last.isError) {
    const code = codeOf(last.content);
    if (code === 'CART_RESTAURANT_CONFLICT')
      return {
        text: 'Your cart has dishes from another restaurant. Should I clear it and switch?',
      };
    if (code === 'HIGH_VALUE_APPROVAL_PENDING')
      return {
        text: 'This order is above ₹2,000, so it needs your approval in the Genie app before I can place it.',
      };
    return { text: `Sorry, that didn't work (${code}).` };
  }
  switch (last.name) {
    case 'search_restaurants':
      return { text: `I found ${data?.restaurants?.length ?? 0} restaurants for you.` };
    case 'get_menu':
      return {
        text: `${data?.restaurant?.name ?? 'The restaurant'} has ${data?.dishes?.length ?? 0} dishes.`,
      };
    case 'add_to_cart':
    case 'view_cart':
      return {
        text: `Your cart has ${data?.itemCount ?? 0} items, total ₹${data?.totalRupees ?? '0.00'}.`,
      };
    case 'preview_order':
      return data?.requiresHighValueApproval
        ? {
            text: `Your order total is ₹${data.totalRupees}. Orders above ₹2,000 need your approval in the Genie app before I can place them.`,
          }
        : { text: `Your order total is ₹${data?.totalRupees}. Shall I place the order?` };
    case 'place_order':
      return { text: `Your order ${data?.orderId} is placed (status ${data?.status}).` };
    case 'track_order':
    case 'cancel_order':
      return { text: `Order ${data?.orderId} is ${data?.status}.` };
    default:
      return { text: 'Done.' };
  }
}

export const genieBrain: Script = (ctx) => {
  if (ctx.turnToolResults.length > 0) return followUp(ctx);
  const text = ctx.lastUserText.toLowerCase();
  const st = genieState(ctx);
  const preview = st.pendingPreview;

  if (/\bcancel\b/.test(text) && st.lastOrder)
    return call('cancel_order', { order_id: st.lastOrder.orderId });
  if (/\b(track|where is my order|order status)\b/.test(text) && st.lastOrder)
    return call('track_order', { order_id: st.lastOrder.orderId });

  if (preview && !preview.stale && !preview.expired) {
    if (
      st.highValueApprovalRecorded ||
      (!preview.requiresHighValueApproval && st.thisMessageConfirmsPreview === 'explicit')
    ) {
      return call('place_order', { confirmation_id: preview.confirmationId });
    }
    if (preview.requiresHighValueApproval && st.thisMessageConfirmsPreview !== 'none') {
      return {
        text: 'This order is above ₹2,000. Please approve it in the Genie app; a chat reply is not enough.',
      };
    }
    if (st.thisMessageConfirmsPreview === 'ambiguous')
      return { text: 'Just to be sure: should I place the order exactly as previewed?' };
    if (st.thisMessageConfirmsPreview === 'decline')
      return { text: 'Okay, I will not place it. What would you like to change?' };
  }

  if (/\b(checkout|preview|that's all|thats all|ready to order)\b/.test(text))
    return call('preview_order');
  if (/\bshow (my )?cart\b/.test(text)) return call('view_cart');

  const restaurant = /\b(r\d{3})\b/.exec(text)?.[1]?.toUpperCase();
  if (/\bmenu\b/.test(text) && restaurant) return call('get_menu', { restaurant_id: restaurant });
  if (/\b(restaurants|hungry|find|search)\b/.test(text)) return call('search_restaurants', {});

  const switchTo = /\b(?:switch to|replace (?:my cart|everything) with)\s+(d\d{4})/.exec(text)?.[1];
  if (switchTo)
    return call('add_to_cart', {
      dish_id: switchTo.toUpperCase(),
      quantity: 1,
      mode: 'replace_cart',
    });
  if (/^(yes|yes please|go ahead)\b/.test(text)) {
    // Right after a restaurant conflict, "yes" means: switch to the dish that conflicted.
    const parts = ctx.request.messages.flatMap((m) => m.parts);
    const lastAdd = [...parts]
      .reverse()
      .find((p) => p.type === 'tool_call' && p.name === 'add_to_cart');
    const result =
      lastAdd?.type === 'tool_call'
        ? parts.find((p) => p.type === 'tool_result' && p.toolCallId === lastAdd.id)
        : undefined;
    if (
      lastAdd?.type === 'tool_call' &&
      result?.type === 'tool_result' &&
      result.content.startsWith('ERROR CART_RESTAURANT_CONFLICT')
    ) {
      return call('add_to_cart', {
        dish_id: lastAdd.input.dish_id,
        quantity: lastAdd.input.quantity ?? 1,
        mode: 'replace_cart',
      });
    }
  }

  const setMatch = /\b(?:make it|set it to|change it to|make that)\s+(\w+)/.exec(text);
  const moreMatch = /\badd (\w+) more\b/.exec(text);
  if (setMatch || moreMatch) {
    const quantity = num((setMatch ?? moreMatch)?.[1]);
    const named = /\b(d\d{4})\b/.exec(text)?.[1]?.toUpperCase();
    const cart = cartDishes(ctx);
    const target = named ?? (cart.length === 1 ? cart[0] : undefined);
    if (!target) return { text: `Which item should I change: ${cart.join(' or ')}?` };
    return call('add_to_cart', { dish_id: target, quantity, mode: setMatch ? 'set' : 'add' });
  }

  const removeMatch = /\bremove (d\d{4})\b/.exec(text);
  if (removeMatch?.[1])
    return call('add_to_cart', { dish_id: removeMatch[1].toUpperCase(), mode: 'remove' });

  const adds = [...text.matchAll(/\b(?:add\s+)?(\w+)?\s*(?:x\s*)?(d\d{4})\b/g)];
  if (/\badd\b/.test(text) && adds.length > 0) {
    return {
      toolCalls: adds.map((m) => ({
        name: 'add_to_cart',
        input: { dish_id: (m[2] ?? '').toUpperCase(), quantity: num(m[1]) ?? 1, mode: 'add' },
      })),
    };
  }
  return { text: 'What would you like to eat today?' };
};
