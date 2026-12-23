// Public tracking page on the store's own website (/track): open it from the tracking link (AWB), or type the
// mobile number the order was placed with. No login, no OTP, so it shows only what a parcel label would: products,
// order number, where the parcel is and the courier's scans. No address, no full name.
import { and, desc, eq, gt, isNotNull, sql } from "drizzle-orm";
import { courierAccounts, db, orders, type Store } from "~/db.server";
import { delhiveryScans, type ScanStep } from "./couriers/delhivery.server";
import { trackingUrl } from "./customer-accounts";
import type { ShipStatus } from "./rto-shield";

export type Parcel = {
  name: string; at: string; items: { title: string; variant: string | null; image: string | null; qty: number }[];
  awb: string | null; courier: string | null; status: ShipStatus | null; stage: number; cancelled: boolean;
  edd: string | null; deliveredAt: string | null; city: string; steps: ScanStep[]; courierUrl: string | null; live: boolean;
};

// Stage on the progress line: 0 ordered, 1 shipped, 2 on the way, 3 out for delivery, 4 delivered
const STAGE: Record<string, number> = { pickup_pending: 1, in_transit: 2, ndr: 3, out_for_delivery: 3, delivered: 4, rto_transit: 2, rto: 2, returned: 2, cancelled: 0 };

const cache = new Map<string, { at: number; v: Awaited<ReturnType<typeof delhiveryScans>> }>();
export async function scansFor(storeId: number, accountId: number | null, awb: string) {
  const hit = cache.get(awb);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.v;
  const shipFrom = await (await import("./served.server")).shippingStoreOf(storeId);
  const accs = await db.select().from(courierAccounts).where(and(eq(courierAccounts.storeId, shipFrom), eq(courierAccounts.courier, "delhivery")));
  const a = accs.find((x) => x.id === accountId && x.creds.token) ?? accs.find((x) => x.creds.token);
  const v = a?.creds.token ? await delhiveryScans(a.creds.token, awb) : null;
  cache.set(awb, { at: Date.now(), v });
  if (cache.size > 2000) cache.delete(cache.keys().next().value!);
  return v;
}

/**
 * Customers never see where the parcel leaves from: scans at the pickup city / warehouse lose their place,
 * and that name is taken out of the scan notes too. (The first scan's place is the origin when Delhivery doesn't say.)
 */
export function hideOrigin<T extends { place: string; note: string }>(steps: T[], origin?: string | null): T[] {
  const key = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");
  const o = key(origin || steps.find((x) => x.place)?.place || "");
  if (!o) return steps;
  const re = new RegExp((origin || steps.find((x) => x.place)?.place || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  return steps.map((x) => {
    const p = key(x.place);
    const fromOrigin = p && (p === o || p.startsWith(o) || o.startsWith(p));
    return { ...x, place: fromOrigin ? "" : x.place, note: x.note.replace(re, "").replace(/\s{2,}/g, " ").trim().replace(/\s*\b(from|at|in)\s*[.,]?$/i, "") };
  });
}

type Row = typeof orders.$inferSelect;
async function parcel(store: Store, o: Row): Promise<Parcel> {
  const status = (o.shipStatus ?? null) as ShipStatus | null;
  const dl = o.awb && /^delhivery/i.test(o.courier ?? "") ? await scansFor(store.id, o.courierAccountId, o.awb) : null;
  // Customers see forward progress only; a parcel on its way back reads "Returning to the seller"
  const steps = hideOrigin(dl?.steps ?? [], dl?.origin).filter((s) => s.type !== "RT" || status === "rto_transit" || status === "rto");
  const eddRaw = dl?.edd ?? (o.waAlerts as { edd?: string } | null)?.edd ?? null;
  return {
    name: o.shopifyOrderName || `#${o.id.slice(-6).toUpperCase()}`, at: o.createdAt.toISOString(),
    items: o.items.filter((l) => !l.free).map((l) => ({ title: l.title, variant: l.variantTitle, image: l.image, qty: l.quantity })),
    awb: o.awb, courier: o.courier, status, stage: o.awb ? STAGE[status ?? "pickup_pending"] ?? 1 : 0,
    cancelled: status === "cancelled" || (o.status === "cancelled" && !o.awb),
    edd: status === "delivered" ? null : eddRaw, deliveredAt: o.deliveredAt?.toISOString() ?? null,
    city: o.customer?.city ?? "", steps: steps.reverse(), courierUrl: trackingUrl(o.courier, o.awb), live: Boolean(dl),
  };
}

export async function trackByAwb(store: Store, awb: string) {
  const a = awb.replace(/[^\w-]/g, "").slice(0, 40);
  if (!a) return null;
  const [o] = await db.select().from(orders).where(and(eq(orders.storeId, store.id), eq(orders.awb, a))).limit(1);
  return o ? parcel(store, o) : null;
}

/** Orders placed with this mobile number in the last 90 days (newest first, up to 5). */
export async function trackByPhone(store: Store, phone: string) {
  const p = phone.replace(/\D/g, "").slice(-10);
  if (!/^[6-9]\d{9}$/.test(p)) return [];
  const rows = await db.select().from(orders).where(and(
    eq(orders.storeId, store.id), sql`right(regexp_replace(${orders.customer}->>'phone', '\\D', '', 'g'), 10) = ${p}`,
    sql`${orders.status} in ('paid', 'cod_placed', 'cancelled')`, gt(orders.createdAt, new Date(Date.now() - 90 * 86400_000)),
  )).orderBy(desc(orders.createdAt)).limit(5);
  return Promise.all(rows.map((o) => parcel(store, o)));
}

/** The store's latest order with this AWB anywhere (for the short /t/<awb> links). */
export async function storeOfAwb(awb: string) {
  const [o] = await db.select({ storeId: orders.storeId, courier: orders.courier }).from(orders).where(and(isNotNull(orders.awb), eq(orders.awb, awb))).limit(1);
  return o ?? null;
}

// Phone lookups without OTP: a few per minute per visitor, so nobody can go through numbers
const hits = new Map<string, number[]>();
export function lookupAllowed(ip: string) {
  const now = Date.now();
  const list = (hits.get(ip) ?? []).filter((t) => now - t < 10 * 60_000);
  if (list.length >= 15) return false;
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) hits.delete(hits.keys().next().value!);
  return true;
}
