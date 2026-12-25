'use client';

import { type ReactNode, useEffect, useId, useRef } from 'react';

/**
 * Modal dialog on the native <dialog> element: focus is trapped and returned
 * by the browser, Escape closes it (as a cancel, never as a confirmation).
 */
export function Dialog({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      if (typeof el.showModal === 'function') el.showModal();
      else el.setAttribute('open', '');
    }
    if (!open && el.open) {
      if (typeof el.close === 'function') el.close();
      else el.removeAttribute('open');
    }
  }, [open]);
  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      {open ? (
        <div className="dialog-body">
          <h2 id={titleId} style={{ fontSize: 18 }}>
            {title}
          </h2>
          {children}
        </div>
      ) : null}
    </dialog>
  );
}

export function Spinner({ label }: { label?: string }) {
  return (
    <span className="spinner" role="status">
      <span className="sr-only">{label ?? 'Loading'}</span>
    </span>
  );
}

export function VegMark({ type }: { type: string }) {
  const label = type === 'veg' ? 'Vegetarian' : type === 'egg' ? 'Contains egg' : 'Non-vegetarian';
  return <span className={`veg-mark ${type}`} role="img" aria-label={label} title={label} />;
}
