import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { CartProvider } from '@/lib/cart/cart-context';
import { ConversationsProvider } from '@/lib/conversations/conversations-context';
import { SessionProvider } from '@/lib/session/session-context';

/** Renders inside the same providers as the app shell. */
export function renderInApp(ui: ReactElement) {
  return render(
    <SessionProvider>
      <CartProvider>
        <ConversationsProvider>{ui}</ConversationsProvider>
      </CartProvider>
    </SessionProvider>,
  );
}
