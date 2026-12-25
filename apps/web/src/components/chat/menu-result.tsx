'use client';

import { useState } from 'react';
import { Dialog, VegMark } from '@/components/dialog';
import { type CartConflict, useCart } from '@/lib/cart/cart-context';
import { ALLERGEN_LABELS, rupees } from '@/lib/format';
import type { Menu } from '@/lib/types';

/**
 * A get_menu result. "Add" uses the cart API (POST /cart/items), which applies
 * every diet, allergen, city and opening-hour rule. A dish from another
 * restaurant is refused by the backend (CART_RESTAURANT_CONFLICT); switching
 * then needs the user's explicit confirmation and uses /cart/switch-restaurant.
 * Restaurant descriptions are untrusted catalog text and are not displayed.
 */
export function MenuResult({ menu }: { menu: Menu }) {
  const cart = useCart();
  const [onlyMine, setOnlyMine] = useState(false);
  const [conflict, setConflict] = useState<CartConflict | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const r = menu.restaurant;
  const dishes = onlyMine ? menu.dishes.filter((d) => d.eligible) : menu.dishes;

  async function add(dishId: string, name: string) {
    setNotice(null);
    const result = await cart.addDish(dishId, r.id);
    if (result.ok) setNotice({ kind: 'ok', text: `Added ${name} to your cart.` });
    else if (result.conflict) setConflict(result.conflict);
    else if (result.error) setNotice({ kind: 'error', text: result.error.message });
  }

  return (
    <section className="card menu-card" aria-label={`Menu of ${r.name}`}>
      <div className="row-between">
        <div>
          <h4>{r.name}</h4>
          <span className="small muted">
            {r.cuisine} · {r.city} · ★ {r.rating.toFixed(1)}
          </span>
        </div>
        {r.orderable ? (
          <span className="badge badge-green">Open now</span>
        ) : (
          <span className="badge badge-red">{r.isOpen ? 'Not orderable now' : 'Closed'}</span>
        )}
      </div>
      {!r.orderable ? (
        <div className="alert alert-warn small">
          {r.notOrderableReasons.map((i) => i.message).join(' ') ||
            'This restaurant is not taking orders right now.'}
        </div>
      ) : null}
      <label className="row small muted" style={{ cursor: 'pointer' }}>
        <input type="checkbox" checked={onlyMine} onChange={(e) => setOnlyMine(e.target.checked)} />{' '}
        Only dishes that fit my diet and allergies
      </label>
      {notice ? (
        <div
          className={`alert ${notice.kind === 'ok' ? 'alert-success' : 'alert-error'} small`}
          role="status"
        >
          {notice.text}
        </div>
      ) : null}
      <ul className="dish-list">
        {dishes.map((d) => (
          <li key={d.id} className={`dish${d.eligible ? '' : ' ineligible'}`}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
              <div className="row">
                <VegMark type={d.vegType} />
                <span className="name">{d.name}</span>
              </div>
              <div className="row small muted">
                <span>{rupees(d.priceRupees)}</span>
                {d.jainFriendly ? <span className="badge badge-green">Jain</span> : null}
                <span title={`Spice level ${d.spiceLevel} of 5`}>
                  {d.spiceLevel > 0 ? '🌶'.repeat(Math.min(d.spiceLevel, 5)) : 'Not spicy'}
                </span>
                <span>★ {d.rating.toFixed(1)}</span>
                {d.allergens.length > 0 ? (
                  <span>Contains {d.allergens.map((a) => ALLERGEN_LABELS[a] ?? a).join(', ')}</span>
                ) : (
                  <span>No listed allergens</span>
                )}
              </div>
              {!d.eligible ? (
                <span className="small" style={{ color: 'var(--red)' }}>
                  {d.ineligibleReasons.map((i) => i.message).join(' ')}
                </span>
              ) : null}
            </div>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!d.eligible || !r.orderable || cart.pending}
              onClick={() => void add(d.id, d.name)}
              aria-label={`Add ${d.name} to cart`}
            >
              Add
            </button>
          </li>
        ))}
      </ul>
      <Dialog open={conflict !== null} title="Switch restaurant?" onClose={() => setConflict(null)}>
        <p style={{ margin: 0 }}>
          Your cart has dishes from {cart.cart?.restaurant?.name ?? 'another restaurant'}. A cart
          can only hold dishes from one restaurant.
        </p>
        <p className="muted small" style={{ margin: 0 }}>
          Switching empties your current cart and adds this dish from {r.name}.
        </p>
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={() => setConflict(null)}>
            Keep my cart
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={cart.pending}
            onClick={async () => {
              if (!conflict) return;
              await cart.switchRestaurant(conflict);
              setConflict(null);
              setNotice({ kind: 'ok', text: `Switched to ${r.name}.` });
            }}
          >
            Clear cart and switch
          </button>
        </div>
      </Dialog>
    </section>
  );
}
