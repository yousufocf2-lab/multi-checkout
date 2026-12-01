// One-off (delete after use): why did one number get several COD orders? Read-only.
import { and, eq, gte, sql } from "drizzle-orm";
import { customerFlags, db, orders, stores } from "~/db.server";

let done = false;
export async function runDupCheck() {
  if (done) return; done = true;
  try {
    const [s] = await db.select({ on: stores.codCooldownEnabled, h: stores.codCooldownHours, cod: stores.codEnabled }).from(stores).where(eq(stores.id, 8));
    console.log(`[dup-check] store 8 cooldown on=${s?.on} hours=${s?.h}`);
    const phone = "8860398882";
    const rows = await db.select({ id: orders.id, name: orders.shopifyOrderName, at: orders.createdAt, status: orders.status, pay: orders.paymentMethod, ship: orders.shipStatus, ch: orders.checkoutChannel, cr: orders.cancelReason, cb: orders.cancelledBy, total: orders.total, items: sql<string>`(select string_agg(li->>'title', ' | ') from jsonb_array_elements(${orders.items}) li)` })
      .from(orders).where(and(eq(orders.storeId, 8), sql`right(regexp_replace(${orders.customer}->>'phone', '\\D', '', 'g'), 10) = ${phone}`)).orderBy(orders.createdAt);
    for (const r of rows) console.log(`[dup-check] ${r.name} ${r.at.toISOString()} ${r.status}/${r.pay} ship=${r.ship} ch=${r.ch} total=${r.total} cancel=${r.cr ?? "-"} by=${r.cb ?? "-"} items=${r.items}`);
    const [f] = await db.select().from(customerFlags).where(and(eq(customerFlags.storeId, 8), eq(customerFlags.phone, phone)));
    console.log(`[dup-check] flags ${JSON.stringify(f ?? null)}`);
    // Whole store, last 14 days: COD orders placed while the same number had another COD order inside the wait time
    const since = new Date(Date.now() - 14 * 86400_000);
    const dup = await db.execute(sql`
      select o.checkout_channel as ch, count(*)::int as n from orders o
      where o.store_id = 8 and o.payment_method = 'cod' and o.created_at >= ${since} and o.status in ('cod_placed','cancelled')
        and exists (select 1 from orders p where p.store_id = 8 and p.payment_method = 'cod' and p.id <> o.id and p.status in ('cod_placed','cancelled')
          and right(regexp_replace(p.customer->>'phone','\\D','','g'),10) = right(regexp_replace(o.customer->>'phone','\\D','','g'),10)
          and p.created_at < o.created_at and p.created_at > o.created_at - (${s?.h ?? 0} * interval '1 hour'))
      group by 1`);
    console.log(`[dup-check] repeat COD inside wait time, 14d, by channel: ${JSON.stringify(dup)}`);
  } catch (e) { console.error("[dup-check] failed:", e instanceof Error ? e.message : e); }
}
