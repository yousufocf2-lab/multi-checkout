// Team pay: salary and incentive, the way the owner pays them.
//
// Salary of a month (1st to last day) is paid on the 10th of the next month.
// Incentive is earned on a member's "batch": the orders they confirmed on calls in that month. It is paid on the 25th of
// the next month (by then most of the batch is delivered). Orders of the batch delivered after that day are paid on the
// next 25th (carry forward); an RTO that comes in later is taken off there too.
//
// Rules (set per store on the P&L page):
//   per_delivered     ₹X for each delivered order of the batch
//   per_unit          ₹X for each delivered unit of one product
//   profit_pct        X% of each delivered order's profit (sale − product cost − shipping)
//   batch_profit_pct  X% of the batch's profit: money received for delivered orders − everything the batch cost
//                     (product, ads, shipping incl. RTO, packing, OTP / WhatsApp / Wai / server, salary)
import { and, asc, eq, gte, inArray, lt, lte, or, sql } from "drizzle-orm";
import { db, incentiveRules, orders, paySnapshots, stores, teamMembers, type Store } from "~/db.server";
import { istDay, orderProductCost, packingCost, productCosts, salaryBook, salaryFor } from "./costs.server";
import { addDays } from "./dates";
import { fetchSpend } from "./meta.server";
import { adsGstPct, growpefyCosts, packSets, pnl, setFor, versionOn } from "./pnl.server";

const RTO = new Set(["rto", "rto_transit", "returned"]);
const SALARY_DAY = 10, INCENTIVE_DAY = 25;

/** "2026-11" → its first and last day, and the payout days. */
/** The month's last day, or today while the month is still running (salary costs so far, not the whole month). */
const soFar = (until: string) => { const t = istDay(new Date()); return t < until ? t : until; };

export function monthInfo(month: string) {
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  const after = (() => { const [a, b] = next.split("-").map(Number); return b === 12 ? `${a + 1}-01` : `${a}-${String(b + 1).padStart(2, "0")}`; })();
  return {
    month, since: `${month}-01`, until: `${month}-${String(last).padStart(2, "0")}`, days: last,
    salaryDay: `${next}-${SALARY_DAY}`, incentiveDay: `${next}-${INCENTIVE_DAY}`, carryDay: `${after}-${INCENTIVE_DAY}`,
    label: new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" }),
  };
}
export const monthOf = (day: string) => day.slice(0, 7);
const endOfDay = (day: string) => new Date(`${addDays(day, 1)}T00:00:00+05:30`);
const prevMonth = (month: string) => { const [y, m] = month.split("-").map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`; };

type Rule = typeof incentiveRules.$inferSelect;
export type BatchOrder = {
  id: string; name: string; store: string; confirmedOn: string; status: string; customer: string; items: string;
  revenue: number; product: number; ads: number; shipping: number; packing: number; growpefy: number; delivered: boolean; rto: boolean;
};
type StoreBatch = {
  store: { id: number; name: string }; orders: BatchOrder[]; salary: number; rules: Rule[]; all?: boolean;
  totals: { revenue: number; product: number; ads: number; shipping: number; packing: number; growpefy: number; claims: number };
};

/** The batch of one member on one store for a month, as known at `asOf` (deliveries after it don't count yet). */
async function storeBatch(store: Store, member: { id: number; name: string }, month: string, asOf: Date, rules: Rule[], book: Awaited<ReturnType<typeof salaryBook>>, share: number, all = false, inner = false): Promise<StoreBatch> {
  const mi = monthInfo(month);
  if (all) return storeBatchFromPnl(store, member, mi, rules, inner);
  const from = new Date(`${mi.since}T00:00:00+05:30`), to = endOfDay(mi.until);
  const name = member.name.trim().toLowerCase();
  // "All store orders" (e.g. the delivery manager: every order the callers confirmed is theirs to deliver)
  const mine = all ? undefined : or(eq(orders.assignedTo, member.id), sql`lower(trim(coalesce(${orders.callBy}, ''))) = ${name}`);
  const [rows, cost, spend, placed, gp] = await Promise.all([
    db.select({
      id: orders.id, name: orders.shopifyOrderName, items: orders.items, total: orders.total, method: orders.paymentMethod, paid: orders.amountPaid,
      ship: orders.shipStatus, shipAt: orders.shipStatusAt, deliveredAt: orders.deliveredAt, shipCost: orders.shipCostPaise, rtoCost: orders.rtoCostPaise,
      awb: orders.awb, shippedAt: orders.shippedAt, created: orders.createdAt, callAt: orders.callAt, customer: orders.customer, status: orders.status,
    }).from(orders).where(and(eq(orders.storeId, store.id), eq(orders.callStatus, "confirmed"), gte(orders.callAt, from), lt(orders.callAt, to), mine)).orderBy(asc(orders.callAt)).limit(5000),
    productCosts(store.id),
    store.metaAdAccountId ? fetchSpend(store, { since: addDays(mi.since, -3), until: mi.until }, "day").catch(() => null) : Promise.resolve(null),
    // Orders placed each day (ads are shared by these)
    db.select({ day: sql<string>`to_char(${orders.createdAt} at time zone 'Asia/Kolkata', 'YYYY-MM-DD')`, n: sql<number>`count(*)::int` }).from(orders)
      .where(and(eq(orders.storeId, store.id), gte(orders.createdAt, new Date(from.getTime() - 3 * 86400_000)), lt(orders.createdAt, to), inArray(orders.status, ["paid", "cod_placed", "cancelled"])))
      .groupBy(sql`1`),
    growpefyCosts(store, from, to, mi.days).catch(() => ({ total: 0 })),
  ]);
  const perDay = new Map(placed.map((p) => [p.day, p.n]));
  const fee = await (await import("./served.server")).shipFeeOf(store.id); // served store: fee per shipment (again on RTO)
  const monthOrders = placed.filter((p) => p.day >= mi.since && p.day <= mi.until).reduce((a, p) => a + p.n, 0);
  const gpEach = monthOrders ? gp.total / monthOrders : 0;
  const sets = packSets(store);
  const list: BatchOrder[] = rows.map((o) => {
    const delivered = o.ship === "delivered" && Boolean(o.deliveredAt && o.deliveredAt < asOf);
    const rto = RTO.has(o.ship ?? "") && Boolean(!o.shipAt || o.shipAt < asOf);
    const shipped = Boolean(o.awb && o.shippedAt && o.shippedAt < asOf && o.ship !== "cancelled");
    const day = istDay(o.created);
    const ads = spend?.series?.[day] ? Math.round((spend.series[day] * 100 * (1 + adsGstPct(store) / 100)) / Math.max(1, perDay.get(day) ?? 1)) : 0;
    const pc = delivered ? orderProductCost(o.items, day, cost).paise : 0;
    const shipping = !shipped ? 0 : rto ? (o.rtoCost ?? o.shipCost ?? 0) + 2 * fee : (o.shipCost ?? 0) + fee;
    let packing = 0;
    if (shipped) {
      const ids = o.items.map((l) => { const v = cost.resolve(l); return v != null ? cost.itemOf(v) : null; }).filter((x): x is number => x != null);
      const v = versionOn(setFor(sets, ids), istDay(o.shippedAt ?? o.created));
      packing = v ? packingCost(v.items, 1, 0).full : 0;
    }
    const revenue = delivered ? (o.method === "prepaid" ? (o.paid ?? o.total) : o.total) : 0;
    const status = delivered ? "Delivered" : rto ? "RTO" : o.status === "cancelled" ? "Cancelled" : shipped ? "In transit" : "Not shipped";
    return {
      id: o.id, name: o.name ?? `#${o.id.slice(-6).toUpperCase()}`, store: store.name, confirmedOn: istDay(o.callAt!), status, delivered, rto,
      customer: `${o.customer.firstName} ${o.customer.lastName}`.trim(), items: o.items.map((l) => `${l.title.split("|")[0].trim()} × ${l.quantity}`).join("; "),
      revenue, product: pc, ads, shipping, packing: Math.round(packing), growpefy: Math.round(gpEach),
    };
  });
  const sum = (k: "revenue" | "product" | "ads" | "shipping" | "packing" | "growpefy") => list.reduce((a, o) => a + o[k], 0);
  return {
    store: { id: store.id, name: store.name }, orders: list, rules,
    // unpaid leave never changes the incentive
    salary: Math.round(salaryFor(book, member.id, mi.since, soFar(mi.until), { withUnpaid: true }) * share),
    totals: { revenue: sum("revenue"), product: sum("product"), ads: sum("ads"), shipping: sum("shipping"), packing: sum("packing"), growpefy: sum("growpefy"), claims: 0 },
  };
}

/**
 * "All store orders" (the delivery manager): the batch IS the store's P&L for the month (orders shipped that month, the
 * month's whole ad spend, team salaries and the other members' incentives), so My pay and the P&L page show the same
 * numbers. Only this member's own incentive is left out of the costs (it is worked out from this profit).
 */
async function storeBatchFromPnl(store: Store, member: { id: number; name: string }, mi: ReturnType<typeof monthInfo>, rules: Rule[], inner: boolean): Promise<StoreBatch> {
  // A month still running: costs (team salaries) only up to today, like the money that has come in so far
  const p = await pnl(store, { preset: "custom" as never, since: mi.since, until: soFar(mi.until) }, { all: true, except: member.id, inner });
  const gpEach = p.shipped ? p.growpefy.total / p.shipped : 0;
  const list: BatchOrder[] = p.list.map((o) => {
    const delivered = o.status === "delivered", rto = RTO.has(o.status ?? "");
    return {
      id: o.id, name: o.name, store: store.name, confirmedOn: (o.at ?? "").slice(0, 10), status: delivered ? "Delivered" : rto ? "RTO" : "In transit", delivered, rto,
      customer: o.customer, items: o.items, revenue: o.revenue, product: o.product ?? 0, ads: o.ads, shipping: o.shipping ?? 0, packing: o.packing, growpefy: Math.round(gpEach),
    };
  });
  return {
    store: { id: store.id, name: store.name }, orders: list, rules, all: true,
    salary: p.salaries + p.incentives, // team salaries + the others' incentives on this store
    // Money received includes lost-parcel claims from the courier, like the P&L (their product cost is in Product cost)
    totals: { revenue: p.revenue + p.claims, product: p.product, ads: p.ads, shipping: p.shipping, packing: p.packing, growpefy: p.growpefy.total, claims: p.claims },
  };
}

export type IncentiveLine = {
  rule: string; store: string; basis: string; paise: number; monthly?: boolean;
  /** Target rules: what was needed and what was reached, in words (e.g. "45% profit" / "-12% profit") */
  target?: { need: string; got: string; crossed: boolean };
};
const inr = (p: number) => `₹${Math.round(p / 100).toLocaleString("en-IN")}`;
const pctOf = (bp: number) => `${bp / 100}%`;

/** Incentive of a batch from the store's rules (rules active in that month). */
function incentiveOf(b: StoreBatch, cost?: Awaited<ReturnType<typeof productCosts>>): IncentiveLine[] {
  const out: IncentiveLine[] = [];
  const delivered = b.orders.filter((o) => o.delivered);
  const t = b.totals;
  const profit = t.revenue - t.product - t.ads - t.shipping - t.packing - t.growpefy - b.salary;
  for (const r of b.rules) {
    if (r.type === "delivery_target") {
      // Target: X% of the shipped orders delivered. Paid only on the deliveries above it: X% of their profit
      const shipped = b.orders.filter((o) => o.delivered || o.rto || o.status === "In transit").length;
      const target = Math.ceil((shipped * (r.target ?? 0)) / 10000);
      const extra = delivered.length - target;
      const each = delivered.length ? delivered.reduce((a, o) => a + (o.revenue - o.product - o.shipping - o.packing - o.ads - o.growpefy), 0) / delivered.length : 0;
      out.push({
        rule: `${pctOf(r.amount)} of the profit above a ${pctOf(r.target ?? 0)} delivery target`, store: b.store.name, monthly: true,
        basis: `${shipped} shipped · target ${target} · ${delivered.length} delivered${extra > 0 ? ` · ${extra} extra × ${inr(each)} profit each` : " · target not crossed yet"}`,
        target: { need: `${target} delivered (${pctOf(r.target ?? 0)} of ${shipped} shipped)`, got: `${delivered.length} delivered`, crossed: extra > 0 },
        paise: extra > 0 && each > 0 ? Math.round((extra * each * r.amount) / 10000) : 0,
      });
      continue;
    }
    if (r.type === "profit_target") {
      // Target: profit of X% on everything the store put in (product, shipping, packing, ads, Growpefy, salaries). Paid on the profit above it
      const invested = t.product + t.ads + t.shipping + t.packing + t.growpefy + b.salary;
      const made = t.revenue - invested;
      const goal = Math.round((invested * (r.target ?? 0)) / 10000);
      const extra = made - goal;
      out.push({
        rule: `${pctOf(r.amount)} of the profit above a ${pctOf(r.target ?? 0)} profit target`, store: b.store.name, monthly: true,
        basis: `put in ${inr(invested)} · back ${inr(t.revenue)} · profit ${inr(made)}${invested > 0 ? ` (${Math.round((made / invested) * 100)}%)` : ""} · target ${inr(goal)}${extra > 0 ? ` · ${inr(extra)} above` : " · not crossed yet"}`,
        target: { need: `${pctOf(r.target ?? 0)} profit (${inr(goal)})`, got: `${invested > 0 ? Math.round((made / invested) * 100) : 0}% profit (${inr(made)})`, crossed: extra > 0 },
        paise: extra > 0 ? Math.round((extra * r.amount) / 10000) : 0,
      });
      continue;
    }
    if (r.type === "per_delivered") out.push({ rule: `₹${r.amount / 100} per delivered order`, store: b.store.name, basis: `${delivered.length} delivered`, paise: delivered.length * r.amount });
    else if (r.type === "batch_profit_pct") out.push({ monthly: true, rule: `${r.amount / 100}% of batch profit`, store: b.store.name, basis: `profit ₹${Math.round(profit / 100).toLocaleString("en-IN")}`, paise: profit > 0 ? Math.round((profit * r.amount) / 10000) : 0 });
    else if (r.type === "profit_pct") {
      const p = delivered.reduce((a, o) => a + Math.max(0, o.revenue - o.product - o.shipping), 0);
      out.push({ rule: `${r.amount / 100}% of order profit`, store: b.store.name, basis: `${delivered.length} delivered`, paise: Math.round((p * r.amount) / 10000) });
    } else if (r.type === "per_unit" && cost) {
      out.push({ rule: `₹${r.amount / 100} per unit${r.productLabel ? ` of ${r.productLabel}` : ""}`, store: b.store.name, basis: "delivered units", paise: 0 });
    }
  }
  return out;
}

/** Everything about one member's batch for a month, as of a moment. */
export async function memberBatch(memberId: number, month: string, asOf = new Date(), inner = false) {
  const [m] = await db.select().from(teamMembers).where(eq(teamMembers.id, memberId)).limit(1);
  if (!m || !m.ownerId) return null;
  const mi = monthInfo(month);
  const [book, owned] = await Promise.all([
    salaryBook(m.ownerId),
    db.select().from(stores).where(and(eq(stores.ownerId, m.ownerId), eq(stores.active, true))),
  ]);
  const works = owned.filter((s) => !m.storeIds || m.storeIds.includes(s.id));
  const rules = works.length ? await db.select().from(incentiveRules).where(and(eq(incentiveRules.memberId, m.id), inArray(incentiveRules.storeId, works.map((s) => s.id)),
    lte(incentiveRules.fromDate, mi.until), or(sql`${incentiveRules.toDate} is null`, gte(incentiveRules.toDate, mi.since)))) : [];
  const share = 1 / Math.max(1, works.length);
  const isAll = (rs: Rule[]) => rs.some((r) => r.scope === "all" && r.type !== "per_delivered" && r.type !== "per_unit" && r.type !== "profit_pct");
  const batches = await Promise.all(works.map((s) => {
    const rs = rules.filter((r) => r.storeId === s.id);
    return storeBatch(s, { id: m.id, name: m.name }, month, asOf, rs, book, share, isAll(rs), inner);
  }));
  // Stores this team serves (e.g. A One Market): a batch of their own, on the same rules as the host store
  // (Aryan's 45% profit target is then on that store's own profit). Their salary is the store's team pay per shipped order.
  const { clientsOf, servedTeamPay } = await import("./served.server");
  const links = (await Promise.all(works.map((s) => clientsOf(s.id)))).flat();
  if (links.length) {
    const clients = await db.select().from(stores).where(inArray(stores.id, links.map((l) => l.client)));
    for (const l of links) {
      const c = clients.find((x) => x.id === l.client);
      if (!c) continue;
      const rs = rules.filter((r) => r.storeId === l.host);
      if (!rs.length) continue;
      const all = isAll(rs);
      const b = await storeBatch(c, { id: m.id, name: m.name }, month, asOf, rs, book, 0, all, inner);
      if (!all) {
        const pay = await servedTeamPay(c, mi.since, soFar(mi.until)).catch(() => null);
        const rate = pay?.shipped ? pay.paise / pay.shipped : 0;
        b.salary = Math.round(rate * b.orders.filter((o) => o.delivered || o.rto || o.status === "In transit").length);
      }
      batches.push(b);
    }
  }
  const used = batches.filter((b) => b.orders.length || b.rules.length);
  const lines = used.flatMap((b) => incentiveOf(b));
  const t = used.reduce((a, b) => ({
    revenue: a.revenue + b.totals.revenue, product: a.product + b.totals.product, ads: a.ads + b.totals.ads, shipping: a.shipping + b.totals.shipping,
    packing: a.packing + b.totals.packing, growpefy: a.growpefy + b.totals.growpefy, claims: a.claims + b.totals.claims,
  }), { revenue: 0, product: 0, ads: 0, shipping: 0, packing: 0, growpefy: 0, claims: 0 });
  const salary = salaryFor(book, m.id, mi.since, mi.until); // what is paid (unpaid leave days left out)
  const ownCost = salaryFor(book, m.id, mi.since, soFar(mi.until), { withUnpaid: true }); // in the profit: leave never changes the incentive
  // On all store orders the store's team pay (P&L) is the cost; it already holds their own salary
  const allOrders = used.some((b) => b.all);
  const salaryCost = allOrders ? used.reduce((a, b) => a + (b.all ? b.salary : 0), 0) : ownCost;
  const unpaidLeave = salaryFor(book, m.id, mi.since, mi.until, { withUnpaid: true }) - salary;
  const costs = t.product + t.ads + t.shipping + t.packing + t.growpefy + salaryCost;
  const all = used.flatMap((b) => b.orders);
  return {
    member: { id: m.id, name: m.name }, month: mi, asOf: asOf.toISOString(), salary, unpaidLeave, totals: { ...t, salary: salaryCost, costs, profit: t.revenue - costs },
    counts: { sent: all.length, delivered: all.filter((o) => o.delivered).length, rto: all.filter((o) => o.rto).length, transit: all.filter((o) => o.status === "In transit" || o.status === "Not shipped").length, cancelled: all.filter((o) => o.status === "Cancelled").length },
    incentive: lines.reduce((a, l) => a + l.paise, 0), lines, hasRules: rules.length > 0, orders: all,
    allOrders, // counts every order of the store (delivery manager), not only theirs: the batch is the store's P&L
    // Each store on its own (matches that store's P&L page for the same month)
    stores: used.map((b) => {
      const sal = b.all ? b.salary : 0;
      const costs = b.totals.product + b.totals.ads + b.totals.shipping + b.totals.packing + b.totals.growpefy + sal;
      return { id: b.store.id, name: b.store.name, all: Boolean(b.all), totals: { ...b.totals, salary: sal, costs, profit: b.totals.revenue - costs },
        delivered: b.orders.filter((o) => o.delivered).length, shipped: b.orders.length,
        incentive: lines.filter((l) => l.store === b.store.name).reduce((a, l) => a + l.paise, 0) };
    }),
  };
}
export type MemberBatch = NonNullable<Awaited<ReturnType<typeof memberBatch>>>;

/**
 * P&L: the "% of batch profit" incentive a member earns on this store for these days. Each month's batch
 * (orders they confirmed that month, as known now) is counted for the part of the month inside the range.
 */
export async function batchIncentiveForRange(store: Store, memberId: number, since: string, until: string, inner = false) {
  const out = { paise: 0, notes: [] as string[] };
  for (let month = monthOf(since); month <= monthOf(until); month = (() => { const [y, m] = month.split("-").map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`; })()) {
    const mi = monthInfo(month);
    const s = since > mi.since ? since : mi.since, e = until < mi.until ? until : mi.until;
    const days = Math.round((Date.parse(`${e}T00:00:00Z`) - Date.parse(`${s}T00:00:00Z`)) / 86400_000) + 1;
    if (days <= 0) continue;
    const b = await memberBatch(memberId, month, new Date(), inner);
    for (const l of b?.lines ?? []) {
      if (l.store !== store.name || !l.monthly) continue;
      out.paise += Math.round((l.paise * days) / mi.days);
      out.notes.push(`${mi.label}: ${l.rule}, ${l.basis}${days < mi.days ? ` (${days} of ${mi.days} days)` : ""}`);
    }
  }
  return out;
}

/** The locked amount of a payout; locks it the first time it's asked for after the payout day. */
async function locked(memberId: number, month: string, kind: "main" | "carry", day: string) {
  const [s] = await db.select().from(paySnapshots).where(and(eq(paySnapshots.memberId, memberId), eq(paySnapshots.month, month), eq(paySnapshots.kind, kind))).limit(1);
  if (s) return s.paise;
  const at = endOfDay(day);
  if (Date.now() < at.getTime()) return null;
  const b = await memberBatch(memberId, month, at);
  const total = b?.incentive ?? 0;
  const main = kind === "carry" ? (await locked(memberId, month, "main", monthInfo(month).incentiveDay)) ?? 0 : 0;
  const paise = Math.max(0, total - main);
  await db.insert(paySnapshots).values({ memberId, month, kind, paise, detail: { total, lines: b?.lines ?? [], counts: b?.counts ?? null } }).onConflictDoNothing();
  return paise;
}

/**
 * What a member earns and when: this month so far, next salary (10th), next incentive (25th) with carry forward from
 * the month before, and the last few months' statements.
 */
export async function payOverview(memberId: number) {
  const today = istDay(new Date());
  const cur = monthOf(today), last = prevMonth(cur), before = prevMonth(last);
  const [m] = await db.select().from(teamMembers).where(eq(teamMembers.id, memberId)).limit(1);
  if (!m?.ownerId) return null;
  const book = await salaryBook(m.ownerId);
  const ci = monthInfo(cur);
  const salaryToDate = salaryFor(book, memberId, ci.since, today);
  const [now, prev] = await Promise.all([memberBatch(memberId, cur), memberBatch(memberId, last)]);
  if (!now || !prev) return null;
  const li = monthInfo(last), bi = monthInfo(before);
  // Last month's batch: before its 25th it's live; after, it's locked and the rest carries to the next 25th
  const prevMain = await locked(memberId, last, "main", li.incentiveDay);
  const beforeCarry = await locked(memberId, before, "carry", bi.carryDay);
  const beforeMain = await locked(memberId, before, "main", bi.incentiveDay);
  const beforeNow = beforeMain != null && beforeCarry == null ? await memberBatch(memberId, before) : null;
  const carryLive = beforeNow ? Math.max(0, beforeNow.incentive - beforeMain!) : 0;
  const salaryPaid = today >= li.salaryDay;
  const upcoming = [
    { kind: "salary" as const, day: salaryPaid ? ci.salaryDay : li.salaryDay, month: salaryPaid ? ci.label : li.label, paise: salaryPaid ? salaryToDate : prev.salary, final: !salaryPaid, note: salaryPaid ? "builds up day by day" : prev.unpaidLeave ? `final · ₹${Math.round(prev.unpaidLeave / 100).toLocaleString("en-IN")} off for unpaid leave` : "final" },
    prevMain == null
      ? { kind: "incentive" as const, day: li.incentiveDay, month: li.label, paise: prev.incentive + carryLive, final: false, note: carryLive ? `includes ₹${Math.round(carryLive / 100).toLocaleString("en-IN")} carried from ${bi.label}` : "live: grows as orders are delivered" }
      : { kind: "incentive" as const, day: ci.incentiveDay, month: ci.label, paise: now.incentive + Math.max(0, prev.incentive - prevMain), final: false, note: `includes ₹${Math.round(Math.max(0, prev.incentive - prevMain) / 100).toLocaleString("en-IN")} carried from ${li.label}` },
  ];
  return {
    member: { id: m.id, name: m.name }, today,
    thisMonth: { label: ci.label, salary: salaryToDate, salaryMonthly: book.on(memberId, today), incentive: now.incentive, total: salaryToDate + now.incentive },
    // This month's salary so far (paid on next month's 10th); last month's final salary until its 10th
    current: { kind: "salary" as const, day: ci.salaryDay, month: ci.label, paise: salaryToDate, final: false, note: now.unpaidLeave ? `₹${Math.round(now.unpaidLeave / 100).toLocaleString("en-IN")} off for unpaid leave` : "builds up day by day" },
    lastSalary: salaryPaid ? null : { kind: "salary" as const, day: li.salaryDay, month: li.label, paise: prev.salary, final: true, note: prev.unpaidLeave ? `₹${Math.round(prev.unpaidLeave / 100).toLocaleString("en-IN")} off for unpaid leave` : "final" },
    incentive: upcoming[1],
    upcoming, batches: [now, prev],
    locked: { [last]: prevMain, [before]: beforeMain },
  };
}

/** Members of an owner who may have pay (staff), for the owner's dropdown. */
export async function payMembers(ownerId: number) {
  return db.select({ id: teamMembers.id, name: teamMembers.name }).from(teamMembers)
    .where(and(eq(teamMembers.scope, "owner"), eq(teamMembers.ownerId, ownerId), eq(teamMembers.kind, "staff"), eq(teamMembers.active, true))).orderBy(asc(teamMembers.name));
}

