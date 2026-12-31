// Special logic → "Serve a store with another store's team" (super admin only).
// A store with no team / logistics of its own (the client, e.g. A One Market) is worked by another store's team
// (the host, e.g. Fusion Prime #8): the host's callers call its orders, the host's delivery manager follows them out
// for delivery, and they ship on the host's courier account. The orders stay on the client store: they never show in the
// host's Orders or P&L. The client's P&L carries the cost: shipping at the courier's rate + a fee per shipment
// (forward and RTO), and the host team's pay per shipped order (the month so far: host team salaries ÷ shipped orders).
import { and, asc, eq, gte, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { catalogVariants, db, orders, platformSettings, stockLinks, stores, type Store } from "~/db.server";
import type { ServeLink } from "~/db/schema";

export type { ServeLink };

let cache: { at: number; links: ServeLink[] } | null = null;

export function cleanLinks(raw: unknown): ServeLink[] {
  const list = Array.isArray(raw) ? raw : [];
  return list.slice(0, 10).map((r) => {
    const x = (r ?? {}) as Partial<ServeLink>;
    const client = Math.floor(Number(x.client)) || 0, host = Math.floor(Number(x.host)) || 0;
    return {
      on: Boolean(x.on) && client > 0 && host > 0 && client !== host,
      client, host,
      tag: String(x.tag ?? "").trim().slice(0, 6) || "A1",
      shipFeePaise: Math.max(0, Math.min(100_00, Math.round(Number(x.shipFeePaise ?? 200)))),
    };
  }).filter((l) => l.client > 0 && l.host > 0 && l.client !== l.host);
}

export async function serveLinks(fresh = false): Promise<ServeLink[]> {
  if (!fresh && cache && Date.now() - cache.at < 30_000) return cache.links;
  const [row] = await db.select({ s: platformSettings.specialLogic }).from(platformSettings).where(eq(platformSettings.id, 1)).limit(1);
  const links = cleanLinks(row?.s?.served).filter((l) => l.on);
  cache = { at: Date.now(), links };
  return links;
}
export const clearServeCache = () => { cache = null; };

/** The client stores this store's team works for. */
export async function clientsOf(hostId: number) {
  return (await serveLinks()).filter((l) => l.host === hostId);
}
/** This store and every client it serves (for the call / delivery boards). */
export async function servedIds(hostId: number) {
  return [hostId, ...(await clientsOf(hostId)).map((l) => l.client)];
}
/** Which host serves this store, if any. */
export async function hostLinkOf(clientId: number) {
  return (await serveLinks()).find((l) => l.client === clientId) ?? null;
}
/** Badge on the boards for an order of a client store ("A1"), null for the host's own orders. */
export async function tagsFor(hostId: number) {
  return new Map((await clientsOf(hostId)).map((l) => [l.client, l.tag]));
}

/**
 * The store an order belongs to, for an action taken on the host's board: the client store when the order is one of a
 * client this host serves; otherwise the host itself (unchanged behaviour).
 */
export async function storeForOrder(host: Store, orderId: string): Promise<Store> {
  if (!orderId) return host;
  const clients = await clientsOf(host.id);
  if (!clients.length) return host;
  const [o] = await db.select({ storeId: orders.storeId }).from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!o || o.storeId === host.id || !clients.some((l) => l.client === o.storeId)) return host;
  const [s] = await db.select().from(stores).where(eq(stores.id, o.storeId)).limit(1);
  return s ?? host;
}

/** Courier accounts: a client ships on its host's accounts. */
export async function shippingStoreOf(storeId: number) {
  return (await hostLinkOf(storeId))?.host ?? storeId;
}

/** Extra fee per shipment on a client store (paise): forward, and again on an RTO. */
export async function shipFeeOf(storeId: number) {
  return (await hostLinkOf(storeId))?.shipFeePaise ?? 0;
}

const monthStart = (day: string) => `${day.slice(0, 7)}-01`;
const ymd = (d: Date) => new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10);

/**
 * The host team's pay charged to a client store for orders shipped in [since, until] (IST days).
 * Each month: rate = host team salaries from the 1st to that day (or today) ÷ orders shipped by the host and all its
 * clients in the same days; charge = rate × the client's orders shipped in the range part of that month.
 * (Salaries only: incentives are worked out from these P&Ls, so they can't be part of the rate.)
 */
export async function servedTeamPay(client: Store, since: string, until: string) {
  const link = await hostLinkOf(client.id);
  if (!link) return null;
  const [host] = await db.select().from(stores).where(eq(stores.id, link.host)).limit(1);
  if (!host) return null;
  const [{ storeTeam }, { salaryFor }] = await Promise.all([import("./pnl.server"), import("./costs.server")]);
  const team = await storeTeam(host);
  const all = await servedIds(host.id);
  const today = ymd(new Date());
  let paise = 0, shipped = 0;
  const notes: string[] = [];
  for (let m = monthStart(since); m <= until; m = nextMonth(m)) {
    const s = since > m ? since : m;
    const monthEnd = lastDay(m);
    const e = until < monthEnd ? until : monthEnd;
    if (s > e) continue;
    const rateEnd = e < today ? e : today; // the month so far
    const salaries = team.book ? team.list.reduce((a, x) => a + salaryFor(team.book!, x.id, m, rateEnd) * x.share, 0) : 0;
    const from = new Date(`${m}T00:00:00+05:30`), to = new Date(`${nextDay(rateEnd)}T00:00:00+05:30`);
    const [tot] = await db.select({ n: sql<number>`count(*)::int` }).from(orders).where(and(inArray(orders.storeId, all), isNotNull(orders.awb), gte(orders.shippedAt, from), lt(orders.shippedAt, to), sql`coalesce(${orders.shipStatus}, '') <> 'cancelled'`));
    const [mine] = await db.select({ n: sql<number>`count(*)::int` }).from(orders).where(and(eq(orders.storeId, client.id), isNotNull(orders.awb),
      gte(orders.shippedAt, new Date(`${s}T00:00:00+05:30`)), lt(orders.shippedAt, new Date(`${nextDay(e)}T00:00:00+05:30`)), sql`coalesce(${orders.shipStatus}, '') <> 'cancelled'`));
    const rate = tot?.n ? salaries / tot.n : 0;
    paise += rate * (mine?.n ?? 0);
    shipped += mine?.n ?? 0;
    notes.push(`${m.slice(0, 7)}: ${host.name} team ₹${Math.round(salaries / 100).toLocaleString("en-IN")} ÷ ${tot?.n ?? 0} shipped = ₹${Math.round(rate / 100).toLocaleString("en-IN")} per order × ${mine?.n ?? 0}`);
  }
  return { paise: Math.round(paise), shipped, host: host.name, note: notes.join(" · ") };
}

function lastDay(month1: string) {
  const [y, m] = month1.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
function nextMonth(month1: string) {
  const [y, m] = month1.split("-").map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
}

/**
 * Gives the client's orders an order-number prefix ("AM"): new orders through the store's prefix, existing ones renamed
 * (#1023 → #AM1023). Returns how many were renamed.
 */
export async function prefixClientOrders(clientId: number, prefixIn: string) {
  const prefix = prefixIn.trim().toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 6);
  if (!prefix) return 0;
  await db.update(stores).set({ orderPrefix: prefix }).where(eq(stores.id, clientId));
  const r = await db.update(orders).set({ shopifyOrderName: sql`'#' || ${prefix} || regexp_replace(${orders.shopifyOrderName}, '^#', '')` })
    .where(and(eq(orders.storeId, clientId), isNotNull(orders.shopifyOrderName), sql`${orders.shopifyOrderName} not like ${`#${prefix}%`}`)).returning({ id: orders.id });
  return r.length;
}

/**
 * Product costs of a store: a client store ships its host's own stock, so its orders cost what they cost the host
 * (the client's own price only for a product the host doesn't have).
 */
export async function costBookFor(storeId: number) {
  const { orderProductCost, productCosts } = await import("./costs.server");
  const own = await productCosts(storeId);
  const link = await hostLinkOf(storeId);
  const host = link ? await productCosts(link.host) : null;
  // Client product → the host's product that is the same stock piece (for a product with another name)
  const same = new Map<number, number>();
  if (link) {
    const rows = await db.select({ store: stockLinks.storeId, item: stockLinks.itemId, cat: stockLinks.catalogItemId, vid: catalogVariants.id }).from(stockLinks)
      .innerJoin(catalogVariants, eq(catalogVariants.itemId, stockLinks.catalogItemId)).where(inArray(stockLinks.storeId, [storeId, link.host])).orderBy(asc(catalogVariants.id));
    for (const c of rows.filter((r) => r.store === storeId)) {
      const h = rows.find((r) => r.store === link.host && r.item === c.item);
      if (h && !same.has(c.cat)) same.set(c.cat, h.vid);
    }
  }
  const price = (lines: Parameters<typeof orderProductCost>[0], day: string) => {
    if (!host) return orderProductCost(lines, day, own);
    let paise = 0, missing = 0;
    for (const l of lines) {
      const v = own.resolve(l), cat = v != null ? own.itemOf(v) : null, twin = cat != null ? same.get(cat) : undefined;
      const h = orderProductCost([twin ? { ...l, variantId: `gp:${twin}` } : l], day, host);
      const x = h.missing ? orderProductCost([l], day, own) : h;
      paise += x.paise; missing += x.missing;
    }
    return { paise, missing };
  };
  return { own, price };
}
