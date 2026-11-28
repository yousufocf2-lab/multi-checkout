// One-off (delete after it has run): how many of the old checkout's permanently blocked phones
// (block list source "old_checkout", added 27 Nov) had already ordered on Fusion Prime (8) or Zavli (3)
// before they were added. Logs counts only.
import { sql } from "drizzle-orm";
import { db } from "~/db.server";

const TAG = "[perm-overlap]";
let ran = false;
export async function logPermOverlap() {
  if (ran) return;
  ran = true;
  try {
    const rows = await db.execute(sql`
      with b as (
        select value as phone, min(created_at) as added from blocked_customers
        where source = 'old_checkout' and kind = 'phone' and store_id in (8, 3) group by value
      ), o as (
        select b.phone, o.store_id, o.status, o.payment_method, o.ship_status
        from b join orders o
          on right(regexp_replace(o.customer->>'phone', '\\D', '', 'g'), 10) = b.phone
         and o.store_id in (8, 3) and o.created_at < b.added
         and o.status in ('paid', 'cod_placed', 'cod_placing', 'cancelled')
      )
      select
        (select count(*) from b)::int as blocked,
        (select count(distinct phone) from o)::int as phones_ordered,
        (select count(distinct phone) from o where store_id = 8)::int as phones_fusion,
        (select count(distinct phone) from o where store_id = 3)::int as phones_zavli,
        (select count(*) from o)::int as orders_total,
        (select count(*) from o where status = 'cancelled')::int as orders_cancelled,
        (select count(*) from o where ship_status = 'delivered')::int as orders_delivered,
        (select count(*) from o where ship_status in ('rto', 'rto_transit'))::int as orders_rto,
        (select count(*) from o where payment_method <> 'cod')::int as orders_prepaid`);
    console.log(`${TAG} ${JSON.stringify((rows as unknown as Record<string, number>[])[0] ?? rows)}`);
  } catch (e) {
    console.error(TAG, e instanceof Error ? e.message : e);
  }
}
