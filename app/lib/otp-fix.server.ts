// One-off (delete after use), read-only: Zavli OTP sends on 30 Nov 1:25–1:40 PM IST with their charges.
import { sql } from "drizzle-orm";
import { db } from "~/db.server";

let done = false;
export async function runOtpFix() {
  if (done) return; done = true;
  try {
    const r = await db.execute(sql`
      select s.kind, s.id, right(s.p, 4) as p4, s.created_at, s.verified,
        (select json_agg(json_build_object('w', t.wallet_id, 'ref', t.ref_id, 'amt', t.amount_paise, 'at', t.created_at)) from wallet_transactions t where t.ref_id in (s.id, 'moved:' || s.id)) as charges
      from (
        select 'checkout' as kind, id, phone as p, created_at, verified_at is not null as verified from checkout_otps where store_id = 3
        union all select 'login', id, target, created_at, verified_at is not null from customer_otps where store_id = 3
      ) s where s.created_at between '2026-11-30T07:50:00Z'::timestamptz and '2026-11-30T08:15:00Z'::timestamptz order by s.created_at`);
    console.log(`[otp-look] ${JSON.stringify(r)}`);
  } catch (e) { console.error("[otp-look] failed:", e instanceof Error ? e.message.slice(0, 120) : e); }
}
