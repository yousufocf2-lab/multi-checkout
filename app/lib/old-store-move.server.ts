// Special logic → "Old website → another store": an old website (e.g. Fusion Old) has no team of its own.
// Its orders (only the products set on it, e.g. CiberModa Smartwatch) that haven't shipped are moved, one by one,
// to the store that handles them: they get that store's order number, its callers see them, it ships them.
// Checkout already creates new COD orders there directly; this picks up older orders and prepaid ones once paid.
// The Meta Purchase stays with the old website (tracking.outsource.from). Stores and customers never see the move.
import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { db, orders, stores, type Order } from "~/db.server";
import { matchesProducts } from "./order-route.server";
import { pushToShopify } from "./orders.server";

const PLACED = ["cod_placed", "paid"];

export async function moveOldStoreOrders() {
  const olds = await db.select().from(stores).where(isNotNull(stores.ordersTo));
  for (const old of olds) {
    if (!old.ordersTo || old.ordersTo === old.id) continue;
    const [to] = await db.select().from(stores).where(eq(stores.id, old.ordersTo)).limit(1);
    if (!to) continue;
    const list = await db.select().from(orders).where(and(
      eq(orders.storeId, old.id), inArray(orders.status, PLACED),
      isNull(orders.shippedAt), isNull(orders.awb), isNull(orders.cancelledAt), isNull(orders.standInFor),
    )).orderBy(asc(orders.createdAt)).limit(200);
    const tag = old.ordersToTag?.trim() || "Old Store";
    let moved = 0;
    const skipped: string[] = [];
    for (const o of list) {
      if (!matchesProducts(o.items.map((l) => l.title), old.ordersToProducts ?? [])) { skipped.push(o.items.map((l) => l.title).join(" + ")); continue; }
      const was = o.shopifyOrderName ?? o.id;
      const [u] = await db.update(orders).set({
        storeId: to.id, assignedTo: null, assignedAt: null, courierAccountId: null,
        shopifyOrderId: null, shopifyOrderName: null, shopifyPushAt: null,
        tracking: { ...(o.tracking ?? {}), outsource: { ...(o.tracking?.outsource ?? {}), from: old.id } } as Order["tracking"],
        manualTags: [...new Set([...(o.manualTags ?? []), tag])],
        timeline: [...(o.timeline ?? []), { at: new Date().toISOString(), by: "Growpefy", text: `Came from ${old.name} (was ${was})` }],
        updatedAt: new Date(),
      }).where(and(eq(orders.id, o.id), eq(orders.storeId, old.id), isNull(orders.shippedAt))).returning();
      if (!u) continue;
      const pushed = await pushToShopify(to, u); // the store's own next order number
      console.log(`[old-store] ${old.name} ${was} → ${to.name} ${pushed?.shopifyOrderName ?? "(number pending)"}`);
      moved++;
    }
    if (moved || skipped.length) console.log(`[old-store] ${old.name} → ${to.name}: ${moved} moved, ${skipped.length} left (other products: ${[...new Set(skipped)].slice(0, 5).join(" | ")})`);
  }
}

let started = false;
/** Once after start, then every 10 minutes. */
export function startOldStoreMove() {
  if (started) return;
  started = true;
  const run = () => void moveOldStoreOrders().catch((e) => console.error("[old-store]", e instanceof Error ? e.message : e));
  setTimeout(run, 50_000).unref?.();
  setInterval(run, 10 * 60_000).unref?.();
}

