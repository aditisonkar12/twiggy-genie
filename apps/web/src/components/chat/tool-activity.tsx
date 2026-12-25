'use client';

import { Spinner } from '@/components/dialog';
import type { Block } from '@/lib/chat/model';
import { rupees, toolLabel } from '@/lib/format';

type ToolBlock = Extract<Block, { kind: 'tool' }>;

/** One tool call as reported by the agent: running -> ok / error / blocked (never shown done before the backend says so). */
export function ToolActivity({ block }: { block: ToolBlock }) {
  const icon =
    block.status === 'running' ? (
      <Spinner />
    ) : block.status === 'ok' ? (
      '✓'
    ) : block.status === 'blocked' ? (
      '⚠'
    ) : (
      '✕'
    );
  return (
    <div
      className={`tool tool-${block.status}`}
      role="status"
      aria-live="polite"
      data-tool={block.name}
      data-status={block.status}
    >
      <span className="tool-icon" aria-hidden="true">
        {icon}
      </span>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
        <span className="tool-title">{toolLabel(block.name, block.status)}</span>
        <span className="tool-detail">
          {summary(block)} <code>{block.name}</code>
        </span>
      </div>
    </div>
  );
}

function summary(b: ToolBlock): string {
  if (b.status === 'running') return 'In progress…';
  if (b.status === 'blocked') return `Genie’s safety check: ${b.message ?? b.code ?? ''}`;
  if (b.status === 'error')
    return b.message ? `${b.message}${b.code ? ` (${b.code})` : ''}` : (b.code ?? 'Failed');
  const d = (b.data ?? {}) as Record<string, unknown>;
  switch (b.name) {
    case 'search_restaurants':
      return typeof d.total === 'number' ? `${d.total} restaurants found.` : 'Done.';
    case 'get_menu':
      return Array.isArray(d.dishes) ? `${d.dishes.length} dishes.` : 'Done.';
    case 'add_to_cart':
    case 'view_cart':
      return typeof d.itemCount === 'number'
        ? `${d.itemCount} ${d.itemCount === 1 ? 'item' : 'items'} · ${rupees(String(d.totalRupees ?? ''))}.`
        : 'Done.';
    case 'place_order':
    case 'track_order':
    case 'cancel_order':
      return typeof d.status === 'string'
        ? `Status: ${d.status}.`
        : b.facts?.status
          ? `Status: ${String(b.facts.status)}.`
          : 'Done.';
    default:
      return 'Done.';
  }
}
