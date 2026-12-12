// Parcels the courier marked delivered and later changed (usually to RTO). Shown at once as a red alert on every
// dashboard page, and listed in Order confirmation → Parcel alerts until someone deals with it.
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { alertScope } from "./admin-alerts.server";
import { db, orders, type Store } from "~/db.server";
import { can, viewerStores, type Viewer } from "./auth.server";
import { createTicket } from "./ofd-tickets.server";
import { SHIP_STATUS_LABELS, type ShipStatus } from "./rto-shield";
import { storePath } from "./store-code";

const DAYS = 30;

export async function flipsFor(storeIds: number[], opts: { unseen?: boolean; limit?: number } = {}) {
  if (!storeIds.length) return [];
  const rows = await db.select({
    id: orders.id, storeId: orders.storeId, name: orders.shopifyOrderName, customer: orders.customer, total: orders.total, method: orders.paymentMethod,
    awb: orders.awb, courier: orders.courier, ship: orders.shipStatus, flip: orders.deliveryFlip, deliveredAt: orders.deliveredAt,
  }).from(orders).where(and(inArray(orders.storeId, storeIds), isNotNull(orders.deliveryFlip), sql`(${orders.deliveryFlip}->>'at')::timestamptz > ${new Date(Date.now() - DAYS * 86400_000).toISOString()}::timestamptz`,
    opts.unseen ? sql`${orders.deliveryFlip}->'seen' is null` : undefined)).orderBy(desc(sql`${orders.deliveryFlip}->>'at'`)).limit(opts.limit ?? 50);
  return rows.map((o) => ({
    id: o.id, storeId: o.storeId, name: o.name ?? `#${o.id.slice(-6).toUpperCase()}`, customer: `${o.customer.firstName} ${o.customer.lastName}`.trim(), phone: o.customer.phone,
    city: o.customer.city, pin: o.customer.pincode, total: o.total, cod: o.method !== "prepaid", awb: o.awb, courier: o.courier,
    now: SHIP_STATUS_LABELS[(o.ship ?? o.flip!.to) as ShipStatus] ?? o.flip!.to, raw: o.flip!.raw ?? null, at: o.flip!.at,
    deliveredAt: o.deliveredAt?.toISOString() ?? null, seen: o.flip!.seen ?? null, link: `${storePath(o.storeId)}/calls?mode=alerts`,
  }));
}

/** Stores whose parcel alerts this login may see. */
export async function flipStores(viewer: Viewer) {
  const all = await viewerStores(viewer);
  // Super admin: only the stores turned on for notifications
  return alertScope(viewer, all.filter((s) => s.active && (viewer.role === "admin" || can(viewer, "orders") || can(viewer, "rto") || can(viewer, "ofd_calls"))).map((s) => s.id));
}

export async function markFlipSeen(storeIds: number[], id: string, by: string) {
  await db.update(orders).set({ deliveryFlip: sql`${orders.deliveryFlip} || ${JSON.stringify({ seen: { by, at: new Date().toISOString() } })}::jsonb` })
    .where(and(eq(orders.id, id), inArray(orders.storeId, storeIds), isNotNull(orders.deliveryFlip)));
}

export async function flipTicket(store: Store, id: string, by: string) {
  const [o] = await db.select({ flip: orders.deliveryFlip, deliveredAt: orders.deliveredAt }).from(orders).where(and(eq(orders.id, id), eq(orders.storeId, store.id))).limit(1);
  if (!o?.flip) return { error: "Order not found." };
  const when = o.deliveredAt ? o.deliveredAt.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" }) : "earlier";
  const t = await createTicket(store, id, null, by, `This parcel was marked Delivered on ${when}, but the status has now changed to ${o.flip.raw || o.flip.to}. Please confirm what happened: if it was delivered, correct the status; if not, deliver it to the customer and stop any RTO.`, { any: true });
  if ("error" in t) return { error: t.error };
  await markFlipSeen([store.id], id, by);
  return { ok: "Ticket ready in Tickets." };
}
