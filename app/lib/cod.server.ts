import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { customerFlags, db, orders, stores, type Store } from "~/db.server";

export type CodStatus = { allowed: boolean; reason: "disabled" | "paid_online_before" | "cooldown" | "repeat_customer" | null; until: string | null };

/** Yusuf's linked stores (Zavli, Fusion Prime #8 and #17, Fusion Old, A One Market): one customer history (told on chat, 25 Dec 2026). */
const CHAIN = [3, 8, 17, 29, 33];

/** This store, the store it sends its orders to, the old websites that send their orders here, its linked stores: one customer history. */
async function familyOf(store: Store) {
  const ids = new Set<number>([store.id]);
  if (CHAIN.includes(store.id)) for (const id of CHAIN) ids.add(id);
  const g = await import("./store-connect.server").then((m) => m.groupFor(store.id)).catch(() => null);
  for (const id of g?.storeIds ?? []) ids.add(id);
  if (store.ordersTo) ids.add(store.ordersTo);
  const into = await db.select({ id: stores.id }).from(stores).where(or(eq(stores.ordersTo, store.id), store.ordersTo ? eq(stores.ordersTo, store.ordersTo) : sql`false`));
  for (const r of into) ids.add(r.id);
  return [...ids];
}

/** Has this number ordered before (placed, not cancelled) on this store or its family? Any outcome counts: delivered, RTO, on the way. */
async function orderedBefore(store: Store, phone: string) {
  const ids = await familyOf(store);
  const [hit] = await db.select({ id: orders.id }).from(orders).where(and(
    inArray(orders.storeId, ids), inArray(orders.status, ["cod_placed", "paid"]), isNull(orders.cancelledAt), isNull(orders.standInFor),
    sql`right(regexp_replace(coalesce(${orders.customer}->>'phone', ''), '\D', '', 'g'), 10) = ${phone}`,
    sql`coalesce(${orders.callStatus}, '') <> 'cancelled'`, sql`coalesce(${orders.confirmStatus}, '') <> 'cancelled'`,
  )).limit(1);
  return Boolean(hit);
}

export const MAX_COOLDOWN_HOURS = 8760; // 1 year

export function normalizePhone(v: string) {
  return v.replace(/\D/g, "").replace(/^(91|0)(?=\d{10}$)/, "");
}

/** Can this phone number use Cash on Delivery right now? Prepaid is never blocked. */
/** `partial`: for Partial COD, which follows the COD rules but not the COD on/off switch. */
export async function codEligibility(store: Store, phoneRaw: string, opts?: { partial?: boolean }): Promise<CodStatus> {
  if (!store.codEnabled && !opts?.partial) return { allowed: false, reason: "disabled", until: null };
  const phone = normalizePhone(phoneRaw);
  if (!/^\d{10}$/.test(phone)) return { allowed: true, reason: null, until: null };

  // COD only on the first order: a repeat customer pays online (also when the earlier order is on the old website)
  if (store.codFirstOnly && await orderedBefore(store, phone).catch(() => false)) return { allowed: false, reason: "repeat_customer", until: null };

  const [f] = await db
    .select()
    .from(customerFlags)
    .where(and(eq(customerFlags.storeId, store.id), eq(customerFlags.phone, phone)))
    .limit(1);
  if (!f) return { allowed: true, reason: null, until: null };

  if (store.codBlockAfterPrepaid && f.prepaidAt) return { allowed: false, reason: "paid_online_before", until: null };

  if (store.codCooldownEnabled && f.lastCodAt) {
    const hours = Math.max(0, Math.min(MAX_COOLDOWN_HOURS, store.codCooldownHours));
    const until = new Date(f.lastCodAt.getTime() + hours * 3600_000);
    if (until > new Date()) return { allowed: false, reason: "cooldown", until: until.toISOString() };
  }
  return { allowed: true, reason: null, until: null };
}

export async function recordOrderForCod(storeId: number, phoneRaw: string, kind: "prepaid" | "cod") {
  const phone = normalizePhone(phoneRaw);
  if (!/^\d{10}$/.test(phone)) return;
  const now = new Date();
  await db
    .insert(customerFlags)
    .values({ storeId, phone, prepaidAt: kind === "prepaid" ? now : null, lastCodAt: kind === "cod" ? now : null })
    .onConflictDoUpdate({
      target: [customerFlags.storeId, customerFlags.phone],
      set: kind === "prepaid" ? { prepaidAt: sql`coalesce(${customerFlags.prepaidAt}, now())` } : { lastCodAt: now },
    });
}

export function codBlockedMessage(s: CodStatus) {
  if (s.reason === "disabled") return "Cash on Delivery is not available for this store.";
  if (s.reason === "repeat_customer") return "Cash on Delivery is only for a first order. You have ordered from us before, so please pay online to place this order.";
  if (s.reason === "paid_online_before") return "Cash on Delivery isn't available for this number. Pay online to place your order.";
  if (s.reason === "cooldown" && s.until) {
    const t = new Date(s.until).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
    return `You recently placed a Cash on Delivery order. COD opens again on ${t}. You can pay online right now.`;
  }
  return "Cash on Delivery isn't available right now.";
}

/** The extra Cash on Delivery charge (paise) for a customer who themselves asked to cancel a shipped order. */
export const SELF_CANCEL_COD_EXTRA = 10000;

/**
 * ₹100 more on Cash on Delivery for a number that, in any of the owner's stores, asked us (in their own words) to
 * cancel an order after it shipped and that order went back (RTO). A normal RTO (the courier's fault, not at home…)
 * never counts: those follow the store's RTO Shield. It stops once a later COD order of theirs is delivered.
 */
export async function codExtraFor(store: Pick<Store, "id" | "ownerId">, phoneRaw: string) {
  const phone = normalizePhone(phoneRaw);
  if (!/^\d{10}$/.test(phone)) return 0;
  const owned = store.ownerId ? sql`(select id from ${stores} where owner_id = ${store.ownerId})` : sql`(${store.id})`;
  const rows = (await db.execute(sql`select
      max((self_cancel->>'at')::timestamptz) filter (where self_cancel is not null and ship_status in ('rto','rto_transit','returned')) bad,
      max(delivered_at) filter (where payment_method = 'cod') good
    from ${orders} where store_id in ${owned} and right(regexp_replace(customer->>'phone', '\\D', '', 'g'), 10) = ${phone}
      and created_at > now() - interval '365 days'`)) as unknown as { bad: string | null; good: string | null }[];
  const r = rows[0];
  if (!r?.bad) return 0;
  return r.good && Date.parse(r.good) > Date.parse(r.bad) ? 0 : SELF_CANCEL_COD_EXTRA;
}
