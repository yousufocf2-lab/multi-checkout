// One-off (delete after use): wallet copies of old monthly-plan OTP usage (made 21 Nov) —
// (a) copies of usage rows removed as free resends: remove; (b) copies on the checkout store for OTPs moved to
// the store that got the order: remove there, charge the other store.
import { sql } from "drizzle-orm";
import { db } from "~/db.server";
import { dropWalletEntries, getWallet, postTransaction } from "./wallet.server";

let done = false;
export async function runOtpFix() {
  if (done) return; done = true;
  try {
    const orphans = (await db.execute(sql`select t.id, t.wallet_id from wallet_transactions t
      where t.type = 'otp' and t.ref_type = 'billing_usage' and not exists (select 1 from billing_usage u where u.id::text = t.ref_id)`)) as unknown as { id: number; wallet_id: number }[];
    const byW = new Map<number, number[]>();
    for (const r of orphans) byW.set(r.wallet_id, [...(byW.get(r.wallet_id) ?? []), r.id]);
    let a = 0;
    for (const [w, ids] of byW) a += await dropWalletEntries(w, ids);
    const moved = (await db.execute(sql`select t.id, t.wallet_id, t.amount_paise as amount, u.id as usage_id, u.store_id as to_store, u.note from wallet_transactions t
      join billing_usage u on u.id::text = t.ref_id join wallets w on w.id = t.wallet_id
      where t.type = 'otp' and t.ref_type = 'billing_usage' and u.store_id <> w.store_id`)) as unknown as { id: number; wallet_id: number; amount: string | number; usage_id: number; to_store: number; note: string | null }[];
    let b = 0;
    for (const m of moved) {
      await dropWalletEntries(m.wallet_id, [m.id]);
      const to = await getWallet(m.to_store);
      await postTransaction({ walletId: to.id, type: "otp", amountPaise: Number(m.amount), refType: "billing_usage", refId: String(m.usage_id), note: m.note, createdBy: "Growpefy" });
      b++;
    }
    console.log(`[otp-fix3] removed ${a} copies of free resends; moved ${b} copies to the order's store`);
  } catch (e) { console.error("[otp-fix3] failed:", e instanceof Error ? e.message.slice(0, 120) : e); }
}
