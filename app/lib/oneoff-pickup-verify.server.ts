// One-off (delete after it has run): counts after the portal-cancel fix. Logs counts only.
import { sql } from "drizzle-orm";
import { db } from "~/db.server";

let ran = false;
export async function verifyPickup() {
  if (ran) return;
  ran = true;
  try {
    const rows = await db.execute(sql`select store_id, ship_status, count(*)::int as n,
        count(*) filter (where ship_status_raw ilike '%cancel%')::int as cancel_note
      from orders where courier = 'delhivery' and created_at > now() - interval '30 days'
        and ship_status in ('pickup_pending', 'cancelled') group by 1, 2 order by 1, 2`);
    console.log(`[pickup-verify] ${JSON.stringify(rows)}`);
  } catch (e) {
    console.error("[pickup-verify]", e instanceof Error ? e.message : e);
  }
}
