// One-off (delete after use): why did one number get several COD orders? Read-only.
import { and, eq, gte, sql } from "drizzle-orm";
import { customerFlags, db, orders, stores } from "~/db.server";

let done = false;
export async function runDupCheck() {
  if (done) return; done = true;
  try {
    const [s] = await db.select({ on: stores.codCooldownEnabled, h: stores.codCooldownHours, cod: stores.codEnabled }).from(stores).where(eq(stores.id, 8));
    console.log(`[dup-check] rerun`);
    // Whole store, last 14 days: COD orders placed while the same number had another COD order inside the wait time
    const since = new Date(Date.now() - 14 * 86400_000);
    const dup = await db.execute(sql`
      select o.checkout_channel as ch, count(*)::int as n from orders o
      where o.store_id = 8 and o.payment_method = 'cod' and o.created_at >= ${since.toISOString()}::timestamptz and o.status in ('cod_placed','cancelled')
        and exists (select 1 from orders p where p.store_id = 8 and p.payment_method = 'cod' and p.id <> o.id and p.status in ('cod_placed','cancelled')
          and right(regexp_replace(p.customer->>'phone','\\D','','g'),10) = right(regexp_replace(o.customer->>'phone','\\D','','g'),10)
          and p.created_at < o.created_at and p.created_at > o.created_at - interval '6 hours')
      group by 1`);
    const open = await db.execute(sql`
      select count(*)::int as n, count(*) filter (where o.status = 'cancelled')::int as cancelled from orders o
      where o.store_id = 8 and o.payment_method = 'cod' and o.created_at >= ${since.toISOString()}::timestamptz and o.status in ('cod_placed','cancelled')
        and exists (select 1 from orders p where p.store_id = 8 and p.payment_method = 'cod' and p.id <> o.id and p.status = 'cod_placed' and p.awb is not null
          and right(regexp_replace(p.customer->>'phone','\\D','','g'),10) = right(regexp_replace(o.customer->>'phone','\\D','','g'),10)
          and p.created_at < o.created_at and coalesce(p.delivered_at, p.ship_status_at, now()) > o.created_at and coalesce(p.ship_status,'') not in ('delivered'))`);
    console.log(`[dup-check] new COD while an earlier shipped COD order was still open, 14d: ${JSON.stringify(open)}`);
    console.log(`[dup-check] repeat COD inside wait time, 14d, by channel: ${JSON.stringify(dup)}`);
  } catch (e) { console.error("[dup-check] failed:", e instanceof Error ? `${e.message.slice(0, 80)} cause=${String((e as { cause?: unknown }).cause)}` : e); }
}
