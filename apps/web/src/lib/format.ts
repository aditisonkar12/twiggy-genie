import type { ToolStatus } from './chat/model';

/** "343.00" -> "₹343", "343.50" -> "₹343.50" (the backend formats; this only drops ".00"). */
export function rupees(value: string | null | undefined): string {
  if (!value) return '—';
  return `₹${value.endsWith('.00') ? value.slice(0, -3) : value}`;
}

export function paiseToRupees(paise: number): string {
  return rupees((paise / 100).toFixed(2));
}

const TOOL_LABELS: Record<string, Record<ToolStatus, string>> = {
  search_restaurants: {
    running: 'Searching restaurants',
    ok: 'Searched restaurants',
    error: 'Restaurant search failed',
    blocked: 'Restaurant search stopped',
  },
  get_menu: {
    running: 'Fetching the menu',
    ok: 'Fetched the menu',
    error: 'Could not fetch the menu',
    blocked: 'Menu request stopped',
  },
  add_to_cart: {
    running: 'Updating your cart',
    ok: 'Updated your cart',
    error: 'Cart update refused',
    blocked: 'Cart update stopped by a safety check',
  },
  view_cart: {
    running: 'Checking your cart',
    ok: 'Checked your cart',
    error: 'Could not read your cart',
    blocked: 'Cart check stopped',
  },
  preview_order: {
    running: 'Preparing your order preview',
    ok: 'Order preview ready',
    error: 'Preview refused',
    blocked: 'Preview stopped',
  },
  place_order: {
    running: 'Placing your order',
    ok: 'Order placed',
    error: 'Order not placed',
    blocked: 'Order not placed: safety check',
  },
  track_order: {
    running: 'Checking order status',
    ok: 'Checked order status',
    error: 'Could not check the order',
    blocked: 'Tracking stopped',
  },
  cancel_order: {
    running: 'Cancelling your order',
    ok: 'Order cancelled',
    error: 'Cancellation refused',
    blocked: 'Cancellation stopped by a safety check',
  },
};

export function toolLabel(name: string, status: ToolStatus): string {
  return TOOL_LABELS[name]?.[status] ?? `${name} (${status})`;
}

export const STATUS_LABELS: Record<string, string> = {
  PLACED: 'Placed',
  ACCEPTED: 'Accepted',
  PREPARING: 'Preparing',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

export const LIFECYCLE = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
] as const;

export const DIET_LABELS: Record<string, string> = {
  veg: 'Vegetarian',
  jain: 'Jain',
  eggetarian: 'Eggetarian',
  nonveg: 'Non-vegetarian',
};

export const ALLERGEN_LABELS: Record<string, string> = {
  dairy: 'Dairy',
  egg: 'Egg',
  gluten: 'Gluten',
  peanut: 'Peanut',
  shellfish: 'Shellfish',
  soy: 'Soy',
  tree_nut: 'Tree nuts',
};

export function dateTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
}

export function time(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
}
