// A COD order already with the courier, paid online by the customer (Wai's pay link): the courier must stop
// collecting cash. Delhivery is switched to Pre-paid through its edit API. If it refuses, the store owner gets an
// alert right away and the order says so, so someone changes it in the courier's panel before delivery.
import { eq, sql } from "drizzle-orm";
import { db, orders, type Order, type Store } from "~/db.server";
import { editDelhiveryPrepaid } from "./couriers/delhivery.server";
import { accountForOrder } from "./logistics.server";
import { formatINR } from "./pricing";
import { pushToPeople } from "./push.server";

/** Statuses where the courier can still be told (before it's out for delivery). */
export const PREPAY_SHIPPED_STATES = ["pickup_pending", "in_transit", "ndr"];

/** The courier can switch this shipment to prepaid (only Delhivery has an API for it). */
export const courierCanPrepay = (o: Pick<Order, "awb" | "courier" | "shipStatus" | "deliveredAt" | "cancelledAt">) =>
  Boolean(o.awb) && /^delhivery/i.test(o.courier ?? "") && !o.deliveredAt && !o.cancelledAt && PREPAY_SHIPPED_STATES.includes(String(o.shipStatus ?? "in_transit"));

export async function courierToPrepaid(store: Store, o: Order) {
  if (!o.awb) return;
  const acc = /^delhivery/i.test(o.courier ?? "") ? await accountForOrder(store.id, o) : null;
  const r = acc?.creds.token ? await editDelhiveryPrepaid(acc.creds.token, o.awb) : { ok: false, error: "Delhivery isn't connected for this order", raw: "" };
  const name = o.shopifyOrderName ?? o.id;
  console.log(`[prepay-shipped] ${name} AWB ${o.awb}: ${r.ok ? "Delhivery now prepaid" : `NOT changed: ${r.error}`} ${r.raw ?? ""}`);
  const text = r.ok
    ? `Paid online while with the courier: Delhivery changed to prepaid (no cash to collect).`
    : `Paid online while with the courier, but Delhivery didn't accept the change (${r.error}). Change AWB ${o.awb} to prepaid in Delhivery so the customer isn't asked for cash.`;
  await db.update(orders).set({
    timeline: sql`${orders.timeline} || ${JSON.stringify([{ at: new Date().toISOString(), by: "Growpefy", text }])}::jsonb`,
    ...(r.ok ? {} : { staffNote: `${o.staffNote ? `${o.staffNote}\n` : ""}PAID ONLINE — change AWB ${o.awb} to prepaid in Delhivery` }),
  }).where(eq(orders.id, o.id));
  if (!r.ok && store.ownerId) {
    await pushToPeople(store.ownerId, null, {
      title: `${name.replace(/^#/, "")} · paid ${formatINR(o.total)} online · change to prepaid in Delhivery`,
      body: `AWB ${o.awb}: Delhivery didn't accept the change (${r.error}). Do it in the Delhivery panel before delivery.`,
      link: `/dashboard/orders/${o.id}`,
    }).catch(() => 0);
  }
}
