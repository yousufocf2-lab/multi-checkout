// One-off (delete after use), read-only: WhatsApp amounts per store from each source.
import { sql } from "drizzle-orm";
import { db } from "~/db.server";

let done = false;
export async function runWaCheck() {
  if (done) return; done = true;
  try {
    const r = await db.execute(sql`
      select s.id, s.name,
        (select coalesce(sum(u.amount_paise), 0) from billing_usage u where u.store_id = s.id and u.type like 'wa\\_%')::bigint as plan_rows,
        (select count(*) from billing_usage u where u.store_id = s.id and u.type like 'wa\\_%')::int as plan_n,
        (select coalesce(sum(-t.amount_paise), 0) from wallet_transactions t join wallets w on w.id = t.wallet_id where w.store_id = s.id and t.type like 'wa\\_%' and t.ref_type = 'billing_usage')::bigint as wallet_copies,
        (select count(*) from wallet_transactions t join wallets w on w.id = t.wallet_id where w.store_id = s.id and t.type like 'wa\\_%' and t.ref_type = 'billing_usage' and not exists (select 1 from billing_usage u where u.id::text = t.ref_id))::int as copies_without_row,
        (select coalesce(sum(-t.amount_paise), 0) from wallet_transactions t join wallets w on w.id = t.wallet_id where w.store_id = s.id and t.type like 'wa\\_%' and t.ref_type <> 'billing_usage')::bigint as wallet_direct
      from stores s where exists (select 1 from wallet_transactions t join wallets w on w.id = t.wallet_id where w.store_id = s.id and t.type like 'wa\\_%')
         or exists (select 1 from billing_usage u where u.store_id = s.id and u.type like 'wa\\_%')`);
    console.log(`[wa-check] ${JSON.stringify(r)}`);
  } catch (e) { console.error("[wa-check] failed:", e instanceof Error ? e.message.slice(0, 120) : e); }
}
