// One-off (delete after use), read-only: OTPs charged to the original store for orders that were routed to another store.
import { sql } from "drizzle-orm";
import { db } from "~/db.server";

let done = false;
export async function runRouteOtpCheck() {
  if (done) return; done = true;
  try {
    const r = await db.execute(sql`
      with routed as (
        select o.id, o.store_id as to_store, o.session_id, o.status, o.created_at from orders o
        where o.manual_tags ? 'Order from outsource'
      ),
      otps as (
        select r.id as order_id, r.to_store, co.store_id as from_store, co.id as otp_id, r.status, r.created_at
        from routed r join checkout_otps co on co.session_id = r.session_id and co.store_id <> r.to_store
      ),
      charges as (
        select u.ref_id, u.amount_paise::bigint as paise, 'plan' as kind from billing_usage u where u.type = 'otp'
        union all
        select t.ref_id, (-t.amount_paise)::bigint, 'wallet' from wallet_transactions t where t.type = 'otp'
      )
      select p.from_store, p.to_store, fs.name as from_name, ts.name as to_name,
        count(distinct p.order_id)::int as orders, count(distinct p.order_id) filter (where p.status = 'cancelled')::int as cancelled,
        count(c.ref_id)::int as charged_codes, coalesce(sum(c.paise), 0)::bigint as paise,
        string_agg(distinct c.kind, ',') as kinds, min(p.created_at) as first_at, max(p.created_at) as last_at
      from otps p join charges c on c.ref_id = p.otp_id
      join stores fs on fs.id = p.from_store join stores ts on ts.id = p.to_store
      group by 1, 2, 3, 4`);
    console.log(`[route-otp] ${JSON.stringify(r)}`);
    const all = await db.execute(sql`select o.store_id, count(*)::int as n, count(*) filter (where o.status = 'cancelled')::int as cancelled,
      count(*) filter (where exists (select 1 from checkout_otps co where co.session_id = o.session_id))::int as with_otp
      from orders o where o.manual_tags ? 'Order from outsource' group by 1`);
    console.log(`[route-otp] routed orders: ${JSON.stringify(all)}`);
  } catch (e) { console.error("[route-otp] failed:", e instanceof Error ? `${e.message.slice(0, 80)} cause=${String((e as { cause?: unknown }).cause)}` : e); }
}
