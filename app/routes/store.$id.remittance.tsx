// Shipping → P&L Analytics: what shipped orders cost (ads per shipped order, shipping / RTO, packing, salaries) and
// earned (delivered value), COD expected from the courier, and the delivered-value view (COD vs prepaid).
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { Link, useFetcher, useLoaderData, useSearchParams } from "@remix-run/react";
import { useState } from "react";
import { and, eq } from "drizzle-orm";
import { db, stores, teamMembers } from "~/db.server";
import { isPrincipal } from "~/lib/auth.server";
import { codIncoming, pnl } from "~/lib/pnl.server";
import { RevenueChart } from "~/components/charts";
import { Icon } from "~/components/Icons";
import { RangePicker } from "~/components/Overview";
import { PageHeader } from "~/components/ui";
import { requireStore, requireViewer } from "~/lib/auth.server";
import { rangeLabel, resolveRange } from "~/lib/dates";
import { PAY_FILTERS, type PayFilter } from "~/lib/remittance";
import { remittance } from "~/lib/remittance.server";

const COD = "#eb6834", PREPAID = "#0B5D4B";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  const url = new URL(request.url);
  if (!url.searchParams.get("range")) url.searchParams.set("range", "today");
  const range = resolveRange(url.searchParams, store.createdAt.toISOString().slice(0, 10));
  const p = url.searchParams.get("pay");
  const pay: PayFilter = p === "cod" || p === "prepaid" ? p : "all";
  const [rem, money, cod] = await Promise.all([remittance(store.id, range, pay), pnl(store, range), codIncoming(store)]);
  return json({ range, pay, label: rangeLabel(range), ...rem, pnl: money, cod, owner: isPrincipal(viewer) });
}

export async function action({ request, params }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  if (!isPrincipal(viewer)) return json({ ok: null, error: "Only the store owner can change this." }, { status: 403 });
  const fd = await request.formData();
  const rs = (k: string) => { const v = Number(String(fd.get(k) ?? "").replace(/[,₹\s]/g, "")); return Number.isFinite(v) && v >= 0 && v < 10_000_000 ? Math.round(v * 100) : null; };
  if (fd.get("intent") === "settings") {
    const days = Number(fd.get("codDays"));
    await db.update(stores).set({ pnl: { ...(store.pnl ?? {}), packingPaise: rs("packing") ?? 0, codDays: Number.isInteger(days) && days >= 0 && days <= 30 ? days : 2 } }).where(eq(stores.id, store.id));
    return json({ ok: "Saved.", error: null });
  }
  if (fd.get("intent") === "salary" && store.ownerId) {
    await db.update(teamMembers).set({ salaryPaise: rs("salary"), incentivePaise: rs("incentive") })
      .where(and(eq(teamMembers.id, Number(fd.get("memberId"))), eq(teamMembers.ownerId, store.ownerId), eq(teamMembers.scope, "owner")));
    return json({ ok: "Salary saved.", error: null });
  }
  return json({ ok: null, error: "Unknown action" }, { status: 400 });
}

const inr = (v: number) => (v < 0 ? "−" : "") + "₹" + Math.abs(Math.round(v)).toLocaleString("en-IN");
const when = (iso: string) => new Date(iso).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });

export default function Remittance() {
  const d = useLoaderData<typeof loader>();
  const [params] = useSearchParams();
  const [showAll, setShowAll] = useState(false);
  const t = d.totals;
  const payHref = (id: string) => { const q = new URLSearchParams(params); id === "all" ? q.delete("pay") : q.set("pay", id); return `?${q}`; };
  const rows = showAll ? d.list : d.list.slice(0, 25);

  return (
    <div className="space-y-5">
      <PageHeader title="P&L Analytics" description="What every shipped order cost you and earned: ads, shipping, RTO, packing and salaries against delivered value." icon="rupee"
        actions={<RangePicker current={d.range} align="right" />} />

      <PnlOverview d={d} />
      <CodComing d={d} />
      {d.owner && <PnlSettings d={d} />}
      <PnlOrders d={d} />

      <h2 className="pt-2 text-[16px] font-semibold tracking-tight">Delivered value</h2>

      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex rounded-lg border border-rule-strong bg-surface p-0.5 shadow-sm" role="tablist" aria-label="Payment method">
          {PAY_FILTERS.map((f) => (
            <Link key={f.id} to={payHref(f.id)} preventScrollReset role="tab" aria-selected={d.pay === f.id}
              className={`rounded-md px-3 py-1.5 text-[13px] font-medium transition ${d.pay === f.id ? "bg-ink text-white" : "text-ink-soft hover:text-ink"}`}>{f.label}</Link>
          ))}
        </div>
        <span className="text-xs text-ink-faint">Delivered {d.label.toLowerCase()} · by delivery date</span>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card label="Total delivered value" value={inr(t.total)} sub={`${t.orders.toLocaleString("en-IN")} delivered orders`} accent="#1f2a37" />
        <Card label="COD to be remitted" value={inr(t.cod)} sub={`${t.codOrders.toLocaleString("en-IN")} COD orders${t.advance > 0 ? ` · ${inr(t.advance)} advance paid online` : ""}`} accent={COD} muted={d.pay === "prepaid"} />
        <Card label="Prepaid (paid online)" value={inr(t.prepaid)} sub={`${t.prepaidOrders.toLocaleString("en-IN")} prepaid orders`} accent={PREPAID} muted={d.pay === "cod"} />
        <Card label="Average delivered order" value={t.orders ? inr(t.total / t.orders) : "—"} sub={t.orders ? `COD share ${Math.round((t.cod / (t.total || 1)) * 100)}%` : "No delivered orders"} accent="#2a78d6" />
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <section className="panel p-5">
          <h2 className="mb-3 text-[15px] font-semibold">Delivered value over time</h2>
          {t.orders ? <RevenueChart buckets={d.buckets} showAds={false} /> : <Empty />}
        </section>

        <section className="panel p-5">
          <h2 className="mb-3 text-[15px] font-semibold">COD vs prepaid</h2>
          {t.orders ? <Donut cod={t.cod} prepaid={t.prepaid} codOrders={t.codOrders} prepaidOrders={t.prepaidOrders} /> : <Empty />}
        </section>
      </div>

      {d.couriers.length > 0 && (
        <section className="panel overflow-hidden">
          <h2 className="border-b border-rule px-5 py-3 text-[15px] font-semibold">By courier</h2>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-sm">
              <thead className="text-left text-xs text-ink-soft"><tr className="border-b border-rule">
                <th className="px-5 py-2.5 font-medium">Courier</th><th className="px-3 py-2.5 text-right font-medium">COD orders</th><th className="px-3 py-2.5 text-right font-medium">COD to remit</th>
                <th className="px-3 py-2.5 text-right font-medium">Prepaid orders</th><th className="px-3 py-2.5 text-right font-medium">Prepaid value</th><th className="px-5 py-2.5 font-medium">Share</th>
              </tr></thead>
              <tbody className="divide-y divide-rule">
                {d.couriers.map((c) => {
                  const share = t.total ? ((c.cod + c.prepaid) / t.total) * 100 : 0;
                  return (
                    <tr key={c.name}>
                      <td className="px-5 py-2.5 font-medium">{c.name}</td>
                      <td className="num px-3 py-2.5 text-right">{c.codOrders.toLocaleString("en-IN")}</td>
                      <td className="num px-3 py-2.5 text-right font-semibold">{inr(c.cod)}</td>
                      <td className="num px-3 py-2.5 text-right">{c.prepaidOrders.toLocaleString("en-IN")}</td>
                      <td className="num px-3 py-2.5 text-right">{inr(c.prepaid)}</td>
                      <td className="px-5 py-2.5"><div className="flex items-center gap-2"><div className="h-1.5 w-24 overflow-hidden rounded-full bg-paper-sunk"><div className="h-full rounded-full bg-ink" style={{ width: `${share}%` }} /></div><span className="num text-xs text-ink-soft">{Math.round(share)}%</span></div></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {d.list.length > 0 && (
        <section className="panel overflow-hidden">
          <div className="flex items-center justify-between border-b border-rule px-5 py-3">
            <h2 className="text-[15px] font-semibold">Delivered orders <span className="font-normal text-ink-faint">{d.listTotal.toLocaleString("en-IN")}</span></h2>
            {d.listTotal > d.list.length && <span className="text-xs text-ink-faint">Showing the latest {d.list.length}</span>}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-sm">
              <thead className="text-left text-xs text-ink-soft"><tr className="border-b border-rule">
                <th className="px-5 py-2.5 font-medium">Order</th><th className="px-3 py-2.5 font-medium">Delivered</th><th className="px-3 py-2.5 font-medium">Customer</th>
                <th className="px-3 py-2.5 font-medium">Courier · AWB</th><th className="px-3 py-2.5 font-medium">Payment</th><th className="px-5 py-2.5 text-right font-medium">Amount</th>
              </tr></thead>
              <tbody className="divide-y divide-rule">
                {rows.map((o) => (
                  <tr key={o.id} className="hover:bg-paper">
                    <td className="num px-5 py-2.5 font-medium">{o.name}</td>
                    <td className="px-3 py-2.5 text-ink-soft">{when(o.at)}</td>
                    <td className="px-3 py-2.5">{o.customer}<span className="block text-xs text-ink-faint">{o.city}</span></td>
                    <td className="px-3 py-2.5 text-ink-soft">{o.courier}{o.awb ? <span className="num block text-xs text-ink-faint">{o.awb}</span> : null}</td>
                    <td className="px-3 py-2.5"><span className="rounded-full px-2 py-0.5 text-[11px] font-semibold" style={{ background: o.method === "COD" ? "#fdf0ea" : "#e6f2ee", color: o.method === "COD" ? "#b0461a" : PREPAID }}>{o.method}</span></td>
                    <td className="num px-5 py-2.5 text-right font-semibold">{inr(o.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {d.list.length > 25 && (
            <button type="button" onClick={() => setShowAll((s) => !s)} className="w-full border-t border-rule py-2.5 text-sm font-medium text-ink-soft hover:bg-paper hover:text-ink">
              {showAll ? "Show less" : `Show all ${d.list.length}`}
            </button>
          )}
        </section>
      )}

      <p className="flex items-start gap-1.5 text-xs text-ink-faint"><Icon name="help" className="mt-px h-3.5 w-3.5 shrink-0" />
        Worked out from your orders' delivery status. Your courier's payout can differ by its fees, COD charges and payout cycle.</p>
    </div>
  );
}

type LD = ReturnType<typeof useLoaderData<typeof loader>>;
const rp = (p: number) => inr(p / 100);

/** Overview: totals, per shipped order, and a bar chart of where the money went. */
function PnlOverview({ d }: { d: LD }) {
  const p = d.pnl;
  const bars = [
    { l: "Delivered value", v: p.revenue, c: "#0B5D4B" },
    { l: "Ads", v: -p.ads, c: "#2a78d6" },
    { l: "Shipping (incl. RTO)", v: -p.shipping, c: "#eb6834" },
    { l: "Packing", v: -p.packing, c: "#a15c07" },
    { l: "Salaries", v: -p.salaries, c: "#7c3aed" },
    { l: p.profit >= 0 ? "Profit" : "Loss", v: p.profit, c: p.profit >= 0 ? "#067647" : "#d92d20" },
  ];
  const max = Math.max(1, ...bars.map((b) => Math.abs(b.v)));
  const rate = p.shipped ? Math.round((p.delivered / p.shipped) * 100) : 0;
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card label={p.profit >= 0 ? "Profit (before product cost)" : "Loss (before product cost)"} value={rp(p.profit)} sub={`${p.shipped.toLocaleString("en-IN")} shipped · ${p.delivered} delivered · ${p.rto} RTO`} accent={p.profit >= 0 ? "#067647" : "#d92d20"} />
        <Card label="Ads per shipped order" value={rp(p.perShipped.ads)} sub={p.adsError ?? `${rp(p.ads)} spent ÷ ${p.shipped} shipped`} accent="#2a78d6" />
        <Card label="Shipping per order" value={rp(p.perShipped.shipping)} sub={`RTO cost ${rp(p.rtoLoss)}${p.missingCosts ? ` · ${p.missingCosts} without a rate yet` : ""}`} accent="#eb6834" />
        <Card label="Salary per shipped order" value={rp(p.perShipped.salary)} sub={`${rp(p.salaries)} for ${p.days} day${p.days === 1 ? "" : "s"} · packing ${rp(p.perShipped.packing)} each`} accent="#7c3aed" />
      </div>
      <section className="panel p-5">
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-[15px] font-semibold">Where the money went</h2>
          <span className="text-xs text-ink-faint">Orders shipped {d.label.toLowerCase()} · {rate}% delivered so far{p.inTransit ? ` · ${p.inTransit} still on the way` : ""}</span>
        </div>
        <div className="space-y-2.5">
          {bars.map((b) => (
            <div key={b.l} className="grid grid-cols-[130px_minmax(0,1fr)_100px] items-center gap-3 text-[13px] sm:grid-cols-[170px_minmax(0,1fr)_110px]">
              <span className="text-ink-soft">{b.l}</span>
              <div className="h-6 overflow-hidden rounded-md bg-paper-sunk"><div className="h-full rounded-md" style={{ width: `${(Math.abs(b.v) / max) * 100}%`, background: b.c }} /></div>
              <span className={`num text-right font-semibold ${b.v < 0 ? "text-[#b42318]" : ""}`}>{b.v < 0 ? "−" : ""}{rp(Math.abs(b.v))}</span>
            </div>
          ))}
        </div>
        <p className="mt-3 text-[11.5px] text-ink-faint">Ad spend is shared only across orders that shipped, so cancelled orders don't make the cost look lower. Shipping is the courier's rate for each parcel; RTO parcels count the trip out and back. Product cost isn't included.</p>
      </section>
    </div>
  );
}

/** COD the courier should pay out, by day. */
function CodComing({ d }: { d: LD }) {
  const c = d.cod;
  if (!c.days.length) return null;
  const day = (s: string) => s === c.today ? "Today" : new Date(`${s}T00:00:00Z`).toLocaleDateString("en-IN", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });
  const total = c.days.reduce((a, x) => a + x.paise, 0);
  return (
    <section className="panel p-5">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-[15px] font-semibold">COD coming to you</h2>
        <span className="text-xs text-ink-faint">Delivered COD, expected {c.cycle} day{c.cycle === 1 ? "" : "s"} after delivery · {rp(total)} in all</span>
      </div>
      <div className="flex gap-2 overflow-x-auto pb-1">
        {c.days.map((x) => (
          <div key={x.day} className={`min-w-[120px] rounded-xl px-3.5 py-3 ring-1 ${x.day === c.today ? "bg-[#ecfdf3] ring-[#abefc6]" : "bg-paper ring-rule"}`}>
            <p className="text-[12px] font-medium text-ink-soft">{day(x.day)}</p>
            <p className="num mt-0.5 text-[17px] font-semibold">{rp(x.paise)}</p>
            <p className="text-[11px] text-ink-faint">{x.orders} order{x.orders === 1 ? "" : "s"}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

/** Packing cost, COD cycle and team salaries (owner only). */
function PnlSettings({ d }: { d: LD }) {
  const f = useFetcher<{ ok: string | null; error: string | null }>();
  const [open, setOpen] = useState(!d.pnl.packingSet);
  return (
    <section className="panel overflow-hidden">
      <button type="button" onClick={() => setOpen(!open)} className="flex w-full items-center justify-between px-5 py-3.5 text-left">
        <span><span className="text-[15px] font-semibold">Costs to include</span><span className="block text-xs text-ink-soft">Packing per shipment, COD payout days and your team's salaries.</span></span>
        <Icon name="chevron" className={`h-4 w-4 text-ink-faint transition ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div className="space-y-5 border-t border-rule px-5 py-4">
          <f.Form method="post" className="flex flex-wrap items-end gap-3">
            <input type="hidden" name="intent" value="settings" />
            <label className="block text-[12px]"><span className="mb-1 block font-medium">How much does packing one shipment cost? (₹)</span>
              <input name="packing" inputMode="decimal" defaultValue={d.pnl.packingSet ? String(d.pnl.perShipped.packing / 100) : ""} placeholder="e.g. 12" className="input h-10 w-40" /></label>
            <label className="block text-[12px]"><span className="mb-1 block font-medium">COD paid out after (days)</span>
              <input name="codDays" inputMode="numeric" defaultValue={d.cod.cycle} className="input h-10 w-28" /></label>
            <button type="submit" className="btn-primary h-10 px-4 text-[13px]" disabled={f.state !== "idle"}>Save</button>
          </f.Form>
          <div>
            <p className="mb-2 text-[13px] font-semibold">Team salaries (per month)</p>
            {d.pnl.team.length === 0 ? <p className="text-[12.5px] text-ink-soft">No team members on this store yet. Add them in Team.</p> : (
              <ul className="space-y-2">
                {d.pnl.team.map((m) => <SalaryRow key={m.id} m={m} />)}
              </ul>
            )}
            <p className="mt-2 text-[11.5px] text-ink-faint">Someone who works on more than one of your stores is split equally between them. Each member sees their own salary and incentive on their dashboard.</p>
          </div>
          {f.data?.error && <p className="text-[12px] text-[#b42318]">{f.data.error}</p>}
          {f.data?.ok && f.state === "idle" && <p className="text-[12px] text-[#067647]">{f.data.ok}</p>}
        </div>
      )}
    </section>
  );
}

function SalaryRow({ m }: { m: LD["pnl"]["team"][number] }) {
  const f = useFetcher<{ ok: string | null; error: string | null }>();
  return (
    <li>
      <f.Form method="post" className="flex flex-wrap items-end gap-2 rounded-xl bg-paper px-3 py-2.5">
        <input type="hidden" name="intent" value="salary" /><input type="hidden" name="memberId" value={m.id} />
        <span className="min-w-[120px] flex-1 text-[13px] font-medium">{m.name}{m.stores > 1 && <span className="block text-[11px] font-normal text-ink-faint">{m.share}% on this store</span>}</span>
        <label className="text-[11px]"><span className="block text-ink-soft">Salary ₹</span><input name="salary" inputMode="decimal" defaultValue={m.salary ? String(m.salary / 100) : ""} className="input h-9 w-28" /></label>
        <label className="text-[11px]"><span className="block text-ink-soft">Incentive ₹</span><input name="incentive" inputMode="decimal" defaultValue={m.incentive ? String(m.incentive / 100) : ""} className="input h-9 w-28" /></label>
        <button type="submit" className="btn-secondary h-9 px-3 text-[12.5px]" disabled={f.state !== "idle"}>{f.state !== "idle" ? "Saving…" : f.data?.ok ? "Saved" : "Save"}</button>
      </f.Form>
    </li>
  );
}

/** Every shipped order: revenue against its share of ads, shipping, packing and salaries. */
function PnlOrders({ d }: { d: LD }) {
  const [all, setAll] = useState(false);
  const list = all ? d.pnl.list : d.pnl.list.slice(0, 25);
  if (!d.pnl.list.length) return null;
  const st = (s: string | null) => s === "delivered" ? ["Delivered", "text-[#067647]"] : s === "rto" || s === "rto_transit" || s === "returned" ? ["RTO", "text-[#b42318]"] : ["On the way", "text-ink-soft"];
  return (
    <section className="panel overflow-hidden">
      <div className="flex items-center justify-between border-b border-rule px-5 py-3">
        <h2 className="text-[15px] font-semibold">Order by order <span className="font-normal text-ink-faint">{d.pnl.listTotal.toLocaleString("en-IN")} shipped</span></h2>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[820px] text-[13px]">
          <thead className="text-left text-xs text-ink-soft"><tr className="border-b border-rule">
            <th className="px-5 py-2.5 font-medium">Order</th><th className="px-3 py-2.5 font-medium">Status</th><th className="px-3 py-2.5 text-right font-medium">Revenue</th>
            <th className="px-3 py-2.5 text-right font-medium">Ads</th><th className="px-3 py-2.5 text-right font-medium">Shipping</th><th className="px-3 py-2.5 text-right font-medium">Packing</th>
            <th className="px-3 py-2.5 text-right font-medium">Salary</th><th className="px-5 py-2.5 text-right font-medium">Net</th>
          </tr></thead>
          <tbody className="divide-y divide-rule">
            {list.map((o) => {
              const [label, tone] = st(o.status);
              return (
                <tr key={o.id} className="hover:bg-paper">
                  <td className="px-5 py-2"><span className="num font-medium">{o.name}</span><span className="block text-[11.5px] text-ink-faint">{o.method} · {o.city}</span></td>
                  <td className={`px-3 font-medium ${tone}`}>{label}</td>
                  <td className="num px-3 text-right">{o.revenue ? rp(o.revenue) : "—"}</td>
                  <td className="num px-3 text-right text-ink-soft">{rp(o.ads)}</td>
                  <td className="num px-3 text-right text-ink-soft" title={o.costError ?? undefined}>{o.shipping == null ? "—" : rp(o.shipping)}</td>
                  <td className="num px-3 text-right text-ink-soft">{rp(o.packing)}</td>
                  <td className="num px-3 text-right text-ink-soft">{rp(o.salary)}</td>
                  <td className={`num px-5 text-right font-semibold ${o.net < 0 ? "text-[#b42318]" : "text-[#067647]"}`}>{o.net < 0 ? "−" : ""}{rp(Math.abs(o.net))}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {d.pnl.list.length > 25 && <button type="button" onClick={() => setAll(!all)} className="w-full border-t border-rule py-2.5 text-sm font-medium text-ink-soft hover:bg-paper hover:text-ink">{all ? "Show less" : `Show all ${d.pnl.list.length}`}</button>}
    </section>
  );
}

function Card({ label, value, sub, accent, muted }: { label: string; value: string; sub: string; accent: string; muted?: boolean }) {
  return (
    <div className={`panel relative overflow-hidden px-4 py-3.5 ${muted ? "opacity-50" : ""}`}>
      <span className="absolute inset-y-0 left-0 w-1" style={{ background: accent }} aria-hidden />
      <p className="text-xs text-ink-soft">{label}</p>
      <p className="num mt-1 text-[24px] font-semibold tracking-tight">{value}</p>
      <p className="mt-0.5 text-xs text-ink-faint">{sub}</p>
    </div>
  );
}

function Donut({ cod, prepaid, codOrders, prepaidOrders }: { cod: number; prepaid: number; codOrders: number; prepaidOrders: number }) {
  const total = cod + prepaid || 1;
  const R = 62, W = 18, C = 2 * Math.PI * R;
  const codLen = (cod / total) * C;
  const gap = cod > 0 && prepaid > 0 ? 3 : 0;
  return (
    <div>
      <div className="relative mx-auto h-[172px] w-[172px]">
        <svg viewBox="0 0 172 172" className="h-full w-full -rotate-90" role="img" aria-label={`COD ${Math.round((cod / total) * 100)} percent, prepaid ${Math.round((prepaid / total) * 100)} percent`}>
          <circle cx="86" cy="86" r={R} fill="none" stroke="#EEF0EC" strokeWidth={W} />
          {prepaid > 0 && <circle cx="86" cy="86" r={R} fill="none" stroke={PREPAID} strokeWidth={W} strokeDasharray={`${Math.max(0, C - codLen - gap)} ${C}`} strokeDashoffset={-(codLen + gap / 2)} />}
          {cod > 0 && <circle cx="86" cy="86" r={R} fill="none" stroke={COD} strokeWidth={W} strokeDasharray={`${Math.max(0, codLen - gap)} ${C}`} strokeDashoffset={-gap / 2} />}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
          <span className="text-[11px] text-ink-soft">Delivered</span>
          <span className="num text-[18px] font-semibold">{inr(cod + prepaid)}</span>
          <span className="num text-[11px] text-ink-faint">{(codOrders + prepaidOrders).toLocaleString("en-IN")} orders</span>
        </div>
      </div>
      <dl className="mt-4 space-y-2.5">
        {[["Cash on Delivery", cod, codOrders, COD], ["Prepaid", prepaid, prepaidOrders, PREPAID]].map(([l, v, n, c]) => (
          <div key={l as string} className="flex items-center gap-2.5 text-sm">
            <i className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: c as string }} />
            <dt className="flex-1 text-ink-soft">{l as string} <span className="text-xs text-ink-faint">· {(n as number).toLocaleString("en-IN")}</span></dt>
            <dd className="num font-semibold">{inr(v as number)}</dd>
            <dd className="num w-10 text-right text-xs text-ink-faint">{Math.round(((v as number) / total) * 100)}%</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function Empty() {
  return <div className="flex h-[220px] flex-col items-center justify-center text-center text-sm text-ink-soft"><Icon name="chart" className="h-6 w-6 text-ink-faint" /><p className="mt-2">No delivered orders in this period.</p></div>;
}
