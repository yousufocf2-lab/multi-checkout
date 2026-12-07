// Alert: a customer asked Wai to change the delivery address. Opens the order with the chat and the suggested change.
import { Link, useLocation } from "@remix-run/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "~/components/Icons";

type Item = { id: string; name: string; customer: string; city: string; total: number; text: string; at: string; link: string };

export function AddressAlert() {
  const [items, setItems] = useState<Item[]>([]);
  const [small, setSmall] = useState(false);
  const seen = useRef<string | null>(null);
  const loc = useLocation();
  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/address-requests", { credentials: "same-origin", headers: { Accept: "application/json" } });
      if (r.ok) setItems(((await r.json()) as { items: Item[] }).items ?? []);
    } catch { /* offline */ }
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 30_000);
    window.addEventListener("focus", load);
    return () => { clearInterval(t); window.removeEventListener("focus", load); };
  }, [load, loc.pathname]);
  const top = items[0] ?? null;
  useEffect(() => { if (top && top.id !== seen.current) setSmall(false); seen.current = top?.id ?? null; }, [top]);
  if (!top || loc.pathname.endsWith(`/address-request/${top.id}`)) return null;

  if (small) return (
    <button type="button" onClick={() => setSmall(false)}
      className="fixed bottom-[184px] right-3 z-[60] flex items-center gap-2 rounded-full bg-[#b54708] px-4 py-2.5 text-[13px] font-bold text-white shadow-[0_10px_30px_-8px_rgba(0,0,0,.5)] lg:bottom-40 lg:right-6">
      <Icon name="route" className="h-4 w-4" /> {items.length} address change{items.length === 1 ? "" : "s"}
    </button>
  );
  return (
    <div role="alertdialog" aria-label={`${top.customer} wants to change the address`}
      className="fixed inset-x-3 bottom-[184px] z-[60] mx-auto max-w-[400px] rounded-2xl bg-[#b54708] p-4 text-white shadow-[0_18px_40px_-12px_rgba(0,0,0,.55)] lg:inset-x-auto lg:bottom-40 lg:right-6 lg:w-[380px]">
      <div className="flex items-center gap-2">
        <Icon name="route" className="h-4 w-4" />
        <b className="text-[12px] uppercase tracking-wide">Address change</b>
        {items.length > 1 && <span className="ml-auto rounded-md bg-black/20 px-1.5 py-0.5 text-[11.5px] font-semibold">+{items.length - 1} more</span>}
        <button type="button" onClick={() => setSmall(true)} className={`${items.length > 1 ? "" : "ml-auto "}rounded-md p-1 hover:bg-black/15`} aria-label="Make it small"><Icon name="minus" className="h-4 w-4" /></button>
      </div>
      <p className="mt-2 text-[17px] font-bold leading-tight">{top.name} · {top.customer}</p>
      {top.city && <p className="mt-0.5 text-[12.5px] text-white/85">{top.city}</p>}
      {top.text && <p className="mt-2 line-clamp-2 rounded-lg bg-white/15 px-2.5 py-1.5 text-[13px]">“{top.text}”</p>}
      <Link to={top.link} className="mt-3 flex h-10 items-center justify-center gap-2 rounded-lg bg-white text-[13.5px] font-semibold text-[#b54708]">
        <Icon name="arrow" className="h-4 w-4" /> Open and update
      </Link>
    </div>
  );
}
