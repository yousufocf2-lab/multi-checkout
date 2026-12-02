// Shipping → P&L Analytics: what shipped orders cost (ads per shipped order, shipping / RTO, packing, salaries) and
// earned (delivered value), COD expected from the courier, and the delivered-value view (COD vs prepaid).
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { Link, useFetcher, useLoaderData, useSearchParams } from "@remix-run/react";
import { useState } from "react";
import { and, eq, inArray } from "drizzle-orm";
import { costHistory, db, incentiveRules, stores, teamMembers, type PackItem } from "~/db.server";
import { addCost, istDay, soldProducts } from "~/lib/costs.server";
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
  const owner = isPrincipal(viewer);
  const [rem, money, cod, products] = await Promise.all([remittance(store.id, range, pay), pnl(store, range), codIncoming(store), owner ? soldProducts(store.id) : Promise.resolve([])]);
  return json({ range, pay, label: rangeLabel(range), ...rem, pnl: money, cod, owner, products, today: istDay(new Date()) });
}

export async function action({ request, params }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  if (!isPrincipal(viewer)) return json({ ok: null, error: "Only the store owner can change this." }, { status: 403 });
  const fd = await request.formData();
  const intent = String(fd.get("intent") ?? "");
  const by = (viewer.role === "owner" ? viewer.member?.name : viewer.staff?.name) ?? viewer.name;
  const rs = (k: string) => { const v = Number(String(fd.get(k) ?? "").replace(/[,₹\s]/g, "")); return String(fd.get(k) ?? "").trim() !== "" && Number.isFinite(v) && v >= 0 && v < 10_000_000 ? Math.round(v * 100) : null; };
  const day = (k: string) => { const v = String(fd.get(k) ?? ""); return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null; };
  const ok = (m: string) => json({ ok: m, error: null });
  const bad = (m: string) => json({ ok: null, error: m }, { status: 400 });
  // Members of this owner only
  const member = async () => {
    const id = Number(fd.get("memberId"));
    const [m] = store.ownerId ? await db.select({ id: teamMembers.id, name: teamMembers.name, salary: teamMembers.salaryPaise }).from(teamMembers).where(and(eq(teamMembers.id, id), eq(teamMembers.ownerId, store.ownerId), eq(teamMembers.scope, "owner"))).limit(1) : [];
    return m ?? null;
  };
  if (intent === "cod-days") {
    const days = Number(fd.get("codDays"));
    await db.update(stores).set({ pnl: { ...(store.pnl ?? {}), codDays: Number.isInteger(days) && days >= 0 && days <= 30 ? days : 2 } }).where(eq(stores.id, store.id));
    return ok("Saved.");
  }
  if (intent === "packing") {
    let items: PackItem[] = [];
    try { items = (JSON.parse(String(fd.get("items") ?? "[]")) as PackItem[]).slice(0, 12); } catch { return bad("Couldn't read the packing list."); }
    items = items.map((i) => ({ name: String(i.name ?? "").trim().slice(0, 40), costPaise: Math.max(0, Math.min(1_000_000, Math.round(Number(i.costPaise) || 0))),
      mode: (["every", "box", "product"] as const).includes(i.mode) ? i.mode : "every", ...(i.mode === "box" ? { uses: Math.max(1, Math.min(10, Math.round(Number(i.uses) || 2))) } : {}) }))
      .filter((i) => i.name && i.costPaise > 0);
    await db.update(stores).set({ pnl: { ...(store.pnl ?? {}), packing: items, packingPaise: undefined } }).where(eq(stores.id, store.id));
    return ok("Packing saved.");
  }
  if (intent === "product-cost") {
    const keys = String(fd.get("key") ?? "").split("\n").map((k) => k.trim()).filter(Boolean).slice(0, 20), cost = rs("cost"), from = day("from");
    if (!keys.length || cost == null || !from) return bad("Enter the cost and the date it applies from.");
    for (const key of keys) await addCost(store.id, "product", key.slice(0, 200), cost, from, by, String(fd.get("label") ?? "").slice(0, 120) || null);
    return ok("Product cost saved.");
  }
  if (intent === "cost-delete") {
    const ids = String(fd.get("id") ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 20);
    if (ids.length) await db.delete(costHistory).where(and(inArray(costHistory.id, ids), eq(costHistory.storeId, store.id), eq(costHistory.kind, "product")));
    return ok("Removed.");
  }
  if (intent === "salary" || intent === "left") {
    const m = await member(); const from = day("from");
    if (!m) return bad("Team member not found.");
    if (!from) return bad("Pick the date.");
    const pay = intent === "left" ? 0 : rs("salary");
    if (pay == null) return bad("Enter the monthly salary.");
    // First dated change for someone who already had a salary: the old salary stays for the days before it
    const [had] = await db.select({ id: costHistory.id }).from(costHistory).where(and(eq(costHistory.kind, "salary"), eq(costHistory.ref, String(m.id)))).limit(1);
    if (!had && m.salary) await addCost(store.id, "salary", String(m.id), m.salary, "2000-01-01", by, m.name);
    await addCost(store.id, "salary", String(m.id), pay, from, by, m.name, intent === "left" ? "Left" : String(fd.get("note") ?? "").slice(0, 60) || null);
    if (intent === "salary") await db.update(teamMembers).set({ salaryPaise: pay }).where(eq(teamMembers.id, m.id));
    return ok(intent === "left" ? `${m.name}'s salary stops from that date.` : "Salary saved.");
  }
  if (intent === "salary-delete" && store.ownerId) {
    const m = await member();
    if (!m) return bad("Team member not found.");
    await db.delete(costHistory).where(and(eq(costHistory.id, Number(fd.get("id"))), eq(costHistory.kind, "salary"), eq(costHistory.ref, String(m.id))));
    return ok("Removed.");
  }
  if (intent === "rule-add") {
    const m = await member(); const from = day("from");
    const type = String(fd.get("type")) as "per_delivered" | "per_unit" | "profit_pct";
    if (!m) return bad("Team member not found.");
    if (!["per_delivered", "per_unit", "profit_pct"].includes(type)) return bad("Pick how the incentive is paid.");
    const raw = Number(String(fd.get("amount") ?? "").replace(/[,₹%\s]/g, ""));
    if (!Number.isFinite(raw) || raw <= 0 || (type === "profit_pct" && raw > 100)) return bad(type === "profit_pct" ? "Enter a % between 0 and 100." : "Enter the amount.");
    const product = String(fd.get("product") ?? "");
    if (type === "per_unit" && !product) return bad("Pick the product.");
    await db.insert(incentiveRules).values({
      storeId: store.id, memberId: m.id, type, amount: Math.round(raw * 100), fromDate: from ?? istDay(new Date()), toDate: day("to"),
      productRef: type === "per_unit" ? product : null, productLabel: type === "per_unit" ? String(fd.get("productLabel") ?? "").slice(0, 120) || null : null,
      scope: fd.get("scope") === "all" ? "all" : "theirs",
    });
    return ok("Incentive rule added.");
  }
  if (intent === "rule-end" || intent === "rule-delete") {
    const id = Number(fd.get("id"));
    if (intent === "rule-delete") await db.delete(incentiveRules).where(and(eq(incentiveRules.id, id), eq(incentiveRules.storeId, store.id)));
    else await db.update(incentiveRules).set({ toDate: day("to") ?? istDay(new Date()) }).where(and(eq(incentiveRules.id, id), eq(incentiveRules.storeId, store.id)));
    return ok(intent === "rule-delete" ? "Rule removed." : "Rule ended.");
  }
  return bad("Unknown action");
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
    { l: "Product cost", v: -p.product, c: "#475467" },
    { l: "Ads", v: -p.ads, c: "#2a78d6" },
    { l: "Shipping (incl. RTO)", v: -p.shipping, c: "#eb6834" },
    { l: "Packing", v: -p.packing, c: "#a15c07" },
    { l: "Salaries", v: -p.salaries, c: "#7c3aed" },
    { l: "Incentives", v: -p.incentives, c: "#c026d3" },
    { l: p.profit >= 0 ? "Profit" : "Loss", v: p.profit, c: p.profit >= 0 ? "#067647" : "#d92d20" },
  ];
  const max = Math.max(1, ...bars.map((b) => Math.abs(b.v)));
  const rate = p.shipped ? Math.round((p.delivered / p.shipped) * 100) : 0;
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card label={p.profit >= 0 ? "Profit" : "Loss"} value={rp(p.profit)} sub={`${p.shipped.toLocaleString("en-IN")} shipped · ${p.delivered} delivered · ${p.rto} RTO`} accent={p.profit >= 0 ? "#067647" : "#d92d20"} />
        <Card label="Ads per shipped order" value={rp(p.perShipped.ads)} sub={p.adsError ?? `${rp(p.ads)} spent ÷ ${p.shipped} shipped`} accent="#2a78d6" />
        <Card label="Shipping per order" value={rp(p.perShipped.shipping)} sub={`RTO cost ${rp(p.rtoLoss)}${p.missingCosts ? ` · ${p.missingCosts} without a rate yet` : ""}`} accent="#eb6834" />
        <Card label="Salary per shipped order" value={rp(p.perShipped.salary)} sub={`${rp(p.salaries + p.incentives)} pay for ${p.days} day${p.days === 1 ? "" : "s"} · packing ${rp(p.perShipped.packing)} each`} accent="#7c3aed" />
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
        <p className="mt-3 text-[11.5px] text-ink-faint">Ad spend is shared only across orders that shipped, so cancelled orders don't make the cost look lower. Shipping is the courier's rate for each parcel; RTO parcels count the trip out and back. Product cost counts on delivered orders only (RTO stock comes back).{p.noProductCost ? ` ${p.noProductCost} delivered order${p.noProductCost === 1 ? " has" : "s have"} a product with no cost set.` : ""}</p>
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

/** Product costs, packing, team salaries and incentives (owner only). */
function PnlSettings({ d }: { d: LD }) {
  const [tab, setTab] = useState<"products" | "packing" | "team" | null>(d.products.some((p) => p.cost == null) ? "products" : null);
  const tabs = [["products", "Product costs"], ["packing", "Packing"], ["team", "Team pay"]] as const;
  return (
    <section className="panel overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
        <span><span className="text-[15px] font-semibold">Costs</span><span className="block text-xs text-ink-soft">Each cost applies from its date, so price changes, raises and people leaving land on the right orders.</span></span>
        <div className="inline-flex rounded-lg bg-black/[.05] p-0.5 text-[12.5px] font-semibold">
          {tabs.map(([k, l]) => <button key={k} type="button" onClick={() => setTab(tab === k ? null : k)} className={`rounded-md px-3 py-1 ${tab === k ? "bg-white shadow-sm" : "text-ink-soft"}`}>{l}</button>)}
        </div>
      </div>
      {tab === "products" && <ProductCosts d={d} />}
      {tab === "packing" && <Packing d={d} />}
      {tab === "team" && <TeamPay d={d} />}
    </section>
  );
}

const dmy = (s: string) => new Date(`${s}T00:00:00Z`).toLocaleDateString("en-IN", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" });
function Msg({ f }: { f: { state: string; data?: { ok: string | null; error: string | null } } }) {
  if (f.state !== "idle" || !f.data) return null;
  return f.data.error ? <p className="text-[12px] text-[#b42318]">{f.data.error}</p> : <p className="text-[12px] text-[#067647]">{f.data.ok}</p>;
}

function ProductCosts({ d }: { d: LD }) {
  return (
    <div className="space-y-3 border-t border-rule px-5 py-4">
      <p className="text-[12.5px] text-ink-soft">Purchase cost per unit. When it changes, add the new cost with the date it starts; older orders keep the cost of their date.</p>
      {d.products.length === 0 ? <p className="text-[12.5px] text-ink-faint">No products sold yet.</p> : <ul className="space-y-2">{d.products.map((p) => <ProductRow key={p.key} p={p} today={d.today} />)}</ul>}
    </div>
  );
}

function ProductRow({ p, today }: { p: LD["products"][number]; today: string }) {
  const f = useFetcher<{ ok: string | null; error: string | null }>();
  const del = useFetcher();
  return (
    <li className="rounded-xl bg-paper px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-3">
        {p.image ? <img src={p.image} alt="" className="h-10 w-10 rounded-lg object-cover" /> : <span className="h-10 w-10 rounded-lg bg-paper-sunk" />}
        <span className="min-w-[160px] flex-1 text-[13px]"><span className="line-clamp-1 font-medium">{p.title}</span><span className="text-[11.5px] text-ink-faint">{p.sold} sold · now {p.cost == null ? <b className="text-[#b54708]">no cost set</b> : rp(p.cost)}</span></span>
        <f.Form method="post" className="flex flex-wrap items-end gap-2">
          <input type="hidden" name="intent" value="product-cost" /><input type="hidden" name="key" value={p.keys.join("\n")} /><input type="hidden" name="label" value={p.title} />
          <label className="text-[11px]"><span className="block text-ink-soft">{p.cost == null ? "Cost ₹" : "New cost ₹"}</span><input name="cost" inputMode="decimal" required className="input h-9 w-24" /></label>
          <label className="text-[11px]"><span className="block text-ink-soft">From</span><input name="from" type="date" defaultValue={p.cost == null ? "2020-01-01" : today} required className="input h-9 w-36" /></label>
          <button type="submit" className="btn-secondary h-9 px-3 text-[12.5px]" disabled={f.state !== "idle"}>Save</button>
        </f.Form>
      </div>
      {p.history.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5 pl-[52px]">
          {p.history.map((h) => (
            <span key={h.id} className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 text-[11.5px] ring-1 ring-rule">
              {rp(h.paise)} from {dmy(h.from)}
              <button type="button" aria-label="Remove" onClick={() => del.submit({ intent: "cost-delete", id: h.ids.join(",") }, { method: "post" })} className="text-ink-faint hover:text-[#b42318]">×</button>
            </span>
          ))}
        </div>
      )}
      <div className="pl-[52px]"><Msg f={f} /></div>
    </li>
  );
}

const MODES = { every: "New on every shipment", box: "Courier box (reused on re-ship)", product: "Comes back with the product" } as const;
function Packing({ d }: { d: LD }) {
  const f = useFetcher<{ ok: string | null; error: string | null }>();
  const cod = useFetcher<{ ok: string | null; error: string | null }>();
  const [items, setItems] = useState(d.pnl.pack.items.length ? d.pnl.pack.items.map((i) => ({ ...i, rs: String(i.costPaise / 100) }))
    : [{ name: "Product box", costPaise: 0, mode: "product" as const, rs: "" }, { name: "Courier box", costPaise: 0, mode: "box" as const, uses: 2, rs: "" }, { name: "Label", costPaise: 0, mode: "every" as const, rs: "" }, { name: "Envelope / tape", costPaise: 0, mode: "every" as const, rs: "" }]);
  const set = (i: number, p: Partial<(typeof items)[number]>) => setItems(items.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const full = items.reduce((a, i) => a + (Number(i.rs) || 0), 0);
  const repack = items.reduce((a, i) => a + (i.mode === "every" || (i.mode === "box" && (i.uses ?? 1) < 2) ? Number(i.rs) || 0 : 0), 0);
  return (
    <div className="space-y-4 border-t border-rule px-5 py-4">
      <p className="text-[12.5px] text-ink-soft">List what goes into one shipment. When an RTO comes back, its stock goes out again: the product box comes back with it, the courier box is used again (if it lasts 2+ trips), and only labels and envelopes are new.</p>
      <ul className="space-y-2">
        {items.map((it, i) => (
          <li key={i} className="flex flex-wrap items-end gap-2 rounded-xl bg-paper px-3 py-2.5">
            <label className="min-w-[140px] flex-1 text-[11px]"><span className="block text-ink-soft">Item</span><input value={it.name} onChange={(e) => set(i, { name: e.target.value })} className="input h-9" /></label>
            <label className="text-[11px]"><span className="block text-ink-soft">Cost ₹</span><input value={it.rs} onChange={(e) => set(i, { rs: e.target.value })} inputMode="decimal" className="input h-9 w-24" /></label>
            <label className="text-[11px]"><span className="block text-ink-soft">Type</span>
              <select value={it.mode} onChange={(e) => set(i, { mode: e.target.value as "every", uses: e.target.value === "box" ? it.uses ?? 2 : undefined })} className="input h-9 w-60">
                {Object.entries(MODES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select></label>
            {it.mode === "box" && <label className="text-[11px]"><span className="block text-ink-soft">Trips</span><input value={it.uses ?? 2} onChange={(e) => set(i, { uses: Number(e.target.value) || 1 })} inputMode="numeric" className="input h-9 w-16" /></label>}
            <button type="button" onClick={() => setItems(items.filter((_, j) => j !== i))} className="h-9 px-2 text-[12px] text-ink-faint hover:text-[#b42318]">Remove</button>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => setItems([...items, { name: "", costPaise: 0, mode: "every", rs: "" }])} className="text-[12.5px] font-medium text-[#005bd3] hover:underline">+ Add item</button>
        <span className="text-[12px] text-ink-soft">New pack ₹{full.toLocaleString("en-IN")} · re-pack of RTO stock ₹{repack.toLocaleString("en-IN")}</span>
        <button type="button" disabled={f.state !== "idle"} onClick={() => f.submit({ intent: "packing", items: JSON.stringify(items.map((i) => ({ name: i.name, costPaise: Math.round((Number(i.rs) || 0) * 100), mode: i.mode, uses: i.uses }))) }, { method: "post" })} className="btn-primary h-9 px-4 text-[12.5px]">Save packing</button>
      </div>
      <Msg f={f} />
      {d.pnl.pack.repacks > 0 && <p className="text-[12px] text-ink-soft">This period: {d.pnl.pack.fresh} new packs, {d.pnl.pack.repacks} re-packs of RTO stock.</p>}
      <cod.Form method="post" className="flex flex-wrap items-end gap-2 border-t border-rule pt-3">
        <input type="hidden" name="intent" value="cod-days" />
        <label className="text-[11px]"><span className="block text-ink-soft">COD paid out after (days)</span><input name="codDays" inputMode="numeric" defaultValue={d.cod.cycle} className="input h-9 w-24" /></label>
        <button type="submit" className="btn-secondary h-9 px-3 text-[12.5px]">Save</button>
        <Msg f={cod} />
      </cod.Form>
    </div>
  );
}

function TeamPay({ d }: { d: LD }) {
  return (
    <div className="space-y-3 border-t border-rule px-5 py-4">
      <p className="text-[12.5px] text-ink-soft">Salary per month, from a date: add a raise or a cut as a new salary from the day it starts. If someone leaves, mark the date and their pay stops there. Incentives are rules, paid on delivered orders.</p>
      {d.pnl.team.length === 0 ? <p className="text-[12.5px] text-ink-faint">No team members on this store yet. Add them in Team.</p> : <ul className="space-y-3">{d.pnl.team.map((m) => <MemberPay key={m.id} m={m} d={d} />)}</ul>}
      <p className="text-[11.5px] text-ink-faint">Someone who works on more than one of your stores is split equally between them. Each member sees their own salary and incentive on their dashboard.</p>
    </div>
  );
}

const RULE = { per_delivered: "₹ per delivered order", per_unit: "₹ per delivered unit of a product", profit_pct: "% of profit (sale − product cost − shipping)" } as const;
function MemberPay({ m, d }: { m: LD["pnl"]["team"][number]; d: LD }) {
  const sal = useFetcher<{ ok: string | null; error: string | null }>();
  const left = useFetcher<{ ok: string | null; error: string | null }>();
  const rule = useFetcher<{ ok: string | null; error: string | null }>();
  const act = useFetcher();
  const [type, setType] = useState<keyof typeof RULE>("per_delivered");
  const [prod, setProd] = useState(d.products[0]?.key ?? "");
  const gone = m.history.at(-1)?.note === "Left";
  return (
    <li className="space-y-3 rounded-xl bg-paper px-3.5 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-[14px] font-semibold">{m.name}{gone && <span className="ml-2 rounded bg-[#fef3f2] px-1.5 py-px text-[11px] font-medium text-[#b42318]">Left</span>}{m.stores > 1 && <span className="ml-2 text-[11.5px] font-normal text-ink-faint">{m.share}% on this store</span>}</p>
        <p className="text-[12.5px] text-ink-soft">Now {rp(m.salary)}/month{m.earned ? ` · incentive ${rp(m.earned.paise)} in this period` : ""}</p>
      </div>
      {m.history.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {m.history.map((h, i) => (
            <span key={i} className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 text-[11.5px] ring-1 ring-rule">
              {h.note === "Left" ? "Left" : rp(h.paise)} from {dmy(h.from)}{h.note && h.note !== "Left" ? ` · ${h.note}` : ""}
            </span>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <sal.Form method="post" className="flex flex-wrap items-end gap-2">
          <input type="hidden" name="intent" value="salary" /><input type="hidden" name="memberId" value={m.id} />
          <label className="text-[11px]"><span className="block text-ink-soft">{m.history.length ? "New salary ₹" : "Salary ₹"}</span><input name="salary" inputMode="decimal" required className="input h-9 w-28" /></label>
          <label className="text-[11px]"><span className="block text-ink-soft">From</span><input name="from" type="date" defaultValue={m.history.length ? d.today : `${d.today.slice(0, 8)}01`} required className="input h-9 w-36" /></label>
          <label className="text-[11px]"><span className="block text-ink-soft">Note</span><input name="note" placeholder="Raise, promotion…" className="input h-9 w-36" /></label>
          <button type="submit" className="btn-secondary h-9 px-3 text-[12.5px]" disabled={sal.state !== "idle"}>Save</button>
        </sal.Form>
        {!gone && (
          <left.Form method="post" className="flex items-end gap-2" onSubmit={(e) => { if (!confirm(`Mark ${m.name} as left? Their salary stops from that date.`)) e.preventDefault(); }}>
            <input type="hidden" name="intent" value="left" /><input type="hidden" name="memberId" value={m.id} />
            <label className="text-[11px]"><span className="block text-ink-soft">Left / terminated on</span><input name="from" type="date" defaultValue={d.today} required className="input h-9 w-36" /></label>
            <button type="submit" className="h-9 px-2 text-[12.5px] font-medium text-[#b42318] hover:underline">Mark as left</button>
          </left.Form>
        )}
      </div>
      <Msg f={sal} /><Msg f={left} />
      <div className="space-y-2 border-t border-rule pt-2.5">
        <p className="text-[12.5px] font-semibold">Incentives</p>
        {m.rules.length > 0 && (
          <ul className="space-y-1">
            {m.rules.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-2 text-[12.5px]">
                <span className="font-medium">{r.type === "profit_pct" ? `${r.amount / 100}% of profit` : `₹${r.amount / 100} ${r.type === "per_unit" ? `per unit${r.product ? ` of ${r.product}` : ""}` : "per delivered order"}`}</span>
                <span className="text-ink-faint">{r.scope === "all" ? "all store orders" : "orders they confirmed"} · from {dmy(r.from)}{r.to ? ` to ${dmy(r.to)}` : ""}</span>
                {!r.to && <button type="button" onClick={() => act.submit({ intent: "rule-end", id: String(r.id), to: d.today }, { method: "post" })} className="text-[12px] text-[#005bd3] hover:underline">End today</button>}
                <button type="button" onClick={() => { if (confirm("Remove this rule? Past incentive from it won't be counted.")) act.submit({ intent: "rule-delete", id: String(r.id) }, { method: "post" }); }} className="text-[12px] text-ink-faint hover:text-[#b42318]">Remove</button>
              </li>
            ))}
          </ul>
        )}
        {m.earned && m.earned.lines.length > 0 && <p className="text-[11.5px] text-ink-soft">This period: {m.earned.lines.map((l) => `${l.rule} → ${rp(l.paise)} (${l.orders} orders)`).join(" · ")}</p>}
        <rule.Form method="post" className="flex flex-wrap items-end gap-2">
          <input type="hidden" name="intent" value="rule-add" /><input type="hidden" name="memberId" value={m.id} />
          <label className="text-[11px]"><span className="block text-ink-soft">Paid as</span>
            <select name="type" value={type} onChange={(e) => setType(e.target.value as keyof typeof RULE)} className="input h-9 w-64">{Object.entries(RULE).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
          {type === "per_unit" && (
            <label className="text-[11px]"><span className="block text-ink-soft">Product</span>
              <select name="product" value={prod} onChange={(e) => setProd(e.target.value)} className="input h-9 w-56">{d.products.map((p) => <option key={p.key} value={p.key}>{p.title}</option>)}</select>
              <input type="hidden" name="productLabel" value={d.products.find((p) => p.key === prod)?.title ?? ""} /></label>
          )}
          <label className="text-[11px]"><span className="block text-ink-soft">{type === "profit_pct" ? "%" : "₹"}</span><input name="amount" inputMode="decimal" required className="input h-9 w-20" /></label>
          <label className="text-[11px]"><span className="block text-ink-soft">On</span>
            <select name="scope" className="input h-9 w-44"><option value="theirs">Orders they confirmed</option><option value="all">All store orders</option></select></label>
          <label className="text-[11px]"><span className="block text-ink-soft">From</span><input name="from" type="date" defaultValue={`${d.today.slice(0, 8)}01`} className="input h-9 w-36" /></label>
          <button type="submit" className="btn-secondary h-9 px-3 text-[12.5px]" disabled={rule.state !== "idle"}>Add rule</button>
        </rule.Form>
        <Msg f={rule} />
      </div>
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
            <th className="px-5 py-2.5 font-medium">Order</th><th className="px-3 py-2.5 font-medium">Status</th><th className="px-3 py-2.5 text-right font-medium">Revenue</th><th className="px-3 py-2.5 text-right font-medium">Product</th>
            <th className="px-3 py-2.5 text-right font-medium">Ads</th><th className="px-3 py-2.5 text-right font-medium">Shipping</th><th className="px-3 py-2.5 text-right font-medium">Packing</th>
            <th className="px-3 py-2.5 text-right font-medium">Team pay</th><th className="px-5 py-2.5 text-right font-medium">Net</th>
          </tr></thead>
          <tbody className="divide-y divide-rule">
            {list.map((o) => {
              const [label, tone] = st(o.status);
              return (
                <tr key={o.id} className="hover:bg-paper">
                  <td className="px-5 py-2"><span className="num font-medium">{o.name}</span><span className="block text-[11.5px] text-ink-faint">{o.method} · {o.city}</span></td>
                  <td className={`px-3 font-medium ${tone}`}>{label}</td>
                  <td className="num px-3 text-right">{o.revenue ? rp(o.revenue) : "—"}</td>
                  <td className="num px-3 text-right text-ink-soft">{o.product == null ? <span className="text-[#b54708]" title="No purchase cost set for this product">not set</span> : o.product ? rp(o.product) : "—"}</td>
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
