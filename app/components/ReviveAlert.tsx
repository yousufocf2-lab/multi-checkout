// Red alert: a customer whose order was cancelled on a call wants it after all (Wai sent it back to this caller).
// Opens just that customer's chat, where the caller can reply and bring the order back.
import { Link, useLocation } from "@remix-run/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "~/components/Icons";

type Item = { id: string; name: string; customer: string; city: string; total: number; items: string; message: string; at: string; link: string };
const inr = (paise: number) => "₹" + Math.round(paise / 100).toLocaleString("en-IN");

function siren() {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    [0, 0.22, 0.44].forEach((t, i) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = "square"; o.frequency.value = i % 2 ? 660 : 990;
      g.gain.setValueAtTime(0.0001, ctx.currentTime + t);
      g.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + t + 0.2);
      o.connect(g).connect(ctx.destination); o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.21);
    });
    setTimeout(() => void ctx.close(), 900);
  } catch { /* sound blocked until the page is used */ }
}

export function ReviveAlert() {
  const [items, setItems] = useState<Item[]>([]);
  const [small, setSmall] = useState(false);
  const seen = useRef<string | null>(null);
  const loc = useLocation();
  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/revives", { credentials: "same-origin", headers: { Accept: "application/json" } });
      if (r.ok) setItems(((await r.json()) as { items: Item[] }).items ?? []);
    } catch { /* offline */ }
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 20_000);
    window.addEventListener("focus", load);
    return () => { clearInterval(t); window.removeEventListener("focus", load); };
  }, [load, loc.pathname]);
  const top = items[0] ?? null;
  useEffect(() => { if (top && top.id !== seen.current) { setSmall(false); siren(); } seen.current = top?.id ?? null; }, [top]);
  if (!top || loc.pathname.endsWith(`/revive/${top.id}`)) return null;

  if (small) return (
    <button type="button" onClick={() => setSmall(false)}
      className="fixed bottom-[136px] right-3 z-[61] flex items-center gap-2 rounded-full bg-[#d92d20] px-4 py-2.5 text-[13px] font-bold text-white shadow-[0_10px_30px_-8px_rgba(0,0,0,.5)] lg:bottom-24 lg:right-6">
      <span className="h-2 w-2 animate-ping rounded-full bg-white" /> {items.length} customer{items.length === 1 ? "" : "s"} want{items.length === 1 ? "s" : ""} the order back
    </button>
  );
  return (
    <div role="alertdialog" aria-live="assertive" aria-label={`${top.customer} wants the order back`}
      className="fixed inset-x-3 bottom-[136px] z-[61] mx-auto max-w-[400px] rounded-2xl bg-[#d92d20] p-4 text-white shadow-[0_18px_40px_-12px_rgba(0,0,0,.55)] ring-2 ring-black/10 lg:inset-x-auto lg:bottom-24 lg:right-6 lg:w-[380px]">
      <div className="flex items-center gap-2">
        <span className="relative flex h-2.5 w-2.5"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-white opacity-75" /><span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-white" /></span>
        <b className="text-[12px] uppercase tracking-wide">Wants the order back</b>
        {items.length > 1 && <span className="ml-auto rounded-md bg-black/20 px-1.5 py-0.5 text-[11.5px] font-semibold">+{items.length - 1} more</span>}
        <button type="button" onClick={() => setSmall(true)} className={`${items.length > 1 ? "" : "ml-auto "}rounded-md p-1 hover:bg-black/15`} aria-label="Make it small"><Icon name="minus" className="h-4 w-4" /></button>
      </div>
      <p className="mt-2 text-[17px] font-bold leading-tight">{top.customer}</p>
      <p className="mt-0.5 text-[12.5px] text-white/85">{top.name}{top.city ? ` · ${top.city}` : ""} · {inr(top.total)} COD · you cancelled it on a call</p>
      {top.items && <p className="mt-1 line-clamp-1 text-[12.5px] text-white/85">{top.items}</p>}
      {top.message && <p className="mt-2 line-clamp-2 rounded-lg bg-white/15 px-2.5 py-1.5 text-[13px]">“{top.message}”</p>}
      <Link to={top.link} className="mt-3 flex h-10 items-center justify-center gap-2 rounded-lg bg-white text-[13.5px] font-semibold text-[#b42318]">
        <Icon name="chat" className="h-4 w-4" /> Open chat
      </Link>
    </div>
  );
}
