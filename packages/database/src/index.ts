// Public API of @twiggy/database.

export {
  type CreatePrismaClientOptions,
  checkDatabaseConnection,
  createPrismaClient,
  DatabaseConnectionError,
  type DatabaseConnectionInfo,
  describeDatabaseError,
  disconnectPrismaClient,
  getClientSchema,
  getPrismaClient,
  qualifiedTable,
} from './client.js';
export {
  assertDatasetValid,
  COMPETITION_DATASET_EXPECTATIONS,
  type DatasetReport,
  DatasetValidationError,
  loadDataset,
  resolveDatasetDir,
  type ValidatedDataset,
  validateDataset,
} from './dataset/dataset.js';
export type { SourceDish, SourceIntent, SourceRestaurant } from './dataset/schemas.js';
// Model types (User, Restaurant, Dish, Cart, Order, ...).
export type {
  AccessToken,
  Address,
  Cart,
  CartItem,
  Conversation,
  ConversationMessage,
  Dish,
  IdempotencyRecord,
  Order,
  OrderConfirmation,
  OrderItem,
  OrderStatusEvent,
  Restaurant,
  User,
} from './generated/prisma/client.js';
// Generated Prisma client: PrismaClient, the Prisma namespace and enums.
export {
  AccessTokenPurpose,
  Diet,
  MessageRole,
  OrderStatus,
  Prisma,
  PrismaClient,
  VegType,
} from './generated/prisma/client.js';
export type * from './generated/prisma/models.js';
export { type DatabaseInspection, inspectDatabase } from './inspect.js';
export {
  type SeedResult,
  seedCatalog,
  toDishRow,
  toRestaurantRow,
  type UpsertCounts,
} from './seed/catalog.js';
export { type CatalogVerification, verifyCatalog } from './seed/verify.js';
// Throwaway-schema helpers for database-backed test suites.
export {
  dropTestSchemas,
  migrateTestSchema,
  newTestSchemaName,
  sweepStaleTestSchemas,
  TEST_SCHEMA_PREFIX,
  withSchema,
} from './test-support.js';
