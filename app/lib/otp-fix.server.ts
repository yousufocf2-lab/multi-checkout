// One-off (delete after use), read-only: are any OTP plan-usage rows mirrored into wallets?
import { sql } from "drizzle-orm";
import { db } from "~/db.server";

let done = false;
export async function runOtpFix() {
  if (done) return; done = true;
  try {
    const r = await db.execute(sql`select count(*)::int as n,
      count(*) filter (where not exists (select 1 from billing_usage u where u.id::text = t.ref_id))::int as orphan,
      min(t.created_at) as first_at, max(t.created_at) as last_at
      from wallet_transactions t where t.type = 'otp' and t.ref_type = 'billing_usage'`);
    console.log(`[otp-fix2] ${JSON.stringify(r)}`);
  } catch (e) { console.error("[otp-fix2] failed:", e instanceof Error ? e.message.slice(0, 100) : e); }
}
