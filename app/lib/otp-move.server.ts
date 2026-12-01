// OTP charges follow the order: when an order is routed to another store (order routing), the OTP codes sent
// during that checkout are refunded to the store where the checkout ran and charged to the store that got the order.
// Wallet: a refund entry (otp_moved) on one side, an OTP debit (ref "moved:<otp id>") on the other — both idempotent.
// Older monthly-plan usage not yet on an invoice simply moves to the other store; invoiced usage is left alone.
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { billingUsage, checkoutOtps, db, orders, walletTransactions, wallets } from "~/db.server";
import { OUTSOURCE_TAG } from "./order-route";
import { getWallet, postTransaction } from "./wallet.server";

export async function moveRoutedOtps(orderId: string) {
  const out = { codes: 0, paise: 0, invoiced: 0 };
  const [o] = await db.select({ id: orders.id, storeId: orders.storeId, sessionId: orders.sessionId, name: orders.shopifyOrderName, tags: orders.manualTags })
    .from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!o?.sessionId || !(o.tags ?? []).includes(OUTSOURCE_TAG)) return out;
  const name = o.name ?? `#${o.id.slice(-6).toUpperCase()}`;
  const otps = await db.select({ id: checkoutOtps.id, storeId: checkoutOtps.storeId }).from(checkoutOtps)
    .where(and(eq(checkoutOtps.sessionId, o.sessionId), ne(checkoutOtps.storeId, o.storeId)));
  if (!otps.length) return out;
  const to = await getWallet(o.storeId);
  for (const co of otps) {
    // Wallet charge on the store where the code was sent
    const [t] = await db.select({ amount: walletTransactions.amountPaise, walletId: walletTransactions.walletId }).from(walletTransactions)
      .innerJoin(wallets, eq(wallets.id, walletTransactions.walletId))
      .where(and(eq(walletTransactions.type, "otp"), eq(walletTransactions.refType, "message"), eq(walletTransactions.refId, co.id), eq(wallets.storeId, co.storeId))).limit(1);
    if (t && t.amount < 0) {
      const amt = Math.abs(t.amount);
      const back = await postTransaction({ walletId: t.walletId, type: "otp_moved", amountPaise: amt, refType: "message", refId: co.id, note: "OTP refunded: the order was placed on another store" });
      await postTransaction({ walletId: to.id, type: "otp", amountPaise: -amt, refType: "message", refId: `moved:${co.id}`, note: `OTP for order ${name}` });
      if (!back.duplicate) { out.codes++; out.paise += amt; }
    }
    // Monthly-plan usage (older billing), only while it isn't on an invoice yet
    const moved = await db.update(billingUsage).set({ storeId: o.storeId, note: sql`coalesce(${billingUsage.note}, 'OTP') || ${` · order ${name}`}` })
      .where(and(eq(billingUsage.type, "otp"), eq(billingUsage.refId, co.id), eq(billingUsage.storeId, co.storeId), isNull(billingUsage.invoiceId)))
      .returning({ amount: billingUsage.amountPaise });
    for (const m of moved) { out.codes++; out.paise += m.amount; }
    const [inv] = await db.select({ n: sql<number>`count(*)::int` }).from(billingUsage)
      .where(and(eq(billingUsage.type, "otp"), eq(billingUsage.refId, co.id), eq(billingUsage.storeId, co.storeId), sql`${billingUsage.invoiceId} is not null`));
    out.invoiced += inv?.n ?? 0;
  }
  return out;
}

let done = false;
/** One-off: every order routed so far. Logs totals, cancelled split out. */
export async function moveAllRoutedOtps() {
  if (done) return; done = true;
  try {
    const list = await db.select({ id: orders.id, status: orders.status }).from(orders).where(sql`${orders.manualTags} ? ${OUTSOURCE_TAG}`);
    const tot = { orders: 0, codes: 0, paise: 0, invoiced: 0 }, cancelled = { orders: 0, codes: 0, paise: 0 };
    for (const o of list) {
      const r = await moveRoutedOtps(o.id);
      if (!r.codes && !r.invoiced) continue;
      tot.orders++; tot.codes += r.codes; tot.paise += r.paise; tot.invoiced += r.invoiced;
      if (o.status === "cancelled") { cancelled.orders++; cancelled.codes += r.codes; cancelled.paise += r.paise; }
    }
    console.log(`[otp-move] done: ${JSON.stringify({ tot, cancelled })}`);
  } catch (e) { console.error("[otp-move] failed:", e instanceof Error ? e.message : e); }
}
