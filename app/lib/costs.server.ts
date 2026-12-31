// Costs that change over time. Each value applies from its date until the next one:
//   product cost – purchase cost per unit (from the product page, or P&L Analytics for any product sold)
//   salary       – monthly salary of a team member (0 = left / terminated)
// Incentive rules (per delivered order, per delivered unit, % of profit) and packing materials that are reused on RTO.
import { and, asc, eq, gte, inArray, isNotNull, lt, lte, or, isNull, sql } from "drizzle-orm";
import { catalogItems, catalogVariants, costHistory, db, incentiveRules, orders, stores, teamLeaves, teamMembers, type PackItem, type Store } from "~/db.server";
import { addDays, type Range } from "./dates";

export const istDay = (d: Date) => new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
type Line = { productId?: string; variantId: string; title: string; variantTitle?: string | null; quantity: number; free?: boolean; digital?: boolean };
const digits = (s: string | null | undefined) => String(s ?? "").match(/(\d+)$/)?.[1] ?? "";
const norm = (s: string | null | undefined) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");

/** The store's products for costing: which catalog variant an order line is (also for lines from before the move to
 *  Growpefy, by their old ids or by name), and the purchase cost of a variant on a day.
 *  Cost history is per variant ("v:<id>"); a product-wide row ("gp:<itemId>") or the product's "Cost per item" covers
 *  variants without their own. */
export async function productCosts(storeId: number) {
  const [vars, rows] = await Promise.all([
    db.select({ id: catalogVariants.id, itemId: catalogVariants.itemId, title: catalogVariants.title, src: catalogVariants.sourceId, itemTitle: catalogItems.title, itemSrc: catalogItems.sourceId, extra: catalogItems.extra })
      .from(catalogVariants).innerJoin(catalogItems, eq(catalogItems.id, catalogVariants.itemId)).where(eq(catalogVariants.storeId, storeId)),
    db.select({ ref: costHistory.ref, v: costHistory.valuePaise, from: costHistory.fromDate }).from(costHistory)
      .where(and(eq(costHistory.storeId, storeId), eq(costHistory.kind, "product"))).orderBy(asc(costHistory.fromDate), asc(costHistory.id)),
  ]);
  const hist = new Map<string, { from: string; v: number }[]>();
  for (const r of rows) hist.set(r.ref, [...(hist.get(r.ref) ?? []), { from: r.from, v: r.v }]);
  // When a name matches two products (a copy, an old draft), the one with a purchase cost wins
  const priced = (v: (typeof vars)[number]) => hist.has(`v:${v.id}`) || hist.has(`gp:${v.itemId}`) || (v.extra as { costPaise?: number | null } | null)?.costPaise != null;
  vars.sort((a, b) => Number(priced(b)) - Number(priced(a)));
  const byId = new Map(vars.map((v) => [v.id, v]));
  const bySrc = new Map<string, number>(), byName = new Map<string, number>(), itemFirst = new Map<number, number>(), itemBySrc = new Map<string, number>();
  const byItemName = new Map<string, number>(); // product name → its first variant
  // Product names change (renamed, or an order routed in from another store with its own title): also match on the
  // name before the first "|", on a model code like "(HW-512)", and on mostly the same words.
  const base = (t: string) => norm(t).split("|")[0].replace(/[^\p{L}\p{N}\s-]/gu, " ").replace(/\s+/g, " ").trim();
  const model = (t: string) => /\(([a-z0-9]+(?:-[a-z0-9]+)*)\)/i.exec(String(t))?.[1]?.toLowerCase() ?? null;
  const words = (t: string) => new Set(base(t).split(" ").filter((w) => w.length > 1));
  const byBase = new Map<string, number>(), byModel = new Map<string, { item: number; vid: number } | null>(); // null = the code is on 2+ products
  const itemWords: { w: Set<string>; vid: number }[] = [];
  const seenItem = new Set<number>();
  for (const v of vars) {
    if (seenItem.has(v.itemId)) continue;
    seenItem.add(v.itemId);
    const b = base(v.itemTitle), m = model(v.itemTitle);
    if (b && !byBase.has(b)) byBase.set(b, v.id);
    if (m) { const cur = byModel.get(m); byModel.set(m, cur === undefined ? { item: v.itemId, vid: v.id } : cur && cur.item === v.itemId ? cur : null); }
    itemWords.push({ w: words(v.itemTitle), vid: v.id });
  }
  for (const v of vars) {
    if (digits(v.src)) bySrc.set(digits(v.src), v.id);
    if (digits(v.itemSrc)) itemBySrc.set(digits(v.itemSrc), v.itemId);
    byName.set(`${norm(v.itemTitle)}|${norm(v.title === "Default" ? "" : v.title)}`, v.id);
    if (!itemFirst.has(v.itemId)) itemFirst.set(v.itemId, v.id);
    if (!byItemName.has(norm(v.itemTitle))) byItemName.set(norm(v.itemTitle), v.id);
  }
  const at = (list: { from: string; v: number }[] | undefined, day: string) => {
    if (!list?.length) return undefined;
    let v: number | null = null;
    for (const x of list) { if (x.from <= day) v = x.v; else break; }
    return v;
  };
  /** Catalog variant of an order line (null = not in the catalog). */
  const resolve = (l: Line): number | null => {
    if (l.variantId.startsWith("gp:")) { const n = Number(l.variantId.slice(3)); if (byId.has(n)) return n; }
    const d = digits(l.variantId);
    if (d && bySrc.has(d)) return bySrc.get(d)!;
    const named = byName.get(`${norm(l.title)}|${norm(l.variantTitle ?? "")}`) ?? byName.get(`${norm(l.title)}|`);
    if (named) return named;
    // Same product, other variant names: an order routed in from another store (its variant ids and names are that
    // store's), or variants renamed since. Matched on the product name.
    const t = norm(l.title);
    const sameItem = byItemName.get(t) ?? [...byItemName.entries()].find(([k]) => t.length >= 30 && k.length >= 30 && (k.startsWith(t.slice(0, 50)) || t.startsWith(k.slice(0, 50))))?.[1];
    if (sameItem) return sameItem;
    const b = base(l.title);
    if (b && byBase.has(b)) return byBase.get(b)!;
    const m = model(l.title);
    const bm = m ? byModel.get(m) : null;
    if (bm) return bm.vid;
    const lw = words(l.title);
    if (lw.size >= 3) {
      let best: { vid: number; score: number } | null = null;
      for (const it of itemWords) {
        const common = [...lw].filter((w) => it.w.has(w)).length;
        const score = common / Math.max(1, Math.min(lw.size, it.w.size));
        if (score >= 0.8 && (!best || score > best.score)) best = { vid: it.vid, score };
      }
      if (best) return best.vid;
    }
    const item = l.productId?.startsWith("gp:") ? Number(l.productId.slice(3)) : itemBySrc.get(digits(l.productId));
    return item ? itemFirst.get(item) ?? null : null;
  };
  /** Purchase cost of a variant on a day (paise), null = not set. */
  const cost = (variantId: number, day: string): number | null => {
    const v = byId.get(variantId);
    if (!v) return null;
    const own = at(hist.get(`v:${variantId}`), day);
    if (own !== undefined && own !== null) return own;
    const item = at(hist.get(`gp:${v.itemId}`), day);
    if (item !== undefined && item !== null) return item;
    return (v.extra as { costPaise?: number | null } | null)?.costPaise ?? null;
  };
  const itemOf = (variantId: number) => byId.get(variantId)?.itemId ?? null;
  return { resolve, cost, itemOf, variants: vars, history: rows };
}
export type CostBook = Awaited<ReturnType<typeof productCosts>>;

/** Product cost of an order's lines on the order's date. `missing` = units with no cost set. */
export function orderProductCost(lines: Line[], day: string, book: CostBook) {
  let paise = 0, missing = 0;
  for (const l of lines) {
    if (l.free) continue;
    const vid = book.resolve(l);
    const c = vid ? book.cost(vid, day) : null;
    if (c == null) { missing += l.quantity; continue; }
    paise += c * Math.max(1, l.quantity);
  }
  return { paise, missing };
}

/** Salary history of the owner's team: monthly salary on a day (0 = left). Falls back to the plain salary field. */
export async function salaryBook(ownerId: number) {
  const members = await db.select().from(teamMembers).where(and(eq(teamMembers.scope, "owner"), eq(teamMembers.ownerId, ownerId), eq(teamMembers.kind, "staff")));
  const ids = members.map((m) => String(m.id));
  const hist = ids.length ? await db.select({ ref: costHistory.ref, v: costHistory.valuePaise, from: costHistory.fromDate, note: costHistory.note }).from(costHistory)
    .where(and(eq(costHistory.kind, "salary"), inArray(costHistory.ref, ids))).orderBy(asc(costHistory.fromDate), asc(costHistory.id)) : [];
  const byRef = new Map<string, { from: string; v: number; note: string | null }[]>();
  for (const h of hist) byRef.set(h.ref, [...(byRef.get(h.ref) ?? []), { from: h.from, v: h.v, note: h.note }]);
  const on = (memberId: number, day: string) => {
    const m = members.find((x) => x.id === memberId);
    const joined = m?.joinedOn ?? null;
    if (joined && day < joined) return 0; // not working here yet
    const list = byRef.get(String(memberId));
    if (!list?.length) return m?.salaryPaise ?? 0;
    // Joined later than the salary entries: from the joining day, the first salary set on or after it counts
    // (entries from before joining never apply to the days after it)
    if (joined && !list.some((x) => x.from >= joined && x.from <= day)) {
      const first = list.find((x) => x.from > joined);
      if (first) return first.v;
    }
    let v = 0;
    for (const x of list) { if (x.from <= day) v = x.v; else break; }
    return v;
  };
  return { members, history: byRef, on, unpaid: await unpaidLeaveDays(members.map((x) => x.id)) };
}

/** Salary of a member for a date range: each day = that day's monthly salary ÷ days in that month.
 *  Unpaid leave days (the owner decides how many days of a leave are paid) are left out. */
export function salaryFor(book: Awaited<ReturnType<typeof salaryBook>>, memberId: number, since: string, until: string, opts: { withUnpaid?: boolean } = {}) {
  let total = 0;
  const off = opts.withUnpaid ? null : book.unpaid.get(memberId);
  for (let d = since; d <= until; d = addDays(d, 1)) {
    if (off?.has(d)) continue;
    const [y, m] = d.split("-").map(Number);
    const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
    total += book.on(memberId, d) / dim;
  }
  return Math.round(total);
}

/** Unpaid days of approved leave, per member: a leave's first paid days are paid, the rest are not. Half days count half (as one day off here only when unpaid). */
async function unpaidLeaveDays(memberIds: number[]) {
  const out = new Map<number, Set<string>>();
  if (!memberIds.length) return out;
  const rows = await db.select().from(teamLeaves).where(and(inArray(teamLeaves.memberId, memberIds), eq(teamLeaves.status, "approved"), eq(teamLeaves.kind, "full")));
  for (const l of rows) {
    const set = out.get(l.memberId) ?? new Set<string>();
    let i = 0;
    // Leave without an end date: counted up to a little ahead of today (this month's salary looks at days to come)
    const last = l.openEnded ? addDays(istDay(new Date()), 62) : l.toDate;
    for (let d = l.fromDate; d <= last; d = addDays(d, 1), i++) if (i >= (l.paidDays ?? Infinity)) set.add(d);
    out.set(l.memberId, set);
  }
  return out;
}

export const RULE_LABEL = { per_delivered: "per delivered order", per_unit: "per delivered unit", profit_pct: "% of profit", batch_profit_pct: "% of batch profit", delivery_target: "% of profit above a delivery target", profit_target: "% of profit above a profit target" } as const;
/** Rules paid on the month's batch (payroll), not per delivery. */
export const MONTHLY_RULES = ["batch_profit_pct", "delivery_target", "profit_target"] as const;

/** Incentive earned on a store in a range, per member, from orders delivered in the range.
 *  "theirs" = orders the member confirmed on call; "all" = every order of the store.
 *  Profit for % rules = sale − product cost − shipping (ads and salaries aren't taken off). */
export async function incentives(store: Store, range: Range, memberIds?: number[]) {
  const rules = await db.select().from(incentiveRules).where(and(eq(incentiveRules.storeId, store.id), memberIds ? inArray(incentiveRules.memberId, memberIds) : undefined,
    lte(incentiveRules.fromDate, range.until), or(isNull(incentiveRules.toDate), gte(incentiveRules.toDate, range.since))));
  const out = new Map<number, { paise: number; lines: { rule: string; orders: number; paise: number }[] }>();
  if (!rules.length) return out;
  const from = new Date(`${range.since}T00:00:00+05:30`), to = new Date(`${addDays(range.until, 1)}T00:00:00+05:30`);
  const [rows, team, cost] = await Promise.all([
    db.select({ id: orders.id, items: orders.items, total: orders.total, method: orders.paymentMethod, paid: orders.amountPaid, ship: orders.shipCostPaise,
      at: orders.deliveredAt, created: orders.createdAt, callTo: orders.assignedTo, callBy: orders.callBy })
      .from(orders).where(and(eq(orders.storeId, store.id), eq(orders.shipStatus, "delivered"), isNotNull(orders.deliveredAt), gte(orders.deliveredAt, from), lt(orders.deliveredAt, to))).limit(20000),
    db.select({ id: teamMembers.id, name: teamMembers.name }).from(teamMembers).where(inArray(teamMembers.id, [...new Set(rules.map((r) => r.memberId))])),
    productCosts(store.id),
  ]);
  const nameOf = new Map(team.map((t) => [t.id, t.name.trim().toLowerCase()]));
  for (const r of rules) {
    if ((MONTHLY_RULES as readonly string[]).includes(r.type)) continue; // paid on the month's batch of confirmed orders (payroll), not per delivery
    const s = r.fromDate > range.since ? r.fromDate : range.since;
    const e = r.toDate && r.toDate < range.until ? r.toDate : range.until;
    const mine = rows.filter((o) => {
      const day = istDay(o.at!);
      if (day < s || day > e) return false;
      return r.scope === "all" || o.callTo === r.memberId || (o.callBy ?? "").trim().toLowerCase() === nameOf.get(r.memberId);
    });
    let paise = 0, n = 0;
    for (const o of mine) {
      if (r.type === "per_delivered") { paise += r.amount; n++; }
      else if (r.type === "per_unit") {
        const want = Number(String(r.productRef ?? "").replace(/^gp:/, ""));
        const units = o.items.filter((l) => { if (l.free) return false; const v = cost.resolve(l); return v != null && cost.itemOf(v) === want; }).reduce((a, l) => a + l.quantity, 0);
        if (units) { paise += units * r.amount; n++; }
      } else {
        const sale = o.method === "prepaid" ? (o.paid ?? o.total) : o.total;
        const pc = orderProductCost(o.items, istDay(o.created), cost);
        const profit = sale - pc.paise - (o.ship ?? 0);
        if (profit > 0) { paise += Math.round((profit * r.amount) / 10000); n++; }
      }
    }
    const label = r.type === "profit_pct" ? `${r.amount / 100}% of profit` : `₹${r.amount / 100} ${RULE_LABEL[r.type]}${r.type === "per_unit" && r.productLabel ? ` (${r.productLabel})` : ""}`;
    const m = out.get(r.memberId) ?? { paise: 0, lines: [] };
    m.paise += paise; m.lines.push({ rule: label, orders: n, paise });
    out.set(r.memberId, m);
  }
  return out;
}

/** Packing cost for a period: new packs for fresh stock, and cheaper re-packs when RTO stock goes out again
 *  (product box comes back; courier box is used again if it's good for 2+ uses; labels / envelopes are new every time). */
export function packingCost(items: PackItem[], shipped: number, returned: number) {
  const full = items.reduce((a, i) => a + i.costPaise, 0);
  const repack = items.reduce((a, i) => a + (i.mode === "every" ? i.costPaise : i.mode === "box" && (i.uses ?? 1) < 2 ? i.costPaise : 0), 0);
  const re = Math.min(returned, shipped);
  return { full, repack, repacks: re, fresh: shipped - re, total: (shipped - re) * full + re * repack };
}

export async function addCost(storeId: number, kind: "product" | "salary", ref: string, valuePaise: number, fromDate: string, by: string, label?: string | null, note?: string | null) {
  await db.insert(costHistory).values({ storeId, kind, ref, valuePaise, fromDate, createdBy: by, label: label ?? null, note: note ?? null });
}

/** The store's products with each variant's purchase cost now, its history, and units sold (last 180 days). */
export async function catalogCosts(storeId: number, onlyItem?: number) {
  const [book, items, sold] = await Promise.all([
    productCosts(storeId),
    db.select({ id: catalogItems.id, title: catalogItems.title, images: catalogItems.images, status: catalogItems.status }).from(catalogItems)
      .where(and(eq(catalogItems.storeId, storeId), onlyItem ? eq(catalogItems.id, onlyItem) : sql`${catalogItems.status} <> 'archived'`)),
    onlyItem ? Promise.resolve([]) : db.select({ items: orders.items }).from(orders).where(and(eq(orders.storeId, storeId), inArray(orders.status, ["paid", "cod_placed"]), sql`${orders.createdAt} > now() - interval '180 days'`)).limit(30000),
  ]);
  const units = new Map<number, number>();
  for (const o of sold) for (const l of o.items) { const v = book.resolve(l); if (v != null) units.set(v, (units.get(v) ?? 0) + l.quantity); }
  const today = istDay(new Date());
  const list = items.map((i) => {
    const vs = book.variants.filter((v) => v.itemId === i.id);
    const itemHist = book.history.filter((h) => h.ref === `gp:${i.id}`);
    return {
      id: i.id, title: i.title, image: i.images?.[0]?.url ?? null, sold: vs.reduce((a, v) => a + (units.get(v.id) ?? 0), 0),
      variants: vs.map((v) => ({
        id: v.id, title: v.title === "Default" ? "" : v.title, sold: units.get(v.id) ?? 0, cost: book.cost(v.id, today),
        history: [...itemHist, ...book.history.filter((h) => h.ref === `v:${v.id}`)].sort((a, b) => a.from.localeCompare(b.from)).map((h) => ({ from: h.from, paise: h.v, own: h.ref !== `gp:${i.id}` })),
      })),
    };
  });
  return list.sort((a, b) => b.sold - a.sold || a.title.localeCompare(b.title));
}

/** A store employee's pay this month across the owner's stores: salary so far + incentive earned. */
export async function myPayThisMonth(memberId: number, ownerId: number) {
  const today = istDay(new Date());
  const range: Range = { preset: "this_month" as Range["preset"], since: `${today.slice(0, 8)}01`, until: today };
  const book = await salaryBook(ownerId);
  const monthly = book.on(memberId, today);
  const owned = await db.select().from(stores).where(and(eq(stores.ownerId, ownerId), eq(stores.active, true)));
  let incentive = 0;
  for (const s of owned) incentive += (await incentives(s, range, [memberId]).catch(() => new Map())).get(memberId)?.paise ?? 0;
  return { salary: monthly, incentive };
}
