import { Suspense } from 'react';
import { ChatPage } from '@/components/chat/chat-page';

export const metadata = { title: 'Chat · Twiggy Genie' };

export default function Home() {
  return (
    <Suspense>
      <ChatPage />
    </Suspense>
  );
}
