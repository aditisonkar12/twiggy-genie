'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Dialog } from '@/components/dialog';
import type { Block } from '@/lib/chat/model';
import { ApiError, api } from '@/lib/client/http';
import { dateTime, rupees, STATUS_LABELS, time } from '@/lib/format';
import type { ApprovalResult, PreviewResult } from '@/lib/types';

/** Why a preview/approval can (not) be acted on right now. Computed by the chat from server state. */
export type Actionability =
  | { ok: true }
  | { ok: false; reason: 'superseded' | 'expired' | 'stale' | 'not_pending' | 'busy' | 'placed' };

const REASONS: Record<Exclude<Actionability, { ok: true }>['reason'], string> = {
  superseded: 'A newer preview replaced this one.',
  expired: 'This preview has expired. Ask Genie for a new preview.',
  stale: 'Your cart changed after this preview. Ask Genie for a new preview.',
  not_pending: 'This preview can no longer be used. Ask Genie for a new preview.',
  busy: 'Genie is replying…',
  placed: 'This preview was used to place an order.',
};

type PreviewBlock = Extract<Block, { kind: 'preview' }>;
type ApprovalBlock = Extract<Block, { kind: 'approval' }>;

function PreviewLines({ detail }: { detail: PreviewResult }) {
  return (
    <>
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
          {detail.items.map((i) => (
            <tr key={i.dishId}>
              <td>
                {i.name}
                {i.priceChangedSinceAdded ? (
                  <span className="badge badge-amber" style={{ marginLeft: 6 }}>
                    price changed
                  </span>
                ) : null}
              </td>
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
          <span>{rupees(detail.subtotalRupees)}</span>
        </div>
        <div className="row-between">
          <span className="muted">Delivery fee</span>
          <span>{detail.deliveryFeePaise === 0 ? 'Free' : rupees(detail.deliveryFeeRupees)}</span>
        </div>
        <div className="row-between total">
          <span>Total payable</span>
          <span>{rupees(detail.totalRupees)}</span>
        </div>
      </div>
      <div className="small muted">
        <div>
          Deliver to: <strong>{detail.delivery.label}</strong>
          {detail.delivery.addressText ? ` — ${detail.delivery.addressText}` : ''}
          {detail.delivery.kind === 'city_reference'
            ? ' (no saved address: city centre is used; add one in your profile)'
            : ''}
        </div>
        <div>
          Estimated delivery: about {detail.eta.totalMinutes} minutes (estimate, not live tracking)
        </div>
      </div>
      {detail.warnings.map((w) => (
        <div key={w.code + w.message} className="alert alert-warn small">
          {w.message}
        </div>
      ))}
    </>
  );
}

/**
 * The order preview. Reviewing is NOT placing: placement happens only when the
 * user presses the confirm button, which sends an explicit confirmation
 * message to Genie for THIS preview (the agent's policy and the backend still
 * check it). Above ₹2,000 there is no confirm button: approval comes first.
 */
export function PreviewCard({
  block,
  detail,
  restaurantName,
  actionable,
  onConfirm,
}: {
  block: PreviewBlock;
  detail: PreviewResult | undefined;
  restaurantName?: string;
  actionable: Actionability;
  onConfirm: () => void;
}) {
  return (
    <section
      className="card preview"
      aria-label="Order preview"
      data-confirmation={block.confirmationId}
    >
      <div className="row-between">
        <h3>
          Review your order
          {detail
            ? ` from ${detail.restaurant.name}`
            : restaurantName
              ? ` from ${restaurantName}`
              : ''}
        </h3>
        <span className="badge badge-accent">Not placed yet</span>
      </div>
      {detail ? (
        <PreviewLines detail={detail} />
      ) : (
        <div className="totals">
          <div className="row-between total">
            <span>Total payable</span>
            <span>{rupees(block.totalRupees)}</span>
          </div>
          <span className="small muted">Item details are in your cart panel.</span>
        </div>
      )}
      <span className="small muted">Valid until {time(block.expiresAt)}.</span>
      {block.requiresHighValueApproval ? (
        <div className="alert alert-warn small">
          This order is above ₹2,000, so it needs your separate approval before it can be placed.
        </div>
      ) : actionable.ok ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <span className="small">
            Pressing the button tells Genie to place exactly this order for{' '}
            <strong>{rupees(block.totalRupees)}</strong>.
          </span>
          <button type="button" className="btn btn-primary" onClick={onConfirm}>
            Confirm and place order · {rupees(block.totalRupees)}
          </button>
        </div>
      ) : (
        <span className="small muted">{REASONS[actionable.reason]}</span>
      )}
    </section>
  );
}

/** Explains approval-endpoint failures without suggesting the order exists. */
function approvalErrorText(e: unknown): string {
  if (!(e instanceof ApiError)) return 'Approval failed. Nothing was placed.';
  switch (e.code) {
    case 'CONFIRMATION_EXPIRED':
      return 'This preview expired before it was approved. Ask Genie for a new preview. Nothing was placed.';
    case 'CART_CHANGED':
    case 'PRICE_CHANGED':
    case 'ADDRESS_CHANGED':
    case 'RESTRICTIONS_CHANGED':
    case 'CONFIRMATION_INVALIDATED':
      return `${e.message} Ask Genie for a new preview. Nothing was placed.`;
    case 'CONFIRMATION_CONSUMED':
      return 'This preview was already used. Nothing new was placed.';
    case 'APPROVAL_NOT_REQUIRED':
      return 'This order does not need approval.';
    default:
      return `${e.message} Nothing was placed.`;
  }
}

/**
 * High-value approval (> ₹2,000). Nothing happens until the user presses
 * "Approve". Then: POST /api/v1/orders/approve-high-value { confirmationId }
 * (the existing endpoint; the backend records the approval for THIS
 * confirmation and THIS user). Only if the backend confirms it is Genie told,
 * with the confirmation ID, so it can place the order.
 */
export function ApprovalCard({
  block,
  detail,
  actionable,
  onApproved,
}: {
  block: ApprovalBlock;
  detail: PreviewResult | undefined;
  actionable: Actionability;
  onApproved: (confirmationId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function approve() {
    setPending(true);
    setError(null);
    try {
      const result = await api<ApprovalResult>('orders/approve-high-value', {
        method: 'POST',
        body: { confirmationId: block.confirmationId },
      });
      // Trust the backend's answer, not a local flag: it must confirm THIS amount.
      if (result.approved !== true || result.totalPaise !== block.totalPaise) {
        setError('The approval could not be verified. Nothing was placed.');
        return;
      }
      setOpen(false);
      onApproved(block.confirmationId);
    } catch (e) {
      setError(approvalErrorText(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="card preview approval" aria-label="Approval required">
      <div className="row-between">
        <h3>Approval required</h3>
        <span className="badge badge-amber">Above ₹2,000</span>
      </div>
      <p style={{ margin: 0 }}>
        This order totals <strong>{rupees(block.totalRupees)}</strong>, which is above the ₹
        {block.thresholdRupees.replace('.00', '')} limit. It can only be placed after you approve it
        here. Replying “yes” in the chat is not approval.
      </p>
      {actionable.ok ? (
        <button type="button" className="btn btn-primary" onClick={() => setOpen(true)}>
          Review and approve {rupees(block.totalRupees)}
        </button>
      ) : (
        <span className="small muted">{REASONS[actionable.reason]}</span>
      )}
      <Dialog
        open={open}
        title={`Approve a ${rupees(block.totalRupees)} order?`}
        onClose={() => !pending && setOpen(false)}
      >
        {detail ? (
          <PreviewLines detail={detail} />
        ) : (
          <p style={{ margin: 0 }}>Total payable: {rupees(block.totalRupees)}</p>
        )}
        <div className="alert alert-warn small">
          Orders above ₹2,000 need this extra approval. Approving records it for this preview only
          (valid until {dateTime(block.expiresAt)}); Genie will then place the order.
        </div>
        {error ? (
          <div className="alert alert-error small" role="alert">
            {error}
          </div>
        ) : null}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={() => setOpen(false)} disabled={pending}>
            Not now
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void approve()}
            disabled={pending}
          >
            {pending ? 'Approving…' : `Approve and place ${rupees(block.totalRupees)} order`}
          </button>
        </div>
      </Dialog>
    </section>
  );
}

export function OrderPlacedCard({ block }: { block: Extract<Block, { kind: 'order' }> }) {
  return (
    <section className="card order-card" aria-label="Order placed">
      <div className="row-between">
        <h3 style={{ fontSize: 16 }}>✓ Order placed</h3>
        <span className="badge badge-green">{STATUS_LABELS[block.status] ?? block.status}</span>
      </div>
      <span className="small muted">
        Order {block.orderId}
        {block.totalRupees ? ` · ${rupees(block.totalRupees)}` : ''}
      </span>
      <Link
        className="btn btn-sm"
        href={`/orders/${block.orderId}`}
        style={{ alignSelf: 'flex-start' }}
      >
        Track order
      </Link>
    </section>
  );
}
