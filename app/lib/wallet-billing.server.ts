// Everything a store pays Growpefy now comes out of its wallet (no separate bills):
//   - order fee (% of each order, by plan) and OTP / WhatsApp messages: charged as they happen (wallet.server.ts)
//   - monthly plan fee: charged on the plan's monthly date
//   - hosting (Railway usage bills): charged when the bill is published, adjusted if it's changed
// One-time move from the old monthly bills: unpaid bills, not-yet-billed usage, carried credit and old dues all
// become wallet entries, so nothing owed (or owed back) is lost. Every entry has a unique reference: running it again
// charges nothing twice.
import { and, eq, inArray, isNull, like, lte, ne, sql } from "drizzle-orm";
import { billingAccounts, billingInvoices, billingUsage, db, stores, usageBills, walletRecharges, walletTransactions } from "~/db.server";
import { addBillingMonths } from "./subscription-billing.server";
import { planById } from "./plans";
import { usageTotals } from "./usage-bill";
import type { TxType } from "./wallet";
import { confirmRecharge, dropWalletEntries, getWallet, postBackdated, postTransaction } from "./wallet.server";

const ist = (d: Date) => d.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" });

/** Charges each elapsed month of the plan fee from the wallet. */
export async function chargePlanFees(now = new Date()) {
  const accounts = await db.select().from(billingAccounts).where(and(ne(billingAccounts.status, "cancelled"), lte(billingAccounts.nextInvoiceAt, now)));
  for (const a of accounts) {
    if (FIXED_PLANS[a.storeId]) continue; // fixed monthly amount, charged on the 1st (chargeFixedPlans)
    const plan = planById(a.planId);
    if (!plan) continue;
    const w = await getWallet(a.storeId);
    let next = a.nextInvoiceAt, guard = 0;
    while (next <= now && guard++ < 18) {
      const months = (next.getUTCFullYear() - a.startedAt.getUTCFullYear()) * 12 + next.getUTCMonth() - a.startedAt.getUTCMonth();
      const start = addBillingMonths(a.startedAt, months - 1);
      await postTransaction({
        walletId: w.id, type: "plan_fee", amountPaise: -plan.monthlyRupees * 100, refType: "plan", refId: `${a.storeId}:${start.toISOString().slice(0, 10)}`,
        note: `${plan.name} plan · ${ist(start)} – ${ist(next)}`, createdBy: "Growpefy",
      });
      next = addBillingMonths(a.startedAt, months + 1);
    }
    await db.update(billingAccounts).set({ nextInvoiceAt: next, status: "active", updatedAt: now }).where(eq(billingAccounts.storeId, a.storeId));
  }
}

const USAGE_TX: Record<string, TxType> = {
  sale_fee: "sale_fee", sale_fee_reversal: "refund_reversal", otp: "otp", wa_confirm: "wa_confirm", wa_tracking: "wa_tracking",
  wa_promo: "wa_promo", wa_reply: "wa_reply", wa_followup: "wa_followup", wa_recovery: "wa_recovery",
};

/** One-time (safe to repeat): old monthly-billing balances into the wallet. */
export async function moveBillingToWallet() {
  const accounts = await db.select().from(billingAccounts);
  let entries = 0;
  for (const a of accounts) {
    if (a.storeId === PAID_DIRECT_STORE) continue; // settled up to November outside the wallet (see clearPaidTillNovember)
    const w = await getWallet(a.storeId);
    // 1. Usage recorded for the next bill that was never billed
    const usage = await db.select().from(billingUsage).where(and(eq(billingUsage.storeId, a.storeId), isNull(billingUsage.invoiceId)));
    for (const u of usage) {
      if (!u.amountPaise) continue;
      const r = await postTransaction({ walletId: w.id, type: USAGE_TX[u.type] ?? (u.amountPaise > 0 ? "manual_debit" : "manual_credit"), amountPaise: -u.amountPaise, refType: "billing_usage", refId: String(u.id), note: u.note, createdBy: "Growpefy" });
      if (!r.duplicate) entries++;
    }
    // 2. Bills not paid yet come from the wallet. Wallet money already carries GST (paid at recharge), so the bill's
    //    amount before GST is debited, less any credit the bill already used.
    const open = await db.select().from(billingInvoices).where(and(eq(billingInvoices.storeId, a.storeId), eq(billingInvoices.status, "open")));
    for (const inv of open) {
      const due = inv.duePaise > 0 ? Math.max(0, inv.subtotalPaise - inv.creditPaise) : 0;
      if (due > 0) {
        const r = await postTransaction({ walletId: w.id, type: "bill_settled", amountPaise: -due, refType: "billing_invoice", refId: String(inv.id), note: `Bill ${inv.invoiceNo} (${ist(inv.periodStart)} – ${ist(inv.periodEnd)})`, createdBy: "Growpefy" });
        if (!r.duplicate) entries++;
      }
      await db.update(billingInvoices).set({ status: "paid", paidAt: new Date() }).where(eq(billingInvoices.id, inv.id));
    }
    // 3. Wallet money moved into billing and not used yet goes back; old dues carried into billing are charged
    const credit = a.creditPaise;
    if (credit > 0) {
      const r = await postTransaction({ walletId: w.id, type: "manual_credit", amountPaise: credit, refType: "billing_credit", refId: String(a.storeId), note: "Unused balance from monthly billing", createdBy: "Growpefy" });
      if (!r.duplicate) entries++;
    }
    if (a.legacyDebtPaise > 0) {
      const r = await postTransaction({ walletId: w.id, type: "manual_debit", amountPaise: -a.legacyDebtPaise, refType: "billing_debt", refId: String(a.storeId), note: "Earlier wallet dues", createdBy: "Growpefy" });
      if (!r.duplicate) entries++;
    }
    if (credit > 0 || a.legacyDebtPaise > 0) await db.update(billingAccounts).set({ creditPaise: 0, creditGstPaise: 0, legacyDebtPaise: 0, updatedAt: new Date() }).where(eq(billingAccounts.storeId, a.storeId));
    if (a.status === "paused") await db.update(billingAccounts).set({ status: "active", updatedAt: new Date() }).where(eq(billingAccounts.storeId, a.storeId));
  }
  if (entries) console.log(`[wallet-billing] moved ${entries} billing entr${entries === 1 ? "y" : "ies"} into wallets`);
}

/**
 * Hosting bill (Railway usage): once published (Due), its total comes from the wallet and it's marked Paid.
 * If Growpefy changes a published bill, only the difference is charged or given back; a deleted bill is refunded.
 */
export async function settleUsageBill(billId: number, deleted = false) {
  const [b] = await db.select().from(usageBills).where(eq(usageBills.id, billId)).limit(1);
  const storeId = b?.storeId;
  if (!storeId) return;
  const w = await getWallet(storeId);
  const [{ charged }] = await db.select({ charged: sql<number>`coalesce(sum(${walletTransactions.amountPaise}), 0)::bigint` }).from(walletTransactions)
    .where(and(eq(walletTransactions.walletId, w.id), eq(walletTransactions.type, "hosting"), eq(walletTransactions.refType, "usage_bill"), like(walletTransactions.refId, `${billId}:%`)));
  // A bill marked Paid that never went through the wallet was paid outside: nothing to charge
  if (!deleted && b.status === "paid" && Number(charged) === 0) return;
  const target = deleted || b.status === "draft" ? 0 : -usageTotals(b.lines).total;
  const diff = target - Number(charged);
  if (diff !== 0) {
    await postTransaction({
      walletId: w.id, type: "hosting", amountPaise: diff, refType: "usage_bill", refId: `${billId}:${Date.now()}`,
      note: `${Number(charged) === 0 ? "" : diff > 0 ? "Correction (refund) · " : "Correction · "}Hosting ${ist(new Date(b.periodStart))} – ${ist(new Date(b.periodEnd))}`, createdBy: "Growpefy",
    });
  }
  if (!deleted && b.status === "due") await db.update(usageBills).set({ status: "paid", paidAt: new Date() }).where(eq(usageBills.id, billId));
}

/** Published hosting bills not charged yet (e.g. made before the wallet took over). */
export async function settleOpenUsageBills() {
  for (const b of await db.select({ id: usageBills.id }).from(usageBills).where(eq(usageBills.status, "due"))) await settleUsageBill(b.id);
}

/** One-time (Dec 2026): Zavli paid everything up to November directly (before the wallet had a payment gateway).
 *  Those entries leave its wallet, so it shows only December onwards. Safe to repeat: nothing is left to remove. */
const PAID_DIRECT_STORE = 3; // Zavli
async function clearPaidTillNovember() {
  const ZAVLI = PAID_DIRECT_STORE;
  const w = await getWallet(ZAVLI);
  console.log(`[wallet-billing] Zavli clean-up: wallet ${w.id}`);
  const old = await db.select({ id: walletTransactions.id }).from(walletTransactions)
    .where(and(eq(walletTransactions.walletId, w.id), sql`(${walletTransactions.createdAt} < '2026-12-01T00:00:00+05:30'::timestamptz
      or ${walletTransactions.refType} in ('billing_usage','billing_invoice','billing_credit','billing_debt')
      or ${walletTransactions.type} in ('sale_fee','refund_reversal')
      or (${walletTransactions.type} = 'plan_fee' and ${walletTransactions.refType} = 'plan'))`));
  if (!old.length) return;
  const n = await dropWalletEntries(w.id, old.map((r) => r.id));
  console.log(`[wallet-billing] Zavli: removed ${n} entries up to November (paid directly)`);
}

/**
 * Tasqari (29 Dec 2026, told on chat): everything charged before today except the plan is waived (sale fees, OTP,
 * WhatsApp, Wai). From 29 Dec it pays 1% on every order plus OTP / WhatsApp / Wai as normal.
 */
const WAIVE_FROM = "2026-12-29T00:00:00+05:30";
async function tasqariWaiveDec29() {
  const [st] = await db.select().from(stores).where(sql`lower(${stores.name}) like '%tasqari%'`).limit(1);
  if (!st) return;
  // 1% from today on every order (also without Smart Checkout)
  if (st.billingOverride?.saleFeeBps !== 100) {
    await db.update(stores).set({ billingOverride: { ...(st.billingOverride ?? {}), saleFeeBps: 100 } }).where(eq(stores.id, st.id));
    console.log(`[wallet-billing] ${st.name} (${st.id}): sale fee 1% from now`);
  }
  // Old usage waiting for a bill would come back into the wallet: drop it too
  const u = await db.delete(billingUsage).where(and(eq(billingUsage.storeId, st.id), isNull(billingUsage.invoiceId), sql`${billingUsage.createdAt} < ${WAIVE_FROM}::timestamptz`)).returning({ id: billingUsage.id });
  const w = await getWallet(st.id);
  const old = await db.select({ id: walletTransactions.id }).from(walletTransactions).where(and(eq(walletTransactions.walletId, w.id),
    sql`${walletTransactions.createdAt} < ${WAIVE_FROM}::timestamptz`,
    inArray(walletTransactions.type, ["sale_fee", "refund_reversal", "otp", "otp_moved", "wa_confirm", "wa_tracking", "wa_promo", "wa_reply", "wa_followup", "wa_recovery", "wa_ai"])));
  if (!old.length && !u.length) return;
  const n = old.length ? await dropWalletEntries(w.id, old.map((r) => r.id)) : 0;
  console.log(`[wallet-billing] ${st.name} (${st.id}): waived ${n} wallet entries (sale fee / OTP / WhatsApp / Wai before 29 Dec), ${u.length} unbilled usage rows`);
}

/** Stores on a fixed monthly amount (paise), charged on the 1st of every month from December 2026. */
const FIXED_PLANS: Record<number, number> = { [PAID_DIRECT_STORE]: 178000 };
async function chargeFixedPlans(now = new Date()) {
  const istNow = new Date(now.getTime() + 5.5 * 3600_000);
  for (const [sid, paise] of Object.entries(FIXED_PLANS)) {
    const w = await getWallet(Number(sid));
    for (let y = 2026, m = 12; y < istNow.getUTCFullYear() || (y === istNow.getUTCFullYear() && m <= istNow.getUTCMonth() + 1); m === 12 ? (y++, m = 1) : m++) {
      const key = `${y}-${String(m).padStart(2, "0")}`;
      const at = new Date(`${key}-01T00:00:00+05:30`);
      const label = at.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", month: "long", year: "numeric" });
      const added = await postBackdated({ walletId: w.id, type: "plan_fee", amountPaise: -paise, refType: "fixed_plan", refId: `${sid}:${key}`, note: `Fixed plan · ${label}`, createdBy: "Growpefy", at });
      if (added) console.log(`[wallet-billing] store ${sid}: fixed plan ${key} ₹${paise / 100}`);
    }
  }
}

/**
 * PayU sends the payer back to the return page, but that hop can fail (e.g. "Method Not Allowed" on the return
 * website) and the webhook may not be set up. So pending recharges of the last 2 days are re-checked with PayU here,
 * server to server: a paid one goes into the wallet without anyone pressing "Check status".
 */
async function reconcileRecharges() {
  const pend = await db.select({ txnid: walletRecharges.txnid }).from(walletRecharges).where(and(eq(walletRecharges.status, "pending"), eq(walletRecharges.source, "payu"),
    sql`${walletRecharges.createdAt} > now() - interval '2 days'`, sql`${walletRecharges.createdAt} < now() - interval '1 minute'`)).limit(50);
  for (const r of pend) {
    try {
      const v = await confirmRecharge(r.txnid);
      if (v.status === "paid") console.log(`[wallet-billing] recharge ${r.txnid} confirmed with the gateway: in the wallet`);
    } catch (e) { console.error(`[wallet-billing] recheck ${r.txnid}:`, e instanceof Error ? e.message : e); }
  }
}

let timer: NodeJS.Timeout | null = null;
/** Moves old bills once, then every 10 minutes charges due plan months and published hosting bills. */
export function startWalletBilling() {
  if (timer) return;
  const run = async (first: boolean) => {
    try {
      if (first) await moveBillingToWallet();
      await chargePlanFees();
      await chargeFixedPlans();
      await settleOpenUsageBills();
    } catch (e) { console.error("[wallet-billing]", e instanceof Error ? e.message : e); }
  };
  timer = setInterval(() => { void run(false); }, 10 * 60_000);
  const rc = setInterval(() => { void reconcileRecharges().catch(() => {}); }, 2 * 60_000); rc.unref?.();
  setTimeout(() => { void reconcileRecharges().catch(() => {}); }, 10_000).unref?.();
  timer.unref?.();
  setTimeout(() => { void run(true); }, 8_000).unref?.();
  setTimeout(() => { void tasqariWaiveDec29().catch((e) => console.error("[wallet-billing] Tasqari:", e instanceof Error ? e.message : e)); }, 4_000).unref?.();
  setTimeout(() => { void clearPaidTillNovember().catch((e) => console.error("[wallet-billing] Zavli clean-up:", e instanceof Error ? e.message : e)); }, 2_000).unref?.();
}
