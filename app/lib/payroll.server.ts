// Team pay: salary and incentive, the way the owner pays them.
//
// Salary of a month (1st to last day) is paid on the 10th of the next month.
// Incentive is earned on a member's "batch": the orders they confirmed on calls in that month. It is paid on the 25th of
// the next month (by then most of the batch is delivered). Orders of the batch delivered after that day are paid on the
// next 25th (carry forward); an RTO that comes in later is taken off there too.
//
// From December 2026 a month is four batches: 1–7, 8–14, 15–21 and 22–last day. Every rule is worked out on each batch
// alone (its own profit, its own target): a weak batch never eats a good one's incentive. The month's incentive is the
// four added together. Earlier months stay one batch (they are already paid or locked that way).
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

/** First month paid batch by batch. */
const BATCHES_FROM = "2026-12";
export type BatchPart = { no: number; since: string; until: string; label: string };
/** The batches of a month (one whole-month batch before BATCHES_FROM; no = 0). */
export function batchesOf(month: string): BatchPart[] {
  const mi = monthInfo(month);
  if (month < BATCHES_FROM) return [{ no: 0, since: mi.since, until: mi.until, label: mi.label }];
  const mon = new Date(`${month}-15T00:00:00Z`).toLocaleDateString("en-IN", { month: "short", timeZone: "UTC" });
  return [[1, 7], [8, 14], [15, 21], [22, mi.days]].map(([a, b], i) => ({
    no: i + 1, since: `${month}-${String(a).padStart(2, "0")}`, until: `${month}-${String(b).padStart(2, "0")}`, label: `${a}–${b} ${mon}`,
  }));
}
/**
 * The store's whole ad spend and Growpefy costs are borne by the orders that were confirmed (or shipped without a
 * call): each batch's spend ÷ those orders, so everyone's shares add up to the store's real spend. Every month and
 * store alike. Payouts already locked stay as they were paid.
 */
async function sharesByDay(storeId: number, from: Date, to: Date) {
  const sent = sql`(${orders.awb} is not null and ${orders.shippedAt} is not null and coalesce(${orders.shipStatus}, '') <> 'cancelled')`;
  const at = sql`case when ${orders.callStatus} = 'confirmed' and ${orders.callAt} is not null then ${orders.callAt} when ${sent} then ${orders.shippedAt} end`;
  const a = from.toISOString(), b = to.toISOString();
  const rows = await db.select({ day: sql<string>`to_char((${at}) at time zone 'Asia/Kolkata', 'YYYY-MM-DD')`, n: sql<number>`count(*)::int` }).from(orders)
    .where(and(eq(orders.storeId, storeId), sql`(${at}) >= ${a}::timestamptz`, sql`(${at}) < ${b}::timestamptz`)).groupBy(sql`1`);
  return new Map(rows.map((r) => [r.day, r.n]));
}
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400_000) + 1;
const endOfDay = (day: string) => new Date(`${addDays(day, 1)}T00:00:00+05:30`);
const prevMonth = (month: string) => { const [y, m] = month.split("-").map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`; };

type Rule = typeof incentiveRules.$inferSelect;
export type BatchOrder = {
  id: string; name: string; store: string; confirmedOn: string; status: string; customer: string; items: string;
  revenue: number; product: number; ads: number; shipping: number; packing: number; growpefy: number; delivered: boolean; rto: boolean;
};
type StoreBatch = {
  part?: BatchPart;
  store: { id: number; name: string }; orders: BatchOrder[]; salary: number; rules: Rule[]; all?: boolean;
  totals: { revenue: number; product: number; ads: number; shipping: number; packing: number; growpefy: number; claims: number };
};

/** The orders one member confirmed on one store in a month, as known at `asOf` (deliveries after it don't count yet). */
async function storeBatch(store: Store, member: { id: number; name: string }, month: string, asOf: Date, rules: Rule[], book: Awaited<ReturnType<typeof salaryBook>>, share: number): Promise<StoreBatch> {
  const mi = monthInfo(month);
  const from = new Date(`${mi.since}T00:00:00+05:30`), to = endOfDay(mi.until);
  const name = member.name.trim().toLowerCase();
  const mine = or(eq(orders.assignedTo, member.id), sql`lower(trim(coalesce(${orders.callBy}, ''))) = ${name}`);
  const [rows, book2, spend, gp, shares] = await Promise.all([
    db.select({
      id: orders.id, name: orders.shopifyOrderName, items: orders.items, total: orders.total, method: orders.paymentMethod, paid: orders.amountPaid,
      ship: orders.shipStatus, shipAt: orders.shipStatusAt, deliveredAt: orders.deliveredAt, shipCost: orders.shipCostPaise, rtoCost: orders.rtoCostPaise,
      awb: orders.awb, shippedAt: orders.shippedAt, created: orders.createdAt, callAt: orders.callAt, customer: orders.customer, status: orders.status,
    }).from(orders).where(and(eq(orders.storeId, store.id), eq(orders.callStatus, "confirmed"), gte(orders.callAt, from), lt(orders.callAt, to), mine)).orderBy(asc(orders.callAt)).limit(5000),
    import("./served.server").then((m) => m.costBookFor(store.id)), // a served store: at its host's cost
    store.metaAdAccountId ? fetchSpend(store, { since: mi.since, until: mi.until }, "day").catch(() => null) : Promise.resolve(null),
    growpefyCosts(store, from, to, mi.days).catch(() => ({ total: 0 })),
    sharesByDay(store.id, from, to),
  ]);
  const cost = book2.own;
  const fee = await (await import("./served.server")).shipFeeOf(store.id); // served store: fee per shipment (again on RTO)
  const monthOrders = [...shares.values()].reduce((a, n) => a + n, 0);
  // Ads of each batch ÷ the orders confirmed in it (by anyone on the store)
  const adsOfBatch = batchesOf(month).map((p) => {
    const inIt = (d: string) => d >= p.since && d <= p.until;
    const spent = Object.entries(spend?.series ?? {}).filter(([d]) => inIt(d)).reduce((a, [, v]) => a + v, 0) * 100 * (1 + adsGstPct(store) / 100);
    const n = [...shares].filter(([d]) => inIt(d)).reduce((a, [, x]) => a + x, 0);
    return { inIt, each: n ? spent / n : 0 };
  });
  const gpEach = monthOrders ? gp.total / monthOrders : 0;
  const sets = packSets(store);
  const list: BatchOrder[] = rows.map((o) => {
    const delivered = o.ship === "delivered" && Boolean(o.deliveredAt && o.deliveredAt < asOf);
    const rto = RTO.has(o.ship ?? "") && Boolean(!o.shipAt || o.shipAt < asOf);
    const shipped = Boolean(o.awb && o.shippedAt && o.shippedAt < asOf && o.ship !== "cancelled");
    const day = istDay(o.created);
    const ads = Math.round(adsOfBatch.find((x) => x.inIt(istDay(o.callAt!)))?.each ?? 0);
    const pc = delivered ? book2.price(o.items, day).paise : 0;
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
  return {
    store: { id: store.id, name: store.name }, orders: list, rules,
    // unpaid leave never changes the incentive
    salary: Math.round(salaryFor(book, member.id, mi.since, soFar(mi.until), { withUnpaid: true }) * share),
    totals: orderTotals(list),
  };
}

function orderTotals(list: BatchOrder[]): StoreBatch["totals"] {
  const sum = (k: "revenue" | "product" | "ads" | "shipping" | "packing" | "growpefy") => list.reduce((a, o) => a + o[k], 0);
  return { revenue: sum("revenue"), product: sum("product"), ads: sum("ads"), shipping: sum("shipping"), packing: sum("packing"), growpefy: sum("growpefy"), claims: 0 };
}

/** One batch of a member's month: the orders confirmed on its days, with the salary of its days. */
function partOf(b: StoreBatch, part: BatchPart, salary: number): StoreBatch {
  const list = b.orders.filter((o) => o.confirmedOn >= part.since && o.confirmedOn <= part.until);
  return { ...b, part, orders: list, salary, totals: orderTotals(list) };
}

/**
 * "All store orders" (the delivery manager): the batch IS the store's P&L for its days (orders shipped on them, their
 * whole ad spend, team salaries and the other members' incentives), so My pay and the P&L page show the same
 * numbers. Only this member's own incentive is left out of the costs (it is worked out from this profit).
 */
async function storeBatchFromPnl(store: Store, member: { id: number; name: string }, part: BatchPart, rules: Rule[], inner: boolean): Promise<StoreBatch> {
  // A batch still running: costs (team salaries) only up to today, like the money that has come in so far
  const p = await pnl(store, { preset: "custom" as never, since: part.since, until: soFar(part.until) }, { all: true, except: member.id, inner });
  const gpEach = p.shipped ? p.growpefy.total / p.shipped : 0;
  const list: BatchOrder[] = p.list.map((o) => {
    const delivered = o.status === "delivered", rto = RTO.has(o.status ?? "");
    return {
      id: o.id, name: o.name, store: store.name, confirmedOn: (o.at ?? "").slice(0, 10), status: delivered ? "Delivered" : rto ? "RTO" : "In transit", delivered, rto,
      customer: o.customer, items: o.items, revenue: o.revenue, product: o.product ?? 0, ads: o.ads, shipping: o.shipping ?? 0, packing: o.packing, growpefy: Math.round(gpEach),
    };
  });
  return {
    part, store: { id: store.id, name: store.name }, orders: list, rules, all: true,
    salary: p.salaries + p.incentives, // team salaries + the others' incentives on this store
    // Money received includes lost-parcel claims from the courier, like the P&L (their product cost is in Product cost)
    totals: { revenue: p.revenue + p.claims, product: p.product, ads: p.ads, shipping: p.shipping, packing: p.packing, growpefy: p.growpefy.total, claims: p.claims },
  };
}

export type IncentiveLine = {
  rule: string; store: string; storeId?: number; basis: string; paise: number; monthly?: boolean;
  /** Which batch of the month (none before batches: the whole month) */
  batch?: BatchPart;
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

/**
 * Everything about one member's month, batch by batch, as of a moment.
 * only: just one store and the batches touching these days (the P&L page needs no more).
 */
/** Who looks: the owner (or super admin), the member themselves, or the system (rules only). */
export type PayView = "owner" | "self" | null;
/** Wai as a team member on My pay (no salary, no incentive): id = −owner id. */
type Payee = Pick<typeof teamMembers.$inferSelect, "id" | "ownerId" | "name" | "storeIds" | "perms">;
async function payee(memberId: number): Promise<Payee | null> {
  if (memberId < 0) return { id: memberId, ownerId: -memberId, name: "Wai", storeIds: null, perms: ["confirm"] };
  return (await db.select().from(teamMembers).where(eq(teamMembers.id, memberId)).limit(1))[0] ?? null;
}
export async function memberBatch(memberId: number, month: string, asOf = new Date(), inner = false, only?: { storeId: number; since: string; until: string }, view: PayView = null) {
  const m = await payee(memberId);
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
  const today = istDay(new Date());
  const started = batchesOf(month).filter((p) => p.since <= today && (!only || (p.since <= only.until && p.until >= only.since)));
  const parts = started.length ? started : batchesOf(month).slice(0, 1);
  // A rule set any day of the month counts for the whole month's batches; one that ended, or that replaced another of its
  // kind, only for the batches of its own days
  const activeIn = (r: Rule, p: BatchPart) => r.fromDate <= p.until && (!r.toDate || r.toDate >= p.since);
  const rulesFor = (rs: Rule[], p: BatchPart) => rs.filter((r) => activeIn(r, p) || (r.fromDate > p.until && !rs.some((x) => x !== r && x.type === r.type && x.productRef === r.productRef && activeIn(x, p))));
  const own = (p: BatchPart, sh: number) => Math.round(salaryFor(book, m.id, p.since, soFar(p.until), { withUnpaid: true }) * sh);
  const forStore = async (s: Store, rs: Rule[], sh: number, rateOf?: () => Promise<number>): Promise<StoreBatch[]> => {
    if (isAll(rs)) {
      const out: StoreBatch[] = [];
      for (const p of parts) out.push(await storeBatchFromPnl(s, { id: m.id, name: m.name }, p, rulesFor(rs, p), inner));
      return out;
    }
    const whole = await storeBatch(s, { id: m.id, name: m.name }, month, asOf, rs, book, sh);
    // A delivery manager or administrator (not a caller, CA or stock login) without an incentive rule yet: the owner sees the store's whole P&L on them, like one with a rule. On their own page only an administrator (who may open the P&L anyway) sees it
    if ((view === "owner" ? m.perms.includes("ofd_calls") || m.perms.includes("orders") : view === "self" && m.perms.includes("team")) && !rs.length && !rateOf && !m.perms.includes("confirm") && !whole.orders.length) {
      const out: StoreBatch[] = [];
      for (const p of parts) out.push(await storeBatchFromPnl(s, { id: m.id, name: m.name }, p, [], inner));
      return out;
    }
    const rate = rateOf ? await rateOf() : 0;
    return parts.map((p) => {
      const b = partOf({ ...whole, rules: rulesFor(rs, p) }, p, own(p, sh));
      if (rateOf) b.salary = Math.round(rate * b.orders.filter((o) => o.delivered || o.rto || o.status === "In transit").length);
      return b;
    });
  };
  const batches = (await Promise.all(works.filter((s) => !only || s.id === only.storeId).map((s) => forStore(s, rules.filter((r) => r.storeId === s.id), share)))).flat();
  // Stores this team serves (e.g. A One Market): a batch of their own, on the same rules as the host store
  // (Aryan's 45% profit target is then on that store's own profit). Their salary is the store's team pay per shipped order.
  const { clientsOf, servedTeamPay } = await import("./served.server");
  const links = (await Promise.all(works.map((s) => clientsOf(s.id)))).flat().filter((l) => !only || l.client === only.storeId);
  if (links.length) {
    const clients = await db.select().from(stores).where(inArray(stores.id, links.map((l) => l.client)));
    for (const l of links) {
      const c = clients.find((x) => x.id === l.client);
      const rs = rules.filter((r) => r.storeId === l.host);
      if (!c || !rs.length) continue;
      batches.push(...await forStore(c, rs, 0, async () => {
        const pay = await servedTeamPay(c, mi.since, soFar(mi.until)).catch(() => null);
        return pay?.shipped ? pay.paise / pay.shipped : 0;
      }));
    }
  }
  const live = new Set(batches.filter((b) => b.orders.length || b.rules.length).map((b) => b.store.id));
  const used = batches.filter((b) => live.has(b.store.id));
  const lines = used.flatMap((b) => incentiveOf(b).map((l) => ({ ...l, storeId: b.store.id, ...(b.part?.no ? { batch: b.part } : {}) })))
    .sort((a, b) => (a.batch?.no ?? 0) - (b.batch?.no ?? 0));
  const add = (list: StoreBatch[]) => list.reduce((a, b) => ({
    revenue: a.revenue + b.totals.revenue, product: a.product + b.totals.product, ads: a.ads + b.totals.ads, shipping: a.shipping + b.totals.shipping,
    packing: a.packing + b.totals.packing, growpefy: a.growpefy + b.totals.growpefy, claims: a.claims + b.totals.claims,
  }), { revenue: 0, product: 0, ads: 0, shipping: 0, packing: 0, growpefy: 0, claims: 0 });
  const countsOf = (all: BatchOrder[]) => ({
    sent: all.length, delivered: all.filter((o) => o.delivered).length, rto: all.filter((o) => o.rto).length,
    transit: all.filter((o) => o.status === "In transit" || o.status === "Not shipped").length, cancelled: all.filter((o) => o.status === "Cancelled").length,
  });
  const t = add(used);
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
    counts: countsOf(all),
    incentive: lines.reduce((a, l) => a + l.paise, 0), lines, hasRules: rules.length > 0, orders: all,
    allOrders, // counts every order of the store (delivery manager), not only theirs: the batch is the store's P&L
    // Each batch of the month on its own (empty before December 2026: the month was one batch)
    parts: parts.filter((p) => p.no).map((p) => {
      const list = used.filter((b) => b.part?.no === p.no);
      const x = add(list);
      const sal = allOrders ? list.reduce((a, b) => a + (b.all ? b.salary : 0), 0) : own(p, 1);
      const costs = x.product + x.ads + x.shipping + x.packing + x.growpefy + sal;
      return { ...p, running: p.until >= today, totals: { ...x, salary: sal, costs, profit: x.revenue - costs }, counts: countsOf(list.flatMap((b) => b.orders)),
        incentive: lines.filter((l) => l.batch?.no === p.no).reduce((a, l) => a + l.paise, 0) };
    }),
    // Each store on its own (matches that store's P&L page for the same month)
    stores: [...live].map((id) => {
      const list = used.filter((b) => b.store.id === id);
      const x = add(list), isPnl = list.some((b) => b.all);
      const sal = isPnl ? list.reduce((a, b) => a + b.salary, 0) : 0;
      const costs = x.product + x.ads + x.shipping + x.packing + x.growpefy + sal;
      const got = list.flatMap((b) => b.orders);
      return { id, name: list[0].store.name, all: isPnl, totals: { ...x, salary: sal, costs, profit: x.revenue - costs },
        delivered: got.filter((o) => o.delivered).length, shipped: got.length,
        incentive: lines.filter((l) => l.storeId === id).reduce((a, l) => a + l.paise, 0) };
    }),
  };
}
export type MemberBatch = NonNullable<Awaited<ReturnType<typeof memberBatch>>>;

/**
 * P&L: the profit and target incentives a member earns on this store for these days: all their batches added together.
 * A batch counts by its days so far, so a range that covers it (1st – today, or the whole month) holds all of it.
 */
export async function batchIncentiveForRange(store: Store, memberId: number, since: string, until: string, inner = false) {
  const out = { paise: 0, notes: [] as string[] };
  for (let month = monthOf(since); month <= monthOf(until); month = (() => { const [y, m] = month.split("-").map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`; })()) {
    const mi = monthInfo(month);
    const b = await memberBatch(memberId, month, new Date(), inner, { storeId: store.id, since, until });
    for (const l of b?.lines ?? []) {
      if (l.storeId !== store.id || !l.monthly) continue;
      const part = l.batch ?? { since: mi.since, until: mi.until, label: mi.label };
      const end = soFar(part.until);
      const s = since > part.since ? since : part.since, e = until < end ? until : end;
      const days = daysBetween(s, e), total = daysBetween(part.since, end);
      if (days <= 0 || total <= 0) continue;
      out.paise += Math.round((l.paise * days) / total);
      out.notes.push(`${part.label}: ${l.rule}, ${l.basis} = ${inr(l.paise)}${days < total ? ` (${days} of ${total} days)` : ""}`);
    }
  }
  return out;
}

/** The locked amount of a payout; locks it the first time it's asked for after the payout day. */
async function locked(memberId: number, month: string, kind: "main" | "carry", day: string) {
  if (memberId < 0) return 0; // Wai: never paid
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
export async function payOverview(memberId: number, view: PayView = null) {
  const today = istDay(new Date());
  const cur = monthOf(today), last = prevMonth(cur), before = prevMonth(last);
  const m = await payee(memberId);
  if (!m?.ownerId) return null;
  const book = await salaryBook(m.ownerId);
  const ci = monthInfo(cur);
  const salaryToDate = salaryFor(book, memberId, ci.since, today);
  const [now, prev] = await Promise.all([memberBatch(memberId, cur, new Date(), false, undefined, view), memberBatch(memberId, last, new Date(), false, undefined, view)]);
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
  const team = await db.select({ id: teamMembers.id, name: teamMembers.name }).from(teamMembers)
    .where(and(eq(teamMembers.scope, "owner"), eq(teamMembers.ownerId, ownerId), eq(teamMembers.kind, "staff"), eq(teamMembers.active, true))).orderBy(asc(teamMembers.name));
  // Wai, once it has confirmed an order on one of the owner's stores
  const [wai] = await db.select({ id: orders.id }).from(orders).innerJoin(stores, eq(stores.id, orders.storeId))
    .where(and(eq(stores.ownerId, ownerId), eq(orders.callStatus, "confirmed"), sql`lower(trim(coalesce(${orders.callBy}, ''))) = 'wai'`)).limit(1);
  return wai ? [...team, { id: -ownerId, name: "Wai" }] : team;
}


/** Server log only: does each store's ad spend of a month add up over its callers? (checked after the fix of 1 Jan 2027) */
export async function auditAdShares(month: string) {
  const mi = monthInfo(month), from = new Date(`${mi.since}T00:00:00+05:30`), to = endOfDay(mi.until);
  const people = await db.select().from(teamMembers).where(and(eq(teamMembers.scope, "owner"), eq(teamMembers.active, true), eq(teamMembers.kind, "staff")));
  for (const s of await db.select().from(stores).where(eq(stores.active, true))) {
    const shares = [...(await sharesByDay(s.id, from, to)).values()].reduce((a, n) => a + n, 0);
    if (!shares) continue;
    const spend = s.metaAdAccountId ? await fetchSpend(s, { since: mi.since, until: mi.until }, "day").catch(() => null) : null;
    const by = await db.select({ who: sql<string>`coalesce(nullif(trim(${orders.callBy}), ''), '-')`, n: sql<number>`count(*)::int`, other: sql<number>`count(*) filter (where ${orders.assignedTo} is not null and ${orders.callBy} is distinct from (select t.name from team_members t where t.id = ${orders.assignedTo}))::int` })
      .from(orders).where(and(eq(orders.storeId, s.id), eq(orders.callStatus, "confirmed"), gte(orders.callAt, from), lt(orders.callAt, to))).groupBy(sql`1`);
    console.log(`[ads-audit] ${month} store ${s.id} ${s.name}: ads ₹${Math.round((spend?.spend ?? 0) * (1 + adsGstPct(s) / 100))} incl. GST${spend?.error ? " (error)" : ""} · shared by ${shares} orders · confirmed ${by.map((b) => `${b.who} ${b.n}${b.other ? ` (${b.other} assigned to someone else)` : ""}`).join(", ") || "none"}`);
  }
  const owners = [...new Set(people.map((m) => m.ownerId).filter((x): x is number => x != null))];
  const wais = (await Promise.all(owners.map(async (o) => ((await payMembers(o)).some((m) => m.id < 0) ? { id: -o, name: "Wai", ownerId: o, perms: [] as string[] } : null)))).filter((x) => x != null);
  const snaps = await db.select({ m: paySnapshots.memberId, k: paySnapshots.kind, p: paySnapshots.paise }).from(paySnapshots).where(eq(paySnapshots.month, month));
  if (snaps.length) console.log(`[ads-audit] ${month} locked payouts: ${snaps.map((x) => `member ${x.m} ${x.k} ${inr(x.p)}`).join(", ")}`);
  const { paidClaims } = await import("./lost-claims.server");
  for (const s of await db.select({ id: stores.id }).from(stores).where(eq(stores.active, true))) for (const c of await paidClaims(s.id)) console.log(`[ads-audit] paid claim store ${s.id} order ${c.orderId} ${c.kind} on ${c.on} value ${c.value} ship ${c.ship} created ${istDay(c.created)}`);
  for (const m of [...people, ...wais]) {
    const b = await memberBatch(m.id, month, new Date(), false, undefined, "owner").catch((e) => { console.error("[ads-audit]", m.id, e); return null; });
    if (b?.orders.length) console.log(`[ads-audit] ${month} member ${m.id} ${m.name} (owner ${m.ownerId}, ${m.perms.join("+")})${b.allOrders ? " all orders" : ""}: ${b.stores.map((x) => `${x.name} ${x.shipped} orders, ads ${inr(x.totals.ads)}`).join("; ")} · growpefy ${inr(b.totals.growpefy)} · profit ${inr(b.totals.profit)} · incentive ${inr(b.incentive)} [${b.parts.map((p) => `${p.label}: ads ${inr(p.totals.ads)}, profit ${inr(p.totals.profit)}, incentive ${inr(p.incentive)}`).join(" | ")}]`);
    else console.log(`[ads-audit] ${month} member ${m.id} ${m.name} (owner ${m.ownerId}, ${m.perms.join("+")}): nothing`);
  }
}
