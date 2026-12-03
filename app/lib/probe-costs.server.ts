// One-off (read only): which delivered Fusion orders last month have no product cost, and why.
import { and, eq, gte, lt } from "drizzle-orm";
import { db, orders } from "~/db.server";
import { productCosts } from "./costs.server";

let done = false;
export async function probeCosts() {
  if (done) return; done = true;
  try {
    const book = await productCosts(8);
    const rows = await db.select({ name: orders.shopifyOrderName, items: orders.items, created: orders.createdAt, tracking: orders.tracking }).from(orders)
      .where(and(eq(orders.storeId, 8), eq(orders.shipStatus, "delivered"), gte(orders.shippedAt, new Date("2026-11-01T00:00:00+05:30")), lt(orders.shippedAt, new Date("2026-12-01T00:00:00+05:30"))));
    for (const o of rows) for (const l of o.items) {
      const v = book.resolve(l);
      console.log("[probe-costs]", o.name, "from", o.tracking?.outsource?.from ?? "-", "|", l.productId, l.variantId, "|", l.title.slice(0, 60), "|", l.variantTitle, "→", v, v ? book.cost(v, "2026-11-15") : null);
    }
    console.log("[probe-costs] catalog", JSON.stringify(book.variants.map((v) => [v.id, v.itemId, v.itemTitle.slice(0, 40), v.title])).slice(0, 1500));
  } catch (e) { console.error("[probe-costs]", e instanceof Error ? e.message : e); }
}
