'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { ApiError, api } from '@/lib/client/http';
import { dateTime, rupees, STATUS_LABELS } from '@/lib/format';
import type { OrderSummary } from '@/lib/types';

export function statusBadge(status: string): string {
  if (status === 'DELIVERED') return 'badge badge-green';
  if (status === 'CANCELLED') return 'badge badge-red';
  return 'badge badge-blue';
}

/** GET /api/v1/orders: the user's own orders, newest first. */
export function OrdersList() {
  const [orders, setOrders] = useState<OrderSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setOrders((await api<{ orders: OrderSummary[] }>('orders?limit=50')).orders);
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load your orders.');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="page">
      <div className="page-inner">
        <div className="page-head">
          <h1>Your orders</h1>
          <button type="button" className="btn btn-sm" onClick={() => void load()}>
            Refresh
          </button>
        </div>
        {error ? (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        ) : orders === null ? (
          <div className="card list">
            {[0, 1, 2].map((i) => (
              <div key={i} style={{ padding: 16 }}>
                <div className="skeleton" style={{ height: 36 }} />
              </div>
            ))}
          </div>
        ) : orders.length === 0 ? (
          <div className="card empty">
            <div className="emoji" aria-hidden="true">
              🧾
            </div>
            <p style={{ fontWeight: 600, margin: '6px 0 0' }}>No orders yet</p>
            <p className="small" style={{ margin: '4px 0 12px' }}>
              Your orders will appear here once Genie places one.
            </p>
            <Link className="btn btn-primary" href="/">
              Chat with Genie
            </Link>
          </div>
        ) : (
          <ul className="card list" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {orders.map((o) => (
              <li key={o.orderId}>
                <Link className="order-row" href={`/orders/${o.orderId}`}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 700 }}>{o.restaurant.name}</div>
                    <div className="small muted">
                      {dateTime(o.placedAt)} · {o.items.reduce((n, i) => n + i.quantity, 0)} items
                    </div>
                  </div>
                  <div className="row" style={{ flexWrap: 'nowrap' }}>
                    <span style={{ fontWeight: 700 }}>{rupees(o.totalRupees)}</span>
                    <span className={statusBadge(o.status)}>
                      {STATUS_LABELS[o.status] ?? o.status}
                    </span>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
