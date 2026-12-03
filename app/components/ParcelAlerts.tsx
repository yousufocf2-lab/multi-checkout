// Parcel alerts for the delivery-day team: doubtful NDRs, RTOs that just started (last chance) and stuck parcels.
import { useFetcher, useSearchParams } from "@remix-run/react";
import { useEffect } from "react";
import { Icon } from "./Icons";

type A = {
  id: string; name: string; customer: string; phone: string; city: string; pin: string; cod: boolean; total: number; awb: string | null; courier: string | null;
  ship: string | null; ndrReason: string | null; ndrAt: string | null; flags: string[]; rtoStartedAt: string | null; scanAt: string | null; hub: string | null; attempts: number;
};
type Flip = { id: string; name: string; customer: string; phone: string; city: string; pin: string; total: number; cod: boolean; awb: string | null; now: string; raw: string | null; at: string; deliveredAt: string | null };
export type AlertData = { ndr: A[]; rto: A[]; stuck: A[]; flips: Flip[] };
type R = { ok: string | null; error: string | null };

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "—");
const ago = (iso: string | null) => { if (!iso) return ""; const d = Math.floor((Date.now() - new Date(iso).getTime()) / 86400_000); return d <= 0 ? "today" : `${d} day${d === 1 ? "" : "s"} ago`; };
const inr = (p: number) => `₹${Math.round(p / 100).toLocaleString("en-IN")}`;

function Card({ a, kind, onToast }: { a: A; kind: "ndr" | "rto" | "stuck"; onToast: (t: R) => void }) {
  const f = useFetcher<R>();
  useEffect(() => { if (f.state === "idle" && f.data) onToast(f.data); }, [f.state, f.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const busy = f.state !== "idle";
  const go = (intent: string) => f.submit({ intent, orderId: a.id }, { method: "post" });
  const tel = a.phone.replace(/\D/g, "").slice(-10);
  return (
    <li className={`rounded-xl bg-white p-4 shadow-[0_1px_2px_rgba(0,0,0,.05)] ring-1 ring-black/[.07] ${busy ? "opacity-60" : ""}`} data-ofd-busy={busy || undefined}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[14px] font-semibold">{a.name} · {a.customer || "Customer"}</p>
          <p className="text-[12px] text-ink-soft">{a.city} {a.pin} · {a.cod ? "COD" : "Prepaid"} {inr(a.total)} · <span className="font-mono">{a.awb}</span></p>
        </div>
        {tel && <a href={`tel:${tel}`} className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#0B5D4B] px-3 text-[13px] font-semibold text-white"><Icon name="phone" className="h-4 w-4" />{tel}</a>}
      </div>
      {kind === "ndr" && (
        <div className="mt-2.5 space-y-1.5">
          <p className="text-[12.5px]"><span className="font-medium text-[#b54708]">{a.ndrReason || "Delivery failed"}</span> <span className="text-ink-faint">· {when(a.ndrAt)}{a.attempts > 1 ? ` · attempt ${a.attempts}` : ""}</span></p>
          <div className="flex flex-wrap gap-1.5">{a.flags.map((x) => <span key={x} className="rounded-full bg-[#fef3f2] px-2 py-0.5 text-[11px] font-medium text-[#b42318]">{x}</span>)}</div>
          <p className="text-[12px] text-ink-soft">Ask the customer: did the delivery agent come or call?</p>
          <div className="flex flex-wrap gap-2 pt-1">
            <button type="button" disabled={busy} onClick={() => go("alert-ndr-fake")} className="btn-primary h-9 px-3 text-[12.5px]">Nobody came · ticket + re-attempt</button>
            <button type="button" disabled={busy} onClick={() => go("alert-ndr-genuine")} className="btn-secondary h-9 px-3 text-[12.5px]">Agent did come</button>
          </div>
        </div>
      )}
      {kind === "rto" && (
        <div className="mt-2.5 space-y-1.5">
          <p className="text-[12.5px]"><span className="font-medium text-[#b42318]">RTO started</span> <span className="text-ink-faint">· {when(a.rtoStartedAt)}{a.ndrReason ? ` · last NDR: ${a.ndrReason}` : ""}</span></p>
          <p className="text-[12px] text-ink-soft">Last chance: ask if they still want the parcel.</p>
          <div className="flex flex-wrap gap-2 pt-1">
            <button type="button" disabled={busy} onClick={() => go("alert-rto-wants")} className="btn-primary h-9 px-3 text-[12.5px]">Wants it · ticket to stop RTO</button>
            <button type="button" disabled={busy} onClick={() => go("alert-rto-refused")} className="btn-secondary h-9 px-3 text-[12.5px]">Doesn't want it</button>
            <button type="button" disabled={busy} onClick={() => go("alert-rto-noanswer")} className="btn-secondary h-9 px-3 text-[12.5px]">No answer</button>
          </div>
        </div>
      )}
      {kind === "stuck" && (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
          <p className="text-[12.5px]"><span className="font-medium text-[#b54708]">No movement since {when(a.scanAt)}</span> <span className="text-ink-faint">({ago(a.scanAt)}){a.hub ? ` · ${a.hub}` : ""}</span></p>
          <button type="button" disabled={busy} onClick={() => go("alert-stuck")} className="btn-primary h-9 px-3 text-[12.5px]">Raise ticket</button>
        </div>
      )}
    </li>
  );
}


function FlipCard({ a, onToast }: { a: Flip; onToast: (t: R) => void }) {
  const f = useFetcher<R>();
  useEffect(() => { if (f.state === "idle" && f.data) onToast(f.data); }, [f.state, f.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const busy = f.state !== "idle";
  const tel = a.phone.replace(/\D/g, "").slice(-10);
  return (
    <li className={`rounded-xl bg-white p-4 shadow-[0_1px_2px_rgba(0,0,0,.05)] ring-1 ring-[#fda29b] ${busy ? "opacity-60" : ""}`} data-ofd-busy={busy || undefined}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[14px] font-semibold">{a.name} · {a.customer || "Customer"}</p>
          <p className="text-[12px] text-ink-soft">{a.city} {a.pin} · {a.cod ? "COD" : "Prepaid"} {inr(a.total)} · <span className="font-mono">{a.awb}</span></p>
        </div>
        {tel && <a href={`tel:${tel}`} className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#0B5D4B] px-3 text-[13px] font-semibold text-white"><Icon name="phone" className="h-4 w-4" />{tel}</a>}
      </div>
      <p className="mt-2 text-[12.5px]">Was <b className="text-[#067647]">Delivered</b>{a.deliveredAt ? ` on ${when(a.deliveredAt)}` : ""}, now <b className="text-[#b42318]">{a.now}</b>{a.raw ? <span className="text-ink-faint"> · {a.raw}</span> : null}</p>
      <p className="text-[12px] text-ink-soft">Ask the customer if they got it. Then raise it with the courier.</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" disabled={busy} onClick={() => f.submit({ intent: "alert-flip-ticket", orderId: a.id }, { method: "post" })} className="btn-primary h-9 px-3 text-[12.5px]">Raise ticket with courier</button>
        <button type="button" disabled={busy} onClick={() => f.submit({ intent: "alert-flip-seen", orderId: a.id }, { method: "post" })} className="btn-secondary h-9 px-3 text-[12.5px]">Checked, close</button>
      </div>
    </li>
  );
}

type Tab = "flips" | "rto" | "ndr" | "stuck";
const TABS: { id: Tab; label: string; hint: string; tone: string }[] = [
  { id: "flips", label: "Delivered, then changed", hint: "The courier marked these delivered and later changed them, usually to RTO.", tone: "bg-[#d92d20]" },
  { id: "rto", label: "RTO just started", hint: "The courier is sending these back. A quick call can still save them.", tone: "bg-[#d92d20]" },
  { id: "ndr", label: "Doubtful NDR", hint: "These failed deliveries look fake from the courier's own scans. Check with the customer.", tone: "bg-[#f79009]" },
  { id: "stuck", label: "Stuck", hint: "No new scan for 4 days or more.", tone: "bg-[#667085]" },
];

export function ParcelAlerts({ data, onToast }: { data: AlertData; onToast: (t: R) => void }) {
  const count = (t: Tab) => data[t].length;
  // Opens on the first tab that has something; the choice is kept in the address (?at=) so a refresh stays put
  const [params, setParams] = useSearchParams();
  const asked = params.get("at") as Tab | null;
  const tab: Tab = asked && TABS.some((x) => x.id === asked) ? asked : TABS.find((x) => count(x.id) > 0)?.id ?? "rto";
  const cur = TABS.find((x) => x.id === tab)!;
  const pick = (t: Tab) => { const q = new URLSearchParams(params); q.set("at", t); setParams(q, { replace: true, preventScrollReset: true }); };
  return (
    <div className="space-y-4">
      <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1" role="tablist" aria-label="Parcel alerts">
        {TABS.map((x) => {
          const n = count(x.id), on = x.id === tab;
          return (
            <button key={x.id} type="button" role="tab" aria-selected={on} onClick={() => pick(x.id)}
              className={`flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full px-3.5 py-1.5 text-[13px] font-semibold ring-1 transition ${on ? "bg-ink text-white ring-ink" : "bg-white text-ink-soft ring-black/[.08] hover:text-ink"}`}>
              {x.label}
              <span className={`min-w-[20px] rounded-full px-1.5 text-center text-[11px] leading-[18px] ${n ? (on ? "bg-white/20 text-white" : `${x.tone} text-white`) : on ? "bg-white/20" : "bg-black/[.06] text-ink-faint"}`}>{n}</span>
            </button>
          );
        })}
      </div>
      <p className="text-[12.5px] text-ink-soft">{cur.hint}</p>
      {count(tab) === 0 ? <p className="rounded-xl bg-white px-4 py-8 text-center text-[13px] text-ink-faint ring-1 ring-black/[.06]">Nothing here right now.</p>
        : tab === "flips" ? <ul className="grid gap-2.5 lg:grid-cols-2">{data.flips.map((a) => <FlipCard key={a.id} a={a} onToast={onToast} />)}</ul>
          : <ul className="grid gap-2.5 lg:grid-cols-2">{data[tab].map((a) => <Card key={a.id} a={a} kind={tab} onToast={onToast} />)}</ul>}
    </div>
  );
}
