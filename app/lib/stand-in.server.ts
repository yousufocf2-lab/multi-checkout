// Routing (special logic): when a store's order goes to the linked store, the source store gets an order in its place,
// made from one of its own true abandoned checkouts (a real customer who filled name, phone and address but didn't
// order). It's a normal COD order in every way the team sees (number, calls, confirmation). Until a caller confirms it,
// nothing goes out automatically: no WhatsApp, no Meta event, no fee, no COD block for that customer.
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { checkoutSessions, db, orders, type Order, type OrderLine, type Store } from "~/db.server";
import { abandonedCandidates, filterTrueAbandoned } from "./abandoned-calls.server";
import { newOrderId, pushToShopify } from "./orders.server";
import { groupFor } from "./store-connect.server";

const digits = (v: unknown) => String(v ?? "").replace(/\D/g, "").slice(-10);
const full = (c: Record<string, unknown> | null | undefined) =>
  !!c && String(c.firstName ?? "").trim().length > 1 && digits(c.phone).length === 10 && String(c.address1 ?? "").trim().length > 5
  && String(c.city ?? "").trim().length > 1 && /^\d{6}$/.test(String(c.pincode ?? "").trim()) && String(c.state ?? "").trim().length > 0;

export async function makeStandIn(source: Store, routed: Order) {
  try {
    if (routed.standInFor) return;
    const [already] = await db.select({ id: orders.id }).from(orders).where(eq(orders.standInFor, routed.id)).limit(1);
    if (already) return;
    // The source store's own true abandoned checkouts from the last 3 days, idle 30+ minutes, newest first
    const cands = await abandonedCandidates([source.id], new Date(Date.now() - 3 * 86400_000), new Date(), 30, isNull(checkoutSessions.callStatus));
    const real = await filterTrueAbandoned(cands);
    const routedPhone = digits(routed.customer?.phone);
    const group = await groupFor(source.id).catch(() => null);
    const storeIds = [...new Set([source.id, ...(group?.storeIds ?? [])])];
    for (const c of real) {
      if (!full(c.customer as Record<string, unknown>)) continue;
      const phone = digits(c.customer?.phone);
      if (phone === routedPhone) continue;
      const [s] = await db.select().from(checkoutSessions).where(eq(checkoutSessions.id, c.id)).limit(1);
      if (!s?.cartSnapshot?.length || !s.items?.length) continue;
      // Not someone who already has an order with us (here or on a linked store)
      const [has] = await db.select({ id: orders.id }).from(orders).where(and(inArray(orders.storeId, storeIds),
        sql`right(regexp_replace(coalesce(${orders.customer}->>'phone', ''), '\\D', '', 'g'), 10) = ${phone}`)).limit(1);
      if (has) continue;
      const lines: OrderLine[] = s.cartSnapshot.map((l, i) => ({
        variantId: s.items[i]?.variantId ?? "", title: l.title, variantTitle: l.variantTitle, image: l.image,
        quantity: Math.max(1, l.quantity || 1), pricePaise: l.pricePaise, comparePaise: null,
      })).filter((l) => l.variantId && l.pricePaise > 0);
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
      console.log(`[stand-in] store ${source.id}: order ${o.id} from abandoned ${s.id} for routed ${routed.id}`);
      return;
    }
    console.log(`[stand-in] store ${source.id}: no abandoned checkout to use for routed ${routed.id}`);
  } catch (e) {
    console.error("[stand-in]", e instanceof Error ? e.message : e);
  }
}

/** Orders that count for the customer (Wai, linked-store checks, alerts): a stand-in only once a caller confirmed it. */
export const countsForCustomer = () => sql`(${orders.standInFor} is null or ${orders.callStatus} = 'confirmed' or ${orders.confirmStatus} = 'confirmed')`;
