// Routing (special logic): when a store's order goes to the linked store, the source store gets an order in its place,
// made from one of its own true abandoned checkouts (a real customer who filled name, phone and address but didn't
// order). It's a normal COD order in every way the team sees (number, calls, confirmation). Until a caller confirms it,
// nothing goes out automatically: no WhatsApp, no Meta event, no fee, no COD block for that customer.
import { and, asc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { catalogItems, catalogVariants, checkoutSessions, db, orders, stores, type Order, type OrderLine, type Store } from "~/db.server";
import { abandonedCandidates, filterTrueAbandoned } from "./abandoned-calls.server";
import { newOrderId, pushToShopify } from "./orders.server";
import { groupFor } from "./store-connect.server";

const digits = (v: unknown) => String(v ?? "").replace(/\D/g, "").slice(-10);
const full = (c: Record<string, unknown> | null | undefined) =>
  !!c && String(c.firstName ?? "").trim().length > 1 && digits(c.phone).length === 10 && String(c.address1 ?? "").trim().length > 5
  && String(c.city ?? "").trim().length > 1 && /^\d{6}$/.test(String(c.pincode ?? "").trim()) && String(c.state ?? "").trim().length > 0;

/** Stores whose true abandoned checkouts can fill a stand-in after the source store's own (Fusion Prime #8 has many). */
const EXTRA_POOLS = [8];
const kind = (t: string) => (/cibermoda|ciber\s*moda/i.test(t) ? "cibermoda" : "other");

/** The source store's product for a line from another store's checkout (same kind, variant by name), so the order is a
 *  normal order of the source store (its catalog, stock and costs). */
async function mapToSource(source: Store, l: OrderLine): Promise<OrderLine | null> {
  const items = await db.select().from(catalogItems).where(and(eq(catalogItems.storeId, source.id), eq(catalogItems.status, "active")));
  const it = items.find((i) => kind(i.title) === kind(l.title) && kind(l.title) !== "other")
    ?? items.find((i) => i.title.toLowerCase().split("|")[0].trim() === l.title.toLowerCase().split("|")[0].trim());
  if (!it) return null;
  const vs = await db.select().from(catalogVariants).where(eq(catalogVariants.itemId, it.id)).orderBy(asc(catalogVariants.position));
  if (!vs.length) return null;
  const v = vs.find((x) => l.variantTitle && x.title.toLowerCase() === l.variantTitle.toLowerCase()) ?? vs[0];
  const img = v.imageUrl ?? (it.images?.[0] as { url?: string } | undefined)?.url ?? l.image;
  return { ...l, variantId: `gp:${v.id}`, productId: `gp:${it.id}`, title: it.title, variantTitle: v.title === "Default" ? null : v.title, image: img ?? null };
}

export async function makeStandIn(source: Store, routed: Order) {
  try {
    if (routed.standInFor) return;
    const [already] = await db.select({ id: orders.id }).from(orders).where(eq(orders.standInFor, routed.id)).limit(1);
    if (already) return;
    const routedPhone = digits(routed.customer?.phone);
    const want = routed.items.some((l) => kind(l.title) === "cibermoda") ? "cibermoda" : null;
    // True abandoned checkouts, newest first, going as far back as needed: the source store's own first, then the
    // extra pools (Fusion Prime #8). A checkout the abandoned caller marked "call later" still counts; "not interested",
    // converted, or any checkout that already made an order (a stand-in too) doesn't.
    const pools = [source.id, ...EXTRA_POOLS.filter((x) => x !== source.id)];
    for (const pool of pools) {
      const cands = await abandonedCandidates([pool], new Date("2025-01-01T00:00:00Z"), new Date(), 15,
        and(or(isNull(checkoutSessions.callStatus), eq(checkoutSessions.callStatus, "follow_up")),
          sql`not exists (select 1 from ${orders} o where o.session_id = ${checkoutSessions.id})`));
      const real = await filterTrueAbandoned(cands);
      const group = await groupFor(pool).catch(() => null);
      const storeIds = [...new Set([pool, source.id, ...(group?.storeIds ?? [])])];
      for (const c of real) {
        if (!full(c.customer as Record<string, unknown>)) continue;
        const phone = digits(c.customer?.phone);
        if (phone === routedPhone) continue;
        const [s] = await db.select().from(checkoutSessions).where(eq(checkoutSessions.id, c.id)).limit(1);
        if (!s?.cartSnapshot?.length || !s.items?.length) continue;
        if (want && !s.cartSnapshot.some((l) => kind(l.title) === want)) continue;
        // Not someone who already has an order with us (here or on a linked store)
        const [has] = await db.select({ id: orders.id }).from(orders).where(and(inArray(orders.storeId, storeIds),
          sql`right(regexp_replace(coalesce(${orders.customer}->>'phone', ''), '\\D', '', 'g'), 10) = ${phone}`)).limit(1);
        if (has) continue;
        let lines: OrderLine[] = s.cartSnapshot.map((l, i) => ({
          variantId: s.items[i]?.variantId ?? "", title: l.title, variantTitle: l.variantTitle, image: l.image,
          quantity: Math.max(1, l.quantity || 1), pricePaise: l.pricePaise, comparePaise: null,
        })).filter((l) => l.variantId && l.pricePaise > 0);
        if (pool !== source.id) {
          const mapped = await Promise.all(lines.map((l) => mapToSource(source, l)));
          if (mapped.some((x) => !x)) continue;
          lines = mapped as OrderLine[];
        }
        if (!lines.length) continue;
        const subtotal = lines.reduce((a, l) => a + l.pricePaise * l.quantity, 0);
        const cu = s.customer ?? {};
        const at = new Date();
        const [o] = await db.insert(orders).values({
          id: newOrderId(), storeId: source.id, sessionId: s.id, checkoutChannel: routed.checkoutChannel ?? "native",
          status: "cod_placed", paymentMethod: "cod",
          customer: { firstName: String(cu.firstName ?? ""), lastName: String(cu.lastName ?? ""), phone: String(cu.phone ?? ""), email: String(cu.email ?? ""), address1: String(cu.address1 ?? ""), address2: String(cu.address2 ?? ""), city: String(cu.city ?? ""), state: String(cu.state ?? ""), pincode: String(cu.pincode ?? "") },
          items: lines, subtotal, paymentDiscount: 0, couponDiscount: 0, offerDiscount: 0, shipping: 0, total: subtotal, paymentFee: 0, tip: 0, advance: 0,
          tracking: s.tracking ?? {}, standInFor: routed.id, createdAt: at, updatedAt: at,
        }).returning();
        // Its order number, like every order of the store (nothing else from finalizeOrder: no Meta event or fee)
        const named = await pushToShopify(source, o);
        // The customer is asked on WhatsApp whether to send it (Confirm / Cancel)
        void import("./cart-whatsapp.server").then((m) => m.sendPermissionAsk(source, named ?? o));
        console.log(`[stand-in] store ${source.id}: order ${o.id} from abandoned ${s.id} (store ${pool}) for routed ${routed.id}`);
        return;
      }
    }
    console.log(`[stand-in] store ${source.id}: no abandoned checkout to use for routed ${routed.id}`);
  } catch (e) {
    console.error("[stand-in]", e instanceof Error ? e.message : e);
  }
}

/** Routed orders of the last 7 days that didn't get a stand-in (no abandoned checkout then): try again as new ones come. */
export async function fillMissingStandIns() {
  const missed = await db.select().from(orders).where(and(
    sql`(${orders.tracking}->'outsource'->>'from') is not null`, gte(orders.createdAt, new Date(Date.now() - 7 * 86400_000)),
    isNull(orders.standInFor), inArray(orders.status, ["cod_placed", "paid"]),
    sql`not exists (select 1 from ${orders} s where s.stand_in_for = ${orders.id})`,
  )).orderBy(orders.createdAt).limit(100);
  let made = 0;
  for (const o of missed) {
    const from = Number(o.tracking?.outsource?.from);
    const [src] = from ? await db.select().from(stores).where(eq(stores.id, from)).limit(1) : [];
    if (!src || src.ordersTo) continue; // "all orders go to another store" stores don't get stand-ins
    await makeStandIn(src, o);
    const [got] = await db.select({ id: orders.id }).from(orders).where(eq(orders.standInFor, o.id)).limit(1);
    if (got) made++;
  }
  if (made) console.log(`[stand-in] filled ${made} routed order(s) that had none`);
}
let standInTimer: NodeJS.Timeout | null = null;
export function startStandInWatcher() {
  if (standInTimer || !process.env.DATABASE_URL) return;
  standInTimer = setInterval(() => void fillMissingStandIns().catch((e) => console.error("[stand-in] fill", e instanceof Error ? e.message : e)), 15 * 60_000);
  standInTimer.unref?.();
  setTimeout(() => void fillMissingStandIns().catch(() => 0), 30_000).unref?.();
}

/** Orders that count for the customer (Wai, linked-store checks, alerts): a stand-in only once a caller confirmed it. */
export const countsForCustomer = () => sql`(${orders.standInFor} is null or ${orders.callStatus} = 'confirmed' or ${orders.confirmStatus} = 'confirmed')`;
