// One-off (delete after use): (1) clear the earlier OTP refund entries from the checkout store's wallet,
// (2) from 19 Nov 2026 the 2nd and 3rd send of a request are free: remove those charges everywhere.
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { billingUsage, db, walletTransactions } from "~/db.server";
import { dropWalletEntries } from "./wallet.server";

let done = false;
export async function runOtpFix() {
  if (done) return; done = true;
  try {
    // 1. otp_moved refunds + the original debits they cancelled, on the same wallet
    const moved = (await db.execute(sql`
      select t.id, t.wallet_id from wallet_transactions t
      where t.type = 'otp_moved' or (t.type = 'otp' and exists (select 1 from wallet_transactions m where m.wallet_id = t.wallet_id and m.type = 'otp_moved' and m.ref_id = t.ref_id))`)) as unknown as { id: number; wallet_id: number }[];
    const byW = new Map<number, number[]>();
    for (const r of moved) byW.set(r.wallet_id, [...(byW.get(r.wallet_id) ?? []), r.id]);
    let cleared = 0;
    for (const [w, ids] of byW) cleared += await dropWalletEntries(w, ids);
    console.log(`[otp-fix] cleared ${cleared} moved entries on ${byW.size} wallet(s)`);

    // 2. 2nd/3rd sends since 19 Nov
    const free = (await db.execute(sql`
      with s as (
        select id, store_id, right(regexp_replace(phone, '\\D', '', 'g'), 10) as p, created_at from checkout_otps
        union all
        select id, store_id, right(regexp_replace(target, '\\D', '', 'g'), 10), created_at from customer_otps where channel = 'phone'
      ),
      b as (select s.*, case when created_at - lag(created_at) over (partition by store_id, p order by created_at, id) <= interval '15 minutes' then 0 else 1 end as brk from s),
      g as (select b.*, sum(brk) over (partition by store_id, p order by created_at, id rows unbounded preceding) as grp from b),
      r as (select g.*, row_number() over (partition by store_id, p, grp order by created_at, id) as pos from g)
      select id from r where pos in (2, 3) and created_at >= '2026-11-19T00:00:00+05:30'::timestamptz`)) as unknown as { id: string }[];
    const ids = free.map((f) => f.id);
    let walletN = 0, walletPaise = 0, planN = 0, planPaise = 0;
    const perStore = new Map<number, number>();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const refs = [...chunk, ...chunk.map((c) => `moved:${c}`)];
      const tx = await db.select({ id: walletTransactions.id, walletId: walletTransactions.walletId, amount: walletTransactions.amountPaise }).from(walletTransactions)
        .where(and(eq(walletTransactions.type, "otp"), eq(walletTransactions.refType, "message"), inArray(walletTransactions.refId, refs)));
      const m = new Map<number, number[]>();
      for (const t of tx) { m.set(t.walletId, [...(m.get(t.walletId) ?? []), t.id]); walletPaise -= t.amount; perStore.set(t.walletId, (perStore.get(t.walletId) ?? 0) - t.amount); }
      for (const [w, list] of m) walletN += await dropWalletEntries(w, list);
      const gone = await db.delete(billingUsage).where(and(eq(billingUsage.type, "otp"), inArray(billingUsage.refId, chunk), isNull(billingUsage.invoiceId))).returning({ amount: billingUsage.amountPaise });
      planN += gone.length; planPaise += gone.reduce((a, g) => a + g.amount, 0);
    }
    const invoiced = ids.length ? (await db.select({ n: sql<number>`count(*)::int` }).from(billingUsage).where(and(eq(billingUsage.type, "otp"), inArray(billingUsage.refId, ids.slice(0, 5000)), sql`${billingUsage.invoiceId} is not null`)))[0]?.n : 0;
    console.log(`[otp-fix] free resends: ${ids.length} sends; wallet charges removed ${walletN} (₹${walletPaise / 100}); plan usage removed ${planN} (₹${planPaise / 100}); invoiced left ${invoiced}; by wallet ${JSON.stringify([...perStore])}`);
  } catch (e) { console.error("[otp-fix] failed:", e instanceof Error ? `${e.message.slice(0, 100)} cause=${String((e as { cause?: unknown }).cause)}` : e); }
}
