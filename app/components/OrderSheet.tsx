import { Link } from "@remix-run/react";
import { useEffect } from "react";

const rp = (paise: number) => `₹${Math.round((paise || 0) / 100).toLocaleString("en-IN")}`;

export type SheetRow = { id: string; name: string; status: string | null; product: string; customer: string; city: string; paise: number; method: string; at: string | null; tag?: string | null };

/** A side sheet listing orders: number (opens the order), product, customer, price, status. */
export function OrderSheet({ title, note, rows, onClose, loading }: { title: string; note?: string; rows: SheetRow[]; onClose: () => void; loading?: boolean }) {
  useEffect(() => { const k = (e: KeyboardEvent) => e.key === "Escape" && onClose(); window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k); }, [onClose]);
  const st = (s: string | null) => s === "delivered" ? ["Delivered", "bg-[#ecfdf3] text-[#067647]"] : s === "rto" || s === "rto_transit" || s === "returned" ? ["RTO", "bg-[#fef3f2] text-[#b42318]"] : ["On the way", "bg-paper-sunk text-ink-soft"];
  const when = (iso: string | null) => iso ? new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "";
  const sum = rows.reduce((a, r) => a + (r.paise || 0), 0);
  return (
    <div className="fixed inset-0 z-[70] flex justify-end">
      <button type="button" aria-label="Close" onClick={onClose} className="pnl-dim absolute inset-0 bg-black/30" />
      <aside className="pnl-sheet relative flex h-full w-full max-w-[560px] flex-col bg-surface shadow-2xl" role="dialog" aria-label={title}>
        <div className="flex items-start justify-between gap-3 border-b border-rule px-5 py-3.5">
          <div className="min-w-0"><h2 className="text-[16px] font-semibold">{title}</h2>{!loading && <p className="text-[12px] text-ink-soft">{rows.length} order{rows.length === 1 ? "" : "s"} · {rp(sum)}</p>}{note && <p className="mt-1 text-[11.5px] text-ink-faint">{note}</p>}</div>
          <button type="button" onClick={onClose} aria-label="Close" className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-ink-soft transition hover:bg-paper hover:text-ink"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden><path d="M6 6l12 12M18 6 6 18" /></svg></button>
        </div>
        <ul className="flex-1 divide-y divide-rule overflow-y-auto">
          {rows.length === 0 && <li className="px-5 py-10 text-center text-[13px] text-ink-faint">{loading ? "Loading…" : "No orders"}</li>}
          {rows.map((o) => { const [label, tone] = st(o.status); return (
            <li key={o.id} className="px-5 py-3">
              <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2">
                  <Link to={`/dashboard/orders/${encodeURIComponent(o.id)}`} className="num truncate font-semibold text-[#005bd3] hover:underline">{o.name}</Link>
                  {o.tag && <span className="shrink-0 rounded bg-[#111827] px-1.5 py-0.5 text-[10px] font-bold text-white">{o.tag}</span>}
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${tone}`}>{label}</span>
                </span>
                <span className="num shrink-0 font-semibold">{rp(o.paise)}</span>
              </div>
              <p className="mt-0.5 text-[12.5px] text-ink">{o.product || "—"}</p>
              <p className="mt-0.5 truncate text-[11.5px] text-ink-faint">{[o.customer, o.city, o.method, when(o.at)].filter(Boolean).join(" · ")}</p>
            </li>
          ); })}
        </ul>
      </aside>
    </div>
  );
}
