'use client';

import { useSearchParams } from 'next/navigation';
import { ChatView } from './chat-view';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `/` is a new chat; `/?c=<conversationId>` reopens a stored one. */
export function ChatPage() {
  const c = useSearchParams().get('c');
  return <ChatView conversationId={c && UUID.test(c) ? c : null} />;
}
