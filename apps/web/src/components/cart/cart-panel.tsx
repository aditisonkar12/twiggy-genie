'use client';

import { useState } from 'react';
import { Dialog, Spinner, VegMark } from '@/components/dialog';
import { useCart } from '@/lib/cart/cart-context';
import { PREVIEW_MESSAGE } from '@/lib/chat/messages';
import { useConversations } from '@/lib/conversations/conversations-context';
import { rupees } from '@/lib/format';

/**
 * The user's backend cart. Quantity changes and removals call the cart API and
 * show the cart it returns; Genie's cart changes appear after each of its tool
 * calls. Checkout goes through Genie (preview, then explicit confirmation).
 */
export function CartPanel({ onClose }: { onClose: () => void }) {
  const {
    cart,
    loading,
    error,
    pending,
    setQuantity,
    removeItem,
    clearCart,
    refresh,
    mutationError,
    clearMutationError,
  } = useCart();
  const { sendToChat } = useConversations();
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);

  const items = cart?.items ?? [];
  const over = cart?.budget.status === 'over_budget' ? cart.budget : null;

  return (
    <div className="cart">
      <div className="cart-head">
        <div>
          <h2>Your cart</h2>
          {cart?.restaurant ? (
            <span className="small muted">
              {cart.restaurant.name} · {cart.restaurant.city}
              {cart.restaurant.orderable ? '' : ' · not taking orders now'}
            </span>
          ) : null}
        </div>
        <div className="row">
          {pending ? <Spinner label="Updating cart" /> : null}
          <button
            type="button"
            className="icon-btn"
            onClick={() => void refresh()}
            aria-label="Refresh cart"
            title="Refresh"
          >
            ↻
          </button>
          <button
            type="button"
            className="icon-btn topbar-only"
            onClick={onClose}
            aria-label="Close cart"
          >
            ✕
          </button>
        </div>
      </div>
      <div className="cart-body" aria-busy={loading || pending}>
        {loading ? (
          <>
            <div className="skeleton" style={{ height: 48 }} />
            <div className="skeleton" style={{ height: 48 }} />
          </>
        ) : error ? (
          <div className="alert alert-error small" role="alert">
            {error}{' '}
            <button type="button" className="btn btn-sm" onClick={() => void refresh()}>
              Retry
            </button>
          </div>
        ) : items.length === 0 ? (
          <div className="empty">
            <div className="emoji" aria-hidden="true">
              🛒
            </div>
            <p style={{ margin: '6px 0 0', fontWeight: 600 }}>Your cart is empty</p>
            <p className="small" style={{ margin: '4px 0 0' }}>
              Ask Genie for something tasty, or add dishes from a menu.
            </p>
          </div>
        ) : (
          <div>
            {items.map((line) => (
              <div key={line.itemId} className="cart-line" data-dish={line.dishId}>
                <div className="row-between">
                  <span
                    className="row"
                    style={{ fontWeight: 600, flexWrap: 'nowrap', minWidth: 0 }}
                  >
                    <VegMark type={line.vegType} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {line.name}
                    </span>
                  </span>
                  <span style={{ fontWeight: 700 }}>{rupees(line.lineTotalRupees)}</span>
                </div>
                <div className="row-between">
                  <span className="small muted">
                    {rupees(line.unitPriceRupees)} each{line.priceChanged ? ' · price changed' : ''}
                  </span>
                  <div className="row" style={{ gap: 6 }}>
                    <fieldset className="qty" aria-label={`Quantity of ${line.name}`}>
                      <button
                        type="button"
                        className="qty-btn"
                        aria-label={`Decrease ${line.name}`}
                        disabled={pending || line.quantity <= 1}
                        onClick={() => void setQuantity(line.itemId, line.quantity - 1)}
                      >
                        −
                      </button>
                      <output aria-live="polite">{line.quantity}</output>
                      <button
                        type="button"
                        className="qty-btn"
                        aria-label={`Increase ${line.name}`}
                        disabled={pending || line.quantity >= 50}
                        onClick={() => void setQuantity(line.itemId, line.quantity + 1)}
                      >
                        +
                      </button>
                    </fieldset>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Remove ${line.name}`}
                      disabled={pending}
                      onClick={() => void removeItem(line.itemId)}
                    >
                      🗑
                    </button>
                  </div>
                </div>
                {line.issues.map((i) => (
                  <span key={i.code} className="small" style={{ color: 'var(--red)' }}>
                    {i.message}
                  </span>
                ))}
              </div>
            ))}
          </div>
        )}
        {mutationError ? (
          <div className="alert alert-error small" role="alert">
            <span style={{ flex: 1 }}>{mutationError}</span>
            <button
              type="button"
              className="icon-btn"
              aria-label="Dismiss"
              onClick={clearMutationError}
            >
              ✕
            </button>
          </div>
        ) : null}
        {cart && cart.issues.length > 0 && items.length > 0
          ? cart.issues.map((i) => (
              <div key={i.code + i.message} className="alert alert-warn small">
                {i.message}
              </div>
            ))
          : null}
      </div>
      {cart && items.length > 0 ? (
        <div className="cart-foot">
          <div className="totals">
            <div className="row-between">
              <span className="muted">Subtotal</span>
              <span>{rupees(cart.subtotalRupees)}</span>
            </div>
            <div className="row-between">
              <span className="muted">Delivery fee</span>
              <span>{cart.deliveryFeePaise === 0 ? 'Free' : rupees(cart.deliveryFeeRupees)}</span>
            </div>
            <div className="row-between total">
              <span>Total</span>
              <span>{rupees(cart.totalRupees)}</span>
            </div>
          </div>
          {over ? (
            <div className="alert alert-warn small">
              ₹{(over.overByPaise / 100).toFixed(2).replace('.00', '')} over your budget of{' '}
              {rupees((over.budgetPaise / 100).toFixed(2))}.
            </div>
          ) : null}
          {cart.highValue.approvalRequired ? (
            <div className="alert alert-info small">
              Orders above ₹2,000 need your extra approval before they are placed.
            </div>
          ) : null}
          <button
            type="button"
            className="btn btn-primary btn-block"
            disabled={!sendToChat || !cart.valid}
            onClick={() => {
              sendToChat?.(PREVIEW_MESSAGE);
              onClose();
            }}
            title={sendToChat ? undefined : 'Open a chat to check out with Genie'}
          >
            Review order with Genie
          </button>
          {!sendToChat ? <span className="hint">Open the chat to check out.</span> : null}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setConfirmClear(true)}
            disabled={pending}
          >
            Clear cart
          </button>
        </div>
      ) : null}
      <Dialog open={confirmClear} title="Clear your cart?" onClose={() => setConfirmClear(false)}>
        <p style={{ margin: 0 }}>This removes every item from your cart.</p>
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={() => setConfirmClear(false)}>
            Keep items
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={clearing}
            onClick={async () => {
              setClearing(true);
              await clearCart();
              setClearing(false);
              setConfirmClear(false);
            }}
          >
            Clear cart
          </button>
        </div>
      </Dialog>
    </div>
  );
}
