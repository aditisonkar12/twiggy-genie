/*
 * Wire types. Commerce payloads (REST responses AND MCP tool `data` in SSE
 * events) are the commerce DTOs, imported as types from @twiggy/commerce; SSE
 * events are the agent's AgentEvent. Only shapes that no package exports as a
 * type (profile, address, conversation view) are declared here, from
 * docs/API_CONTRACT.md §3 and §9.2.
 */
import type { Allergen, City, Diet, OrderStatus } from '@twiggy/shared';

export type { AgentEvent } from '@twiggy/agent';
export type {
  ApprovalResult,
  CartLine,
  CartView,
  Issue,
  Menu,
  MenuDish,
  OrderSummary,
  PlaceOrderResult,
  PreviewResult,
  RestaurantSummary,
  SearchResult,
} from '@twiggy/commerce';
export type { Allergen, City, Diet, OrderStatus };

export interface Profile {
  email: string | null;
  name: string | null;
  city: City;
  diet: Diet;
  allergens: Allergen[];
  budgetPaise: number | null;
  budgetRupees: string | null;
  accountType: 'registered' | 'evaluation';
  createdAt: string;
}

export interface Address {
  id: string;
  label: string;
  addressText: string;
  latitude: number;
  longitude: number;
  isDefault: boolean;
  createdAt: string;
}

export interface ConversationSummary {
  conversationId: string;
  createdAt: string;
  updatedAt: string;
  title: string | null;
}

export type StoredMessageView =
  | { role: 'user'; text: string; clientMessageId: string; createdAt: string }
  | {
      role: 'assistant';
      turnId: string;
      text: string;
      toolCalls: { id: string; name: string }[];
      status?: 'completed' | 'failed' | 'cancelled';
      errorCode?: string;
      createdAt: string;
    }
  | {
      role: 'tool';
      turnId: string;
      results: {
        toolCallId: string;
        name: string;
        ok: boolean;
        blocked?: boolean;
        code?: string;
        facts?: Record<string, unknown>;
      }[];
      createdAt: string;
    };

export interface PendingPreviewState {
  confirmationId: string;
  totalPaise: number;
  totalRupees: string;
  requiresHighValueApproval: boolean;
  expiresAt: string;
}

export interface ConversationView {
  conversationId: string;
  messages: StoredMessageView[];
  state: {
    pendingPreview: PendingPreviewState | null;
    lastOrder: { orderId: string; status: string } | null;
  };
  inProgress: boolean;
}

/** The error envelope of the API, the agent and the BFF. */
export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    requestId?: string;
    details?: Record<string, unknown>;
    violations?: { code: string; message: string }[];
  };
}
