// Public API of @twiggy/commerce.

export type { AddItemInput, CartLine, CartView, ItemRef } from './cart.js';
export type {
  Menu,
  MenuDish,
  MenuFilters,
  RestaurantDetails,
  RestaurantSummary,
  SearchFilters,
  SearchResult,
} from './catalog.js';
export type {
  ApprovalResult,
  PlaceOrderInput,
  PlaceOrderResult,
  PreviewResult,
} from './checkout.js';
export {
  type CommerceConfig,
  commerceConfigFromEnv,
  createCommerceConfig,
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_LIMIT,
} from './config.js';
export type { CommerceDeps, DeliveryPoint } from './context.js';
export { CONFIRMATION_ID_PATTERN } from './crypto.js';
export {
  COMMERCE_ERROR_CODES,
  type CommerceError,
  type CommerceErrorCode,
  type Issue,
  type Result,
} from './errors.js';
export {
  CITY_REFERENCE_POINTS,
  type EtaEstimate,
  estimateEta,
  haversineKm,
  TRAVEL_MODEL,
} from './geo.js';
export {
  CANCELLABLE_STATUSES,
  canTransition,
  nextStatus,
  ORDER_LIFECYCLE,
  type OrderSummary,
  SIMULATED_NOTE_PREFIX,
  TERMINAL_STATUSES,
} from './orders.js';
export { type CommerceService, createCommerceService } from './service.js';
