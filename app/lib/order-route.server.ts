// Special logic → Order routing (super admin only; stores and customers never see it).
// Every Nth order on the "from" store is placed on the "to" store instead — only Cash on Delivery orders.
// If the Nth order is prepaid it stays where it is, and the next COD order goes instead.
// Routed orders: the Purchase goes only to the original store's Meta pixel (or nowhere, per rule), tagged "Order from outsource".
import { eq, sql } from "drizzle-orm";
import { catalogVariants, db, platformSettings, stores, type Store } from "~/db.server";
import type { OrderRoute, SpecialLogic } from "~/db/schema";
import { gpNum, isCatalogVariant } from "./catalog.server";

import { ROUTE_MAX, ROUTE_MIN } from "./order-route";
export { OUTSOURCE_TAG } from "./order-route";

export const MAX_ROUTES = 10;

/** "CiberModa Smartwatch, Gimbal" → ["cibermoda smartwatch", "gimbal"] */
export function routeProducts(raw: unknown) {
  const list = Array.isArray(raw) ? raw.map(String) : String(raw ?? "").split(/[,\n]/);
  return [...new Set(list.map((w) => w.trim().toLowerCase().replace(/\s+/g, " ")).filter((w) => w.length >= 2))].slice(0, 20);
}

/** A product title has every word of one of the entries ("cibermoda smartwatch" matches "CiberModa AI-Core Smartwatch"). */
export function matchesProducts(titles: string[], entries: string[]) {
  if (!entries.length) return true;
  const t = titles.map((x) => x.toLowerCase());
  return entries.some((e) => { const words = e.split(" ").filter(Boolean); return t.some((x) => words.every((w) => x.includes(w))); });
}

export function resolveRoute(raw: unknown, i = 0): OrderRoute & { id: string; products: string[]; pixel: boolean } {
  const r = (raw ?? {}) as Partial<OrderRoute>;
  const n = (v: unknown, d = 0) => (Number.isFinite(Number(v)) ? Math.floor(Number(v)) : d);
  const from = Math.max(0, n(r.from)), to = Math.max(0, n(r.to));
  return {
    id: typeof r.id === "string" && r.id ? r.id.slice(0, 20) : `r${i + 1}`,
    on: Boolean(r.on) && from > 0 && to > 0 && from !== to,
    from, to,
    every: Math.min(ROUTE_MAX, Math.max(ROUTE_MIN, n(r.every, 9))),
    count: Math.max(0, n(r.count)),
    routed: Math.max(0, n(r.routed)),
    onlyMeta: r.onlyMeta !== false, // default: only orders that came from a Meta ad
    products: routeProducts(r.products),
    pixel: r.pixel !== false,
  };
}
export type ResolvedRoute = ReturnType<typeof resolveRoute>;

/** All routing rules (the old single rule is the first one). */
function routesOf(s: SpecialLogic | null | undefined): ResolvedRoute[] {
  const list = s?.orderRoutes ?? (s?.orderRoute ? [s.orderRoute] : []);
  return list.slice(0, MAX_ROUTES).map((r, i) => resolveRoute(r, i));
}

export async function getRoutes() {
  const [row] = await db.select({ s: platformSettings.specialLogic }).from(platformSettings).where(eq(platformSettings.id, 1)).limit(1);
  return routesOf(row?.s);
}

type RouteInput = Pick<OrderRoute, "id" | "on" | "from" | "to" | "every" | "onlyMeta" | "products" | "pixel"> & { reset?: boolean };

/** Saves the rules; each keeps its counters unless its "from" store changed or it is reset. */
export async function saveRoutes(next: RouteInput[]) {
  await db.transaction(async (tx) => {
    const [row] = await tx.select({ s: platformSettings.specialLogic }).from(platformSettings).where(eq(platformSettings.id, 1)).for("update");
    const cur = routesOf(row?.s);
    const orderRoutes = next.slice(0, MAX_ROUTES).map((r, i) => {
      const old = cur.find((c) => c.id === r.id);
      const keep = old && old.from === r.from && !r.reset;
      return resolveRoute({ ...r, count: keep ? old.count : 0, routed: old?.routed ?? 0 }, i);
    });
    const { orderRoute: _legacy, ...rest } = row?.s ?? {};
    void _legacy;
    await tx.update(platformSettings).set({ specialLogic: { ...rest, orderRoutes }, updatedAt: new Date() }).where(eq(platformSettings.id, 1));
  });
}

/** The visitor came from a Meta ad (Facebook / Instagram): Meta's click cookie, or a Meta utm_source. */
export function fromMetaAd(t: { fbc?: string; src?: string } | null | undefined) {
  return Boolean(t?.fbc) || /^(facebook|fb|instagram|ig|meta|an|msg)\b/i.test(t?.src ?? "");
}

/**
 * Called once per order about to be placed on `store`. Counts it and says where it goes.
 * Returns the store to place it on (and whether the original store's pixel still gets the Purchase), or null to keep it.
 */
export async function routeTarget(store: Store, method: string, metaAd = false, titles: string[] = []): Promise<{ store: Store; pixel: boolean } | null> {
  try {
    const hit = await db.transaction(async (tx) => {
      const [row] = await tx.select({ s: platformSettings.specialLogic }).from(platformSettings).where(eq(platformSettings.id, 1)).for("update");
      const list = routesOf(row?.s);
      const i = list.findIndex((r) => r.on && r.from === store.id);
      if (i < 0) return null;
      const r = list[i];
      if (r.onlyMeta && !metaAd) return null; // direct / other visitors: never routed and not counted
      if (!matchesProducts(titles, r.products)) return null; // other products: never routed and not counted
      const due = r.count >= r.every - 1;
      const go = due && method === "cod";
      list[i] = go ? { ...r, count: 0, routed: r.routed + 1 } : { ...r, count: Math.min(r.count + 1, r.every - 1) };
      const { orderRoute: _legacy, ...rest } = row?.s ?? {};
      void _legacy;
      await tx.update(platformSettings).set({ specialLogic: { ...rest, orderRoutes: list } }).where(eq(platformSettings.id, 1));
      return go ? { to: r.to, pixel: r.pixel } : null;
    });
    if (!hit) return null;
    const [target] = await db.select().from(stores).where(eq(stores.id, hit.to)).limit(1);
    return target ? { store: target, pixel: hit.pixel } : null;
  } catch (e) {
    console.error("[route]", e instanceof Error ? e.message : e);
    return null; // never block a customer
  }
}

/** Stock still comes off the products the customer actually bought (on the store they bought from). */
export async function takeSourceStock(fromStoreId: number, items: { variantId: string; quantity: number }[]) {
  for (const l of items) {
    if (!isCatalogVariant(l.variantId)) continue;
    await db.update(catalogVariants)
      .set({ stock: sql`greatest(0, ${catalogVariants.stock} - ${l.quantity})` })
      .where(sql`${catalogVariants.id} = ${gpNum(l.variantId)} and ${catalogVariants.storeId} = ${fromStoreId} and ${catalogVariants.stock} is not null`);
  }
}

/**
 * Routed orders placed before their Purchase went to the original store's Meta pixel: send it now.
 * Meta accepts Conversions API events up to 7 days old; same event id as the browser, so nothing is counted twice.
 */
export async function sendMissedRoutedEvents() {
  const { orders } = await import("~/db.server");
  const { trackPurchase } = await import("./orders.server");
  const { and, gt, isNull, sql: q } = await import("drizzle-orm");
  const list = await db.select().from(orders).where(and(
    q`${orders.tracking}->'outsource'->>'from' is not null`, q`coalesce(${orders.tracking}->'outsource'->>'noPixel', 'false') <> 'true'`, isNull(orders.capiSentAt),
    gt(orders.createdAt, new Date(Date.now() - 6.9 * 86_400_000)),
  ));
  let sent = 0;
  const skipped: string[] = [];
  for (const o of list) {
    await trackPurchase(null as unknown as Store, o); // routed: it looks up the original store itself
    const [after] = await db.select({ at: orders.capiSentAt, status: orders.status }).from(orders).where(eq(orders.id, o.id)).limit(1);
    if (after?.at) sent++; else skipped.push(`${o.shopifyOrderName ?? o.id} (${after?.status ?? o.status})`);
  }
  console.log(`[route] missed events: ${sent} sent, ${skipped.length} not sent of ${list.length}`);
  return { found: list.length, sent, skipped };
}
