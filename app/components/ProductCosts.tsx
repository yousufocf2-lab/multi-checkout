// Purchase cost of one product, per variant, each from a date: add a new cost when the buying price changes;
// orders before that date keep the older cost.
import { useFetcher } from "@remix-run/react";
import { useState } from "react";

export type CostItem = {
  id: number; title: string; image: string | null; sold: number;
  variants: { id: number; title: string; sold: number; cost: number | null; history: { from: string; paise: number; own: boolean }[] }[];
};
const rp = (p: number) => `₹${(p / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const dmy = (s: string) => (s <= "2000-12-31" ? "start" : new Date(`${s}T00:00:00Z`).toLocaleDateString("en-IN", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" }));

export function ProductCostEditor({ item, action, today, compact }: { item: CostItem; action: string; today: string; compact?: boolean }) {
  const f = useFetcher<{ ok: string | null; error: string | null }>();
  const del = useFetcher();
  const multi = item.variants.length > 1;
  const [pick, setPick] = useState<string>("all");
  const target = pick === "all" ? item.variants : item.variants.filter((v) => String(v.id) === pick);
  const noneSet = target.every((v) => v.cost == null && !v.history.length);
  const [amount, setAmount] = useState("");
  const [from, setFrom] = useState(noneSet ? "2000-01-01" : today);
  return (
    <div className={compact ? "rounded-xl bg-paper px-3 py-2.5" : ""}>
      {compact && (
        <div className="mb-2 flex items-center gap-3">
          {item.image ? <img src={item.image} alt="" className="h-10 w-10 rounded-lg object-cover" /> : <span className="h-10 w-10 rounded-lg bg-paper-sunk" />}
          <span className="min-w-0 flex-1 text-[13px]"><span className="line-clamp-1 font-medium">{item.title}</span><span className="text-[11.5px] text-ink-faint">{item.sold} sold in 6 months</span></span>
        </div>
      )}
      <ul className="space-y-1.5">
        {item.variants.map((v) => (
          <li key={v.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px]">
            <span className="min-w-[110px] font-medium">{multi ? v.title || "Default" : "Cost"}</span>
            <span className={v.cost == null ? "font-medium text-[#b54708]" : "num font-semibold"}>{v.cost == null ? "Not set" : `${rp(v.cost)} now`}</span>
            {v.history.length > 0 && (
              <span className="flex flex-wrap gap-1">
                {v.history.map((h, i) => (
                  <span key={i} className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 text-[11px] text-ink-soft ring-1 ring-rule">
                    {rp(h.paise)} from {dmy(h.from)}
                    {h.own && <button type="button" aria-label="Remove" onClick={() => del.submit({ intent: "delete", variantIds: String(v.id), from: h.from }, { method: "post", action })} className="text-ink-faint hover:text-[#b42318]">×</button>}
                  </span>
                ))}
              </span>
            )}
            {multi && v.sold > 0 && <span className="text-[11px] text-ink-faint">{v.sold} sold</span>}
          </li>
        ))}
      </ul>
      {/* No <form> here: the editor also sits inside the product page's own form */}
      <div className="mt-2.5 flex flex-wrap items-end gap-2" onChange={(e) => e.stopPropagation()} onInput={(e) => e.stopPropagation()}>
        {multi && (
          <label className="text-[11px]"><span className="block text-ink-soft">Variant</span>
            <select value={pick} onChange={(e) => setPick(e.target.value)} className="input h-9 w-48">
              <option value="all">All variants</option>
              {item.variants.map((v) => <option key={v.id} value={v.id}>{v.title || "Default"}</option>)}
            </select></label>
        )}
        <label className="text-[11px]"><span className="block text-ink-soft">{noneSet ? "Purchase cost ₹" : "New cost ₹"}</span><input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" className="input h-9 w-28" /></label>
        <label className="text-[11px]"><span className="block text-ink-soft">From</span><input value={from} onChange={(e) => setFrom(e.target.value)} type="date" className="input h-9 w-36" /></label>
        <button type="button" className="btn-secondary h-9 px-3 text-[12.5px]" disabled={f.state !== "idle" || !amount.trim() || !from}
          onClick={() => { f.submit({ variantIds: target.map((v) => v.id).join(","), label: item.title, cost: amount, from }, { method: "post", action }); setAmount(""); }}>{f.state !== "idle" ? "Saving…" : "Save"}</button>
      </div>
      {f.state === "idle" && f.data && <p className={`mt-1 text-[12px] ${f.data.error ? "text-[#b42318]" : "text-[#067647]"}`}>{f.data.error ?? f.data.ok}</p>}
      {noneSet && <p className="mt-1 text-[11px] text-ink-faint">The first cost applies to all past orders. When the price changes later, add the new cost from the day it changes.</p>}
    </div>
  );
}
