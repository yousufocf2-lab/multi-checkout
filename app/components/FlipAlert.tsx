// Red alert on every dashboard page when a parcel the courier marked Delivered changes to something else (usually RTO).
import { Link } from "@remix-run/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "./Icons";

type F = { id: string; name: string; customer: string; city: string; total: number; cod: boolean; awb: string | null; now: string; raw: string | null; at: string; deliveredAt: string | null; link: string };
const inr = (p: number) => "₹" + Math.round(p / 100).toLocaleString("en-IN");
const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

function chime() {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    [0, 0.2, 0.4].forEach((t) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 660;
      g.gain.setValueAtTime(0.0001, ctx.currentTime + t);
      g.gain.exponentialRampToValueAtTime(0.16, ctx.currentTime + t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + t + 0.15);
      o.connect(g).connect(ctx.destination); o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.16);
    });
    setTimeout(() => void ctx.close(), 800);
  } catch { /* sound blocked until the page is used */ }
}

export function FlipAlert() {
  const [items, setItems] = useState<F[]>([]);
  const [gone, setGone] = useState<Set<string>>(new Set());
  const heard = useRef<Set<string>>(new Set());
  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/parcel-flips", { credentials: "same-origin", headers: { Accept: "application/json" } });
      if (r.ok) setItems(((await r.json()) as { items: F[] }).items ?? []);
    } catch { /* offline */ }
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 60_000);
    window.addEventListener("focus", load);
    return () => { clearInterval(t); window.removeEventListener("focus", load); };
  }, [load]);
  const list = items.filter((i) => !gone.has(i.id));
  const top = list[0];
  useEffect(() => { if (top && !heard.current.has(top.id)) { heard.current.add(top.id); chime(); } }, [top]);
  if (!top) return null;
  const seen = (id: string) => {
    setGone((g) => new Set(g).add(id));
    const fd = new FormData(); fd.set("id", id);
    void fetch("/api/parcel-flips", { method: "POST", body: fd, credentials: "same-origin" });
  };
  return (
    <div role="alert" className="flip-pop fixed bottom-4 right-4 z-[70] w-[min(380px,calc(100vw-2rem))] overflow-hidden rounded-2xl bg-white shadow-[0_0_0_1px_rgba(217,45,32,.35),0_18px_40px_-12px_rgba(0,0,0,.35)]">
      <style>{`.flip-pop{animation:flipIn .35s cubic-bezier(.2,.9,.3,1.2)}@keyframes flipIn{from{transform:translateY(16px) scale(.97);opacity:0}to{transform:none;opacity:1}}`}</style>
      <div className="flex items-center gap-2 bg-[#d92d20] px-4 py-2 text-[12.5px] font-semibold text-white">
        <Icon name="alert" className="h-4 w-4" />Delivered parcel changed{list.length > 1 && <span className="ml-auto rounded-full bg-white/20 px-2 text-[11px]">+{list.length - 1} more</span>}
      </div>
      <div className="space-y-1.5 px-4 py-3">
        <p className="text-[14px] font-semibold">{top.name} · {top.customer || "Customer"}</p>
        <p className="text-[12.5px] text-ink-soft">{top.city} · {top.cod ? "COD" : "Prepaid"} {inr(top.total)}{top.awb && <> · <span className="font-mono">{top.awb}</span></>}</p>
        <p className="text-[12.5px]">Was <b className="text-[#067647]">Delivered</b>{top.deliveredAt ? ` (${when(top.deliveredAt)})` : ""}, now <b className="text-[#b42318]">{top.now}</b>{top.raw ? <span className="text-ink-faint"> · {top.raw}</span> : null}</p>
        <p className="text-[11.5px] text-ink-faint">Changed {when(top.at)}. Call the customer and raise it with the courier today.</p>
      </div>
      <div className="flex gap-2 border-t border-rule px-4 py-2.5">
        <Link to={top.link} onClick={() => seen(top.id)} className="btn-primary h-9 flex-1 justify-center text-[13px]">Open parcel alerts</Link>
        <button type="button" onClick={() => seen(top.id)} className="btn-secondary h-9 px-3 text-[13px]">Got it</button>
      </div>
    </div>
  );
}
