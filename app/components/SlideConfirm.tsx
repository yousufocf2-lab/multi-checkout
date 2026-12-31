// "Slide to confirm" for the caller's order card: a tap does nothing, so an order can't be confirmed by accident.
import { useEffect, useRef, useState } from "react";
import { Icon } from "~/components/Icons";

const KNOB = 40; // px, the round handle

export function SlideConfirm({ disabled, onConfirm }: { disabled: boolean; onConfirm: () => void }) {
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; max: number } | null>(null);
  const [x, setX] = useState(0);
  const [hint, setHint] = useState(false); // tapped, or Enter pressed once
  useEffect(() => { if (!hint) return; const t = setTimeout(() => setHint(false), 2500); return () => clearTimeout(t); }, [hint]);
  useEffect(() => { if (!disabled) setX(0); }, [disabled]);
  const move = (clientX: number) => { const d = drag.current; return d ? Math.max(0, Math.min(d.max, clientX - d.x)) : 0; };
  const end = (clientX: number) => {
    const d = drag.current; if (!d) return;
    const at = move(clientX);
    drag.current = null;
    if (at >= d.max * 0.9) { setX(d.max); onConfirm(); return; }
    if (at < 6) setHint(true);
    setX(0);
  };
  return (
    <div ref={track} className={`relative h-12 select-none overflow-hidden rounded-xl bg-[#e3f1ea] shadow-[inset_0_0_0_1px_#b9dccb] ${disabled ? "opacity-60" : ""}`}
      onTouchStart={(e) => e.stopPropagation()} onTouchMove={(e) => e.stopPropagation()} onTouchEnd={(e) => e.stopPropagation()}>
      <span aria-hidden="true" className="absolute inset-y-0 left-0 rounded-xl bg-[#1f8f5f]/25" style={{ width: x + KNOB + 8, opacity: x ? 1 : 0 }} />
      <span className="pointer-events-none absolute inset-0 flex items-center justify-center pl-10 text-[13.5px] font-semibold text-[#1f6f4a]">{hint ? "Slide it all the way →" : "Slide to confirm"}</span>
      <button type="button" disabled={disabled} aria-label="Slide to confirm the order (keyboard: press Enter twice)"
        className="absolute left-1 top-1 flex h-10 w-10 cursor-grab touch-none items-center justify-center rounded-[10px] bg-[#1f8f5f] text-white shadow active:cursor-grabbing"
        style={{ transform: `translateX(${x}px)`, transition: drag.current ? "none" : "transform .2s ease-out" }}
        onPointerDown={(e) => {
          if (disabled || e.button !== 0 || !track.current) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, max: track.current.clientWidth - KNOB - 8 };
        }}
        onPointerMove={(e) => { if (drag.current) setX(move(e.clientX)); }}
        onPointerUp={(e) => end(e.clientX)}
        onPointerCancel={() => { drag.current = null; setX(0); }}
        onKeyDown={(e) => { if (e.key !== "Enter" || e.repeat) return; e.preventDefault(); if (hint) { setHint(false); onConfirm(); } else setHint(true); }}>
        <Icon name="chevron" className="h-5 w-5 -rotate-90" />
      </button>
    </div>
  );
}

/** Minutes left to undo, counting down on its own. 0 = over. */
export function useMinutesLeft(until: string | null | undefined) {
  const left = () => (until ? Math.max(0, Math.ceil((Date.parse(until) - Date.now()) / 60_000)) : 0);
  const [n, setN] = useState(left);
  useEffect(() => { setN(left()); if (!until) return; const t = setInterval(() => setN(left()), 5000); return () => clearInterval(t); }, [until]); // eslint-disable-line react-hooks/exhaustive-deps
  return n;
}
