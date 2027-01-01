// P&L Analytics: what each shipped order really cost and earned in a date range.
//   Ads      – Meta spend in the range ÷ orders shipped in the range (cancelled orders don't soak up ad money)
//   Shipping – courier rate per shipment (forward; the whole out-and-back cost when it went RTO)
//   Packing  – packing materials; RTO stock goes out again in a cheaper re-pack (product box and courier box reused)
//   Product  – purchase cost on the order's date, for delivered orders (RTO stock comes back)
//   Salaries – each member's salary on each day of the range (from their salary history) + incentives earned
//   Revenue  – delivered orders only (RTO / in-transit earn nothing yet)
import { claimsReceived, paidClaims } from "./lost-claims.server";
import { expensesIn } from "./expenses.server";
import { codPayoutDay } from "./cod-payout";
import { and, eq, gte, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { db, incentiveRules, lostClaims, orders, stores, usageBills, waMessages, wallets, walletTransactions, type PackItem, type PackSet, type Store } from "~/db.server";
import { ratesFor } from "./wallet.server";
import { accountFor } from "./subscription-billing.server";
import { planById } from "./plans";
import { incentives, istDay, orderProductCost, packingCost, productCosts, salaryBook, salaryFor, MONTHLY_RULES } from "./costs.server";
import { stockCostsFor } from "./stock.server";
import { addDays, type Range } from "./dates";
import { fetchSpend } from "./meta.server";
import { codAmount } from "./store-fulfil.server";
import { costBookFor, tagsFor } from "./served.server";

const RTO = new Set(["rto", "rto_transit", "returned"]);
const daysIn = (r: Range) => Math.max(1, Math.round((new Date(`${addDays(r.until, 1)}T00:00:00Z`).getTime() - new Date(`${r.since}T00:00:00Z`).getTime()) / 86400_000));

/** Team members who work on this store (including ones who left), their salary history, and the share of their pay
 *  that falls on this store (split equally across the owner's stores they work on). */
export async function storeTeam(store: Store) {
  if (!store.ownerId) return { book: null, list: [] as TeamRow[] };
  const [book, owned] = await Promise.all([
    salaryBook(store.ownerId),
    db.select({ id: stores.id }).from(stores).where(and(eq(stores.ownerId, store.ownerId), eq(stores.active, true))),
  ]);
  const today = istDay(new Date());
  const list = book.members.filter((m) => !m.storeIds || m.storeIds.includes(store.id)).map((m) => {
    const n = m.storeIds ? m.storeIds.filter((id) => owned.some((s) => s.id === id)).length || 1 : owned.length || 1;
    return {
      id: m.id, name: m.name, active: m.active, salary: book.on(m.id, today), share: 1 / n, stores: n,
      history: (book.history.get(String(m.id)) ?? []).map((h) => ({ from: h.from, paise: h.v, note: h.note })),
    };
  });
  return { book, list };
}
type TeamRow = { id: number; name: string; active: boolean; salary: number; share: number; stores: number; history: { from: string; paise: number; note: string | null }[] };

/** GST % added on top of Meta ad spend (default 18%, settable in P&L settings). */
export const adsGstPct = (store: Store) => { const v = store.pnl?.adsGstPct; return typeof v === "number" && v >= 0 && v <= 50 ? v : 18; };

/** Packing types of the store (older settings become one "Standard" type that applies from the start). */
export function packSets(store: Store): PackSet[] {
  if (store.pnl?.packs?.length) return store.pnl.packs;
  const items: PackItem[] = store.pnl?.packing?.length ? store.pnl.packing : store.pnl?.packingPaise ? [{ name: "Packing", costPaise: store.pnl.packingPaise, mode: "every" }] : [];
  return items.length ? [{ id: "standard", name: "Standard", versions: [{ from: "2000-01-01", items }] }] : [];
}
export const setFor = (sets: PackSet[], itemIds: number[]) => sets.find((p) => p.products?.some((id) => itemIds.includes(id))) ?? sets.find((p) => !p.products?.length) ?? null;
export const versionOn = (p: PackSet | null, day: string) => {
  let v: PackSet["versions"][number] | null = null;
  for (const x of [...(p?.versions ?? [])].sort((a, b) => a.from.localeCompare(b.from))) if (x.from <= day) v = x;
  return v;
};

/**
 * What Growpefy cost the store in the range, from its wallet ledger as it was charged (so a rate change never rewrites
 * the past): sale fees, OTP, WhatsApp (messages + Wai), server usage. The subscription is spread over the days
 * (the store's own monthly price if set, else its plan's).
 */
export async function growpefyCosts(store: Store, from: Date, to: Date, days: number) {
  const [w] = await db.select({ id: wallets.id }).from(wallets).where(eq(wallets.storeId, store.id)).limit(1);
  const rows = w ? await db.select({ type: walletTransactions.type, paise: sql<number>`sum(${walletTransactions.amountPaise})::bigint` }).from(walletTransactions)
    .where(and(eq(walletTransactions.walletId, w.id), gte(walletTransactions.createdAt, from), lt(walletTransactions.createdAt, to))).groupBy(walletTransactions.type) : [];
  const sum = (f: (t: string) => boolean) => -rows.filter((x) => f(x.type)).reduce((a, x) => a + Number(x.paise), 0);
  // A store that pays no sale fee (override 0) never shows one, whatever the ledger holds
  const saleFees = store.billingOverride?.saleFeeBps === 0 ? 0 : Math.max(0, sum((t) => t === "sale_fee" || t === "refund_reversal"));
  const over = store.billingOverride ?? {};
  let otp = Math.max(0, sum((t) => t === "otp" || t === "otp_moved"));
  let whatsapp = Math.max(0, sum((t) => t.startsWith("wa_")));
  if (over.pnlFromCounts) {
    // Every OTP and message from day one at the store's current rates (not what the wallet charged then)
    const [wr] = await db.select().from(wallets).where(eq(wallets.storeId, store.id)).limit(1);
    const rates = wr ? await ratesFor(wr) : null;
    const otpRows = (await db.execute(sql`select (select count(*) from checkout_otps where store_id = ${store.id} and created_at >= ${from.toISOString()}::timestamptz and created_at < ${to.toISOString()}::timestamptz)
      + (select count(*) from customer_otps where store_id = ${store.id} and channel = 'phone' and created_at >= ${from.toISOString()}::timestamptz and created_at < ${to.toISOString()}::timestamptz) as n`)) as unknown as { n: number }[] | { rows: { n: number }[] };
    const otpN = Number((Array.isArray(otpRows) ? otpRows[0]?.n : otpRows.rows?.[0]?.n) ?? 0);
    const [m] = await db.select({
      tpl: sql<number>`count(*) filter (where ${waMessages.kind} in ('template', 'followup'))::int`,
      wai: sql<number>`count(*) filter (where ${waMessages.sentBy} = 'Wai')::int`,
      reply: sql<number>`count(*) filter (where ${waMessages.kind} = 'text' and coalesce(${waMessages.sentBy}, '') not in ('Wai', ''))::int`,
    }).from(waMessages).where(and(eq(waMessages.storeId, store.id), eq(waMessages.direction, "out"), isNotNull(waMessages.waMessageId), gte(waMessages.createdAt, from), lt(waMessages.createdAt, to)));
    otp = Math.round(otpN * Number(rates?.otp ?? 0));
    whatsapp = Math.round((m?.tpl ?? 0) * Number(rates?.waConfirm ?? 0) + (m?.wai ?? 0) * Number(rates?.waAi ?? 0) + (m?.reply ?? 0) * Number(rates?.waReply ?? 0));
  }
  // Server (Railway) bills belong to the month they cover, whenever they were paid
  let hosting = 0;
  if (!over.noHosting) {
    const bills = await db.select().from(usageBills).where(and(eq(usageBills.storeId, store.id), sql`${usageBills.status} <> 'draft'`,
      sql`${usageBills.periodStart} < ${to.toISOString().slice(0, 10)}::date`, sql`${usageBills.periodEnd} >= ${from.toISOString().slice(0, 10)}::date`));
    const dayMs = 86_400_000;
    for (const b of bills) {
      const total = (b.lines ?? []).reduce((a, l) => a + (l.amountPaise ?? 0), 0);
      const bs = new Date(`${b.periodStart}T00:00:00+05:30`).getTime(), be = new Date(`${b.periodEnd}T00:00:00+05:30`).getTime() + dayMs;
      const overlap = Math.max(0, Math.min(be, to.getTime()) - Math.max(bs, from.getTime()));
      if (be > bs) hosting += (total * overlap) / (be - bs);
    }
    hosting = Math.round(hosting);
  }
  const acc = await accountFor(store.id).catch(() => null);
  const monthly = store.billingOverride?.subscriptionPaise ?? (acc && acc.status !== "cancelled" ? (planById(acc.planId)?.monthlyRupees ?? 0) * 100 : 0);
  // Each calendar month in the range gets its share (a whole month = the full monthly price), from the start day on
  const startDay = store.billingOverride?.subscriptionFrom ?? null;
  let subscription = 0;
  if (monthly) {
    for (let d = new Date(from); d < to; d = new Date(d.getTime() + 86_400_000)) {
      const ist = new Date(d.getTime() + 5.5 * 3600_000);
      const day = ist.toISOString().slice(0, 10);
      if (startDay && day < startDay) continue;
      const inMonth = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() + 1, 0)).getUTCDate();
      subscription += monthly / inMonth;
    }
    subscription = Math.round(subscription);
  }
  return { saleFees, otp, whatsapp, hosting, subscription, monthly, total: saleFees + otp + whatsapp + hosting + subscription };
}

/**
 * opts.except: leave this member's monthly (batch / target) incentive out: their own incentive is worked out from this P&L.
 * opts.inner: leave out every monthly incentive (a P&L made while working one out: no loops).
 */
export async function pnl(store: Store, range: Range, opts: { all?: boolean; except?: number; inner?: boolean } = {}) {
  const from = new Date(`${range.since}T00:00:00+05:30`);
  const to = new Date(`${addDays(range.until, 1)}T00:00:00+05:30`);
  const days = daysIn(range);
  const [shipped, spend, team, costs2, inc, back, rules, gp] = await Promise.all([
    // (costs2: a served store's products at its host's cost)
    db.select({
      id: orders.id, name: orders.shopifyOrderName, method: orders.paymentMethod, total: orders.total, advance: orders.advance, amountPaid: orders.amountPaid, items: orders.items,
      ship: orders.shipStatus, awb: orders.awb, courier: orders.courier, deliveredAt: orders.deliveredAt, shipCost: orders.shipCostPaise, rtoCost: orders.rtoCostPaise, costError: orders.shipCostError, shippedAt: orders.shippedAt, createdAt: orders.createdAt, customer: orders.customer,
    }).from(orders).where(and(eq(orders.storeId, store.id), isNotNull(orders.awb), gte(orders.shippedAt, from), lt(orders.shippedAt, to), sql`coalesce(${orders.shipStatus}, '') <> 'cancelled'`)).limit(20000),
    store.metaAdAccountId ? fetchSpend(store, { since: range.since, until: range.until }, "day").catch(() => null) : Promise.resolve(null),
    storeTeam(store),
    costBookFor(store.id),
    incentives(store, range).catch(() => new Map<number, { paise: number; lines: { rule: string; orders: number; paise: number }[] }>()),
    // RTO parcels back at the warehouse in the range: their stock goes out again in a re-pack
    db.select({ items: orders.items, at: orders.shipStatusAt }).from(orders).where(and(eq(orders.storeId, store.id), inArray(orders.shipStatus, ["rto", "returned"]), gte(orders.shipStatusAt, from), lt(orders.shipStatusAt, to))).limit(20000),
    db.select().from(incentiveRules).where(eq(incentiveRules.storeId, store.id)),
    growpefyCosts(store, from, to, days).catch(() => ({ saleFees: 0, otp: 0, whatsapp: 0, hosting: 0, subscription: 0, monthly: 0, total: 0 })),
  ]);
  const cost = costs2.own;
  const n = shipped.length;
  // Meta's API gives spend before GST; India bills add GST on top, which the store actually pays
  const adsGst = adsGstPct(store);
  const adsPaise = Math.round((spend?.spend ?? 0) * 100 * (1 + adsGst / 100));
  // Salaries day by day from each member's salary history, this store's share only
  const salaryPaise = team.book ? Math.round(team.list.reduce((a, m) => a + salaryFor(team.book!, m.id, range.since, range.until) * m.share, 0)) : 0;
  // "% of batch profit" incentives (paid on each month's batch of confirmed orders) for this store and these days
  const batchRules = opts.inner ? [] : rules.filter((r) => (MONTHLY_RULES as readonly string[]).includes(r.type) && r.fromDate <= range.until && (!r.toDate || r.toDate >= range.since) && r.memberId !== opts.except);
  const batchNote = new Map<number, string[]>();
  if (batchRules.length) {
    const { batchIncentiveForRange } = await import("./payroll.server");
    for (const id of [...new Set(batchRules.map((r) => r.memberId))]) {
      const b = await batchIncentiveForRange(store, id, range.since, range.until, opts.except != null).catch(() => null);
      if (!b) continue;
      batchNote.set(id, b.notes);
      console.log(`[pnl] store ${store.id} member ${id} ${range.since}..${range.until}: batch incentive ${b.paise} · ${b.notes.join(" · ")}`);
      const cur = inc.get(id) ?? { paise: 0, lines: [] };
      cur.paise += b.paise;
      cur.lines.push({ rule: "Monthly incentive (batch / target)", orders: 0, paise: b.paise });
      inc.set(id, cur);
    }
  }
  const incentivePaise = [...inc.values()].reduce((a, x) => a + x.paise, 0);
  // Worked by another store's team (Special logic → serve a store): that team's pay per shipped order, and a fee per shipment
  const { hostLinkOf, servedTeamPay } = await import("./served.server");
  const serveLink = await hostLinkOf(store.id);
  const servedPay = serveLink ? await servedTeamPay(store, range.since, range.until).catch((e) => { console.error("[pnl] served team pay", e); return null; }) : null;
  const shipFee = serveLink?.shipFeePaise ?? 0;
  // Who it is: each member's pay for the range, the part on this store (split across the stores they work on) and incentive
  const teamPay = team.book ? team.list.map((m) => {
    const full = salaryFor(team.book!, m.id, range.since, range.until);
    return { name: m.name, full, stores: m.stores, salary: Math.round(full * m.share), incentive: inc.get(m.id)?.paise ?? 0, hasIncentive: inc.has(m.id), note: (batchNote.get(m.id) ?? []).join(" · ") };
  }).filter((m) => m.salary || m.incentive) : [];
  // Packing: each order's packing type (by its products) and the rates on its ship date. RTO stock back at the warehouse
  // goes out again in a re-pack: the saving (new pack − re-pack) is shared across that packing type's orders.
  // A store served by another store's team (A1): packed by the host's team with the host's packing, so it pays the host's packing cost
  const hostPack = serveLink && !packSets(store).length
    ? await db.select().from(stores).where(eq(stores.id, serveLink.host)).limit(1).then(([h]) => (h ? packSets(h) : [])).catch(() => [] as PackSet[])
    : [];
  const sets = hostPack.length ? hostPack : packSets(store);
  const pickSet = (ids: number[]) => setFor(sets, ids) ?? (hostPack.length ? sets[0] ?? null : null);
  const itemsOf = (lines: typeof shipped[number]["items"]) => lines.map((l) => { const v = cost.resolve(l); return v != null ? cost.itemOf(v) : null; }).filter((x): x is number => x != null);
  const orderPack = new Map<string, { set: string | null; full: number }>();
  const perSet = new Map<string, { n: number; saving: number; fresh: number; repacks: number }>();
  for (const o of shipped) {
    const set = pickSet(itemsOf(o.items));
    const v = versionOn(set, istDay(o.shippedAt ?? o.createdAt));
    const c = v ? packingCost(v.items, 1, 0) : { full: 0 };
    orderPack.set(o.id, { set: set?.id ?? null, full: c.full });
    if (set) { const p = perSet.get(set.id) ?? { n: 0, saving: 0, fresh: 0, repacks: 0 }; p.n++; perSet.set(set.id, p); }
  }
  for (const r of back) {
    const set = pickSet(itemsOf(r.items));
    const p = set ? perSet.get(set.id) : undefined;
    if (!set || !p || p.repacks >= p.n) continue;
    const v = versionOn(set, istDay(r.at ?? new Date()));
    if (!v) continue;
    const c = packingCost(v.items, 1, 1);
    p.repacks++; p.saving += c.full - c.repack;
  }
  for (const p of perSet.values()) p.fresh = p.n - p.repacks;
  const packOf = (id: string) => { const o = orderPack.get(id); if (!o) return 0; const p = o.set ? perSet.get(o.set) : undefined; return Math.max(0, o.full - (p && p.n ? p.saving / p.n : 0)); };
  // Stock: orders whose pieces came from the stock book use those pieces' real cost and packing; stolen / damaged
  // RTO pieces marked in the range are a loss
  // A served store ships its host's pieces: their cost and packing come from the host's stock book
  const stockOwner = serveLink ? await db.select({ o: stores.ownerId }).from(stores).where(eq(stores.id, serveLink.host)).limit(1).then(([h]) => h?.o ?? null).catch(() => null) : store.ownerId ?? null;
  const stock = await stockCostsFor(store.id, stockOwner, shipped.map((o) => o.id), from, to).catch((e) => { console.error("[pnl] stock", e); return null; });
  // Money the courier paid back for lost / stolen parcels, on the day it came
  const claims = await claimsReceived(store.id, from, to).catch(() => ({ paise: 0, count: 0 }));
  // A parcel the courier has paid for: its piece's cost is counted on the day the money came (not when it was shipped or
  // checked in), so the claim never looks like pure profit
  const paid = await paidClaims(store.id).catch((e) => { console.error("[pnl] paid claims", e); return []; });
  const paidIds = new Set(paid.map((c) => c.orderId));
  // The store's own other expenses (rent, electricity …) on their days
  const other = await expensesIn(store.id, range.since, range.until).catch(() => ({ total: 0, count: 0, byCategory: [] as { category: string; paise: number; count: number }[] }));
  // Parcels the courier lost on the way: the product never comes back, so its cost counts like a delivered one
  const lostIds = n ? new Set((await db.select({ id: lostClaims.orderId }).from(lostClaims)
    .where(and(eq(lostClaims.storeId, store.id), eq(lostClaims.kind, "lost"))).catch(() => [] as { id: string }[])).map((r) => r.id)) : new Set<string>();
  const legacyPackOf = packOf;
  const packOfOrder = (id: string) => { const x = stock?.per.get(id); return x ? x.pack : stock?.packTracked ? stock.lumps.get(id) ?? 0 : legacyPackOf(id); };
  const packTotal = Math.round(shipped.reduce((a, o) => a + packOfOrder(o.id), 0));
  const pack = { total: packTotal, fresh: [...perSet.values()].reduce((a, p) => a + p.fresh, 0), repacks: [...perSet.values()].reduce((a, p) => a + p.repacks, 0) };
  const packEach = n ? pack.total / n : 0;
  const servedPaise = servedPay?.paise ?? 0;
  const adsEach = n ? adsPaise / n : 0, salaryEach = n ? (salaryPaise + servedPaise + incentivePaise) / n : 0;
  let revenue = 0, shipping = 0, rtoLoss = 0, delivered = 0, rto = 0, missing = 0, productPaise = 0, noCost = 0, lostCount = 0, lostProduct = 0, deliveredProduct = 0;
  const list = shipped.map((o) => {
    const isRto = RTO.has(o.ship ?? "");
    const isDel = o.ship === "delivered";
    const isLost = !isDel && !isRto && lostIds.has(o.id) && !paidIds.has(o.id);
    const value = isDel ? (o.method === "prepaid" ? (o.amountPaid ?? o.total) : o.total) : 0; // COD: cash at the door + any advance paid online
    const base = isRto ? o.rtoCost : o.shipCost;
    // Served store: the fee on the shipment, and again on the way back for an RTO
    const ship = base == null ? null : base + (shipFee ? (isRto ? 2 * shipFee : shipFee) : 0);
    // Product cost only once it's delivered (RTO stock comes back), at the cost on the order's date
    const sx = stock?.per.get(o.id);
    const pc = !isDel && !isLost ? { paise: 0, missing: 0 } : sx && sx.product != null ? { paise: sx.product, missing: 0 } : costs2.price(o.items, istDay(o.createdAt));
    if (ship == null) missing++;
    if (pc.missing) noCost++;
    revenue += value; shipping += ship ?? 0; productPaise += pc.paise;
    if (isLost) { lostCount++; lostProduct += pc.paise; } else if (isDel) deliveredProduct += pc.paise;
    if (isRto) { rto++; rtoLoss += ship ?? 0; }
    if (isDel) delivered++;
    const packing = packOfOrder(o.id);
    const total = Math.round(adsEach + salaryEach + packing + (ship ?? 0) + pc.paise);
    return {
      id: o.id, name: o.name ?? `#${o.id.slice(-6).toUpperCase()}`, status: o.ship, method: o.method === "prepaid" ? "Prepaid" : "COD", price: o.total,
      customer: `${o.customer.firstName} ${o.customer.lastName}`.trim(), city: o.customer.city, pin: o.customer.pincode, awb: o.awb, courier: o.courier,
      deliveredAt: o.deliveredAt?.toISOString() ?? null, items: o.items.map((l) => `${l.title}${l.variantTitle ? ` (${l.variantTitle})` : ""} × ${l.quantity}`).join("; "), revenue: value, product: isDel || isLost ? (pc.missing ? null : pc.paise) : 0,
      ads: Math.round(adsEach), shipping: ship, salary: Math.round(salaryEach), packing: Math.round(packing), net: value - total, costError: ship == null ? o.costError : null,
      at: o.shippedAt?.toISOString() ?? null,
    };
  }).sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
  // Stolen / damaged RTO pieces of these days; one with no cost in the stock book costs what the product costs
  const losses = (stock?.losses ?? []).filter((l) => !(l.condition === "stolen" && paidIds.has(l.orderId)));
  const unpriced = losses.filter((l) => l.paise == null).map((l) => l.orderId);
  const lossOrders = unpriced.length ? new Map((await db.select({ id: orders.id, items: orders.items, created: orders.createdAt }).from(orders).where(inArray(orders.id, unpriced))).map((o) => [o.id, o])) : new Map();
  const pieceCost = (items: (typeof orders.$inferSelect)["items"], created: Date) => costs2.price(items, istDay(created)).paise;
  let stockLoss = losses.reduce((a, l) => {
    if (l.paise != null) return a + l.paise;
    const o = lossOrders.get(l.orderId); // one row is one piece
    return a + (o ? Math.round(pieceCost(o.items, o.created) / Math.max(1, o.items.reduce((x: number, i: { free?: boolean; quantity: number }) => x + (i.free ? 0 : i.quantity), 0))) : 0);
  }, 0);
  let lossPieces = losses.length;
  for (const c of paid) {
    if (!c.on || c.on < range.since || c.on > range.until || c.ship === "delivered") continue; // delivered: already in the product cost
    const v = c.value || pieceCost(c.items, c.created);
    if (!v) noCost++;
    if (c.kind === "lost") { lostCount++; lostProduct += v; productPaise += v; } else { lossPieces++; stockLoss += v; }
  }
  productPaise += stockLoss;
  const costs = adsPaise + shipping + pack.total + salaryPaise + servedPaise + incentivePaise + productPaise + gp.total + other.total;
  // The serving team shows as one team-pay line (salaries: what this store pays for team work)
  if (servedPay) teamPay.push({ name: `${servedPay.host} team (per shipped order)`, full: servedPaise, stores: 1, salary: servedPaise, incentive: 0, hasIncentive: false, note: servedPay.note });
  const nameOf = new Map(team.list.map((m) => [m.id, m.name]));
  return {
    shipped: n, delivered, rto, inTransit: n - delivered - rto, days,
    revenue, ads: adsPaise, shipping, rtoLoss, growpefy: gp, packing: pack.total, salaries: salaryPaise + servedPaise, incentives: incentivePaise, product: productPaise, profit: revenue + claims.paise - costs, teamPay,
    claims: claims.paise, claimsCount: claims.count,
    other: other.total, otherCount: other.count, otherBy: other.byCategory,
    stockLoss, stockLossPieces: lossPieces,
    productSplit: { delivered: { count: delivered, paise: deliveredProduct }, lost: { count: lostCount, paise: lostProduct }, stolen: { count: lossPieces, paise: stockLoss } },
    perShipped: { ads: Math.round(adsEach), salary: Math.round(salaryEach), packing: Math.round(packEach), shipping: n ? Math.round(shipping / n) : 0 },
    pack: { ...pack, sets },
    adsError: store.metaAdAccountId ? spend?.error ?? null : "Connect Meta ads to include ad spend.", adsGst,
    missingCosts: missing, noProductCost: noCost,
    team: team.list.map((m) => ({ ...m, share: Math.round(m.share * 100), earned: inc.get(m.id) ?? null,
      rules: rules.filter((r) => r.memberId === m.id).map((r) => ({ id: r.id, type: r.type, amount: r.amount, target: r.target, product: r.productLabel, scope: r.scope, from: r.fromDate, to: r.toDate })) })),
    incentiveBy: [...inc.entries()].map(([id, v]) => ({ name: nameOf.get(id) ?? "Member", ...v })),
    list: opts.all ? list : list.slice(0, 500), listTotal: list.length,
  };
}

/** COD the courier should pay out: delivered COD orders by expected payout day (delivery + the store's COD cycle). */
export async function codIncoming(store: Store) {
  const cycle = store.pnl?.codDays ?? 2;
  const holidays = store.pnl?.codHolidays ?? [];
  // Stores this one ships for on its own courier account: their COD lands in this store's courier payout too
  const tags = await tagsFor(store.id);
  const ids = [store.id, ...tags.keys()];
  const rows = await db.select({ id: orders.id, storeId: orders.storeId, name: orders.shopifyOrderName, items: orders.items, customer: orders.customer,
      method: orders.paymentMethod, total: orders.total, advance: orders.advance, at: orders.deliveredAt, courier: orders.courier })
    .from(orders).where(and(inArray(orders.storeId, ids), eq(orders.shipStatus, "delivered"), inArray(orders.paymentMethod, ["cod", "partial"]),
      gte(orders.deliveredAt, new Date(Date.now() - (cycle + 10) * 86400_000)))).limit(5000);
  const ist = (d: Date) => new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
  const today = ist(new Date());
  type CodOrder = { id: string; name: string; product: string; customer: string; city: string; paise: number; deliveredAt: string; tag: string | null };
  const byDay = new Map<string, { day: string; paise: number; orders: number; list: CodOrder[] }>();
  for (const r of rows) {
    if (!r.at) continue;
    // Mon–Fri payouts only: Thu's and Fri's COD on Monday, Saturday's on Tuesday; a bank holiday moves to the next day
    const due = codPayoutDay(ist(r.at), cycle, holidays);
    if (due < today) continue;
    const b = byDay.get(due) ?? { day: due, paise: 0, orders: 0, list: [] };
    const cash = codAmount({ paymentMethod: r.method, total: r.total, advance: r.advance } as Parameters<typeof codAmount>[0]);
    b.paise += cash; b.orders++;
    b.list.push({ id: r.id, name: r.name ?? `#${r.id.slice(-6).toUpperCase()}`, product: r.items.map((l) => `${l.title}${l.variantTitle ? ` (${l.variantTitle})` : ""} × ${l.quantity}`).join("; "),
      customer: `${r.customer.firstName ?? ""} ${r.customer.lastName ?? ""}`.trim(), city: r.customer.city ?? "", paise: cash, deliveredAt: r.at.toISOString(), tag: tags.get(r.storeId) ?? null });
    byDay.set(due, b);
  }
  for (const b of byDay.values()) b.list.sort((x, y) => y.deliveredAt.localeCompare(x.deliveredAt));
  return { cycle, holidays, today, days: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)) };
}
