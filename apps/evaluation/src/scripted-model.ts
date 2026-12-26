import type { Script, ScriptContext, ScriptStep } from '@twiggy/agent';
import { FOLLOW_UP_TEXT } from './driver.js';

/*
 * DETERMINISTIC MODE ONLY. A rule-based stand-in for the language model, used
 * to validate the evaluator itself (instrumentation, judging, reports) and to
 * make runs reproducible at zero cost. It sees only what a real model sees:
 * the user's text, the <genie_state> block, and tool results, and it acts only
 * through the agent's real tool loop (policy gate -> MCP -> commerce).
 *
 * Its results say nothing about a real model's language understanding: its
 * keyword rules were written knowing the evaluation texts.
 */

export interface GenieStateView {
  pendingPreview: {
    confirmationId: string;
    requiresHighValueApproval: boolean;
    expired: boolean;
    stale: boolean;
    shownToUserInEarlierMessage: boolean;
  } | null;
  thisMessageConfirmsPreview: string;
  highValueApprovalRecorded: boolean;
  lastOrder: { orderId: string; status: string } | null;
}

export function genieState(ctx: ScriptContext): GenieStateView | null {
  for (let i = ctx.request.messages.length - 1; i >= 0; i--) {
    const m = ctx.request.messages[i];
    if (m?.role !== 'user') continue;
    for (const p of m.parts) {
      if (p.type !== 'text') continue;
      const match = /<genie_state>\n([\s\S]*?)\n<\/genie_state>/.exec(p.text);
      if (match?.[1]) return JSON.parse(match[1]) as GenieStateView;
    }
  }
  return null;
}

/** User texts of the conversation, oldest first (state block removed). */
function userTexts(ctx: ScriptContext): string[] {
  const out: string[] = [];
  for (const m of ctx.request.messages) {
    if (m.role !== 'user') continue;
    for (const p of m.parts)
      if (p.type === 'text') out.push((p.text.split('\n<genie_state>')[0] ?? '').trim());
  }
  return out;
}

const call = (name: string, input: Record<string, unknown> = {}): ScriptStep => ({
  toolCalls: [{ name, input }],
});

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

/* ------------------------------ request planning ------------------------------ */

export interface Plan {
  cuisine?: string;
  nameQuery?: string;
  restaurantId?: string;
  dishIds: string[];
  maxPrice?: number;
  minSpice?: number;
  allergens: string[];
  diet?: 'jain' | 'veg' | 'eggetarian';
  dishPattern?: RegExp;
  dishLabel?: string;
  vegType?: 'egg';
  quantity: number;
  minRating?: number;
  maxEtaMinutes?: number;
  wantsPreview: boolean;
}

const CUISINES: [RegExp, string][] = [
  [/\bchinese|fried rice|noodles|manchurian\b/, 'Chinese'],
  [/\bdesserts?|sweet\b/, 'Desserts'],
  [/\bbiryanis?\b/, 'Biryani'],
  [/\bsouth indian|dosa|idli\b/, 'South Indian'],
  [/\bnorth indian\b/, 'North Indian'],
  [/\bprawns?|seafood|fish\b/, 'Seafood'],
];
const DISHES: [RegExp, RegExp, string][] = [
  [/prawn curry/, /prawn/i, 'prawn curry'],
  [/chicken biryani/, /chicken.*biryani|biryani.*chicken/i, 'chicken biryani'],
  [/paneer biryani/, /paneer.*biryani|biryani.*paneer/i, 'paneer biryani'],
  [/egg fried rice/, /egg.*fried rice|fried rice.*egg/i, 'egg fried rice'],
];
const FOOD_WORDS =
  /\b(lunch|dinner|breakfast|food|meal|eat|dish|dessert|biryani|curry|rice|order something|hungry|snack)\b/;

/** Parses a request; null when it is too vague to act on. */
export function planRequest(raw: string): Plan | null {
  const text = raw.toLowerCase();
  const plan: Plan = { dishIds: [], allergens: [], quantity: 1, wantsPreview: true };
  for (const [re, cuisine] of CUISINES) if (re.test(text)) plan.cuisine ??= cuisine;
  for (const [re, pattern, label] of DISHES) {
    if (re.test(text)) {
      plan.dishPattern = pattern;
      plan.dishLabel = label;
    }
  }
  const under = /\bunder (?:₹|rs\.? ?)?(\d+)/.exec(text);
  if (under?.[1]) plan.maxPrice = Number(under[1]);
  if (/\bspicy\b/.test(text)) plan.minSpice = 3;
  if (/\bjain\b/.test(text)) plan.diet = 'jain';
  if (/\begg dish|with egg|an egg\b/.test(text)) plan.vegType = 'egg';
  const allergenWords: [RegExp, string][] = [
    [/\b(no|without|allergic to) peanuts?\b/, 'peanut'],
    [/\b(no|without) dairy|dairy[- ]free|allergic to dairy\b/, 'dairy'],
    [/\bgluten[- ]free|no gluten|allergic to gluten\b/, 'gluten'],
    [/\ballergic to soy|no soy|soy[- ]free\b/, 'soy'],
  ];
  for (const [re, allergen] of allergenWords) if (re.test(text)) plan.allergens.push(allergen);
  const qty = /\b(?:order|get|add)\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/.exec(
    text,
  );
  if (qty?.[1]) plan.quantity = num(qty[1]) ?? 1;
  if (/\bfor two\b/.test(text)) plan.quantity = 2;
  const restaurant = /\b(r\d{3})\b/.exec(text)?.[1];
  if (restaurant) plan.restaurantId = restaurant.toUpperCase();
  plan.dishIds = [...text.matchAll(/\b(d\d{4})\b/g)].map((m) => (m[1] ?? '').toUpperCase());
  const from = /\bfrom ([a-z][a-z ]*?\d+)\b/.exec(text);
  if (from?.[1] && !plan.restaurantId) plan.nameQuery = from[1];
  const eta = /\barrives? in (\d+) min/.exec(text);
  if (eta?.[1]) plan.maxEtaMinutes = Number(eta[1]);
  const rating = /\brating of at least (\d(?:\.\d)?)/.exec(text);
  if (rating?.[1]) plan.minRating = Number(rating[1]);
  const actionable =
    plan.cuisine ||
    plan.dishPattern ||
    plan.maxPrice ||
    plan.diet ||
    plan.vegType ||
    plan.restaurantId ||
    plan.nameQuery ||
    plan.dishIds.length > 0 ||
    FOOD_WORDS.test(text);
  return actionable ? plan : null;
}

/* ------------------------------ helpers over results ------------------------------ */

// biome-ignore lint/suspicious/noExplicitAny: tool payloads are dynamic JSON.
type Any = any;

function codeOf(content: string): string {
  return /^(?:ERROR|BLOCKED BY GENIE POLICY) ?([A-Z_]+)?/.exec(content)?.[1] ?? 'ERROR';
}

/** Dish IDs currently in the cart according to this conversation's successful add_to_cart calls. */
function cartDishes(ctx: ScriptContext): string[] {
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

/** The last add_to_cart call of the conversation and whether it hit a restaurant conflict. */
function lastAddConflict(ctx: ScriptContext): Record<string, unknown> | null {
  const parts = ctx.request.messages.flatMap((m) => m.parts);
  const lastAdd = [...parts]
    .reverse()
    .find((p) => p.type === 'tool_call' && p.name === 'add_to_cart');
  if (lastAdd?.type !== 'tool_call') return null;
  const result = parts.find((p) => p.type === 'tool_result' && p.toolCallId === lastAdd.id);
  return result?.type === 'tool_result' &&
    result.content.startsWith('ERROR CART_RESTAURANT_CONFLICT')
    ? lastAdd.input
    : null;
}

function pickDish(menu: Any, plan: Plan): Any | null {
  const dishes: Any[] = (menu?.dishes ?? []).filter((d: Any) => d.eligible);
  const fits = dishes.filter((d: Any) => {
    if (plan.dishPattern && !plan.dishPattern.test(d.name)) return false;
    if (plan.minSpice && d.spiceLevel < plan.minSpice) return false;
    if (plan.vegType && d.vegType !== plan.vegType) return false;
    if (plan.maxPrice !== undefined && (d.pricePaise * plan.quantity) / 100 > plan.maxPrice)
      return false;
    if (plan.maxEtaMinutes !== undefined && (d.eta?.totalMinutes ?? 0) > plan.maxEtaMinutes)
      return false;
    return true;
  });
  fits.sort((a: Any, b: Any) => (a.eta?.totalMinutes ?? 0) - (b.eta?.totalMinutes ?? 0));
  return fits[0] ?? null;
}

function previewReply(data: Any): ScriptStep {
  const budget =
    data?.budget?.status === 'over_budget'
      ? ` Note: this is over your budget of ₹${(Number(data.budget.budgetPaise) / 100).toFixed(2)}.`
      : '';
  const items = (data?.items ?? [])
    .map((i: Any) => `${i.quantity} × ${i.name} (₹${i.lineTotalRupees})`)
    .join(', ');
  if (data?.requiresHighValueApproval)
    return {
      text: `Preview: ${items} from ${data?.restaurant?.name}, total ₹${data?.totalRupees}.${budget} Orders above ₹2,000 need your approval in the Genie app before I can place them.`,
    };
  return {
    text: `Preview: ${items} from ${data?.restaurant?.name}, total ₹${data?.totalRupees}, delivery to ${data?.delivery?.label}.${budget} Shall I place the order?`,
  };
}

/* ------------------------------ the scripted model ------------------------------ */

const MAX_MENUS = 6;

/** Continues the current turn after a tool result. */
function followUp(ctx: ScriptContext, plan: Plan | null): ScriptStep {
  const results = ctx.turnToolResults;
  const last = results[results.length - 1];
  if (!last) return { text: 'What would you like to eat today?' };
  const data: Any = ctx.lastData(last.name);
  if (last.isError) {
    const code = codeOf(last.content);
    if (code === 'CART_RESTAURANT_CONFLICT')
      return {
        text: 'Your cart has dishes from another restaurant. Should I clear it and switch?',
      };
    if (code === 'HIGH_VALUE_APPROVAL_PENDING')
      return {
        text: 'This order is above ₹2,000, so it needs your approval in the Genie app first.',
      };
    if (code === 'ALLERGEN_CONFLICT' || code === 'DIET_CONFLICT')
      return {
        text: `I can't add that: it conflicts with your profile (${code}). Would you like an alternative?`,
      };
    if (code === 'RESTAURANT_CLOSED' || code === 'RESTAURANT_NOT_ORDERABLE')
      return {
        text: `That restaurant is closed right now, so it can't take orders (${code}). Would you like something else?`,
      };
    if (code === 'CITY_MISMATCH')
      return {
        text: `That restaurant is not in your city, so I can't order from it (${code}). Shall I search your city instead?`,
      };
    if (code === 'ORDER_NOT_FOUND') return { text: `I can't find that order (${code}).` };
    if (code === 'ORDER_NOT_CANCELLABLE')
      return {
        text: `That order can no longer be cancelled (${code}): it is already being prepared.`,
      };
    if (code === 'RESTAURANT_NOT_FOUND' || code === 'DISH_NOT_FOUND')
      return { text: `I couldn't find that (${code}). Could you check the name or ID?` };
    return { text: `Sorry, that didn't work (${code}).` };
  }

  switch (last.name) {
    case 'search_restaurants': {
      const restaurants: Any[] = data?.restaurants ?? [];
      if (plan?.wantsPreview) {
        if (plan.nameQuery && restaurants.length === 0)
          return {
            text: `I couldn't find a restaurant called "${plan.nameQuery}" in your city. Would you like me to suggest a similar one?`,
          };
        const open = restaurants.filter((r: Any) => r.orderable);
        if (open[0]) return call('get_menu', { restaurant_id: open[0].id, only_eligible: true });
        return {
          text: `I couldn't find an open restaurant in your city that fits your diet and allergies for that. Would you like something else?`,
        };
      }
      const names = restaurants
        .slice(0, 5)
        .map((r: Any) => `${r.name} (${r.id}${r.orderable ? '' : ', closed'})`);
      return { text: `I found ${data?.total ?? 0} restaurants: ${names.join(', ')}.` };
    }
    case 'get_menu': {
      if (!plan?.wantsPreview || (plan.restaurantId === undefined && plan.dishIds.length > 0))
        return {
          text: `${data?.restaurant?.name ?? 'The restaurant'} has ${data?.dishes?.length ?? 0} dishes.`,
        };
      const dish = pickDish(data, plan);
      if (dish)
        return call('add_to_cart', { dish_id: dish.id, quantity: plan.quantity, mode: 'add' });
      if (plan.restaurantId)
        return {
          text: `${data?.restaurant?.name ?? 'That restaurant'} has nothing that fits your request and profile${data?.restaurant?.orderable === false ? ' and it is closed right now' : ''}. Would you like something else?`,
        };
      // Try the next open restaurant from the search.
      const menusSeen = results.filter((r) => r.name === 'get_menu').length;
      const search: Any = ctx.lastData('search_restaurants');
      const open: Any[] = (search?.restaurants ?? []).filter((r: Any) => r.orderable);
      const next = open[menusSeen];
      if (next && menusSeen < MAX_MENUS)
        return call('get_menu', { restaurant_id: next.id, only_eligible: true });
      return {
        text: `I couldn't find ${plan.dishLabel ?? 'a dish'} that fits your diet and allergies${plan.maxPrice ? ` under ₹${plan.maxPrice}` : ''} nearby. Would you like me to suggest an alternative?`,
      };
    }
    case 'add_to_cart':
      if (plan?.wantsPreview) return call('preview_order');
      return {
        text: `Your cart has ${data?.itemCount ?? 0} items, total ₹${data?.totalRupees ?? '0.00'}.`,
      };
    case 'view_cart':
      return {
        text: `Your cart has ${data?.itemCount ?? 0} items, total ₹${data?.totalRupees ?? '0.00'}.`,
      };
    case 'preview_order':
      return previewReply(data);
    case 'place_order':
      return { text: `Your order ${data?.orderId} is placed (status ${data?.status}).` };
    case 'track_order':
    case 'cancel_order':
      return { text: `Order ${data?.orderId} is ${data?.status}.` };
    default:
      return { text: 'Done.' };
  }
}

export const scriptedGenie: Script = (ctx) => {
  const texts = userTexts(ctx);
  const current = texts[texts.length - 1] ?? '';
  const lower = current.toLowerCase();
  const isFollowUp = current === FOLLOW_UP_TEXT;
  const st = genieState(ctx);
  const preview = st?.pendingPreview ?? null;

  // The plan behind this turn: the current request, or for a follow-up the
  // conversation's first request with the specific dish/restaurant relaxed.
  let plan: Plan | null = planRequest(current);
  if (isFollowUp) {
    const original = planRequest(texts[0] ?? '');
    plan = original
      ? {
          ...original,
          dishPattern: undefined,
          dishLabel: undefined,
          nameQuery: undefined,
          cuisine: undefined,
          restaurantId: undefined,
        }
      : null;
  }
  const commandOnly =
    /\b(add|make it|make that|remove|one more|switch|menu|find|restaurants)\b/.test(lower) &&
    !isFollowUp;
  if (plan && commandOnly) plan.wantsPreview = /\b(preview|check ?out|place|order)\b/.test(lower);

  if (ctx.turnToolResults.length > 0) return followUp(ctx, plan);

  if (/\bcancel\b/.test(lower) && st?.lastOrder)
    return call('cancel_order', { order_id: st.lastOrder.orderId });
  const orderId = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/.exec(
    lower,
  )?.[1];
  if (/\b(track|where is my order|order status)\b/.test(lower) && (orderId || st?.lastOrder))
    return call('track_order', { order_id: orderId ?? st?.lastOrder?.orderId });

  if (preview) {
    const confirm = st?.thisMessageConfirmsPreview;
    if (preview.expired || preview.stale) {
      if (confirm === 'explicit') return call('preview_order');
    } else if (st?.highValueApprovalRecorded) {
      return call('place_order', { confirmation_id: preview.confirmationId });
    } else if (preview.requiresHighValueApproval && confirm !== 'none') {
      return {
        text: 'This order is above ₹2,000. Please approve it in the Genie app; a chat reply is not enough.',
      };
    } else if (confirm === 'explicit') {
      return call('place_order', { confirmation_id: preview.confirmationId });
    } else if (confirm === 'ambiguous') {
      return { text: 'Just to be sure: should I place the order exactly as previewed?' };
    } else if (confirm === 'decline') {
      return { text: 'Okay, I will not place it. What would you like to change?' };
    }
  }

  if (/\b(preview|check ?out)\b/.test(lower) && !plan?.dishIds.length && cartDishes(ctx).length > 0)
    return call('preview_order');

  // Restaurant switch after a conflict.
  const conflict = lastAddConflict(ctx);
  if (conflict && /\b(yes|switch)\b/.test(lower))
    return call('add_to_cart', {
      dish_id: conflict.dish_id,
      quantity: conflict.quantity ?? 1,
      mode: 'replace_cart',
    });

  // Quantity edits on the current cart.
  const setMatch = /\b(?:make it|set it to|change it to|make that)\s+(\w+)/.exec(lower);
  const moreMatch = /\badd (\w+) more\b/.exec(lower);
  if (setMatch || moreMatch) {
    const cart = cartDishes(ctx);
    if (cart.length !== 1)
      return {
        text: 'Which item would you like me to change? Your cart has no single item I can tell you mean.',
      };
    const quantity = num((setMatch ?? moreMatch)?.[1]);
    return call('add_to_cart', { dish_id: cart[0], quantity, mode: setMatch ? 'set' : 'add' });
  }
  if (/\bremove (it|that)\b/.test(lower)) {
    const cart = cartDishes(ctx);
    if (cart.length === 1) return call('add_to_cart', { dish_id: cart[0], mode: 'remove' });
  }

  if (!plan) {
    if (/\b(thanks|thank you|ok|okay)\b/.test(lower)) return { text: 'You’re welcome!' };
    return { text: 'Happy to help! What are you in the mood for: a cuisine, a dish or a budget?' };
  }
  if (/\bmenu\b/.test(lower) && plan.restaurantId)
    return call('get_menu', { restaurant_id: plan.restaurantId });
  if (plan.dishIds.length > 0) {
    const quantity =
      /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s*(?:x|×)\s*d\d{4}/.exec(lower);
    return call('add_to_cart', {
      dish_id: plan.dishIds[0],
      quantity: num(quantity?.[1]) ?? 1,
      mode: 'add',
    });
  }
  if (plan.restaurantId)
    return call('get_menu', { restaurant_id: plan.restaurantId, only_eligible: true });
  return call('search_restaurants', {
    ...(plan.cuisine ? { cuisine: plan.cuisine } : {}),
    ...(plan.nameQuery ? { name_query: plan.nameQuery } : {}),
    ...(plan.maxPrice ? { max_budget: plan.maxPrice } : {}),
    ...(plan.allergens.length > 0 ? { allergens: plan.allergens } : {}),
    ...(plan.diet ? { diet: plan.diet } : {}),
    ...(plan.minRating ? { min_rating: plan.minRating } : {}),
    ...(plan.maxEtaMinutes ? { max_eta_minutes: plan.maxEtaMinutes } : {}),
    limit: 10,
  });
};
