// Shipping cost per order, from the courier's own rate API (Delhivery): the forward cost, and the whole cost if the
// parcel goes RTO (out + back, COD charge not applied). Parcel weight and size come from the products (Growpefy Store)
// or the store's default package; without them there's no rate and the order says what to fill in.
// Delhivery allows 50 rate calls per 5 minutes per IP, so quotes are cached by lane and a few run at a time.
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { catalogItems, catalogVariants, courierAccounts, db, orders, rateQuotes, storeLocations, stores, type Order, type Store } from "~/db.server";
import { delhiveryRate } from "./couriers/delhivery.server";

export const NEED_PACKAGE = "Add the parcel weight and size (L × B × H) to see shipping costs.";
export const NEED_PICKUP = "Add your pickup pincode to see shipping costs.";
const DIVISOR = 5000; // Delhivery: volumetric kg = L × B × H (cm) / 5000
const QUOTE_DAYS = 15;
const PER_RUN = 14; // live rate calls per run (every 5 min) — well under Delhivery's 50 / 5 min

const variantNum = (id: string) => Number(String(id).replace(/^gp:/, ""));
const pinOk = (p?: string | null) => /^[1-9]\d{5}$/.test(String(p ?? ""));

/** Pickup pincode: the store's package setting, else its default warehouse, else the business address. */
export async function pickupPin(store: Store) {
  if (pinOk(store.package?.pickupPin)) return store.package!.pickupPin!;
  const locs = await db.select({ a: storeLocations.address, d: storeLocations.isDefault }).from(storeLocations)
    .where(and(eq(storeLocations.storeId, store.id), eq(storeLocations.active, true))).orderBy(desc(storeLocations.isDefault));
  const l = locs.find((x) => pinOk(x.a.pincode));
  if (l) return l.a.pincode!;
  return pinOk(store.business?.address?.pincode) ? store.business!.address!.pincode! : null;
}

/** Chargeable grams for an order: each line's max(actual, volumetric), from the product or the store's default package. */
export async function chargeableGrams(store: Store, o: Pick<Order, "items">): Promise<number | null> {
  const lines = o.items.filter((l) => !l.digital);
  if (!lines.length) return null;
  // Growpefy Store variants only ("gp:123"); Shopify ids are far beyond int range
  const ids = lines.filter((l) => /^gp:\d+$/.test(String(l.variantId))).map((l) => variantNum(l.variantId)).filter((n) => Number.isSafeInteger(n) && n > 0 && n < 2_147_483_647);
  const vs = ids.length ? await db.select({ id: catalogVariants.id, w: catalogVariants.weightGrams, extra: catalogItems.extra }).from(catalogVariants)
    .innerJoin(catalogItems, eq(catalogItems.id, catalogVariants.itemId)).where(and(eq(catalogVariants.storeId, store.id), inArray(catalogVariants.id, ids))) : [];
  const byId = new Map(vs.map((v) => [v.id, v]));
  const def = store.package ?? {};
  let total = 0;
  for (const l of lines) {
    const v = /^gp:\d+$/.test(String(l.variantId)) ? byId.get(variantNum(l.variantId)) : undefined;
    const dims = (v?.extra as { dims?: { l?: number | null; w?: number | null; h?: number | null } } | undefined)?.dims;
    const L = Number(dims?.l) || def.l, B = Number(dims?.w) || def.b, H = Number(dims?.h) || def.h;
    const W = v?.w || def.weightG;
    if (!W || !L || !B || !H) return null;
    total += Math.max(W, (L * B * H * 1000) / DIVISOR) * Math.max(1, l.quantity);
  }
  return Math.round(total);
}

/** Cached rate for a lane, or a fresh one from Delhivery. `live` counts the calls left in this run. */
async function quote(acc: { id: number; token: string }, k: { from: string; to: string; grams: number; cod: boolean; ss: "Delivered" | "RTO" }, live: { left: number }) {
  // Weight in 500 g slabs, like the rate card: one quote serves every parcel in the slab
  const slab = Math.ceil(k.grams / 500) * 500;
  const key = `dl:${acc.id}:${k.from}:${k.to}:${slab}:${k.cod ? "cod" : "pp"}:${k.ss}`;
  const [c] = await db.select().from(rateQuotes).where(and(eq(rateQuotes.key, key), gt(rateQuotes.at, new Date(Date.now() - QUOTE_DAYS * 86400_000)))).limit(1);
  if (c) return c.paise != null ? { paise: c.paise } : { error: c.error ?? "No rate" };
  if (live.left <= 0) return { wait: true as const };
  live.left--;
  const r = await delhiveryRate(acc.token, { ...k, grams: slab });
  if (!r.ok && /rate limit|token/i.test(r.error)) return { wait: true as const, error: r.error };
  const row = r.ok ? { paise: Math.round(r.rupees * 100), error: null } : { paise: null, error: r.error.slice(0, 200) };
  await db.insert(rateQuotes).values({ key, ...row, at: new Date() }).onConflictDoUpdate({ target: rateQuotes.key, set: { ...row, at: new Date() } });
  return row.paise != null ? { paise: row.paise } : { error: row.error ?? "No rate" };
}

/** Works out costs for shipped orders that don't have one yet (oldest first, a few at a time). */
export async function runShipCosts() {
  const rows = await db.select({ id: orders.id, storeId: orders.storeId, items: orders.items, customer: orders.customer, paymentMethod: orders.paymentMethod, accountId: orders.courierAccountId })
    .from(orders).where(and(isNotNull(orders.awb), isNull(orders.shipCostAt), sql`${orders.courier} ilike 'delhivery%'`, gt(orders.createdAt, new Date(Date.now() - 75 * 86400_000))))
    .orderBy(desc(orders.createdAt)).limit(120);
  if (!rows.length) return;
  const live = { left: PER_RUN };
  const storeCache = new Map<number, { store: Store; pin: string | null; acc: { id: number; token: string } | null }>();
  let done = 0;
  for (const o of rows) {
    let s = storeCache.get(o.storeId);
    if (!s) {
      const [store] = await db.select().from(stores).where(eq(stores.id, o.storeId)).limit(1);
      if (!store) continue;
      // A store served by another store's team ships from that store's warehouse, on its account
      const shipFrom = await (await import("./served.server")).shippingStoreOf(o.storeId);
      const [fromStore] = shipFrom === o.storeId ? [store] : await db.select().from(stores).where(eq(stores.id, shipFrom)).limit(1);
      const accs = await db.select().from(courierAccounts).where(and(eq(courierAccounts.storeId, shipFrom), eq(courierAccounts.courier, "delhivery"), eq(courierAccounts.status, "connected")))
        .orderBy(asc(courierAccounts.priority));
      const a = accs.find((x) => x.id === o.accountId && x.creds.token) ?? accs.find((x) => x.creds.token && !x.creds.viaShopify) ?? accs.find((x) => x.creds.token);
      s = { store, pin: await pickupPin(fromStore ?? store), acc: a?.creds.token ? { id: a.id, token: a.creds.token } : null };
      storeCache.set(o.storeId, s);
    }
    const fail = (error: string) => db.update(orders).set({ shipCostError: error, shipCostAt: new Date() }).where(eq(orders.id, o.id));
    if (!s.acc) { await fail("Connect Delhivery with an API token to see shipping costs."); continue; }
    if (!s.pin) { await fail(NEED_PICKUP); continue; }
    const to = String(o.customer?.pincode ?? "");
    if (!pinOk(to)) { await fail("No valid delivery pincode on the order."); continue; }
    const grams = await chargeableGrams(s.store, o);
    if (!grams) { await fail(NEED_PACKAGE); continue; }
    const cod = o.paymentMethod !== "prepaid";
    const fwd = await quote(s.acc, { from: s.pin, to, grams, cod, ss: "Delivered" }, live);
    if ("wait" in fwd) break;
    const rto = await quote(s.acc, { from: s.pin, to, grams, cod, ss: "RTO" }, live);
    if ("wait" in rto) break;
    await db.update(orders).set({
      shipCostPaise: "paise" in fwd ? fwd.paise : null, rtoCostPaise: "paise" in rto ? rto.paise : null,
      shipCostError: "error" in fwd ? fwd.error : null, shipCostAt: new Date(),
    }).where(eq(orders.id, o.id));
    done++;
  }
  if (done) console.log(`[ship-cost] ${done} order(s) costed`);
}

/** Package or pickup changed: work the store's costs out again (the cached quotes keep it cheap). */
export async function resetShipCosts(storeId: number) {
  await db.update(orders).set({ shipCostAt: null, shipCostError: null }).where(and(eq(orders.storeId, storeId), isNotNull(orders.awb)));
}

declare global {
  // eslint-disable-next-line no-var
  var __shipCostTimer: ReturnType<typeof setInterval> | undefined;
}
export function startShipCosts() {
  if (globalThis.__shipCostTimer || !process.env.DATABASE_URL) return;
  globalThis.__shipCostTimer = setInterval(() => void runShipCosts().catch((e) => console.error("[ship-cost]", e instanceof Error ? e.message : e)), 5 * 60_000);
  setTimeout(() => void runShipCosts().catch(() => {}), 50_000).unref?.();
}
