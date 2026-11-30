// One-off (delete after it has run): Delhivery shipments waiting for pickup vs cancelled, with their status text. Counts only.
import { sql } from "drizzle-orm";
import { db } from "~/db.server";

let ran = false;
export async function verifyPickup() {
  if (ran) return;
  ran = true;
  try {
    const rows = await db.execute(sql`select store_id, ship_status, ship_status_raw, count(*)::int as n from orders
      where courier = 'delhivery' and created_at > now() - interval '30 days' and ship_status in ('pickup_pending', 'cancelled')
      group by 1, 2, 3 order by 1, 2, 4 desc`);
    console.log(`[pickup-verify] ${JSON.stringify(rows)}`);
  } catch (e) {
    console.error("[pickup-verify]", e instanceof Error ? e.message : e);
  }
}
