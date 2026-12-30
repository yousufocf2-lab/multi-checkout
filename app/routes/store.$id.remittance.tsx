// Shipping → P&L Analytics: what shipped orders cost (ads per shipped order, shipping / RTO, packing, salaries) and
// earned (delivered value), COD expected from the courier, and the delivered-value view (COD vs prepaid).
import { parseHolidays } from "~/lib/cod-payout";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import type { IncentiveType } from "~/db/schema";
import { json } from "@remix-run/node";
import { Link, useFetcher, useLoaderData, useNavigate, useSearchParams } from "@remix-run/react";
import { useEffect, useRef, useState } from "react";
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { costHistory, db, incentiveRules, stockReturns, stores, teamMembers, type PackItem, type PackSet } from "~/db.server";
import { addCost, catalogCosts, istDay } from "~/lib/costs.server";
import { ProductCostEditor } from "~/components/ProductCosts";
import { DownloadMenu } from "~/components/DownloadMenu";
import { storePath } from "~/lib/store-code";
import { isPrincipal } from "~/lib/auth.server";
import { codIncoming, pnl } from "~/lib/pnl.server";
import { addExpense, EXPENSE_CATEGORIES, listExpenses, removeExpense } from "~/lib/expenses.server";
import { stockPage } from "~/lib/stock.server";
import { RevenueChart } from "~/components/charts";
import { Icon } from "~/components/Icons";
import { OrderSheet } from "~/components/OrderSheet";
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
  if (!url.searchParams.get("range")) url.searchParams.set("range", "this_month"); // P&L opens on this month
  const range = resolveRange(url.searchParams, store.createdAt.toISOString().slice(0, 10));
  const p = url.searchParams.get("pay");
  const pay: PayFilter = p === "cod" || p === "prepaid" ? p : "all";
  const owner = isPrincipal(viewer);
  const view = url.searchParams.get("view") === "delivered" ? "delivered" : "pnl";
  // Pages of 10 by default; the store can show up to 100 at a time
  const pg = (k: string, n: string) => {
    const size = [10, 25, 50, 100].includes(Number(url.searchParams.get(n))) ? Number(url.searchParams.get(n)) : 10;
    return { size, page: Math.max(1, Number(url.searchParams.get(k)) || 1) };
  };
  const [rem, money, cod, products, expenses] = await Promise.all([remittance(store.id, range, pay), pnl(store, range, { all: true }), codIncoming(store), owner ? catalogCosts(store.id) : Promise.resolve([]), listExpenses(store.id, range.since, range.until).catch(() => [])]);
  // Live stock on top of the P&L: CiberModa for now (later: the products the store picks)
  const live = store.ownerId ? await stockPage(store.ownerId).then((sp) => sp.items.filter((it) => /ciber\s*moda/i.test(it.name)).map((it) => ({
    id: it.id, name: it.name, inHand: it.newLeft + it.readyBox + it.readyPanni, fresh: it.newLeft, rtoReady: it.readyBox + it.readyPanni,
    withCourier: it.withCourier, coming: it.waiting, daysLeft: it.daysLeft, perDay: it.perDay, value: it.newValue + it.readyValue,
    today: { total: 0, good: 0, damaged: 0, stolen: 0 },
  }))).catch((e) => { console.error("[pnl] live stock", e); return []; }) : [];
  // RTO pieces checked in today (IST), by condition
  if (live.length && store.ownerId) {
    const dayStart = new Date(`${istDay(new Date())}T00:00:00+05:30`);
    const got = await db.select({ itemId: stockReturns.itemId, condition: stockReturns.condition, n: sql<number>`count(*)::int` }).from(stockReturns)
      .where(and(eq(stockReturns.ownerId, store.ownerId), gte(stockReturns.receivedAt, dayStart), inArray(stockReturns.itemId, live.map((x) => x.id))))
      .groupBy(stockReturns.itemId, stockReturns.condition).catch(() => []);
    for (const g of got) {
      const t = live.find((x) => x.id === g.itemId)?.today;
      if (!t) continue;
      t.total += g.n;
      if (g.condition === "ok" || g.condition === "outer_damaged" || g.condition === "inner_damaged") t.good += g.n;
      else if (g.condition === "stolen") t.stolen += g.n; else t.damaged += g.n;
    }
  }
  const op = pg("op", "os"), dp = pg("dp", "ds");
  const cut = <T,>(list: T[], p: { size: number; page: number }) => { const pages = Math.max(1, Math.ceil(list.length / p.size)); const page = Math.min(p.page, pages); return { rows: list.slice((page - 1) * p.size, page * p.size), page, pages, size: p.size, total: list.length }; };
  const orders = cut(money.list, op), delivered = cut(rem.list, dp);
  return json({
    range, pay, view, label: rangeLabel(range), ...rem, list: delivered.rows, deliveredPage: { ...delivered, rows: undefined },
    pnl: { ...money, list: orders.rows }, ordersPage: { ...orders, rows: undefined },
    // Every shipped order in the period, for the "which orders" list behind the shipped / delivered / RTO numbers
    shipList: money.list.map((o) => ({ id: o.id, name: o.name, status: o.status, product: o.items, customer: o.customer, city: o.city, paise: o.price, method: o.method, at: o.deliveredAt ?? o.at })),
    live, stockLink: viewer.role === "admin" || viewer.member?.anyOwner ? `/dashboard/stock?owner=${store.ownerId ?? ""}` : "/dashboard/stock", cod, owner, products, today: istDay(new Date()), costAction: `${storePath(store.id)}/product-costs`,
    expenses: expenses.map((e) => ({ id: e.id, day: e.day, category: e.category, paise: e.amountPaise, note: e.note, by: e.createdBy })), categories: EXPENSE_CATEGORIES,
  });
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
  if (intent === "expense-add") {
    const amt = rs("amount"); const on = day("day");
    const category = String(fd.get("category") ?? "").trim().slice(0, 40);
    if (!amt) return bad("Enter the amount.");
    if (!on || on > istDay(new Date())) return bad("Pick the day of the expense (not a future day).");
    if (!category) return bad("Pick what the expense is for.");
    await addExpense(store.id, { day: on, category, amountPaise: amt, note: String(fd.get("note") ?? "").trim().slice(0, 120) || null, by });
    return ok("Expense added. It's in the P&L now.");
  }
  if (intent === "expense-delete") {
    const id = Number(fd.get("id"));
    if (!Number.isInteger(id)) return bad("Expense not found.");
    await removeExpense(store.id, id);
    return ok("Expense removed.");
  }
  if (intent === "cod-days") {
    const days = Number(fd.get("codDays"));
    const gst = Number(fd.get("adsGst"));
    await db.update(stores).set({ pnl: { ...(store.pnl ?? {}), codHolidays: parseHolidays(String(fd.get("codHolidays") ?? "")), codDays: Number.isInteger(days) && days >= 0 && days <= 30 ? days : 2, adsGstPct: Number.isFinite(gst) && gst >= 0 && gst <= 50 ? gst : 18 } }).where(eq(stores.id, store.id));
    return ok("Saved.");
  }
  if (intent === "packs") {
    let raw: PackSet[] = [];
    try { raw = JSON.parse(String(fd.get("sets") ?? "[]")) as PackSet[]; } catch { return bad("Couldn't read the packing list."); }
    const item = (i: PackItem): PackItem | null => {
      const name = String(i.name ?? "").trim().slice(0, 40), costPaise = Math.max(0, Math.min(1_000_000, Math.round(Number(i.costPaise) || 0)));
      const mode = (["every", "box", "product"] as const).includes(i.mode) ? i.mode : "every";
      return name && costPaise > 0 ? { name, costPaise, mode, ...(mode === "box" ? { uses: Math.max(1, Math.min(10, Math.round(Number(i.uses) || 2))) } : {}) } : null;
    };
    const sets: PackSet[] = raw.slice(0, 8).map((p, i) => ({
      id: String(p.id || `p${i}`).slice(0, 20), name: String(p.name ?? "").trim().slice(0, 40) || `Packing ${i + 1}`,
      products: (p.products ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 100),
      versions: (p.versions ?? []).filter((v) => /^\d{4}-\d{2}-\d{2}$/.test(v.from)).slice(0, 30)
        .map((v) => ({ from: v.from, items: (v.items ?? []).slice(0, 12).map(item).filter((x): x is PackItem => x != null) }))
        .sort((a, b) => a.from.localeCompare(b.from)),
    })).filter((p) => p.versions.length);
    await db.update(stores).set({ pnl: { ...(store.pnl ?? {}), packs: sets, packing: undefined, packingPaise: undefined } }).where(eq(stores.id, store.id));
    return ok("Packing saved.");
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
    const type = String(fd.get("type")) as IncentiveType;
    if (!m) return bad("Team member not found.");
    if (!["per_delivered", "per_unit", "profit_pct", "batch_profit_pct", "delivery_target", "profit_target"].includes(type)) return bad("Pick how the incentive is paid.");
    const raw = Number(String(fd.get("amount") ?? "").replace(/[,₹%\s]/g, ""));
    const pct = type !== "per_delivered" && type !== "per_unit";
    const isTarget = type === "delivery_target" || type === "profit_target";
    const tgt = Number(String(fd.get("target") ?? "").replace(/[,%\s]/g, ""));
    if (isTarget && (!Number.isFinite(tgt) || tgt < 0 || (type === "delivery_target" && tgt > 100) || tgt > 1000)) return bad(type === "delivery_target" ? "Enter the delivery target % (0–100)." : "Enter the profit target %.");
    if (!Number.isFinite(raw) || raw <= 0 || (pct && raw > 100)) return bad(pct ? "Enter a % between 0 and 100." : "Enter the amount.");
    const product = String(fd.get("product") ?? "");
    if (type === "per_unit" && !product) return bad("Pick the product.");
    await db.insert(incentiveRules).values({
      storeId: store.id, memberId: m.id, type, amount: Math.round(raw * 100), target: isTarget ? Math.round(tgt * 100) : null, fromDate: from ?? istDay(new Date()), toDate: day("to"),
      productRef: type === "per_unit" ? product : null, productLabel: type === "per_unit" ? String(fd.get("productLabel") ?? "").slice(0, 120) || null : null,
      scope: fd.get("scope") === "all" ? "all" : "theirs",
    });
    return ok("Incentive rule added.");
  }
  if (intent === "rule-scope") {
    const id = Number(fd.get("id"));
    const scope = fd.get("scope") === "all" ? "all" : "theirs";
    await db.update(incentiveRules).set({ scope }).where(and(eq(incentiveRules.id, id), eq(incentiveRules.storeId, store.id)));
    return ok(scope === "all" ? "Now counts all store orders." : "Now counts only the orders they confirmed.");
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
  const [costs, setCosts] = useState<false | "products" | "other">(false);
  const base = d.costAction.replace(/\/product-costs$/, "");
  const tab = (v: string) => { const q = new URLSearchParams(params); v === "pnl" ? q.delete("view") : q.set("view", v); return `?${q}`; };
  return (
    <div className="pnl space-y-5">
      <style>{PNL_CSS}</style>
      <PageHeader title="P&L Analytics" description="What every shipped order cost you and what it earned." icon="rupee"
        actions={<div className="flex flex-wrap items-center gap-2">
          <DownloadMenu href={`${base}/remittance/export?${params.toString()}`} />
          {d.owner && <button type="button" onClick={() => setCosts("products")} title="Costs: product, packing, team pay, other expenses" aria-label="Cost settings" className="pnl-gear grid h-9 w-9 place-items-center rounded-lg border border-rule-strong bg-surface text-ink-soft shadow-sm transition hover:text-ink">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" /></svg>
          </button>}
          <RangePicker current={d.range} align="right" months />
        </div>} />
      <nav className="flex gap-6 border-b border-rule text-[13.5px] font-medium" aria-label="Views">
        {([["pnl", "Profit & loss"], ["delivered", "Delivered value"]] as const).map(([v, l]) => (
          <Link key={v} to={tab(v)} preventScrollReset className={`-mb-px border-b-2 pb-2.5 transition ${d.view === v ? "border-ink text-ink" : "border-transparent text-ink-soft hover:text-ink"}`}>{l}</Link>
        ))}
      </nav>
      {d.view === "pnl" ? <PnlView d={d} onCosts={() => setCosts("products")} onOther={() => setCosts("other")} /> : <DeliveredView d={d} />}
      {costs && d.owner && <CostsSheet d={d} start={costs} onClose={() => setCosts(false)} />}
    </div>
  );
}

const PNL_CSS = `
.pnl .rise{animation:pnlRise .5s cubic-bezier(.2,.8,.2,1) both}
@keyframes pnlRise{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
.pnl .lift{transition:transform .18s ease,box-shadow .18s ease}
.pnl .lift:hover{transform:translateY(-2px);box-shadow:0 1px 2px rgba(16,24,40,.06),0 10px 24px -12px rgba(16,24,40,.25)}
.pnl .grow{transform-origin:left;animation:pnlGrow .9s cubic-bezier(.2,.8,.2,1) both}
@keyframes pnlGrow{from{transform:scaleX(0)}to{transform:scaleX(1)}}
.pnl .bar-row:hover .bar-fill{filter:brightness(1.08)}
.pnl .bar-row .bar-tip{opacity:0;transform:translateY(2px);transition:opacity .15s,transform .15s}
.pnl .bar-row:hover .bar-tip{opacity:1;transform:none}
.pnl tbody tr{transition:background-color .12s}
.pnl-gear svg{transition:transform .4s ease}.pnl-gear:hover svg{transform:rotate(60deg)}
.pnl-sheet{animation:pnlSheet .28s cubic-bezier(.2,.8,.2,1)}@keyframes pnlSheet{from{transform:translateX(24px);opacity:0}to{transform:none;opacity:1}}
.pnl-dim{animation:pnlDim .2s ease}@keyframes pnlDim{from{opacity:0}to{opacity:1}}
@media (prefers-reduced-motion:reduce){.pnl .rise,.pnl .grow,.pnl-sheet,.pnl-dim{animation:none}.pnl .lift:hover{transform:none}}
`;

/** Counts up to the value once (respects reduced motion). */
function useCount(target: number, ms = 800) {
  const [v, setV] = useState(target);
  const first = useRef(true);
  useEffect(() => {
    if (typeof window === "undefined" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) { setV(target); return; }
    const from = first.current ? 0 : v;
    first.current = false;
    let raf = 0; const t0 = performance.now();
    const step = (t: number) => { const k = Math.min(1, (t - t0) / ms); const e = 1 - Math.pow(1 - k, 3); setV(from + (target - from) * e); if (k < 1) raf = requestAnimationFrame(step); };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target]); // eslint-disable-line react-hooks/exhaustive-deps
  return v;
}
function Money({ paise, className = "" }: { paise: number; className?: string }) {
  const v = useCount(paise);
  return <span className={`num ${className}`}>{rp(v)}</span>;
}

type LD = ReturnType<typeof useLoaderData<typeof loader>>;
const rp = (p: number) => inr(p / 100);

function PnlView({ d, onCosts, onOther }: { d: LD; onCosts: () => void; onOther: () => void }) {
  const p = d.pnl;
  const cost = p.product + p.ads + p.shipping + p.packing + p.salaries + p.incentives + p.growpefy.total + p.other;
  // Profit on the money put in (every cost: product, ads, shipping, packing, team, Growpefy), the same way targets count it
  const putIn = p.revenue + (p.claims ?? 0) - p.profit;
  const margin = p.revenue && putIn > 0 ? Math.round((p.profit / putIn) * 100) : null;
  const missing = d.owner && (p.noProductCost > 0 || !p.pack.sets.length);
  return (
    <div className="space-y-5">
      {missing && (
        <button type="button" onClick={onCosts} className="rise flex w-full items-center gap-3 rounded-xl bg-[#fffaeb] px-4 py-3 text-left text-[13px] ring-1 ring-[#fedf89] transition hover:bg-[#fef0c7]">
          <Icon name="alert" className="h-4 w-4 shrink-0 text-[#b54708]" />
          <span className="flex-1 text-[#93370d]">{p.noProductCost > 0 ? `${p.noProductCost} delivered order${p.noProductCost === 1 ? " has" : "s have"} a product without a purchase cost` : "Packing costs aren't set yet"}, so profit is higher than it really is.</span>
          <span className="font-semibold text-[#93370d]">Add costs →</span>
        </button>
      )}
      <div className="grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4">
        <Kpi i={0} label={p.profit >= 0 ? "Profit" : "Loss"} paise={p.profit} tone={p.profit >= 0 ? "good" : "bad"} sub={margin == null ? "No delivered orders yet" : `${margin}% on the money put in (₹${Math.round(putIn / 100).toLocaleString("en-IN")})`} />
        <Kpi i={1} label="Delivered value" paise={p.revenue} sub={`${p.delivered.toLocaleString("en-IN")} delivered order${p.delivered === 1 ? "" : "s"}`} />
        <Kpi i={2} label="Total cost" paise={cost} sub={`${rp(p.shipped ? cost / p.shipped : 0)} per shipped order`} />
        <Kpi i={3} label="Ads per shipped order" paise={p.perShipped.ads} sub={p.adsError ?? `${rp(p.ads)} incl. ${p.adsGst}% GST ÷ ${p.shipped.toLocaleString("en-IN")} shipped`} />
      </div>
      <LiveStock d={d} />
      <Funnel d={d} />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
        <Breakdown d={d} onOther={onOther} />
        <div className="space-y-4">
          <UnitEconomics d={d} />
          <CodComing d={d} />
        </div>
      </div>
      <PnlOrders d={d} />
    </div>
  );
}

/** Stock right now, whatever the range: pieces in hand, with the courier and RTO pieces on the way back. */
function LiveStock({ d }: { d: LD }) {
  if (!d.live.length) return null;
  return (
    <section className="panel rise p-4 sm:p-5" style={{ animationDelay: "200ms" }}>
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="flex items-center gap-2 text-[15px] font-semibold"><span className="relative flex h-2 w-2"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" /><span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" /></span>Live stock</h2>
        <Link to={d.stockLink} className="text-[12.5px] font-medium text-[#005bd3] hover:underline">Open stock →</Link>
      </div>
      <div className="space-y-3">
        {d.live.map((it) => {
          const low = it.daysLeft != null && it.daysLeft <= 7;
          return (
            <div key={it.id} className="grid grid-cols-2 gap-2 sm:grid-cols-6">
              <div className="col-span-2 sm:col-span-1">
                <p className="truncate text-[13px] font-semibold">{it.name}</p>
                <p className={`text-[11.5px] ${low ? "font-semibold text-[#b42318]" : "text-ink-faint"}`}>{it.daysLeft == null ? "Not enough sales yet for days left" : `About ${it.daysLeft} day${it.daysLeft === 1 ? "" : "s"} left${it.perDay ? ` at ${Math.round(it.perDay * 10) / 10}/day` : ""}`}</p>
              </div>
              {([
                ["In hand", it.inHand, `${it.fresh} new · ${it.rtoReady} RTO ready`, true],
                ["With courier", it.withCourier, "Shipped, not delivered yet", false],
                ["RTO coming", it.coming, "On the way back", false],
                ["RTO received today", it.today.total, it.today.total ? [`${it.today.good} good`, it.today.damaged ? `${it.today.damaged} damaged` : "", it.today.stolen ? `${it.today.stolen} stolen` : ""].filter(Boolean).join(" · ") : "None checked in yet", false],
                ["Stock value", null, rp(it.value), false],
              ] as const).map(([l, n, sub, big]) => (
                <div key={l} className={`rounded-xl px-3 py-2 ${l === "Stock value" ? "col-span-2 sm:col-span-1 " : ""}${big ? "bg-emerald-50 ring-1 ring-emerald-200" : "bg-paper"}`}>
                  <p className="text-[11px] text-ink-soft">{l}</p>
                  <p className={`num font-semibold ${big ? "text-[22px] leading-tight text-[#067647]" : "text-[17px]"}`}>{n == null ? sub : n.toLocaleString("en-IN")}</p>
                  {n != null && <p className="truncate text-[11px] text-ink-faint">{sub}</p>}
                </div>
              ))}
            </div>
          );
        })}
      </div>
      <p className="mt-2 text-[11px] text-ink-faint">Right now, not for the dates picked above. Goes down when the courier picks up a parcel, up when an RTO piece is checked in good.</p>
    </section>
  );
}

function Kpi({ i, label, paise, sub, tone }: { i: number; label: string; paise: number; sub: string; tone?: "good" | "bad" }) {
  return (
    <div className="panel lift rise min-w-0 px-3.5 py-3 sm:px-4 sm:py-3.5" style={{ animationDelay: `${i * 60}ms` }}>
      <p className="truncate text-[12px] font-medium text-ink-soft">{label}</p>
      <Money paise={paise} className={`mt-1 block truncate text-[20px] font-semibold tracking-tight sm:text-[26px] ${tone === "good" ? "text-[#067647]" : tone === "bad" ? "text-[#b42318]" : ""}`} />
      <p className="mt-0.5 truncate text-[12px] text-ink-faint" title={sub}>{sub}</p>
    </div>
  );
}

/** Shipped → delivered / RTO / in transit as one bar. */
function Funnel({ d }: { d: LD }) {
  const p = d.pnl;
  const n = p.shipped || 1;
  const parts = [{ l: "Delivered", v: p.delivered, c: "#12b76a", k: "delivered" }, { l: "RTO", v: p.rto, c: "#f04438", k: "rto" }, { l: "In transit", v: p.inTransit, c: "#98a2b3", k: "transit" }] as const;
  const [open, setOpen] = useState<null | "all" | "delivered" | "rto" | "transit">(null);
  const isRto = (st: string | null) => st === "rto" || st === "rto_transit" || st === "returned";
  const rows = d.shipList.filter((o) => open === "all" || (open === "delivered" ? o.status === "delivered" : open === "rto" ? isRto(o.status) : o.status !== "delivered" && !isRto(o.status)));
  const title = open === "all" ? "Shipped orders" : open === "delivered" ? "Delivered orders" : open === "rto" ? "RTO orders" : "In transit";
  return (<>
    {open && <OrderSheet title={`${title} · ${/\d/.test(d.label) ? d.label : d.label.toLowerCase()}`} rows={rows} onClose={() => setOpen(null)} />}
    <section className="panel rise px-4 py-3.5 sm:px-5 sm:py-4" style={{ animationDelay: "240ms" }}>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <button type="button" onClick={() => setOpen("all")} className="text-left text-[13px] text-ink-soft"><b className="num text-[20px] font-semibold text-ink">{p.shipped.toLocaleString("en-IN")}</b> shipped {/\d/.test(d.label) ? d.label : d.label.toLowerCase()}</button>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12.5px]">
          {parts.map((x) => <button type="button" key={x.l} onClick={() => setOpen(x.k)} title={`See ${x.l.toLowerCase()} orders`} className="flex items-center gap-1.5"><i className="h-2 w-2 rounded-full" style={{ background: x.c }} /><span className="text-ink-soft">{x.l}</span><b className="num">{x.v.toLocaleString("en-IN")}</b><span className="num text-ink-faint">{Math.round((x.v / n) * 100)}%</span></button>)}
        </div>
      </div>
      <div className="mt-3 flex h-2 overflow-hidden rounded-full bg-paper-sunk">
        {parts.map((x, i) => x.v > 0 && <div key={x.l} className="grow h-full" title={`${x.l}: ${x.v}`} style={{ width: `${(x.v / n) * 100}%`, background: x.c, animationDelay: `${300 + i * 120}ms` }} />)}
      </div>
    </section>
  </>);
}

/** Team pay by person: hover (or tap) the Team pay line. */
function TeamTip({ team }: { team: { name: string; full: number; stores: number; salary: number; incentive: number; hasIncentive?: boolean; note?: string }[] }) {
  const total = team.reduce((a, m) => a + m.salary + m.incentive, 0);
  return (
    <div className="pointer-events-none absolute bottom-full left-0 z-30 mb-2 hidden w-[min(380px,90vw)] rounded-xl bg-[#101828] p-3 text-[12.5px] text-white shadow-xl group-hover:block group-focus:block">
      <p className="mb-2 font-semibold">Team pay on this store</p>
      <table className="w-full">
        <thead><tr className="text-[11px] text-white/60"><th className="pb-1 text-left font-medium">Name</th><th className="pb-1 text-right font-medium">Salary</th><th className="pb-1 text-right font-medium">Incentive</th><th className="pb-1 text-right font-medium">Total</th></tr></thead>
        <tbody>
          {team.map((m) => (
            <tr key={m.name} className="border-t border-white/10">
              <td className="py-1 pr-2">{m.name}{m.stores > 1 && <span className="block text-[10.5px] text-white/55">{rp(m.full)} earned · split over {m.stores} stores</span>}{m.note && <span className="block text-[10.5px] text-white/55">Incentive: {m.note}</span>}</td>
              <td className="num py-1 text-right">{rp(m.salary)}</td>
              <td className="num py-1 text-right">{m.incentive ? rp(m.incentive) : m.hasIncentive ? rp(0) : "–"}</td>
              <td className="num py-1 text-right font-semibold">{rp(m.salary + m.incentive)}</td>
            </tr>
          ))}
          <tr className="border-t border-white/25 font-semibold"><td className="pt-1.5">Total</td><td /><td /><td className="num pt-1.5 text-right">{rp(total)}</td></tr>
        </tbody>
      </table>
    </div>
  );
}

function Breakdown({ d, onOther }: { d: LD; onOther: () => void }) {
  const p = d.pnl;
  const rows = [
    { l: "Delivered value", v: p.revenue, c: "#0B5D4B" },
    ...(p.claims > 0 ? [{ l: `Lost / stolen money received (${p.claimsCount})`, v: p.claims, c: "#12b76a" }] : []),
    { l: "Product cost", v: -p.product, c: "#667085",
      sub: [`${p.productSplit.delivered.count} delivered ${rp(p.productSplit.delivered.paise)}`,
        p.productSplit.lost.count ? `${p.productSplit.lost.count} lost by courier ${rp(p.productSplit.lost.paise)}` : null,
        p.productSplit.stolen.count ? `${p.productSplit.stolen.count} stolen / damaged ${rp(p.productSplit.stolen.paise)}` : null].filter(Boolean).join(" · ") },
    { l: "Ads", v: -p.ads, c: "#2e90fa" },
    { l: "Shipping & RTO", v: -p.shipping, c: "#f79009" },
    { l: "Packing", v: -p.packing, c: "#b54708" },
    { l: "Team pay", v: -(p.salaries + p.incentives), c: "#7a5af8", team: p.teamPay },
    { l: "Growpefy", v: -p.growpefy.total, c: "#0e9384",
      sub: [["Subscription", p.growpefy.subscription], ["Sale fees", p.growpefy.saleFees], ["WhatsApp & Wai", p.growpefy.whatsapp], ["OTP", p.growpefy.otp], ["Server (Railway)", p.growpefy.hosting]].filter(([, v]) => (v as number) > 0).map(([k, v]) => `${k} ${rp(v as number)}`).join(" · ") },
    ...(p.other > 0 || d.owner ? [{ l: "Other expenses", v: -p.other, c: "#c11574", sub: p.otherBy.length ? p.otherBy.map((x) => `${x.category} ${rp(x.paise)}`).join(" · ") : "Rent, electricity, internet … add them with Other expenses", add: d.owner }] : []),
  ] as { l: string; v: number; c: string; sub?: string; add?: boolean; team?: { name: string; full: number; stores: number; salary: number; incentive: number; hasIncentive?: boolean; note?: string }[] }[];
  const max = Math.max(1, ...rows.map((r) => Math.abs(r.v)), Math.abs(p.profit));
  return (
    <section className="panel rise p-4 sm:p-5" style={{ animationDelay: "300ms" }}>
      <h2 className="mb-4 text-[15px] font-semibold">Where the money went</h2>
      <ul className="space-y-3.5">
        {rows.map((r, i) => (
          <li key={r.l} className={`bar-row ${r.team?.length ? "group relative cursor-help" : ""}`} tabIndex={r.team?.length ? 0 : undefined}>
            {r.team && r.team.length > 0 && <TeamTip team={r.team} />}
            <div className="mb-1.5 flex items-baseline justify-between gap-3 text-[13px]">
              <span className="text-ink-soft">{r.l}{r.team?.length ? <span className="ml-1 text-[11px] text-ink-faint underline decoration-dotted">who?</span> : null}{i > 0 && p.revenue > 0 && Math.abs(r.v) > 0 && <span className="ml-1.5 text-[11.5px] text-ink-faint">{Math.round((Math.abs(r.v) / p.revenue) * 100)}%</span>}</span>
              <span className="flex items-baseline gap-2">{r.add && <button type="button" onClick={onOther} className="text-[11.5px] font-medium text-[#005bd3] hover:underline">+ Add</button>}<span className={`num font-semibold ${r.v < 0 ? "text-ink-soft" : ""}`}>{r.v < 0 ? "−" : ""}{rp(Math.abs(r.v))}</span></span>
            </div>
            {r.sub && <p className="-mt-1 mb-1.5 text-[11.5px] text-ink-faint">{r.sub}</p>}
            <div className="h-1.5 overflow-hidden rounded-full bg-paper-sunk">
              <div className="bar-fill grow h-full rounded-full" style={{ width: `${Math.max(Math.abs(r.v) > 0 ? 0.8 : 0, (Math.abs(r.v) / max) * 100)}%`, background: r.c, animationDelay: `${350 + i * 70}ms` }} />
            </div>
          </li>
        ))}
        <li className="bar-row border-t border-rule pt-3">
          <div className="mb-1.5 flex items-baseline justify-between gap-3">
            <span className="text-[14px] font-semibold">{p.profit >= 0 ? "Profit" : "Loss"}{p.revenue > 0 && p.revenue - p.profit > 0 && <span className="ml-1.5 text-[11.5px] font-normal text-ink-faint">{Math.round((p.profit / (p.revenue - p.profit)) * 100)}% on the money put in</span>}</span>
            <Money paise={p.profit} className={`text-[15px] font-bold ${p.profit >= 0 ? "text-[#067647]" : "text-[#b42318]"}`} />
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-paper-sunk"><div className="bar-fill grow h-full rounded-full" style={{ width: `${(Math.abs(p.profit) / max) * 100}%`, background: p.profit >= 0 ? "#12b76a" : "#f04438", animationDelay: "800ms" }} /></div>
        </li>
      </ul>
      <p className="mt-3 text-[11.5px] text-ink-faint">Cost % = share of delivered value. Profit % = profit ÷ everything put in (all the costs above).</p>
    </section>
  );
}

function UnitEconomics({ d }: { d: LD }) {
  const p = d.pnl;
  const rows = [["Ads", p.perShipped.ads], ["Shipping & RTO", p.perShipped.shipping], ["Packing", p.perShipped.packing], ["Team pay", p.perShipped.salary]] as const;
  return (
    <section className="panel rise p-5" style={{ animationDelay: "360ms" }}>
      <h2 className="mb-3 text-[15px] font-semibold">Per shipped order</h2>
      <dl className="divide-y divide-rule text-[13px]">
        {rows.map(([l, v]) => <div key={l} className="flex items-center justify-between py-2"><dt className="text-ink-soft">{l}</dt><dd className="num font-semibold">{rp(v)}</dd></div>)}
      </dl>
      {p.missingCosts > 0 && <p className="mt-2 text-[11.5px] text-ink-faint">{p.missingCosts} shipment{p.missingCosts === 1 ? "" : "s"} without a courier rate yet.</p>}
    </section>
  );
}

/** COD the courier should pay out, by day. */
function CodComing({ d }: { d: LD }) {
  const c = d.cod;
  if (!c.days.length) return null;
  const day = (s: string) => s === c.today ? "Today" : new Date(`${s}T00:00:00Z`).toLocaleDateString("en-IN", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });
  const total = c.days.reduce((a, x) => a + x.paise, 0);
  const [open, setOpen] = useState<string | null>(null);
  const pick = c.days.find((x) => x.day === open);
  return (<>
    {pick && <OrderSheet title={`COD coming ${day(pick.day)} · ${rp(pick.paise)}`} note={`Delivered COD orders whose cash the courier should pay out on this day (delivery + ${c.cycle} day${c.cycle === 1 ? "" : "s"}; Sunday moves to Monday). Prepaid orders aren't here: that money already came online.`}
      rows={pick.list.map((o) => ({ id: o.id, name: o.name, status: "delivered", product: o.product, customer: o.customer, city: o.city, paise: o.paise, method: "COD", at: o.deliveredAt, tag: o.tag }))} onClose={() => setOpen(null)} />}
    <section className="panel rise p-5" style={{ animationDelay: "420ms" }}>
      <div className="mb-3 flex items-baseline justify-between gap-2">
        <h2 className="text-[15px] font-semibold">COD coming</h2>
        <span className="num text-[13px] font-semibold">{rp(total)}</span>
      </div>
      <ul className="space-y-1.5 text-[13px]">
        {c.days.slice(0, 5).map((x) => (
          <li key={x.day}>
            <button type="button" onClick={() => setOpen(x.day)} className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left transition hover:bg-paper">
              <span className={x.day === c.today ? "font-semibold text-[#067647]" : "text-ink-soft"}>{day(x.day)}</span>
              <span className="text-[12px] text-ink-faint">{x.orders} order{x.orders === 1 ? "" : "s"}</span>
              <span className="num font-semibold">{rp(x.paise)}</span>
            </button>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-[11px] text-ink-faint">Delivered COD, expected {c.cycle} day{c.cycle === 1 ? "" : "s"} after delivery.</p>
    </section>
  </>);
}


/** Product costs, packing, team pay and COD payout days, in a side sheet (owner only). */
function CostsSheet({ d, start, onClose }: { d: LD; start: "products" | "other"; onClose: () => void }) {
  const [tab, setTab] = useState<"products" | "packing" | "team" | "other">(start);
  useEffect(() => { const k = (e: KeyboardEvent) => e.key === "Escape" && onClose(); window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k); }, [onClose]);
  const tabs = [["products", "Product costs"], ["packing", "Packing"], ["team", "Team pay"], ["other", "Other expenses"]] as const;
  return (
    <div className="fixed inset-0 z-[60] flex justify-end">
      <button type="button" aria-label="Close" onClick={onClose} className="pnl-dim absolute inset-0 bg-black/30" />
      <aside className="pnl-sheet relative flex h-full w-full max-w-[760px] flex-col bg-surface shadow-2xl" role="dialog" aria-label="Costs">
        <div className="flex items-center justify-between border-b border-rule px-5 py-3.5">
          <div><h2 className="text-[16px] font-semibold">Costs</h2><p className="text-[12px] text-ink-soft">Each cost applies from its date, so price changes, raises and people leaving land on the right orders.</p></div>
          <button type="button" onClick={onClose} aria-label="Close" className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-ink-soft transition hover:bg-paper hover:text-ink"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden><path d="M6 6l12 12M18 6 6 18" /></svg></button>
        </div>
        <nav className="flex gap-5 border-b border-rule px-5 text-[13px] font-medium">
          {tabs.map(([k, l]) => <button key={k} type="button" onClick={() => setTab(k)} className={`-mb-px border-b-2 py-2.5 transition ${tab === k ? "border-ink text-ink" : "border-transparent text-ink-soft hover:text-ink"}`}>{l}</button>)}
        </nav>
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
          {tab === "products" && <ProductCosts d={d} />}
          {tab === "packing" && <Packing d={d} />}
          {tab === "team" && <TeamPay d={d} />}
          {tab === "other" && <OtherExpenses d={d} />}
        </div>
      </aside>
    </div>
  );
}

/** The store's own other expenses (rent, electricity …) for the period: add on a day, remove a wrong one. */
function OtherExpenses({ d }: { d: LD }) {
  const f = useFetcher<{ ok: string | null; error: string | null }>();
  const del = useFetcher<{ ok: string | null; error: string | null }>();
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => { if (f.state === "idle" && f.data?.ok) form.current?.reset(); }, [f.state, f.data]);
  const total = d.expenses.reduce((a, e) => a + e.paise, 0);
  return (
    <div className="space-y-4 border-t border-rule px-5 py-4">
      <p className="text-[12.5px] text-ink-soft">Anything else the store spends: rent, electricity, internet, tea, travel. Each one is a cost in the P&L on its day, so pick the range that includes that day to see it.</p>
      <f.Form ref={form} method="post" className="grid gap-2.5 rounded-xl bg-paper p-3 sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:items-end">
        <input type="hidden" name="intent" value="expense-add" />
        <label className="text-[11px]"><span className="block text-ink-soft">Date</span><input name="day" type="date" required max={d.today} defaultValue={d.today} className="input h-9" /></label>
        <label className="text-[11px]"><span className="block text-ink-soft">What for</span>
          <input name="category" required list="expense-categories" maxLength={40} placeholder="Rent, Electricity …" className="input h-9 w-full" />
          <datalist id="expense-categories">{d.categories.map((c) => <option key={c} value={c} />)}</datalist>
        </label>
        <label className="text-[11px]"><span className="block text-ink-soft">Amount (₹)</span><input name="amount" inputMode="decimal" required placeholder="0" className="input h-9 w-28" /></label>
        <label className="text-[11px] sm:col-span-2"><span className="block text-ink-soft">Note (optional)</span><input name="note" maxLength={120} placeholder="e.g. December rent" className="input h-9 w-full" /></label>
        <button type="submit" disabled={f.state !== "idle"} className="btn-primary h-9">{f.state !== "idle" ? "Adding…" : "Add expense"}</button>
        <div className="sm:col-span-3"><Msg f={f} /></div>
      </f.Form>
      <div>
        <div className="mb-2 flex items-baseline justify-between text-[13px]"><span className="font-semibold">In {d.label}</span><span className="num font-semibold">{rp(total)}</span></div>
        {d.expenses.length === 0 ? <p className="text-[12.5px] text-ink-faint">No other expenses in this period.</p> : (
          <ul className="divide-y divide-rule rounded-xl ring-1 ring-rule">
            {d.expenses.map((e) => (
              <li key={e.id} className="flex items-center gap-3 px-3 py-2 text-[13px]">
                <span className="w-24 shrink-0 text-ink-soft">{dmy(e.day)}</span>
                <span className="min-w-0 flex-1"><span className="font-medium">{e.category}</span>{e.note && <span className="block truncate text-[11.5px] text-ink-faint">{e.note}</span>}</span>
                <span className="num font-semibold">{rp(e.paise)}</span>
                <del.Form method="post" onSubmit={(ev) => { if (!window.confirm(`Remove ${e.category} ${rp(e.paise)}?`)) ev.preventDefault(); }}>
                  <input type="hidden" name="intent" value="expense-delete" /><input type="hidden" name="id" value={e.id} />
                  <button type="submit" aria-label="Remove" className="grid h-7 w-7 place-items-center rounded-lg text-ink-faint transition hover:bg-paper hover:text-[#b42318]">×</button>
                </del.Form>
              </li>
            ))}
          </ul>
        )}
        <Msg f={del} />
      </div>
    </div>
  );
}

/** Page through a list: rows per page and < > (search params `${k}` page, `${n}` size). */
function Pager({ info, k, n }: { info: { page: number; pages: number; size: number; total: number }; k: string; n: string }) {
  const [params] = useSearchParams();
  const to = (page: number, size = info.size) => { const q = new URLSearchParams(params); q.set(k, String(page)); q.set(n, String(size)); return `?${q}`; };
  const navigate = useNavigate();
  const from = info.total ? (info.page - 1) * info.size + 1 : 0, till = Math.min(info.total, info.page * info.size);
  const btn = "grid h-8 w-8 place-items-center rounded-lg ring-1 ring-rule transition hover:bg-paper";
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-rule px-4 py-2.5 text-[12.5px] text-ink-soft sm:px-5">
      <label className="flex items-center gap-2"><span className="hidden sm:inline">Rows per page</span><span className="sm:hidden">Rows</span>
        <select value={info.size} onChange={(e) => navigate(to(1, Number(e.target.value)), { preventScrollReset: true })} className="input h-8 w-[72px] py-0 text-[12.5px]">
          {[10, 25, 50, 100].map((x) => <option key={x} value={x}>{x}</option>)}
        </select></label>
      <div className="flex items-center gap-2">
        <span className="num">{from.toLocaleString("en-IN")}–{till.toLocaleString("en-IN")} of {info.total.toLocaleString("en-IN")}</span>
        {info.page > 1 ? <Link to={to(info.page - 1)} preventScrollReset aria-label="Previous page" className={btn}>‹</Link> : <span className={`${btn} opacity-40`} aria-hidden>‹</span>}
        {info.page < info.pages ? <Link to={to(info.page + 1)} preventScrollReset aria-label="Next page" className={btn}>›</Link> : <span className={`${btn} opacity-40`} aria-hidden>›</span>}
      </div>
    </div>
  );
}

const dmy = (s: string) => new Date(`${s}T00:00:00Z`).toLocaleDateString("en-IN", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" });
function Msg({ f }: { f: { state: string; data?: { ok: string | null; error: string | null } } }) {
  if (f.state !== "idle" || !f.data) return null;
  return f.data.error ? <p className="text-[12px] text-[#b42318]">{f.data.error}</p> : <p className="text-[12px] text-[#067647]">{f.data.ok}</p>;
}

function ProductCosts({ d }: { d: LD }) {
  const [all, setAll] = useState(false);
  const list = all ? d.products : d.products.slice(0, 8);
  return (
    <div className="space-y-3 border-t border-rule px-5 py-4">
      <p className="text-[12.5px] text-ink-soft">Purchase cost per unit, for each variant. When the buying price changes, add the new cost with the date it starts; older orders keep the cost of their date. You can also set it on the product page.</p>
      {d.products.length === 0 ? <p className="text-[12.5px] text-ink-faint">No products yet.</p> : <ul className="space-y-2">{list.map((p) => <li key={p.id}><ProductCostEditor item={p} action={d.costAction} today={d.today} compact /></li>)}</ul>}
      {d.products.length > 8 && <button type="button" onClick={() => setAll(!all)} className="text-[12.5px] font-medium text-[#005bd3] hover:underline">{all ? "Show less" : `Show all ${d.products.length} products`}</button>}
    </div>
  );
}

const MODES = { every: "New on every shipment", box: "Courier box (reused on re-ship)", product: "Comes back with the product" } as const;
type EItem = PackItem & { rs: string };
type ESet = { id: string; name: string; products: number[]; versions: { from: string; items: EItem[] }[] };
const toE = (sets: PackSet[]): ESet[] => sets.map((p) => ({ id: p.id, name: p.name, products: p.products ?? [], versions: p.versions.map((v) => ({ from: v.from, items: v.items.map((i) => ({ ...i, rs: String(i.costPaise / 100) })) })) }));
const full = (items: EItem[]) => items.reduce((a, i) => a + (Number(i.rs) || 0), 0);
const repack = (items: EItem[]) => items.reduce((a, i) => a + (i.mode === "every" || (i.mode === "box" && (i.uses ?? 1) < 2) ? Number(i.rs) || 0 : 0), 0);
const STARTER: EItem[] = [{ name: "Product box", costPaise: 0, mode: "product", rs: "" }, { name: "Courier box", costPaise: 0, mode: "box", uses: 2, rs: "" }, { name: "Label", costPaise: 0, mode: "every", rs: "" }, { name: "Envelope / tape", costPaise: 0, mode: "every", rs: "" }];

function Packing({ d }: { d: LD }) {
  const f = useFetcher<{ ok: string | null; error: string | null }>();
  const cod = useFetcher<{ ok: string | null; error: string | null }>();
  const [sets, setSets] = useState<ESet[]>(() => d.pnl.pack.sets.length ? toE(d.pnl.pack.sets) : [{ id: "standard", name: "Standard", products: [], versions: [{ from: "2000-01-01", items: STARTER }] }]);
  const [dirty, setDirty] = useState(false);
  const upd = (i: number, fn: (p: ESet) => ESet) => { setSets(sets.map((p, j) => (j === i ? fn(p) : p))); setDirty(true); };
  const save = () => {
    f.submit({ intent: "packs", sets: JSON.stringify(sets.map((p) => ({ id: p.id, name: p.name, products: p.products, versions: p.versions.map((v) => ({ from: v.from, items: v.items.map((i) => ({ name: i.name, costPaise: Math.round((Number(i.rs) || 0) * 100), mode: i.mode, uses: i.uses })) })) }))) }, { method: "post" });
    setDirty(false);
  };
  return (
    <div className="space-y-4 border-t border-rule px-5 py-4">
      <p className="text-[12.5px] text-ink-soft">Make a packing type for each way you pack (box, pouch…) and pick which products use it. When material rates change, add new rates from a date: older orders keep the old rates. RTO stock that goes out again is counted as a cheaper re-pack.</p>
      {sets.map((p, i) => <PackType key={p.id} p={p} d={d} others={sets.filter((_, j) => j !== i)} onChange={(fn) => upd(i, fn)} onRemove={sets.length > 1 ? () => { setSets(sets.filter((_, j) => j !== i)); setDirty(true); } : undefined} />)}
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => { setSets([...sets, { id: `p${Date.now().toString(36)}`, name: "Pouch", products: [], versions: [{ from: d.today, items: [{ name: "Pouch (panni)", costPaise: 0, mode: "every", rs: "" }, { name: "Label", costPaise: 0, mode: "every", rs: "" }] }] }]); setDirty(true); }}
          className="text-[12.5px] font-medium text-[#005bd3] hover:underline">+ Add packing type</button>
        <button type="button" disabled={f.state !== "idle"} onClick={save} className="btn-primary h-9 px-4 text-[12.5px]">{f.state !== "idle" ? "Saving…" : dirty ? "Save packing" : "Saved"}</button>
        <Msg f={f} />
      </div>
      {d.pnl.pack.repacks > 0 && <p className="text-[12px] text-ink-soft">This period: {d.pnl.pack.fresh} new packs, {d.pnl.pack.repacks} re-packs of RTO stock.</p>}
      <cod.Form method="post" className="flex flex-wrap items-end gap-2 border-t border-rule pt-3">
        <input type="hidden" name="intent" value="cod-days" />
        <label className="text-[11px]"><span className="block text-ink-soft">COD paid out after (days)</span><input name="codDays" inputMode="numeric" defaultValue={d.cod.cycle} className="input h-9 w-24" /></label>
        <label className="text-[11px]"><span className="block text-ink-soft">Bank holidays (no COD payout)</span><input name="codHolidays" defaultValue={d.cod.holidays.join(", ")} placeholder="2027-03-22, 2027-10-29" className="input h-9 w-64" /></label>
        <label className="text-[11px]"><span className="block text-ink-soft">GST on ad spend (%)</span><input name="adsGst" inputMode="decimal" defaultValue={d.pnl.adsGst} className="input h-9 w-24" /></label>
        <button type="submit" className="btn-secondary h-9 px-3 text-[12.5px]">Save</button>
        <Msg f={cod} />
        <p className="w-full text-[11px] text-ink-faint">Courier pays Mon–Fri: Thursday's and Friday's COD on Monday, Saturday's and Sunday's on Tuesday. 26 Jan, 15 Aug, 2 Oct and 25 Dec are already counted; add Holi, Diwali and other bank holidays above.</p>
      </cod.Form>
    </div>
  );
}

function PackType({ p, d, others, onChange, onRemove }: { p: ESet; d: LD; others: ESet[]; onChange: (fn: (p: ESet) => ESet) => void; onRemove?: () => void }) {
  const [vi, setVi] = useState(p.versions.length - 1);
  const v = p.versions[Math.min(vi, p.versions.length - 1)];
  const isDefault = !p.products.length;
  const taken = new Set(others.flatMap((o) => o.products));
  const setItems = (items: EItem[]) => onChange((x) => ({ ...x, versions: x.versions.map((y, j) => (j === Math.min(vi, x.versions.length - 1) ? { ...y, items } : y)) }));
  const setItem = (i: number, patch: Partial<EItem>) => setItems(v.items.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const dmyS = (s: string) => (s <= "2000-12-31" ? "the start" : dmy(s));
  return (
    <div className="space-y-3 rounded-xl bg-paper px-3.5 py-3">
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-[11px]"><span className="block text-ink-soft">Packing type</span><input value={p.name} onChange={(e) => onChange((x) => ({ ...x, name: e.target.value }))} className="input h-9 w-44" /></label>
        <label className="min-w-[200px] flex-1 text-[11px]"><span className="block text-ink-soft">Used for</span>
          <select multiple value={p.products.map(String)} onChange={(e) => onChange((x) => ({ ...x, products: [...e.target.selectedOptions].map((o) => Number(o.value)) }))} className="input h-20 w-full py-1">
            {d.products.filter((pr) => !taken.has(pr.id)).map((pr) => <option key={pr.id} value={pr.id}>{pr.title}</option>)}
          </select>
          <span className="text-ink-faint">{isDefault ? "No products picked: used for every product without its own packing type." : `${p.products.length} product${p.products.length === 1 ? "" : "s"}. Ctrl/⌘-click to pick more.`}</span></label>
        {onRemove && <button type="button" onClick={onRemove} className="h-9 px-2 text-[12px] text-ink-faint hover:text-[#b42318]">Remove type</button>}
      </div>
      <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
        <span className="text-ink-soft">Rates:</span>
        {p.versions.map((x, j) => (
          <button key={j} type="button" onClick={() => setVi(j)} className={`rounded-full px-2.5 py-0.5 ring-1 ${j === Math.min(vi, p.versions.length - 1) ? "bg-white font-semibold ring-[#0B5D4B]" : "ring-rule text-ink-soft"}`}>
            from {dmyS(x.from)} · ₹{full(x.items).toLocaleString("en-IN")}
          </button>
        ))}
        <button type="button" onClick={() => { onChange((x) => ({ ...x, versions: [...x.versions, { from: d.today, items: v.items.map((i) => ({ ...i })) }] })); setVi(p.versions.length); }} className="font-medium text-[#005bd3] hover:underline">+ New rates from a date</button>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-[11px]"><span className="block text-ink-soft">These rates apply from</span>
          <input type="date" value={v.from <= "2000-12-31" ? "" : v.from} onChange={(e) => onChange((x) => ({ ...x, versions: x.versions.map((y, j) => (j === Math.min(vi, x.versions.length - 1) ? { ...y, from: e.target.value || "2000-01-01" } : y)) }))} className="input h-9 w-40" />
          <span className="block text-ink-faint">{v.from <= "2000-12-31" ? "Empty = from the start" : ""}</span></label>
        {p.versions.length > 1 && <button type="button" onClick={() => { onChange((x) => ({ ...x, versions: x.versions.filter((_, j) => j !== Math.min(vi, x.versions.length - 1)) })); setVi(0); }} className="h-9 px-2 text-[12px] text-ink-faint hover:text-[#b42318]">Delete these rates</button>}
      </div>
      <ul className="space-y-2">
        {v.items.map((it, i) => (
          <li key={i} className="flex flex-wrap items-end gap-2">
            <label className="min-w-[140px] flex-1 text-[11px]"><span className="block text-ink-soft">Item</span><input value={it.name} onChange={(e) => setItem(i, { name: e.target.value })} className="input h-9" /></label>
            <label className="text-[11px]"><span className="block text-ink-soft">Cost ₹</span><input value={it.rs} onChange={(e) => setItem(i, { rs: e.target.value })} inputMode="decimal" className="input h-9 w-24" /></label>
            <label className="text-[11px]"><span className="block text-ink-soft">Type</span>
              <select value={it.mode} onChange={(e) => setItem(i, { mode: e.target.value as EItem["mode"], uses: e.target.value === "box" ? it.uses ?? 2 : undefined })} className="input h-9 w-60">
                {Object.entries(MODES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select></label>
            {it.mode === "box" && <label className="text-[11px]"><span className="block text-ink-soft">Trips</span><input value={it.uses ?? 2} onChange={(e) => setItem(i, { uses: Number(e.target.value) || 1 })} inputMode="numeric" className="input h-9 w-16" /></label>}
            <button type="button" onClick={() => setItems(v.items.filter((_, j) => j !== i))} className="h-9 px-2 text-[12px] text-ink-faint hover:text-[#b42318]">Remove</button>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-3 text-[12px]">
        <button type="button" onClick={() => setItems([...v.items, { name: "", costPaise: 0, mode: "every", rs: "" }])} className="font-medium text-[#005bd3] hover:underline">+ Add item</button>
        <span className="text-ink-soft">New pack ₹{full(v.items).toLocaleString("en-IN")} · re-pack of RTO stock ₹{repack(v.items).toLocaleString("en-IN")}</span>
      </div>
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

const RULE = {
  per_delivered: "₹ per delivered order", per_unit: "₹ per delivered unit of a product", profit_pct: "% of profit (sale − product cost − shipping)", batch_profit_pct: "% of each batch's profit, all costs (1–7, 8–14, 15–21, 22–end)",
  delivery_target: "Delivery % target: % of the profit of deliveries above it", profit_target: "Profit % target: % of the profit above it",
} as const;
const ruleText = (r: { type: string; amount: number; target?: number | null; product?: string | null }) =>
  r.type === "delivery_target" ? `${r.amount / 100}% of the profit of deliveries above ${(r.target ?? 0) / 100}% delivered`
    : r.type === "profit_target" ? `${r.amount / 100}% of the profit above ${(r.target ?? 0) / 100}% profit`
      : r.type === "batch_profit_pct" ? `${r.amount / 100}% of batch profit` : r.type === "profit_pct" ? `${r.amount / 100}% of profit`
        : `₹${r.amount / 100} ${r.type === "per_unit" ? `per unit${r.product ? ` of ${r.product}` : ""}` : "per delivered order"}`;
function MemberPay({ m, d }: { m: LD["pnl"]["team"][number]; d: LD }) {
  const sal = useFetcher<{ ok: string | null; error: string | null }>();
  const left = useFetcher<{ ok: string | null; error: string | null }>();
  const rule = useFetcher<{ ok: string | null; error: string | null }>();
  const act = useFetcher();
  const [type, setType] = useState<keyof typeof RULE>("per_delivered");
  const [prod, setProd] = useState(d.products[0] ? `gp:${d.products[0].id}` : "");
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
                <span className="font-medium">{ruleText(r)}</span>
                <span className="text-ink-faint">{r.scope === "all" ? "all store orders" : "orders they confirmed"} · from {dmy(r.from)}{r.to ? ` to ${dmy(r.to)}` : ""}</span>
                <button type="button" onClick={() => act.submit({ intent: "rule-scope", id: String(r.id), scope: r.scope === "all" ? "theirs" : "all" }, { method: "post" })} className="text-[12px] text-[#005bd3] hover:underline">{r.scope === "all" ? "Count only their orders" : "Count all store orders"}</button>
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
              <select name="product" value={prod} onChange={(e) => setProd(e.target.value)} className="input h-9 w-56">{d.products.map((p) => <option key={p.id} value={`gp:${p.id}`}>{p.title}</option>)}</select>
              <input type="hidden" name="productLabel" value={d.products.find((p) => `gp:${p.id}` === prod)?.title ?? ""} /></label>
          )}
          {(type === "delivery_target" || type === "profit_target") && (
            <label className="text-[11px]"><span className="block text-ink-soft">{type === "delivery_target" ? "Target: % delivered" : "Target: % profit"}</span><input name="target" inputMode="decimal" required placeholder={type === "delivery_target" ? "30" : "45"} className="input h-9 w-24" /></label>
          )}
          <label className="text-[11px]"><span className="block text-ink-soft">{type === "per_delivered" || type === "per_unit" ? "₹" : type === "delivery_target" || type === "profit_target" ? "Incentive % above it" : "%"}</span><input name="amount" inputMode="decimal" required placeholder={type === "profit_target" ? "2" : ""} className="input h-9 w-24" /></label>
          <label className="text-[11px]"><span className="block text-ink-soft">On</span>
            <select name="scope" className="input h-9 w-44"><option value="theirs">Orders they confirmed</option><option value="all">All store orders</option></select></label>
          <label className="text-[11px]"><span className="block text-ink-soft">From</span><input name="from" type="date" defaultValue={`${d.today.slice(0, 8)}01`} className="input h-9 w-36" /></label>
          <button type="submit" className="btn-secondary h-9 px-3 text-[12.5px]" disabled={rule.state !== "idle"}>Add rule</button>
        </rule.Form>
        {(type === "delivery_target" || type === "profit_target") && (
          <p className="text-[11.5px] leading-snug text-ink-soft">{type === "delivery_target"
            ? "Each month: of the orders shipped, the target % must be delivered. Paid only on the deliveries above it: incentive % of their profit (sale − product − shipping − packing − ads). E.g. 150 shipped, 30% target = 45; 60 delivered → 15 extra × profit × %."
            : "Each month: profit ÷ everything put in (product, shipping, packing, ads, Growpefy, team salaries). Paid only on the profit above the target. E.g. put in ₹1,00,000, back ₹2,00,000 → profit ₹1,00,000; target 45% = ₹45,000; 2% of ₹55,000 = ₹1,100."}
            {" "}Pick “All store orders” for the person doing out-for-delivery: every order the callers confirm counts for them.</p>
        )}
        <Msg f={rule} />
      </div>
    </li>
  );
}

/** Every shipped order: revenue against its costs (10 a page; up to 100). */
function PnlOrders({ d }: { d: LD }) {
  const st = (s: string | null) => s === "delivered" ? ["Delivered", "bg-[#ecfdf3] text-[#067647]"] : s === "rto" || s === "rto_transit" || s === "returned" ? ["RTO", "bg-[#fef3f2] text-[#b42318]"] : ["On the way", "bg-paper-sunk text-ink-soft"];
  if (!d.ordersPage.total) return null;
  return (
    <section className="panel rise overflow-hidden" style={{ animationDelay: "480ms" }}>
      <div className="flex items-center justify-between px-5 py-3.5">
        <h2 className="text-[15px] font-semibold">Order by order</h2>
        <span className="text-[12px] text-ink-faint">{d.ordersPage.total.toLocaleString("en-IN")} shipped</span>
      </div>
      <ul className="divide-y divide-rule border-t border-rule sm:hidden">
        {d.pnl.list.map((o) => {
          const [label, tone] = st(o.status);
          const cost = (o.product ?? 0) + o.ads + (o.shipping ?? 0) + o.packing + o.salary;
          return (
            <li key={o.id} className="px-4 py-3">
              <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2"><span className="num truncate font-semibold">{o.name}</span><span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${tone}`}>{label}</span></span>
                <span className={`num shrink-0 font-semibold ${o.net < 0 ? "text-[#b42318]" : "text-[#067647]"}`}>{o.net < 0 ? "−" : ""}{rp(Math.abs(o.net))}</span>
              </div>
              <p className="mt-0.5 truncate text-[12px] text-ink-faint">{o.method} · {o.city} · revenue {o.revenue ? rp(o.revenue) : "—"} · cost {rp(cost)}</p>
            </li>
          );
        })}
      </ul>
      <div className="hidden overflow-x-auto sm:block">
        <table className="w-full min-w-[860px] text-[13px]">
          <thead className="bg-[#fafafa] text-left text-[11.5px] uppercase tracking-wide text-ink-faint"><tr className="border-y border-rule">
            <th className="px-5 py-2.5 font-medium">Order</th><th className="px-3 py-2.5 font-medium">Status</th><th className="px-3 py-2.5 text-right font-medium">Revenue</th><th className="px-3 py-2.5 text-right font-medium">Product</th>
            <th className="px-3 py-2.5 text-right font-medium">Ads</th><th className="px-3 py-2.5 text-right font-medium">Shipping</th><th className="px-3 py-2.5 text-right font-medium">Packing</th>
            <th className="px-3 py-2.5 text-right font-medium">Team pay</th><th className="px-5 py-2.5 text-right font-medium">Net</th>
          </tr></thead>
          <tbody className="divide-y divide-rule">
            {d.pnl.list.map((o) => {
              const [label, tone] = st(o.status);
              return (
                <tr key={o.id} className="hover:bg-[#f9fafb]">
                  <td className="px-5 py-2.5"><span className="num font-semibold">{o.name}</span><span className="block text-[11.5px] text-ink-faint">{o.method} · {o.city}</span></td>
                  <td className="px-3"><span className={`rounded-full px-2 py-0.5 text-[11.5px] font-semibold ${tone}`}>{label}</span></td>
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
      <Pager info={d.ordersPage} k="op" n="os" />
    </section>
  );
}

/** Delivered value by payment method and courier (the old Remittance view). */
function DeliveredView({ d }: { d: LD }) {
  const [params] = useSearchParams();
  const t = d.totals;
  const payHref = (id: string) => { const q = new URLSearchParams(params); id === "all" ? q.delete("pay") : q.set("pay", id); q.delete("dp"); return `?${q}`; };
  return (
    <div className="space-y-5">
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
        <section className="panel rise p-5"><h2 className="mb-3 text-[15px] font-semibold">Delivered value over time</h2>{t.orders ? <RevenueChart buckets={d.buckets} showAds={false} /> : <Empty />}</section>
        <section className="panel rise p-5"><h2 className="mb-3 text-[15px] font-semibold">COD vs prepaid</h2>{t.orders ? <Donut cod={t.cod} prepaid={t.prepaid} codOrders={t.codOrders} prepaidOrders={t.prepaidOrders} /> : <Empty />}</section>
      </div>
      {d.couriers.length > 0 && (
        <section className="panel overflow-hidden">
          <h2 className="px-5 py-3.5 text-[15px] font-semibold">By courier</h2>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-sm">
              <thead className="bg-[#fafafa] text-left text-[11.5px] uppercase tracking-wide text-ink-faint"><tr className="border-y border-rule">
                <th className="px-5 py-2.5 font-medium">Courier</th><th className="px-3 py-2.5 text-right font-medium">COD orders</th><th className="px-3 py-2.5 text-right font-medium">COD to remit</th>
                <th className="px-3 py-2.5 text-right font-medium">Prepaid orders</th><th className="px-3 py-2.5 text-right font-medium">Prepaid value</th><th className="px-5 py-2.5 font-medium">Share</th>
              </tr></thead>
              <tbody className="divide-y divide-rule">
                {d.couriers.map((c) => {
                  const share = t.total ? ((c.cod + c.prepaid) / t.total) * 100 : 0;
                  return (
                    <tr key={c.name} className="hover:bg-[#f9fafb]">
                      <td className="px-5 py-2.5 font-medium">{c.name}</td>
                      <td className="num px-3 py-2.5 text-right">{c.codOrders.toLocaleString("en-IN")}</td>
                      <td className="num px-3 py-2.5 text-right font-semibold">{inr(c.cod)}</td>
                      <td className="num px-3 py-2.5 text-right">{c.prepaidOrders.toLocaleString("en-IN")}</td>
                      <td className="num px-3 py-2.5 text-right">{inr(c.prepaid)}</td>
                      <td className="px-5 py-2.5"><div className="flex items-center gap-2"><div className="h-1.5 w-24 overflow-hidden rounded-full bg-paper-sunk"><div className="grow h-full rounded-full bg-ink" style={{ width: `${share}%` }} /></div><span className="num text-xs text-ink-soft">{Math.round(share)}%</span></div></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {d.deliveredPage.total > 0 && (
        <section className="panel overflow-hidden">
          <div className="flex items-center justify-between px-5 py-3.5">
            <h2 className="text-[15px] font-semibold">Delivered orders</h2>
            <span className="text-[12px] text-ink-faint">{d.deliveredPage.total.toLocaleString("en-IN")} orders</span>
          </div>
          <ul className="divide-y divide-rule border-t border-rule sm:hidden">
            {d.list.map((o) => (
              <li key={o.id} className="flex items-center justify-between gap-3 px-4 py-3">
                <span className="min-w-0"><span className="num block font-semibold">{o.name} <span className="text-[11px] font-semibold" style={{ color: o.method === "COD" ? "#b0461a" : PREPAID }}>{o.method}</span></span><span className="block truncate text-[12px] text-ink-faint">{o.customer} · {o.city} · {when(o.at)}</span></span>
                <span className="num shrink-0 font-semibold">{inr(o.amount)}</span>
              </li>
            ))}
          </ul>
          <div className="hidden overflow-x-auto sm:block">
            <table className="w-full min-w-[640px] text-sm">
              <thead className="bg-[#fafafa] text-left text-[11.5px] uppercase tracking-wide text-ink-faint"><tr className="border-y border-rule">
                <th className="px-5 py-2.5 font-medium">Order</th><th className="px-3 py-2.5 font-medium">Delivered</th><th className="px-3 py-2.5 font-medium">Customer</th>
                <th className="px-3 py-2.5 font-medium">Courier · AWB</th><th className="px-3 py-2.5 font-medium">Payment</th><th className="px-5 py-2.5 text-right font-medium">Amount</th>
              </tr></thead>
              <tbody className="divide-y divide-rule">
                {d.list.map((o) => (
                  <tr key={o.id} className="hover:bg-[#f9fafb]">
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
          <Pager info={d.deliveredPage} k="dp" n="ds" />
        </section>
      )}
      <p className="flex items-start gap-1.5 text-xs text-ink-faint"><Icon name="help" className="mt-px h-3.5 w-3.5 shrink-0" />
        Worked out from your orders' delivery status. Your courier's payout can differ by its fees, COD charges and payout cycle.</p>
    </div>
  );
}

function Card({ label, value, sub, accent, muted }: { label: string; value: string; sub: string; accent: string; muted?: boolean }) {
  return (
    <div className={`panel lift rise relative overflow-hidden px-4 py-3.5 ${muted ? "opacity-50" : ""}`}>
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
