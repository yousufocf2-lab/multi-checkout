// Public parcel tracking on the store's website: progress line with dots (ordered → delivered) and the courier's scans.
import { Form, useLoaderData, useNavigation } from "@remix-run/react";
import type { ScanStep } from "~/lib/couriers/delhivery.server";
import { AccountShell, type StoreInfo } from "./StoreAccount";

type P = {
  name: string; at: string; items: { title: string; variant: string | null; image: string | null; qty: number }[];
  awb: string | null; courier: string | null; status: string | null; stage: number; cancelled: boolean;
  edd: string | null; deliveredAt: string | null; city: string; steps: ScanStep[]; courierUrl: string | null; live: boolean;
};
export type TrackData = { store: StoreInfo; q: string; parcels: P[]; error: string | null; searched: boolean };

const day = (iso: string) => new Date(iso).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short" });
const time = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const LABELS = ["Ordered", "Shipped", "On the way", "Out for delivery", "Delivered"];

function headline(p: P) {
  if (p.cancelled) return { t: "Order cancelled", tone: "text-[#b42318]" };
  if (p.status === "delivered") return { t: p.deliveredAt ? `Delivered on ${day(p.deliveredAt)}` : "Delivered", tone: "text-[#067647]" };
  if (p.status === "rto_transit" || p.status === "rto" || p.status === "returned") return { t: "Returning to the seller", tone: "text-[#b42318]" };
  if (p.status === "out_for_delivery") return { t: "Out for delivery today", tone: "text-[rgb(var(--brand))]" };
  if (p.status === "ndr") return { t: "Delivery attempt failed. The courier will try again.", tone: "text-[#b54708]" };
  if (!p.awb) return { t: "Order placed. Packing your parcel.", tone: "text-ink" };
  return { t: p.edd ? `Arriving by ${day(p.edd)}` : p.stage <= 1 ? "Shipped. Waiting for pickup." : "On the way", tone: "text-ink" };
}

function Line({ p }: { p: P }) {
  const lastPlace = p.steps.find((s) => s.place)?.place ?? "";
  const firstPlace = [...p.steps].reverse().find((s) => s.place)?.place ?? "";
  const sub = ["", firstPlace, p.stage === 2 ? lastPlace : "", p.stage >= 3 ? p.city : "", p.city];
  const bad = p.cancelled || p.status === "rto_transit" || p.status === "rto" || p.status === "returned";
  return (
    <div className="relative mt-5 px-1">
      <div className="absolute left-[10%] right-[10%] top-[9px] h-[3px] rounded bg-black/[.08]" />
      <div className={`absolute left-[10%] top-[9px] h-[3px] rounded ${bad ? "bg-[#d92d20]" : "bg-[rgb(var(--brand))]"}`} style={{ width: `${(Math.min(p.stage, 4) / 4) * 80}%` }} />
      <ol className="relative grid grid-cols-5">
        {LABELS.map((l, i) => {
          const done = i <= p.stage, now = i === p.stage && !bad && p.status !== "delivered";
          return (
            <li key={l} className="flex flex-col items-center text-center">
              <span className={`relative grid h-[21px] w-[21px] place-items-center rounded-full ring-4 ring-white ${done ? (bad ? "bg-[#d92d20]" : "bg-[rgb(var(--brand))]") : "bg-[#d0d5dd]"}`}>
                {now && <span className="absolute inset-0 animate-ping rounded-full bg-[rgb(var(--brand))] opacity-40" />}
                {done && <svg viewBox="0 0 16 16" className="h-3 w-3 text-white" fill="none" stroke="currentColor" strokeWidth="2.4"><path d="M3.5 8.5l3 3 6-7" /></svg>}
              </span>
              <span className={`mt-2 text-[11px] leading-tight sm:text-[12px] ${done ? "font-semibold text-ink" : "text-ink-faint"}`}>{l}</span>
              {done && sub[i] && <span className="mt-0.5 line-clamp-1 text-[10.5px] text-ink-soft sm:text-[11px]">{sub[i]}</span>}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function Parcel({ p }: { p: P }) {
  const h = headline(p);
  return (
    <section className="rounded-2xl bg-white p-5 shadow-[0_1px_2px_rgba(0,0,0,.05)] ring-1 ring-black/[.06] sm:p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className={`text-[19px] font-semibold tracking-tight ${h.tone}`}>{h.t}</p>
        <p className="text-[12px] text-ink-faint">Order {p.name} · {day(p.at)}</p>
      </div>
      {!p.cancelled && <Line p={p} />}
      <ul className="mt-5 space-y-2.5">
        {p.items.map((it, i) => (
          <li key={i} className="flex items-center gap-3">
            {it.image ? <img src={it.image} alt="" className="h-12 w-12 rounded-lg object-cover ring-1 ring-black/[.06]" /> : <span className="h-12 w-12 rounded-lg bg-[#f2f4f7]" />}
            <span className="min-w-0 flex-1 text-[13.5px]"><span className="line-clamp-1 font-medium">{it.title}</span>{it.variant && <span className="block text-[12px] text-ink-faint">{it.variant}</span>}</span>
            {it.qty > 1 && <span className="text-[12px] text-ink-soft">× {it.qty}</span>}
          </li>
        ))}
      </ul>
      {p.steps.length > 0 && (
        <details className="group mt-5 border-t border-black/[.06] pt-4" open={p.steps.length <= 6}>
          <summary className="cursor-pointer list-none text-[13px] font-semibold text-ink-soft hover:text-ink">Tracking history <span className="font-normal text-ink-faint">({p.steps.length} updates)</span></summary>
          <ol className="mt-3 space-y-0">
            {p.steps.map((s, i) => (
              <li key={i} className="relative flex gap-3 pb-4 last:pb-0">
                <span className="relative flex w-3 flex-col items-center">
                  <span className={`mt-1 h-2.5 w-2.5 rounded-full ${i === 0 ? "bg-[rgb(var(--brand))]" : "bg-[#d0d5dd]"}`} />
                  {i < p.steps.length - 1 && <span className="mt-1 w-px flex-1 bg-black/[.08]" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className={`block text-[13px] ${i === 0 ? "font-semibold" : "font-medium text-ink-soft"}`}>{s.note || s.status}</span>
                  <span className="block text-[11.5px] text-ink-faint">{[s.place, s.at ? time(s.at) : null].filter(Boolean).join(" · ")}</span>
                </span>
              </li>
            ))}
          </ol>
        </details>
      )}
      {p.awb && (
        <p className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-black/[.06] pt-3 text-[12px] text-ink-faint">
          <span>{p.courier ? `${p.courier.replace(/^./, (c) => c.toUpperCase())} · ` : ""}AWB <span className="font-mono">{p.awb}</span></span>
          {!p.live && p.courierUrl && <a href={p.courierUrl} target="_blank" rel="noreferrer" className="font-medium text-[rgb(var(--brand))] hover:underline">Courier tracking ↗</a>}
        </p>
      )}
    </section>
  );
}

export function TrackPage() {
  const d = useLoaderData<TrackData>();
  const nav = useNavigation();
  return (
    <AccountShell store={d.store} wide>
      <div className="mx-auto max-w-2xl space-y-5">
        <div>
          <h1 className="text-[24px] font-semibold tracking-tight">Track your order</h1>
          <p className="mt-1 text-[13.5px] text-ink-soft">Enter the mobile number you ordered with, or the tracking number (AWB).</p>
        </div>
        <Form method="get" className="flex gap-2">
          <input name="q" defaultValue={d.q} inputMode="numeric" autoComplete="tel" placeholder="Mobile number or AWB" required
            className="h-12 min-w-0 flex-1 rounded-xl border border-black/[.12] bg-white px-4 text-[16px] outline-none focus:border-[rgb(var(--brand))] focus:ring-2 focus:ring-[rgb(var(--brand)/.2)]" />
          <button type="submit" className="h-12 shrink-0 rounded-xl bg-[rgb(var(--btn))] px-5 text-[14px] font-semibold text-white disabled:opacity-60" disabled={nav.state !== "idle"}>{nav.state !== "idle" ? "Finding…" : "Track"}</button>
        </Form>
        {d.error && <p className="rounded-xl bg-red-50 px-4 py-3 text-[13px] text-[#b42318]" role="alert">{d.error}</p>}
        {d.searched && !d.error && d.parcels.length === 0 && <p className="rounded-xl bg-white px-4 py-6 text-center text-[13.5px] text-ink-soft ring-1 ring-black/[.06]">No orders found. Check the number and try again.</p>}
        {d.parcels.map((p) => <Parcel key={`${p.name}-${p.awb}`} p={p} />)}
      </div>
    </AccountShell>
  );
}
