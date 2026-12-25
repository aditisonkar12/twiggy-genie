'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { Dialog } from '@/components/dialog';
import { useCart } from '@/lib/cart/cart-context';
import { ApiError, api } from '@/lib/client/http';
import { dateTime, LIFECYCLE, rupees, STATUS_LABELS } from '@/lib/format';
import type { OrderSummary } from '@/lib/types';
import { statusBadge } from './orders-list';

const REFRESH_MS = 30_000;

/**
 * GET /api/v1/orders/:id/track. Shows exactly the stored status and history;
 * the timeline marks a step done only if the backend reports it. While the
 * order is not final the status is re-read every 30 s (the existing tracking
 * endpoint; there is no push channel for order status).
 */
export function OrderDetail({ orderId }: { orderId: string }) {
  const cart = useCart();
  const [order, setOrder] = useState<OrderSummary | null>(null);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setOrder(await api<OrderSummary>(`orders/${orderId}/track`));
      setUpdatedAt(new Date());
      setError(null);
    } catch (e) {
      setError(
        e instanceof ApiError
          ? { code: e.code, message: e.message }
          : { code: 'ERROR', message: 'Could not load this order.' },
      );
    }
  }, [orderId]);

  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!order || order.isTerminal) return;
    const t = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(t);
  }, [order, load]);

  async function cancel() {
    setCancelling(true);
    setCancelError(null);
    try {
      setOrder(
        await api<OrderSummary>(`orders/${orderId}/cancel`, {
          method: 'POST',
          body: reason.trim() ? { reason: reason.trim() } : {},
        }),
      );
      setCancelOpen(false);
      void cart.refresh();
    } catch (e) {
      setCancelError(
        e instanceof ApiError && e.code === 'ORDER_NOT_CANCELLABLE'
          ? 'This order can no longer be cancelled (only placed or accepted orders can).'
          : e instanceof ApiError
            ? e.message
            : 'Could not cancel the order.',
      );
      void load();
    } finally {
      setCancelling(false);
    }
  }

  if (error) {
    return (
      <div className="page">
        <div className="page-inner">
          <div className="alert alert-error" role="alert">
            {error.code === 'ORDER_NOT_FOUND' || error.code === 'NOT_FOUND'
              ? 'Order not found.'
              : error.message}
          </div>
          <Link href="/orders">← All orders</Link>
        </div>
      </div>
    );
  }
  if (!order) {
    return (
      <div className="page">
        <div className="page-inner">
          <div className="skeleton" style={{ height: 120 }} />
          <div className="skeleton" style={{ height: 200 }} />
        </div>
      </div>
    );
  }

  const reached = new Set(order.history.map((h) => h.status));
  const cancelled = order.status === 'CANCELLED';
  return (
    <div className="page">
      <div className="page-inner">
        <Link href="/orders" className="small">
          ← All orders
        </Link>
        <div className="page-head">
          <div>
            <h1>{order.restaurant.name}</h1>
            <span className="small muted">
              Order {order.orderId} · placed {dateTime(order.placedAt)}
            </span>
          </div>
          <span
            className={statusBadge(order.status)}
            style={{ fontSize: 14 }}
            data-testid="order-status"
          >
            {STATUS_LABELS[order.status] ?? order.status}
          </span>
        </div>

        <section className="card section" aria-label="Order status">
          <div className="row-between">
            <h2>Status</h2>
            <div className="row">
              {updatedAt ? (
                <span className="small muted">Updated {updatedAt.toLocaleTimeString('en-IN')}</span>
              ) : null}
              <button type="button" className="btn btn-sm" onClick={() => void load()}>
                Refresh
              </button>
            </div>
          </div>
          <ol className="timeline">
            {(cancelled
              ? [...LIFECYCLE.filter((s) => reached.has(s)), 'CANCELLED' as const]
              : LIFECYCLE
            ).map((s) => {
              const event = [...order.history].reverse().find((h) => h.status === s);
              const state =
                s === 'CANCELLED'
                  ? 'cancelled'
                  : s === order.status
                    ? 'current'
                    : reached.has(s)
                      ? 'done'
                      : '';
              return (
                <li key={s}>
                  <span className={`dot ${state}`} aria-hidden="true" />
                  <div>
                    <div
                      style={{
                        fontWeight: state ? 700 : 400,
                        color: state ? undefined : 'var(--text-3)',
                      }}
                    >
                      {STATUS_LABELS[s]}
                    </div>
                    {event ? (
                      <div className="small muted">
                        {dateTime(event.occurredAt)}
                        {event.note ? ` · ${event.note}` : ''}
                      </div>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ol>
          {order.eta && !order.isTerminal ? (
            <span className="small muted">
              Estimated delivery about {order.eta.totalMinutes} minutes after placing (an estimate,
              not live tracking).
            </span>
          ) : null}
          {order.cancellable ? (
            <button
              type="button"
              className="btn btn-danger"
              style={{ alignSelf: 'flex-start' }}
              onClick={() => setCancelOpen(true)}
            >
              Cancel order
            </button>
          ) : !order.isTerminal ? (
            <span className="small muted">This order can no longer be cancelled.</span>
          ) : null}
        </section>

        <section className="card section" aria-label="Order summary">
          <h2>Summary</h2>
          <table className="line-items">
            <thead>
              <tr>
                <th>Item</th>
                <th className="num">Qty</th>
                <th className="num">Price</th>
                <th className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {order.items.map((i) => (
                <tr key={i.dishId}>
                  <td>{i.name}</td>
                  <td className="num">{i.quantity}</td>
                  <td className="num">{rupees(i.unitPriceRupees)}</td>
                  <td className="num">{rupees(i.lineTotalRupees)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="totals">
            <div className="row-between">
              <span className="muted">Subtotal</span>
              <span>{rupees(order.subtotalRupees)}</span>
            </div>
            <div className="row-between">
              <span className="muted">Delivery fee</span>
              <span>{order.deliveryFeePaise === 0 ? 'Free' : rupees(order.deliveryFeeRupees)}</span>
            </div>
            <div className="row-between total">
              <span>Total</span>
              <span>{rupees(order.totalRupees)}</span>
            </div>
          </div>
          <span className="small muted">
            Delivery to {order.delivery.label}
            {order.delivery.addressText ? ` — ${order.delivery.addressText}` : ''}
          </span>
        </section>
      </div>
      <Dialog
        open={cancelOpen}
        title="Cancel this order?"
        onClose={() => !cancelling && setCancelOpen(false)}
      >
        <p style={{ margin: 0 }}>
          {order.restaurant.name} · {rupees(order.totalRupees)}
        </p>
        <div className="field">
          <label htmlFor="cancel-reason">Reason (optional)</label>
          <input
            id="cancel-reason"
            className="input"
            maxLength={200}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
        {cancelError ? (
          <div className="alert alert-error small" role="alert">
            {cancelError}
          </div>
        ) : null}
        <div className="dialog-actions">
          <button
            type="button"
            className="btn"
            onClick={() => setCancelOpen(false)}
            disabled={cancelling}
          >
            Keep order
          </button>
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => void cancel()}
            disabled={cancelling}
          >
            {cancelling ? 'Cancelling…' : 'Cancel order'}
          </button>
        </div>
      </Dialog>
    </div>
  );
}
