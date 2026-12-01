// One-off (delete after use): resends are paid again — charge the first resends since 19 Nov that have no charge
// (skipped OTPs that never went out are left alone), dated when sent, to the store that pays for that OTP.
import { sql } from "drizzle-orm";
import { db } from "~/db.server";
import { getWallet, postBackdated, ratesFor } from "./wallet.server";

let done = false;
export async function runOtpFix() {
  if (done) return; done = true;
  try {
    const rows = (await db.execute(sql`
      with s as (
        select id, store_id, session_id, right(regexp_replace(phone, '\\D', '', 'g'), 10) as p, created_at, 'checkout' as kind, code_hash from checkout_otps
        union all
        select id, store_id, null, right(regexp_replace(target, '\\D', '', 'g'), 10), created_at, 'login', code_hash from customer_otps where channel = 'phone'
      ),
      b as (select s.*, case when created_at - lag(created_at) over (partition by store_id, p order by created_at, id) <= interval '15 minutes' then 0 else 1 end as brk from s),
      g as (select b.*, sum(brk) over (partition by store_id, p order by created_at, id rows unbounded preceding) as grp from b),
      r as (select g.*, row_number() over (partition by store_id, p, grp order by created_at, id) as pos from g)
      select r.id, r.store_id, r.p, r.created_at, r.kind,
        (select o.store_id from orders o where r.session_id is not null and o.session_id = r.session_id and o.store_id <> r.store_id and o.manual_tags ? 'Order from outsource' limit 1) as to_store,
        (select coalesce(o.shopify_order_name, '#' || upper(right(o.id, 6))) from orders o where r.session_id is not null and o.session_id = r.session_id and o.store_id <> r.store_id and o.manual_tags ? 'Order from outsource' limit 1) as order_name
      from r
      where r.pos >= 2 and r.created_at >= '2026-11-19T00:00:00+05:30'::timestamptz and r.code_hash <> 'msg91-unreachable'
        and not exists (select 1 from wallet_transactions t where t.ref_id in (r.id, 'moved:' || r.id))
        and not exists (select 1 from billing_usage u where u.ref_id = r.id)`)) as unknown as { id: string; store_id: number; p: string; created_at: string | Date; kind: string; to_store: number | null; order_name: string | null }[];
    let n = 0, paise = 0;
    const per = new Map<number, number>();
    for (const r of rows) {
      const storeId = r.to_store ?? r.store_id;
      const w = await getWallet(storeId);
      const rate = (await ratesFor(w)).otp ?? 0;
      if (rate <= 0) continue;
      const masked = `+91 ${r.p.slice(0, 2)}xxxxxx${r.p.slice(-2)}`;
      const ok = await postBackdated({
        walletId: w.id, type: "otp", amountPaise: -rate, refType: "message", refId: r.to_store ? `moved:${r.id}` : r.id,
        note: r.to_store ? `OTP for order ${r.order_name}` : r.kind === "login" ? `Login OTP to ${masked}` : `OTP to ${masked}`, at: new Date(r.created_at),
      });
      if (ok) { n++; paise += rate; per.set(storeId, (per.get(storeId) ?? 0) + rate); }
    }
    console.log(`[otp-fix5] charged ${n} resends again, ₹${paise / 100}; by store ${JSON.stringify([...per])}`);
  } catch (e) { console.error("[otp-fix5] failed:", e instanceof Error ? e.message.slice(0, 120) : e); }
}
