// OTP charges follow the order: when an order is routed to another store (order routing), the OTP codes charged
// during that checkout leave no trace on the store where the checkout ran and are charged to the store that got the order.
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { billingUsage, checkoutOtps, db, orders, walletTransactions, wallets } from "~/db.server";
import { OUTSOURCE_TAG } from "./order-route";
import { USAGE_RATE_KEY } from "./wallet";
import { dropWalletEntries, getWallet, postTransaction, ratesFor } from "./wallet.server";

export async function moveRoutedOtps(orderId: string) {
  const out = { codes: 0, paise: 0 };
  const [o] = await db.select({ id: orders.id, storeId: orders.storeId, sessionId: orders.sessionId, name: orders.shopifyOrderName, tags: orders.manualTags, tracking: orders.tracking })
    .from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!o?.sessionId || !((o.tags ?? []).includes(OUTSOURCE_TAG) || o.tracking?.outsource)) return out;
  const name = o.name ?? `#${o.id.slice(-6).toUpperCase()}`;
  const otps = await db.select({ id: checkoutOtps.id, storeId: checkoutOtps.storeId }).from(checkoutOtps)
    .where(and(eq(checkoutOtps.sessionId, o.sessionId), ne(checkoutOtps.storeId, o.storeId)));
  if (!otps.length) return out;
  const to = await getWallet(o.storeId);
  // Charged at the price of the store that got the order (not the price of the store where the checkout ran)
  const ratePaise = Math.max(0, Math.round(Number((await ratesFor(to))[USAGE_RATE_KEY.otp] ?? 0)));
  for (const co of otps) {
    const rows = await db.select({ id: walletTransactions.id, amount: walletTransactions.amountPaise, walletId: walletTransactions.walletId }).from(walletTransactions)
      .innerJoin(wallets, eq(wallets.id, walletTransactions.walletId))
      .where(and(eq(walletTransactions.refType, "message"), eq(walletTransactions.refId, co.id), eq(wallets.storeId, co.storeId), sql`${walletTransactions.type} in ('otp', 'otp_moved')`));
    const charge = rows.find((r) => r.amount < 0);
    if (charge && ratePaise > 0) await postTransaction({ walletId: to.id, type: "otp", amountPaise: -ratePaise, refType: "message", refId: `moved:${co.id}`, note: `OTP for order ${name}` });
    const byWallet = new Map<number, number[]>();
    for (const r of rows) byWallet.set(r.walletId, [...(byWallet.get(r.walletId) ?? []), r.id]);
    for (const [wid, ids] of byWallet) await dropWalletEntries(wid, ids);
    if (charge && ratePaise > 0) { out.codes++; out.paise += ratePaise; }
    const moved = await db.update(billingUsage).set({ storeId: o.storeId, amountPaise: ratePaise, note: sql`coalesce(${billingUsage.note}, 'OTP') || ${` · order ${name}`}` })
      .where(and(eq(billingUsage.type, "otp"), eq(billingUsage.refId, co.id), eq(billingUsage.storeId, co.storeId), isNull(billingUsage.invoiceId)))
      .returning({ amount: billingUsage.amountPaise });
    for (const m of moved) { out.codes++; out.paise += m.amount; }
  }
  return out;
}
