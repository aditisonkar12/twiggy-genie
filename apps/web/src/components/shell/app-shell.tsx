'use client';

import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { type ReactNode, Suspense, useEffect, useState } from 'react';
import { CartPanel } from '@/components/cart/cart-panel';
import { CartProvider, useCart } from '@/lib/cart/cart-context';
import { ConversationsProvider, useConversations } from '@/lib/conversations/conversations-context';
import { ALLERGEN_LABELS, DIET_LABELS } from '@/lib/format';
import { SessionProvider, useSession } from '@/lib/session/session-context';

export function AppShell({ children }: { children: ReactNode }) {
  return (
    <SessionProvider>
      <CartProvider>
        <ConversationsProvider>
          <Suspense>
            <Shell>{children}</Shell>
          </Suspense>
        </ConversationsProvider>
      </CartProvider>
    </SessionProvider>
  );
}

function Shell({ children }: { children: ReactNode }) {
  const [navOpen, setNavOpen] = useState(false);
  const [cartOpen, setCartOpen] = useState(false);
  const pathname = usePathname();
  const params = useSearchParams();
  const { cart } = useCart();

  // Close drawers on navigation.
  useEffect(() => {
    setNavOpen(false);
    setCartOpen(false);
  }, [pathname, params]);

  const itemCount = cart?.items.reduce((n, i) => n + i.quantity, 0) ?? 0;
  return (
    <div className="shell">
      <Sidebar open={navOpen} />
      <div className="main">
        <header className="topbar">
          <button
            type="button"
            className="icon-btn"
            aria-label="Open menu"
            aria-expanded={navOpen}
            onClick={() => setNavOpen(true)}
          >
            ☰
          </button>
          <Link href="/" className="brand" style={{ fontSize: 17 }}>
            <span
              className="brand-mark"
              aria-hidden="true"
              style={{ width: 28, height: 28, fontSize: 15 }}
            >
              🧞
            </span>
            Twiggy Genie
          </Link>
          <button
            type="button"
            className="icon-btn cart-badge"
            aria-label={`Open cart, ${itemCount} ${itemCount === 1 ? 'item' : 'items'}`}
            aria-expanded={cartOpen}
            onClick={() => setCartOpen(true)}
          >
            🛒{itemCount > 0 ? <span className="count">{itemCount}</span> : null}
          </button>
        </header>
        {children}
      </div>
      <aside className="cart-col" data-open={cartOpen} aria-label="Cart">
        <CartPanel onClose={() => setCartOpen(false)} />
      </aside>
      <div
        className="drawer-backdrop"
        data-open={navOpen || cartOpen}
        onClick={() => {
          setNavOpen(false);
          setCartOpen(false);
        }}
        aria-hidden="true"
      />
    </div>
  );
}

function Sidebar({ open }: { open: boolean }) {
  const pathname = usePathname();
  const params = useSearchParams();
  const current = params.get('c');
  const { profile, logout } = useSession();
  const { conversations, loading } = useConversations();
  const [signingOut, setSigningOut] = useState(false);

  return (
    <nav className="sidebar" data-open={open} aria-label="Main">
      <Link href="/" className="brand">
        <span className="brand-mark" aria-hidden="true">
          🧞
        </span>
        Twiggy Genie
      </Link>
      <Link href="/" className="btn btn-primary btn-block">
        + New chat
      </Link>
      <div className="nav">
        <Link href="/" aria-current={pathname === '/' && !current ? 'page' : undefined}>
          💬 Chat with Genie
        </Link>
        <Link href="/orders" aria-current={pathname.startsWith('/orders') ? 'page' : undefined}>
          🧾 Orders
        </Link>
        <Link href="/profile" aria-current={pathname === '/profile' ? 'page' : undefined}>
          ⚙️ Profile & preferences
        </Link>
      </div>
      <section className="nav" aria-label="Recent chats">
        <span className="section-title">Recent chats</span>
        {loading ? (
          <div className="skeleton" style={{ height: 60 }} />
        ) : conversations.length === 0 ? (
          <span className="hint" style={{ padding: '0 10px' }}>
            No chats yet.
          </span>
        ) : (
          conversations.map((c) => (
            <Link
              key={c.conversationId}
              href={`/?c=${c.conversationId}`}
              className="conv-link"
              aria-current={current === c.conversationId ? 'page' : undefined}
              title={c.title ?? 'New chat'}
            >
              {c.title ?? 'New chat'}
            </Link>
          ))
        )}
      </section>
      <div className="user-chip">
        {profile ? (
          <>
            <span className="who">{profile.name ?? profile.email ?? 'Evaluation user'}</span>
            <span className="small muted">
              {profile.city} · {DIET_LABELS[profile.diet] ?? profile.diet}
              {profile.allergens.length > 0
                ? ` · avoids ${profile.allergens.map((a) => ALLERGEN_LABELS[a] ?? a).join(', ')}`
                : ''}
            </span>
          </>
        ) : (
          <div className="skeleton" style={{ height: 36 }} />
        )}
        <button
          type="button"
          className="btn btn-sm"
          disabled={signingOut}
          onClick={() => {
            setSigningOut(true);
            void logout();
          }}
        >
          {signingOut ? 'Signing out…' : 'Sign out'}
        </button>
      </div>
    </nav>
  );
}
