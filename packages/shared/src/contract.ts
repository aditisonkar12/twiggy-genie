import { z } from 'zod';

/**
 * Fixed contract values from the competition brief and the supplied dataset
 * (data/source). These are facts, not business logic: changing any of them
 * breaks compatibility with the hidden evaluation tests.
 */

/** The eight mandatory MCP tool names. Never rename. */
export const MCP_TOOL_NAMES = [
  'search_restaurants',
  'get_menu',
  'add_to_cart',
  'view_cart',
  'preview_order',
  'place_order',
  'track_order',
  'cancel_order',
] as const;
export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

/** Diet values accepted by POST /api/eval/token. */
export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export const DietSchema = z.enum(DIETS);
export type Diet = z.infer<typeof DietSchema>;

/** Dish `veg_type` values present in dishes.json. */
export const VEG_TYPES = ['veg', 'egg', 'nonveg'] as const;
export const VegTypeSchema = z.enum(VEG_TYPES);
export type VegType = z.infer<typeof VegTypeSchema>;

/** The complete allergen vocabulary used in dishes.json (verified in docs/AUDIT.md). */
export const ALLERGENS = [
  'dairy',
  'egg',
  'gluten',
  'peanut',
  'shellfish',
  'soy',
  'tree_nut',
] as const;
export const AllergenSchema = z.enum(ALLERGENS);
export type Allergen = z.infer<typeof AllergenSchema>;

/** The six cities covered by restaurants.json. */
export const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'] as const;
export const CitySchema = z.enum(CITIES);
export type City = z.infer<typeof CitySchema>;

/** Order lifecycle states. CANCELLED is reachable only through cancel_order. */
export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CANCELLED',
] as const;
export const OrderStatusSchema = z.enum(ORDER_STATUSES);
export type OrderStatus = z.infer<typeof OrderStatusSchema>;

/** Orders above this total (in rupees) require an additional explicit approval. */
export const HIGH_VALUE_APPROVAL_THRESHOLD_INR = 2000;

/**
 * Time zone of the dataset's `open_hours` (Indian Standard Time). Opening
 * hours are always evaluated in this zone, never the server's local zone.
 */
export const BUSINESS_TIMEZONE = 'Asia/Kolkata';

/** Required route paths fixed by the competition brief. */
export const EVAL_TOKEN_PATH = '/api/eval/token';
export const MCP_PATH = '/mcp';
