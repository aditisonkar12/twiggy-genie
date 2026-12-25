'use client';

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { agent } from '../client/http';
import type { ConversationSummary } from '../types';

/* The signed-in user's conversations (GET /v1/conversations) and a bridge that lets other panels talk to the open chat. */

interface ConversationsValue {
  conversations: ConversationSummary[];
  loading: boolean;
  refresh: () => Promise<void>;
  /** Registered by the open chat; lets e.g. the cart panel ask Genie for a preview. */
  registerSender: (send: ((text: string) => void) | null) => void;
  sendToChat: ((text: string) => void) | null;
}

const ConversationsContext = createContext<ConversationsValue | null>(null);

export function ConversationsProvider({ children }: { children: ReactNode }) {
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [sender, setSender] = useState<{ send: (text: string) => void } | null>(null);
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const r = await agent<{ conversations: ConversationSummary[] }>('conversations?limit=30');
      if (mounted.current) setConversations(r.conversations);
    } catch {
      /* the list is a convenience; the chat itself reports errors */
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => {
      mounted.current = false;
    };
  }, [refresh]);

  const registerSender = useCallback(
    (send: ((text: string) => void) | null) => setSender(send ? { send } : null),
    [],
  );
  const value = useMemo(
    () => ({ conversations, loading, refresh, registerSender, sendToChat: sender?.send ?? null }),
    [conversations, loading, refresh, registerSender, sender],
  );
  return <ConversationsContext.Provider value={value}>{children}</ConversationsContext.Provider>;
}

export function useConversations(): ConversationsValue {
  const value = useContext(ConversationsContext);
  if (!value) throw new Error('useConversations must be used inside <ConversationsProvider>');
  return value;
}
