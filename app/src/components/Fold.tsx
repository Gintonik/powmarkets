"use client";
// A panel that can be folded. Open by default on wide screens, closed on phones.
import { useEffect, useRef, useState, type ReactNode } from "react";

/**
 * `lazy` (2026-12-04, first-load speed): the body renders only once the panel is open AND has come near the screen,
 * and stays after that. Charts use it, so a phone (folded by default) or a long page does no chart work up front.
 */
export function Fold({ title, children, className = "", lazy = false }: { title: ReactNode; children: ReactNode; className?: string; lazy?: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDetailsElement>(null);
  const [seen, setSeen] = useState(!lazy);
  useEffect(() => {
    if (seen || !open) return;
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setSeen(true);
      return;
    }
    const io = new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting)) {
        setSeen(true);
        io.disconnect();
      }
    }, { rootMargin: "200px" });
    io.observe(el);
    return () => io.disconnect();
  }, [open, seen]);
  useEffect(() => {
    try {
      setOpen(window.matchMedia("(min-width: 760px)").matches);
    } catch {
      setOpen(true);
    }
  }, []);
  return (
    <details ref={ref} className={`panel fold ${className}`} open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>
        <h2>{title}</h2>
      </summary>
      {seen ? children : <div className="fold-wait" aria-hidden="true" />}
    </details>
  );
}
