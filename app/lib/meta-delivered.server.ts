// Every 10 minutes: "Delivered" events to Meta for orders the courier delivered (once each). Routed orders count for
// the store whose checkout (and ads) took the order.
import { and, eq, gt, inArray, isNotNull, isNull } from "drizzle-orm";
import { db, orders, stores, type Store } from "~/db.server";
import { sendCapiDelivered } from "./meta.server";

export async function runMetaDelivered() {
  const on = await db.select().from(stores).where(and(eq(stores.metaDelivered, true), isNotNull(stores.metaPixelId)));
  if (!on.length) return;
  const byId = new Map<number, Store>(on.map((s) => [s.id, s]));
  const rows = await db.select().from(orders).where(and(eq(orders.shipStatus, "delivered"), isNull(orders.metaDeliveredAt), isNotNull(orders.deliveredAt),
    gt(orders.deliveredAt, new Date(Date.now() - 6.5 * 86400_000)))).limit(300);
  let sent = 0;
  for (const o of rows) {
    const from = o.tracking?.outsource?.from ?? o.storeId;
    const s = o.tracking?.outsource?.noPixel ? undefined : byId.get(from);
    if (!s) continue;
    try {
      if (await sendCapiDelivered(s, o)) sent++;
      await db.update(orders).set({ metaDeliveredAt: new Date() }).where(eq(orders.id, o.id));
    } catch (e) {
      console.error(`[meta-delivered] ${o.id}: ${e instanceof Error ? e.message : e}`);
    }
  }
  // Delivered orders of stores that don't send the event: mark them so they aren't looked at again
  const skip = rows.filter((o) => o.tracking?.outsource?.noPixel || !byId.has(o.tracking?.outsource?.from ?? o.storeId)).map((o) => o.id);
  if (skip.length) await db.update(orders).set({ metaDeliveredAt: new Date(0) }).where(inArray(orders.id, skip));
  if (sent) console.log(`[meta-delivered] sent ${sent}`);
}

declare global {
  // eslint-disable-next-line no-var
  var __metaDeliveredTimer: ReturnType<typeof setInterval> | undefined;
}
export function startMetaDelivered() {
  if (globalThis.__metaDeliveredTimer || !process.env.DATABASE_URL) return;
  globalThis.__metaDeliveredTimer = setInterval(() => void runMetaDelivered().catch((e) => console.error("[meta-delivered]", e instanceof Error ? e.message : e)), 10 * 60_000);
  setTimeout(() => void runMetaDelivered().catch(() => {}), 70_000).unref?.();
}
