// Pull down to refresh (phones), only on Home, Orders, Shipments, P&L and Live view. Also refreshes those pages by itself when a
// new order comes in (the live alerts tell it) and when the app / tab comes back to the front.
import { useLocation, useRevalidator } from "@remix-run/react";
import { useEffect, useRef, useState } from "react";

const PAGES = /^\/dashboard\/?$|^\/dashboard\/orders\/?$|^\/store\/[^/]+\/?$|^\/store\/[^/]+\/(orders|live|logistics|remittance)\/?$/;
const isLive = (p: string) => /^\/store\/[^/]+\/live\/?$/.test(p);
const LIMIT = 70; // px to pull before it refreshes

/** Whether the touch started inside something that scrolls by itself and isn't at its top. */
function innerScrolled(el: EventTarget | null) {
  let n = el as HTMLElement | null;
  // The globe, maps and charts use dragging themselves
  if (n?.closest?.("canvas, [data-no-pull]")) return true;
  const svg = n?.closest?.("svg");
  if (svg && svg.getBoundingClientRect().width > 160) return true; // a chart or map, not an icon
  while (n && n !== document.body) {
    const s = getComputedStyle(n);
    if (/(auto|scroll)/.test(s.overflowY) && n.scrollHeight > n.clientHeight && n.scrollTop > 0) return true;
    n = n.parentElement;
  }
  return false;
}

export function PullToRefresh() {
  const { pathname } = useLocation();
  const rv = useRevalidator();
  const on = PAGES.test(pathname);
  const [pull, setPull] = useState(0);
  const [busy, setBusy] = useState(false);
  const start = useRef<number | null>(null);
  const pullRef = useRef(0);

  const refresh = () => {
    setBusy(true);
    if (isLive(location.pathname)) { window.dispatchEvent(new Event("gp:refresh")); setTimeout(() => setBusy(false), 700); return; }
    rv.revalidate();
  };
  useEffect(() => { if (rv.state === "idle" && busy) { const t = setTimeout(() => setBusy(false), 250); return () => clearTimeout(t); } }, [rv.state, busy]);

  // New order seen by the live alerts, or the app / tab is back: refresh quietly
  useEffect(() => {
    if (!on) return;
    let last = 0;
    const quiet = () => { if (Date.now() - last < 5000 || isLive(location.pathname)) return; last = Date.now(); rv.revalidate(); };
    const vis = () => { if (document.visibilityState === "visible") quiet(); };
    window.addEventListener("gp:new-order", quiet);
    document.addEventListener("visibilitychange", vis);
    return () => { window.removeEventListener("gp:new-order", quiet); document.removeEventListener("visibilitychange", vis); };
  }, [on, rv]);

  useEffect(() => {
    if (!on) return;
    const down = (e: TouchEvent) => { start.current = window.scrollY <= 0 && e.touches.length === 1 && !innerScrolled(e.target) ? e.touches[0].clientY : null; };
    const move = (e: TouchEvent) => {
      if (start.current == null) return;
      const d = e.touches[0].clientY - start.current;
      if (d <= 0 || window.scrollY > 0) { pullRef.current = 0; setPull(0); return; }
      const v = Math.min(120, d * 0.5);
      pullRef.current = v; setPull(v);
    };
    const up = () => {
      if (start.current != null && pullRef.current >= LIMIT * 0.75) refresh();
      start.current = null; pullRef.current = 0; setPull(0);
    };
    window.addEventListener("touchstart", down, { passive: true });
    window.addEventListener("touchmove", move, { passive: true });
    window.addEventListener("touchend", up);
    window.addEventListener("touchcancel", up);
    return () => {
      window.removeEventListener("touchstart", down); window.removeEventListener("touchmove", move);
      window.removeEventListener("touchend", up); window.removeEventListener("touchcancel", up);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on]);

  if (!on || (!pull && !busy)) return null;
  const ready = pull >= LIMIT * 0.75;
  return (
    <div className="pointer-events-none fixed inset-x-0 top-0 z-[60] flex justify-center" style={{ transform: `translateY(${busy ? 64 : pull}px)`, transition: pull ? "none" : "transform .2s" }}>
      <div className="-mt-10 flex h-10 w-10 items-center justify-center rounded-full bg-white shadow-lg ring-1 ring-black/5">
        <svg viewBox="0 0 24 24" className={`h-5 w-5 text-pine ${busy ? "animate-spin" : ""}`} style={busy ? undefined : { transform: `rotate(${pull * 3}deg)`, opacity: ready ? 1 : 0.5 }} fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
          <path d="M20 12a8 8 0 1 1-2.34-5.66" /><path d="M20 4v5h-5" />
        </svg>
      </div>
    </div>
  );
}
