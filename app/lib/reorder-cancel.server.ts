// RTO Suite → "Cancel the older order on a new order": when a number places a new order, its older COD orders that
// haven't shipped yet are cancelled (stopped at the courier if booked but not picked up). This covers the store itself
// and every store linked to it (Store connect group): an older order on Zavli is cancelled by a new one on Fusion Prime.
import { and, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { db, orders, stores, type Order, type Store } from "~/db.server";
import { cancelOrders } from "./order-actions.server";
import { groupFor } from "./store-connect.server";

export async function cancelOlderUnshipped(store: Store, order: Order) {
  const group = await groupFor(store.id).catch(() => null);
  if (!store.reorderCancel && !group) return;
  const phone = String(order.customer?.phone ?? "").replace(/\D/g, "").slice(-10);
  if (phone.length !== 10) return;
  try {
    const storeIds = [...new Set([...(store.reorderCancel ? [store.id] : []), ...(group?.storeIds ?? [])])];
    if (!storeIds.length) return;
    const old = await db.select({ id: orders.id, storeId: orders.storeId }).from(orders).where(and(
      inArray(orders.storeId, storeIds), ne(orders.id, order.id), eq(orders.status, "cod_placed"),
      sql`right(regexp_replace(coalesce(${orders.customer}->>'phone', ''), '\\D', '', 'g'), 10) = ${phone}`, lt(orders.createdAt, order.createdAt),
      or(isNull(orders.shipStatus), inArray(orders.shipStatus, ["pickup_pending"])),
    )).limit(20);
    if (!old.length) return;
    const name = order.shopifyOrderName ?? `#${order.id.slice(-6).toUpperCase()}`;
    const by = new Map<number, string[]>();
    for (const o of old) by.set(o.storeId, [...(by.get(o.storeId) ?? []), o.id]);
    for (const [sid, ids] of by) {
      const st = sid === store.id ? store : (await db.select().from(stores).where(eq(stores.id, sid)).limit(1))[0];
      if (!st) continue;
      const where = sid === store.id ? "" : ` on ${store.name}`;
      const r = await cancelOrders(st, ids, { refund: false, reason: "Duplicate order", by: `RTO Suite (new order ${name}${where})` });
      console.log(`[reorder-cancel] store ${sid}: new ${name} (store ${store.id}) cancelled ${r.done.join(", ")}${r.notes.length ? ` · ${r.notes.join(" | ")}` : ""}`);
    }
  } catch (e) {
    console.error("[reorder-cancel]", e instanceof Error ? e.message : e);
  }
}
