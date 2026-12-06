// RTO Suite → "Cancel the older order on a new order": when a number places a new order, its older COD orders on the
// same store that haven't shipped yet are cancelled (stopped at the courier if booked but not picked up).
import { and, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { db, orders, type Order, type Store } from "~/db.server";
import { cancelOrders } from "./order-actions.server";

export async function cancelOlderUnshipped(store: Store, order: Order) {
  if (!store.reorderCancel) return;
  const phone = String(order.customer?.phone ?? "").trim();
  if (!phone) return;
  try {
    const old = await db.select({ id: orders.id }).from(orders).where(and(
      eq(orders.storeId, store.id), ne(orders.id, order.id), eq(orders.status, "cod_placed"),
      sql`(${orders.customer}->>'phone') = ${phone}`, lt(orders.createdAt, order.createdAt),
      or(isNull(orders.shipStatus), inArray(orders.shipStatus, ["pickup_pending"])),
    )).limit(20);
    if (!old.length) return;
    const name = order.shopifyOrderName ?? `#${order.id.slice(-6).toUpperCase()}`;
    const r = await cancelOrders(store, old.map((o) => o.id), { refund: false, reason: "Duplicate order", by: `RTO Suite (new order ${name})` });
    console.log(`[reorder-cancel] store ${store.id}: new ${name} cancelled ${r.done.join(", ")}${r.notes.length ? ` · ${r.notes.join(" | ")}` : ""}`);
  } catch (e) {
    console.error("[reorder-cancel]", e instanceof Error ? e.message : e);
  }
}
