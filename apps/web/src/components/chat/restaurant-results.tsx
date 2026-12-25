'use client';

import { useState } from 'react';
import { rupees } from '@/lib/format';
import type { RestaurantSummary, SearchResult } from '@/lib/types';

/** Restaurants from a search_restaurants result (real tool data; nothing is filled in). */
export function RestaurantResults({
  result,
  onViewMenu,
  disabled,
}: {
  result: SearchResult;
  onViewMenu: (r: RestaurantSummary) => void;
  disabled: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  if (result.restaurants.length === 0) {
    return <p className="muted small">No restaurants matched in {result.city}.</p>;
  }
  const shown = showAll ? result.restaurants : result.restaurants.slice(0, 6);
  return (
    <section className="grid-cards" aria-label={`${result.total} restaurants in ${result.city}`}>
      {shown.map((r) => (
        <article key={r.id} className="card rest-card" aria-label={r.name}>
          <div className="row-between">
            <h4>{r.name}</h4>
            <span className="badge" title="Rating">
              ★ {r.rating.toFixed(1)}
            </span>
          </div>
          <div className="row small muted">
            <span>{r.cuisine}</span>·<span>{r.city}</span>·
            <span title={`Price band ${r.priceBand} of 4`}>
              {'₹'.repeat(Math.max(1, r.priceBand))}
            </span>
          </div>
          <div className="row">
            {r.orderable ? (
              <span className="badge badge-green">Open now</span>
            ) : (
              <span
                className="badge badge-red"
                title={r.notOrderableReasons.map((i) => i.message).join(' ')}
              >
                {r.isOpen ? 'Not orderable now' : 'Closed'}
              </span>
            )}
            {r.eta ? <span className="badge badge-blue">~{r.eta.totalMinutes} min</span> : null}
          </div>
          <span className="small muted">
            {r.matchingDishCount} dishes for you
            {r.matchingDishCount > 0 ? ` · from ${rupees(r.lowestMatchingPriceRupees)}` : ''}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={disabled}
            onClick={() => onViewMenu(r)}
          >
            View menu
          </button>
        </article>
      ))}
      {result.restaurants.length > 6 && !showAll ? (
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowAll(true)}>
          Show {result.restaurants.length - 6} more
        </button>
      ) : null}
    </section>
  );
}
