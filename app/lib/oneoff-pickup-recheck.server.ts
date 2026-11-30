// One-off (delete after it has run): re-check Delhivery shipments waiting for pickup on the next sync, so the ones
// Delhivery cancelled ("Shipment not received from client") move to Cancelled now, not in 3 hours.
import { and, eq } from "drizzle-orm";
import { db, orders } from "~/db.server";

let ran = false;
export async function recheckPickup() {
  if (ran) return;
  ran = true;
  try {
    const r = await db.update(orders).set({ shipCheckedAt: null }).where(and(eq(orders.courier, "delhivery"), eq(orders.shipStatus, "pickup_pending"))).returning({ id: orders.id });
    console.log(`[pickup-recheck] ${r.length} Delhivery shipments waiting for pickup will be re-checked on the next sync`);
  } catch (e) {
    console.error("[pickup-recheck]", e instanceof Error ? e.message : e);
  }
}
