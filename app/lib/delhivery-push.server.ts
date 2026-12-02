// Delhivery scan push (webhook): Delhivery POSTs every new scan to /webhooks/delhivery with our secret token.
// We don't trust the pushed status as-is: each AWB is tracked again through the store's own Delhivery account,
// so attempts, NDR reason, delivery dates and the rest come out exactly as with the regular sync.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db, orders, platformSettings, stores, type DelhiveryPush } from "~/db.server";
import { syncOrdersNow } from "./logistics.server";

export async function pushSettings(): Promise<DelhiveryPush> {
  const [row] = await db.select({ s: platformSettings.specialLogic }).from(platformSettings).where(eq(platformSettings.id, 1)).limit(1);
  return row?.s?.delhiveryPush ?? {};
}

async function savePush(patch: Partial<DelhiveryPush>) {
  await db.transaction(async (tx) => {
    const [row] = await tx.select({ s: platformSettings.specialLogic }).from(platformSettings).where(eq(platformSettings.id, 1)).for("update");
    const cur = row?.s ?? {};
    await tx.update(platformSettings).set({ specialLogic: { ...cur, delhiveryPush: { ...(cur.delhiveryPush ?? {}), ...patch } }, updatedAt: new Date() }).where(eq(platformSettings.id, 1));
  });
}

/** The token, made on first use. `fresh` replaces it (Delhivery must then be told the new one). */
export async function pushToken(fresh = false) {
  const cur = await pushSettings();
  if (cur.token && !fresh) return cur.token;
  const token = randomBytes(24).toString("base64url");
  await savePush({ token });
  return token;
}

export function tokenMatches(given: string, expected: string) {
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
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

/** Only these stores use the scan push (Fusion Prime). Other stores keep the regular sync. */
const PUSH_STORES = [8];

/** Re-tracks the pushed AWBs, store by store. */
export async function handlePush(awbs: string[]) {
  if (!awbs.length) return { matched: 0, updated: 0 };
  const rows = await db.select({ id: orders.id, storeId: orders.storeId }).from(orders)
    .where(and(inArray(orders.storeId, PUSH_STORES), inArray(orders.awb, awbs.slice(0, 500)), sql`${orders.courier} ilike 'delhivery%'`));
  const byStore = new Map<number, string[]>();
  for (const r of rows) byStore.set(r.storeId, [...(byStore.get(r.storeId) ?? []), r.id]);
  let updated = 0;
  for (const [storeId, ids] of byStore) {
    const [store] = await db.select().from(stores).where(eq(stores.id, storeId)).limit(1);
    if (!store) continue;
    const r = await syncOrdersNow(store, ids).catch((e) => ({ checked: 0, updated: 0, error: e instanceof Error ? e.message : String(e) }));
    updated += r.updated;
    if (r.error) console.error(`[delhivery-push] store ${storeId}: ${r.error}`);
  }
  const cur = await pushSettings();
  await savePush({ lastAt: new Date().toISOString(), count: (cur.count ?? 0) + awbs.length, lastAwb: awbs[0] });
  return { matched: rows.length, updated };
}
