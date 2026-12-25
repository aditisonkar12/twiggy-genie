// Public API of @twiggy/guardrails: pure, deterministic policy checks.
// No I/O, no clock reads, no HTTP/MCP/LLM dependencies.

export {
  calculateOrderTotals,
  evaluateHighValueApproval,
  evaluateOrderAmount,
  evaluateUserBudget,
  type HighValueEvaluation,
  MAX_QUANTITY_PER_LINE,
  type OrderAmountEvaluation,
  type OrderLineInput,
  type OrderTotalsResult,
  type UserBudgetEvaluation,
} from './amounts.js';
export {
  DIET_ALLOWED_VEG_TYPES,
  type DishPolicyInput,
  evaluateAllergens,
  evaluateDiet,
  evaluateDishEligibility,
} from './dish.js';
export {
  type AvailabilityContext,
  type AvailabilityStatus,
  evaluateRestaurantAvailability,
  isWithinOpeningHours,
  localMinuteOfDay,
  type OpeningHours,
  parseOpeningHours,
  type RestaurantAvailability,
  type RestaurantPolicyInput,
} from './hours.js';
export {
  type AllergenNormalization,
  normalizeUserAllergens,
  type PolicyProfile,
  type ProfileParseResult,
  parsePolicyProfile,
} from './profile.js';
export {
  decide,
  type PolicyDecision,
  type PolicyViolation,
  REASON_CODES,
  type ReasonCode,
  violation,
} from './reasons.js';
export {
  excerptUntrusted,
  flagInstructionLikeText,
  isUntrustedText,
  parseUntrustedDataBlock,
  serializeUntrustedData,
  UNTRUSTED_DATA_GUARANTEES,
  UNTRUSTED_DATA_SYSTEM_NOTICE,
  UNTRUSTED_DATA_TAG,
  type UntrustedText,
  untrusted,
} from './untrusted.js';
