// "Delivery by <date>" on checkout: Delhivery's expected TAT for the lane (pickup pincode → customer pincode).
// Pickup is taken as today before noon, else the next day; Sundays are skipped on both ends.
import { and, asc, eq } from "drizzle-orm";
import { courierAccounts, db, stores, type Store } from "~/db.server";
import { delhiveryTat } from "./couriers/delhivery.server";
import { pickupPin } from "./ship-cost.server";

const tatCache = new Map<string, { at: number; days: number | null }>();
const storeCache = new Map<number, { at: number; token: string | null; from: string | null }>();

async function laneOf(store: Store) {
  const c = storeCache.get(store.id);
  if (c && Date.now() - c.at < 30 * 60_000) return c;
  const [a] = await db.select({ creds: courierAccounts.creds }).from(courierAccounts)
    .where(and(eq(courierAccounts.storeId, store.id), eq(courierAccounts.courier, "delhivery"), eq(courierAccounts.status, "connected"))).orderBy(asc(courierAccounts.priority)).limit(1);
  const v = { at: Date.now(), token: a?.creds.token ?? null, from: await pickupPin(store) };
  storeCache.set(store.id, v);
  return v;
}

const istNow = () => new Date(Date.now() + 5.5 * 3600_000); // fields read as IST wall clock
const addDays = (d: Date, n: number) => { const x = new Date(d); x.setUTCDate(x.getUTCDate() + n); return x; };
const skipSunday = (d: Date) => (d.getUTCDay() === 0 ? addDays(d, 1) : d);

export async function deliveryBy(storeId: number, pin: string): Promise<{ by: string; days: number } | null> {
  if (!/^[1-9]\d{5}$/.test(pin)) return null;
  const [store] = await db.select().from(stores).where(eq(stores.id, storeId)).limit(1);
  if (!store) return null;
  const lane = await laneOf(store);
  if (!lane.token || !lane.from) return null;
  const key = `${storeId}:${pin}`;
  let hit = tatCache.get(key);
  if (!hit || Date.now() - hit.at > 12 * 3600_000) {
    hit = { at: Date.now(), days: await delhiveryTat(lane.token, lane.from, pin) };
    tatCache.set(key, hit);
    if (tatCache.size > 20000) tatCache.delete(tatCache.keys().next().value!);
  }
  if (!hit.days) return null;
  const now = istNow();
  let pickup = skipSunday(now.getUTCHours() < 12 ? now : addDays(now, 1));
  pickup = new Date(Date.UTC(pickup.getUTCFullYear(), pickup.getUTCMonth(), pickup.getUTCDate()));
  let by = pickup;
  for (let i = 0; i < hit.days; i++) by = skipSunday(addDays(by, 1));
  return { by: by.toISOString().slice(0, 10), days: hit.days };
}
