// One-off (delete after use), read-only: Zavli OTP from the start — sends and what was charged.
import { sql } from "drizzle-orm";
import { db } from "~/db.server";

let done = false;
export async function runOtpFix() {
  if (done) return; done = true;
  try {
    const sends = await db.execute(sql`select to_char(date_trunc('month', created_at at time zone 'Asia/Kolkata'), 'YYYY-MM') as m, kind, count(*)::int as n,
        count(*) filter (where code_hash = 'msg91-unreachable')::int as skipped, count(*) filter (where routed)::int as routed
      from (
        select c.created_at, 'checkout' as kind, c.code_hash,
          exists (select 1 from orders o where o.session_id = c.session_id and o.store_id <> 3 and o.manual_tags ? 'Order from outsource') as routed
        from checkout_otps c where c.store_id = 3
        union all select created_at, 'login', code_hash, false from customer_otps where store_id = 3 and channel = 'phone'
      ) s group by 1, 2 order by 1, 2`);
    const plan = await db.execute(sql`select to_char(date_trunc('month', created_at at time zone 'Asia/Kolkata'), 'YYYY-MM') as m, count(*)::int as n, sum(amount_paise)::bigint as paise,
        count(*) filter (where invoice_id is not null)::int as invoiced from billing_usage where store_id = 3 and type = 'otp' group by 1 order by 1`);
    const wallet = await db.execute(sql`select to_char(date_trunc('month', t.created_at at time zone 'Asia/Kolkata'), 'YYYY-MM') as m, t.ref_type, count(*)::int as n, sum(-t.amount_paise)::bigint as paise
      from wallet_transactions t join wallets w on w.id = t.wallet_id where w.store_id = 3 and t.type = 'otp' group by 1, 2 order by 1, 2`);
    const store = await db.execute(sql`select created_at from stores where id = 3`);
    console.log(`[zavli-otp] store ${JSON.stringify(store)}`);
    console.log(`[zavli-otp] sends ${JSON.stringify(sends)}`);
    console.log(`[zavli-otp] plan ${JSON.stringify(plan)}`);
    console.log(`[zavli-otp] wallet ${JSON.stringify(wallet)}`);
  } catch (e) { console.error("[zavli-otp] failed:", e instanceof Error ? e.message.slice(0, 120) : e); }
}
