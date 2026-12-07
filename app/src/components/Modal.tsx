import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * The mockup's modal: a scrim and a dialog. Escape or a tap on the scrim closes it.
 * Rendered in a portal at body level (2026-12-04): inside the market page's side column (position: sticky, its own
 * stacking context) the scrim's z-index only counted within that column, and the POW Map thumbnail further down the
 * page was drawn over "Check your bet". At body level the scrim sits above everything on the page.
 */
export function Modal({ children, onClose, label }: { children: ReactNode; onClose: () => void; label: string }) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => setHost(document.body), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  if (!host) return null;
  return createPortal(
    <div
      className="scrim"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal" role="dialog" aria-modal="true" aria-label={label}>
        {children}
      </div>
    </div>,
    host,
  );
}
