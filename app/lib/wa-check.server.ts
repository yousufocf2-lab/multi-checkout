// One-off (delete after use), read-only: Zavli WhatsApp spend 1–30 Nov 2026 (IST) by source and type.
import { sql } from "drizzle-orm";
import { db } from "~/db.server";

let done = false;
export async function runWaCheck() {
  if (done) return; done = true;
  try {
    const from = "2026-11-01T00:00:00+05:30", to = "2026-12-01T00:00:00+05:30";
    const plan = await db.execute(sql`select type, count(*)::int as n, sum(amount_paise)::bigint as paise, min(created_at) as first_at, max(created_at) as last_at
      from billing_usage where store_id = 3 and type like 'wa\\_%' and created_at >= ${from}::timestamptz and created_at < ${to}::timestamptz group by 1`);
    const wallet = await db.execute(sql`select t.type, t.ref_type, count(*)::int as n, sum(-t.amount_paise)::bigint as paise, min(t.created_at) as first_at, max(t.created_at) as last_at
      from wallet_transactions t join wallets w on w.id = t.wallet_id
      where w.store_id = 3 and t.type like 'wa\\_%' and t.created_at >= ${from}::timestamptz and t.created_at < ${to}::timestamptz group by 1, 2`);
    // copies made in Nov whose plan rows are from before Nov
    const older = await db.execute(sql`select count(*)::int as n, coalesce(sum(-t.amount_paise), 0)::bigint as paise from wallet_transactions t
      join wallets w on w.id = t.wallet_id join billing_usage u on u.id::text = t.ref_id
      where w.store_id = 3 and t.type like 'wa\\_%' and t.ref_type = 'billing_usage' and t.created_at >= ${from}::timestamptz and t.created_at < ${to}::timestamptz and u.created_at < ${from}::timestamptz`);
    console.log(`[wa-nov] plan ${JSON.stringify(plan)}`);
    console.log(`[wa-nov] wallet ${JSON.stringify(wallet)}`);
    console.log(`[wa-nov] copies of pre-Nov plan rows ${JSON.stringify(older)}`);
  } catch (e) { console.error("[wa-nov] failed:", e instanceof Error ? e.message.slice(0, 120) : e); }
}
