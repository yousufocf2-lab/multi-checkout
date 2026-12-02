// P&L Analytics: what each shipped order really cost and earned in a date range.
//   Ads      – Meta spend in the range ÷ orders shipped in the range (cancelled orders don't soak up ad money)
//   Shipping – courier rate per shipment (forward; the whole out-and-back cost when it went RTO)
//   Packing  – the store's packing cost per shipment
//   Salaries – team salaries + incentives for the days in the range ÷ orders shipped
//   Revenue  – delivered orders only (RTO / in-transit earn nothing yet)
import { and, eq, gte, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { db, orders, stores, teamMembers, type Store } from "~/db.server";
import { addDays, type Range } from "./dates";
import { fetchSpend } from "./meta.server";
import { codAmount } from "./store-fulfil.server";

const RTO = new Set(["rto", "rto_transit", "returned"]);
const daysIn = (r: Range) => Math.max(1, Math.round((new Date(`${addDays(r.until, 1)}T00:00:00Z`).getTime() - new Date(`${r.since}T00:00:00Z`).getTime()) / 86400_000));

/** Team members who work on this store, with the share of their pay that falls on it (split across their stores). */
export async function storeTeam(store: Store) {
  if (!store.ownerId) return [];
  const [members, owned] = await Promise.all([
    db.select().from(teamMembers).where(and(eq(teamMembers.scope, "owner"), eq(teamMembers.ownerId, store.ownerId), eq(teamMembers.active, true), eq(teamMembers.kind, "staff"))),
    db.select({ id: stores.id }).from(stores).where(and(eq(stores.ownerId, store.ownerId), eq(stores.active, true))),
  ]);
  return members.filter((m) => !m.storeIds || m.storeIds.includes(store.id)).map((m) => {
    const n = m.storeIds ? m.storeIds.filter((id) => owned.some((s) => s.id === id)).length || 1 : owned.length || 1;
    return { id: m.id, name: m.name, role: m.role, salary: m.salaryPaise ?? 0, incentive: m.incentivePaise ?? 0, share: 1 / n, stores: n };
  });
}

export async function pnl(store: Store, range: Range) {
  const from = new Date(`${range.since}T00:00:00+05:30`);
  const to = new Date(`${addDays(range.until, 1)}T00:00:00+05:30`);
  const days = daysIn(range);
  const [shipped, spend, team] = await Promise.all([
    db.select({
      id: orders.id, name: orders.shopifyOrderName, method: orders.paymentMethod, total: orders.total, advance: orders.advance, amountPaid: orders.amountPaid,
      ship: orders.shipStatus, shipCost: orders.shipCostPaise, rtoCost: orders.rtoCostPaise, costError: orders.shipCostError, shippedAt: orders.shippedAt, customer: orders.customer,
    }).from(orders).where(and(eq(orders.storeId, store.id), isNotNull(orders.awb), gte(orders.shippedAt, from), lt(orders.shippedAt, to), sql`coalesce(${orders.shipStatus}, '') <> 'cancelled'`)).limit(20000),
    store.metaAdAccountId ? fetchSpend(store, { since: range.since, until: range.until }, "day").catch(() => null) : Promise.resolve(null),
    storeTeam(store),
  ]);
  const n = shipped.length;
  const adsPaise = Math.round((spend?.spend ?? 0) * 100);
  // Monthly pay → the range's share (30-day month), only this store's part
  const salaryPaise = Math.round(team.reduce((a, m) => a + (m.salary + m.incentive) * m.share, 0) * (days / 30));
  const packing = store.pnl?.packingPaise ?? 0;
  const adsEach = n ? adsPaise / n : 0, salaryEach = n ? salaryPaise / n : 0;
  let revenue = 0, shipping = 0, rtoLoss = 0, delivered = 0, rto = 0, missing = 0;
  const list = shipped.map((o) => {
    const isRto = RTO.has(o.ship ?? "");
    const isDel = o.ship === "delivered";
    const value = isDel ? (o.method === "prepaid" ? (o.amountPaid ?? o.total) : o.total) : 0; // COD: cash at the door + any advance paid online
    const ship = isRto ? o.rtoCost : o.shipCost;
    if (ship == null) missing++;
    revenue += value; shipping += ship ?? 0;
    if (isRto) { rto++; rtoLoss += ship ?? 0; }
    if (isDel) delivered++;
    const cost = Math.round(adsEach + salaryEach + packing + (ship ?? 0));
    return {
      id: o.id, name: o.name ?? `#${o.id.slice(-6).toUpperCase()}`, status: o.ship, method: o.method === "prepaid" ? "Prepaid" : "COD",
      customer: `${o.customer.firstName} ${o.customer.lastName}`.trim(), city: o.customer.city, revenue: value,
      ads: Math.round(adsEach), shipping: ship, salary: Math.round(salaryEach), packing, net: value - cost, costError: ship == null ? o.costError : null,
      at: o.shippedAt?.toISOString() ?? null,
    };
  }).sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
  const packingTotal = packing * n;
  const costs = adsPaise + shipping + packingTotal + salaryPaise;
  return {
    shipped: n, delivered, rto, inTransit: n - delivered - rto, days,
    revenue, ads: adsPaise, shipping, rtoLoss, packing: packingTotal, salaries: salaryPaise, profit: revenue - costs,
    perShipped: { ads: Math.round(adsEach), salary: Math.round(salaryEach), packing, shipping: n ? Math.round(shipping / n) : 0 },
    adsError: store.metaAdAccountId ? spend?.error ?? null : "Connect Meta ads to include ad spend.",
    missingCosts: missing, packingSet: store.pnl?.packingPaise != null,
    team: team.map((m) => ({ ...m, share: Math.round(m.share * 100) })),
    list: list.slice(0, 500), listTotal: list.length,
  };
}

/** COD the courier should pay out: delivered COD orders by expected payout day (delivery + the store's COD cycle). */
export async function codIncoming(store: Store) {
  const cycle = store.pnl?.codDays ?? 2;
  const rows = await db.select({ method: orders.paymentMethod, total: orders.total, advance: orders.advance, at: orders.deliveredAt, courier: orders.courier })
    .from(orders).where(and(eq(orders.storeId, store.id), eq(orders.shipStatus, "delivered"), inArray(orders.paymentMethod, ["cod", "partial"]),
      gte(orders.deliveredAt, new Date(Date.now() - (cycle + 7) * 86400_000)))).limit(5000);
  const ist = (d: Date) => new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
  const today = ist(new Date());
  const byDay = new Map<string, { day: string; paise: number; orders: number }>();
  for (const r of rows) {
    if (!r.at) continue;
    const due = addDays(ist(r.at), cycle);
    if (due < today) continue;
    const b = byDay.get(due) ?? { day: due, paise: 0, orders: 0 };
    b.paise += codAmount({ paymentMethod: r.method, total: r.total, advance: r.advance } as Parameters<typeof codAmount>[0]); b.orders++;
    byDay.set(due, b);
  }
  return { cycle, today, days: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)) };
}
