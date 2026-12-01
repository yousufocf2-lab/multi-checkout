// One-off (delete after use): ₹100 off Santu Kumar's order (Fusion Prime, placed 1 Dec by Fareen): ₹1,899 → ₹1,799.
// Asks Delhivery to change the COD amount first; the order is changed only if Delhivery accepts.
import { and, eq, gte, sql } from "drizzle-orm";
import { db, orders, stores } from "~/db.server";
import { accountForOrder } from "./logistics.server";
import { editDelhiveryCod } from "./couriers/delhivery.server";

let done = false;
export async function runSantuFix() {
  if (done) return; done = true;
  try {
    const [store] = await db.select().from(stores).where(eq(stores.id, 8));
    const list = await db.select().from(orders).where(and(eq(orders.storeId, 8), gte(orders.createdAt, new Date("2026-12-01T00:00:00+05:30")),
      sql`${orders.customer}->>'firstName' ilike 'santu%'`, sql`${orders.customer}->>'lastName' ilike 'kumar%'`));
    for (const o of list) console.log(`[santu-fix] candidate ${o.id} ${o.shopifyOrderName} total=${o.total} sub=${o.subtotal} ship=${o.shipping} status=${o.status} pay=${o.paymentMethod} awb=${o.awb} shipStatus=${o.shipStatus} courier=${o.courier} items=${JSON.stringify(o.items.map((l) => [l.title.slice(0, 30), l.quantity, l.pricePaise]))}`);
    if (list.length !== 1) { console.log(`[santu-fix] expected 1 order, found ${list.length}; nothing changed`); return; }
    const o = list[0];
    if (o.total !== 189900 || o.items.length !== 1 || o.items[0].quantity !== 1 || o.paymentMethod !== "cod") { console.log("[santu-fix] order isn't the expected single ₹1,899 COD item; nothing changed"); return; }
    const newTotal = 179900;
    if (o.awb) {
      const acc = await accountForOrder(store.id, o);
      if (!acc?.creds?.token || !/delhivery/i.test(String(o.courier ?? acc.courier ?? ""))) { console.log(`[santu-fix] courier isn't Delhivery or no token (courier=${o.courier}); nothing changed`); return; }
      const r = await editDelhiveryCod(acc.creds.token, o.awb, newTotal / 100);
      console.log(`[santu-fix] Delhivery edit: ${JSON.stringify(r)}`);
      if (!r.ok) { console.log("[santu-fix] Delhivery didn't accept the new COD amount; order left as it is"); return; }
    }
    const line = { ...o.items[0], pricePaise: o.items[0].pricePaise - 10000 };
    const subtotal = o.subtotal - 10000;
    const ev = { at: new Date().toISOString(), by: "Yusuf (owner)", text: `₹100 discount the caller missed: ${o.items[0].title} ₹1,899 → ₹1,799. To collect ₹1,899 → ₹1,799${o.awb ? ` (COD amount changed at Delhivery for AWB ${o.awb})` : ""}.` };
    await db.update(orders).set({ items: [line], subtotal, total: newTotal, timeline: [...(o.timeline ?? []), ev], updatedAt: new Date() }).where(eq(orders.id, o.id));
    console.log(`[santu-fix] order ${o.shopifyOrderName ?? o.id} updated to ₹1,799`);
  } catch (e) { console.error("[santu-fix] failed:", e instanceof Error ? e.message : e); }
}
