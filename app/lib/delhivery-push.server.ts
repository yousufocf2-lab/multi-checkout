// Delhivery scan push (webhook). Each store turns it on for its own Delhivery account (Shipping → Couriers →
// Edit): the account gets a secret token, the store sends Delhivery the endpoint + header, and Delhivery POSTs
// every new scan to /webhooks/delhivery. The token says which account (and so which store) the scan is for.
// We don't trust the pushed status as-is: each AWB is tracked again through that account, so attempts, NDR
// reason, delivery dates and the rest come out exactly as with the regular sync.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { courierAccounts, db, orders, stores, type CourierPush } from "~/db.server";
import { env } from "./env.server";
import { syncOrdersNow } from "./logistics.server";

export const pushEndpoint = () => `${env.appUrl.replace(/\/+$/, "")}/webhooks/delhivery`;

/** Makes (or with `fresh`, replaces) the account's token. Only the store's own Delhivery accounts. */
export async function enablePush(storeId: number, accountId: number, fresh = false) {
  const [a] = await db.select({ id: courierAccounts.id, push: courierAccounts.push }).from(courierAccounts)
    .where(and(eq(courierAccounts.id, accountId), eq(courierAccounts.storeId, storeId), eq(courierAccounts.courier, "delhivery"))).limit(1);
  if (!a) return false;
  if (a.push?.token && !fresh) return true;
  const push: CourierPush = fresh ? { token: randomBytes(24).toString("base64url") } : { ...(a.push ?? {}), token: randomBytes(24).toString("base64url") };
  await db.update(courierAccounts).set({ push }).where(eq(courierAccounts.id, a.id));
  return true;
}

export async function disablePush(storeId: number, accountId: number) {
  await db.update(courierAccounts).set({ push: null }).where(and(eq(courierAccounts.id, accountId), eq(courierAccounts.storeId, storeId)));
}

const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

/** The Delhivery account a token belongs to. */
export async function accountForToken(token: string) {
  if (!token || token.length < 20) return null;
  const rows = await db.select({ id: courierAccounts.id, storeId: courierAccounts.storeId, push: courierAccounts.push }).from(courierAccounts)
    .where(and(eq(courierAccounts.courier, "delhivery"), isNotNull(courierAccounts.push), sql`${courierAccounts.push}->>'token' = ${token}`)).limit(1);
  const a = rows[0];
  return a && a.push?.token && same(a.push.token, token) ? a : null;
}

/** AWBs in a pushed body: one scan object, a list, or { Shipment: {...} } wrappers. */
export function awbsIn(body: unknown): string[] {
  const out = new Set<string>();
  const visit = (v: unknown, depth: number) => {
    if (!v || depth > 4) return;
    if (Array.isArray(v)) { v.slice(0, 500).forEach((x) => visit(x, depth + 1)); return; }
    if (typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    for (const k of ["AWB", "awb", "Waybill", "waybill", "wbn", "WBN"]) {
      const x = o[k];
      if ((typeof x === "string" || typeof x === "number") && /^\w{6,30}$/.test(String(x))) out.add(String(x));
    }
    for (const k of ["Shipment", "shipment", "ShipmentData", "data", "Scans"]) if (o[k]) visit(o[k], depth + 1);
  };
  visit(body, 0);
  return [...out];
}

/** Re-tracks the pushed AWBs of this account's store, and notes when scans came in. */
export async function handlePush(acc: { id: number; storeId: number }, awbs: string[]) {
  if (!awbs.length) return { matched: 0, updated: 0 };
  const rows = await db.select({ id: orders.id }).from(orders)
    .where(and(eq(orders.storeId, acc.storeId), inArray(orders.awb, awbs.slice(0, 500)), sql`${orders.courier} ilike 'delhivery%'`));
  let updated = 0;
  if (rows.length) {
    const [store] = await db.select().from(stores).where(eq(stores.id, acc.storeId)).limit(1);
    if (store) {
      const r = await syncOrdersNow(store, rows.map((x) => x.id)).catch((e) => ({ checked: 0, updated: 0, error: e instanceof Error ? e.message : String(e) }));
      updated = r.updated;
      if (r.error) console.error(`[delhivery-push] store ${acc.storeId}: ${r.error}`);
    }
  }
  await db.update(courierAccounts).set({
    push: sql`coalesce(${courierAccounts.push}, '{}'::jsonb) || jsonb_build_object('lastAt', ${new Date().toISOString()}::text, 'lastAwb', ${awbs[0]}::text, 'count', coalesce((${courierAccounts.push}->>'count')::int, 0) + ${awbs.length}::int)`,
  }).where(eq(courierAccounts.id, acc.id));
  return { matched: rows.length, updated };
}
