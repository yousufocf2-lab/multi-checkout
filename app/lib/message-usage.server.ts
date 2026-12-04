// What a store spent on OTP and WhatsApp messages, at the rates charged when each was sent.
// Reads both billing styles: monthly-plan usage (billing_usage) and prepaid wallet debits (wallet_transactions).
import { sql } from "drizzle-orm";
import { db } from "~/db.server";
import { addDays, type Range } from "./dates";
import { MSG_KINDS, PAGE_SIZE, type MsgFilter } from "./message-usage";


const typesFor = (f: MsgFilter) =>
  f === "all" ? MSG_KINDS.map((k) => k.id)
  : f === "whatsapp" ? MSG_KINDS.filter((k) => k.group !== "otp").map((k) => k.id)
  : MSG_KINDS.filter((k) => k.group === f).map((k) => k.id);

function source(storeId: number) {
  return sql`(
    select 'b' || u.id as id, u.type, u.amount_paise::bigint as amount, u.note, u.ref_id, u.created_at
      from billing_usage u where u.store_id = ${storeId}
    union all
    select 'w' || t.id as id, t.type, (-t.amount_paise)::bigint as amount, t.note, t.ref_id, t.created_at
      from wallet_transactions t join wallets w on w.id = t.wallet_id where w.store_id = ${storeId}
        -- old monthly-plan usage copied into the wallet (21 Nov 2026) is already counted from billing_usage
        and t.ref_type <> 'billing_usage'
  )`;
}

/** OTP sends that cost nothing (the free resend), so the list shows every send of a request. */
function freeSends(storeId: number) {
  // Only resends (another code went to the same number in the 15 minutes before) that weren't charged
  return sql`(
    select 'f' || s.id as id, 'otp' as type, 0::bigint as amount, null::text as note, s.id as ref_id, s.created_at
    from (
      select id, created_at, session_id, right(regexp_replace(phone, '\\D', '', 'g'), 10) as p from checkout_otps where store_id = ${storeId}
      union all
      select id, created_at, null, right(regexp_replace(target, '\\D', '', 'g'), 10) from customer_otps where store_id = ${storeId} and channel = 'phone'
    ) s
    where s.created_at >= '2026-11-19T00:00:00+05:30'::timestamptz
      and not exists (select 1 from wallet_transactions t where t.ref_id in (s.id, 'moved:' || s.id))
      and not exists (select 1 from billing_usage u where u.ref_id = s.id)
      and not exists (select 1 from orders o where s.session_id is not null and o.session_id = s.session_id and o.store_id <> ${storeId} and (o.manual_tags ? 'Order from outsource' or o.tracking ? 'outsource'))
      and (exists (select 1 from checkout_otps e where e.store_id = ${storeId} and e.id <> s.id and right(regexp_replace(e.phone, '\\D', '', 'g'), 10) = s.p and e.created_at < s.created_at and e.created_at >= s.created_at - interval '15 minutes')
        or exists (select 1 from customer_otps e where e.store_id = ${storeId} and e.id <> s.id and e.channel = 'phone' and right(regexp_replace(e.target, '\\D', '', 'g'), 10) = s.p and e.created_at < s.created_at and e.created_at >= s.created_at - interval '15 minutes'))
  )`;
}

export async function messageUsage(storeId: number, range: Range, filter: MsgFilter, page: number) {
  const since = new Date(`${range.since}T00:00:00+05:30`);
  const until = new Date(`${addDays(range.until, 1)}T00:00:00+05:30`);
  const all = MSG_KINDS.map((k) => k.id);
  const inList = (ids: string[]) => sql.join(ids.map((t) => sql`${t}`), sql`, `);
  const when = sql`x.created_at >= ${since.toISOString()}::timestamptz and x.created_at < ${until.toISOString()}::timestamptz`;

  // Totals for every kind in the period (the breakdown); the list follows the filter
  const byType = (await db.execute(sql`
    select x.type, count(*)::int as n, coalesce(sum(x.amount), 0)::bigint as paise
    from ${source(storeId)} x where x.type in (${inList(all)}) and ${when} group by x.type`)) as unknown as { type: string; n: number; paise: string | number }[];

  const types = typesFor(filter);
  const offset = (Math.max(1, page) - 1) * PAGE_SIZE;
  // OTPs to the same number within 15 minutes are one request: the first send plus resends (like the MSG91 log).
  // Every send is still charged; the row shows how many went and the total.
  const rows = (await db.execute(sql`
    with x as (
      select x.*, o.phone_key, o.verified, o.kind
      from (${source(storeId)} union all ${freeSends(storeId)}) x
      left join lateral (
        select coalesce(co.phone, cu.target) as phone_key, coalesce(co.verified_at, cu.verified_at) is not null as verified,
          case when co.id is not null then 'c' when cu.id is not null then 'l' else 'x' end as kind
        from (select 1) one
        left join checkout_otps co on co.id = replace(x.ref_id, 'moved:', '')
        left join customer_otps cu on cu.id = x.ref_id
      ) o on x.type = 'otp'
      where x.type in (${inList(types)}) and ${when}
    ),
    k as (
      select x.*, case when x.type = 'otp' then x.type || ':' || coalesce(right(regexp_replace(x.phone_key, '\\D', '', 'g'), 10), x.note, x.id) else x.id end as gkey
      from x
    ),
    b as (
      select k.*, case when k.type = 'otp' and k.created_at - lag(k.created_at) over (partition by k.gkey order by k.created_at) <= interval '15 minutes' then 0 else 1 end as brk
      from k
    ),
    g as (
      select b.*, sum(b.brk) over (partition by b.gkey order by b.created_at, b.id rows unbounded preceding) as grp from b
    )
    select min(g.id) as id, min(g.type) as type,
      coalesce(min(g.note), case when min(g.kind) = 'l' then 'Login OTP to +91 ' else 'OTP to +91 ' end || left(right(regexp_replace(min(g.phone_key), '\\D', '', 'g'), 10), 2) || 'xxxxxx' || right(min(g.phone_key), 2)) as note, min(g.ref_id) as ref_id,
      min(g.created_at) as created_at, max(g.created_at) as last_at, count(*)::int as sends,
      sum(g.amount)::bigint as amount, count(*) filter (where g.amount = 0)::int as free, bool_or(coalesce(g.verified, false)) as verified, bool_or(g.type = 'otp' and g.phone_key is not null) as known
    from g group by g.gkey, g.grp
    order by min(g.created_at) desc, min(g.id) desc limit ${PAGE_SIZE + 1} offset ${offset}`)) as unknown as {
      id: string; type: string; amount: string | number; note: string | null; ref_id: string; created_at: string | Date; last_at: string | Date; sends: number; free: number; verified: boolean; known: boolean;
    }[];

  return {
    totals: byType.map((r) => ({ type: r.type, count: Number(r.n), paise: Number(r.paise) })),
    rows: rows.slice(0, PAGE_SIZE).map((r) => ({
      id: r.id, type: r.type, paise: Number(r.amount), note: r.note, ref: r.ref_id,
      at: new Date(r.created_at).toISOString(), lastAt: new Date(r.last_at).toISOString(),
      resent: Math.max(0, Number(r.sends) - 1), free: r.type === "otp" ? Number(r.free ?? 0) : 0, verified: r.type === "otp" && r.known ? Boolean(r.verified) : null,
    })),
    hasMore: rows.length > PAGE_SIZE,
    page: Math.max(1, page),
  };
}

/** OTP spend per number for a date range (the PDF): where the codes went, sends, verified, and whether that number ordered. */
export async function otpReport(storeId: number, range: Range) {
  const since = new Date(`${range.since}T00:00:00+05:30`);
  const until = new Date(`${addDays(range.until, 1)}T00:00:00+05:30`);
  const rows = (await db.execute(sql`
    select coalesce(co.phone, cu.target, x.note) as phone,
      case when co.id is not null then 'Checkout' when cu.id is not null then 'Login' else 'Other' end as place,
      count(*)::int as sends, coalesce(sum(x.amount), 0)::bigint as paise,
      bool_or(coalesce(co.verified_at, cu.verified_at) is not null) as verified,
      min(x.created_at) as first_at, max(x.created_at) as last_at
    from (${source(storeId)} union all ${freeSends(storeId)}) x
    left join checkout_otps co on co.id = replace(x.ref_id, 'moved:', '')
    left join customer_otps cu on cu.id = x.ref_id
    where x.type = 'otp' and x.created_at >= ${since.toISOString()}::timestamptz and x.created_at < ${until.toISOString()}::timestamptz
    group by 1, 2 order by max(x.created_at) desc`)) as unknown as { phone: string | null; place: string; sends: number; paise: string | number; verified: boolean; first_at: string | Date; last_at: string | Date }[];
  const key = (p: string | null) => String(p ?? "").replace(/\D/g, "").slice(-10);
  const phones = [...new Set(rows.map((r) => key(r.phone)).filter((p) => p.length === 10))];
  // Orders those numbers placed in the same period (up to a day after, for a code sent late at night)
  const ords = phones.length ? (await db.execute(sql`
    select right(regexp_replace(o.customer->>'phone', '\\D', '', 'g'), 10) as phone, o.id, coalesce(o.shopify_order_name, '#' || upper(right(o.id, 6))) as name, o.status
    from orders o where o.store_id = ${storeId} and o.status in ('paid', 'cod_placed', 'cancelled')
      and o.created_at >= ${since.toISOString()}::timestamptz and o.created_at < ${new Date(until.getTime() + 86400_000).toISOString()}::timestamptz
      and right(regexp_replace(o.customer->>'phone', '\\D', '', 'g'), 10) in (${sql.join(phones.map((p) => sql`${p}`), sql`, `)})
    order by o.created_at`)) as unknown as { phone: string; id: string; name: string; status: string }[] : [];
  const byPhone = new Map<string, { id: string; name: string; cancelled: boolean }[]>();
  for (const o of ords) byPhone.set(o.phone, [...(byPhone.get(o.phone) ?? []), { id: o.id, name: o.name, cancelled: o.status === "cancelled" }]);
  return rows.map((r) => ({
    phone: r.phone ?? "Unknown", place: r.place, sends: Number(r.sends), paise: Number(r.paise), verified: Boolean(r.verified),
    firstAt: new Date(r.first_at).toISOString(), lastAt: new Date(r.last_at).toISOString(),
    orders: byPhone.get(key(r.phone)) ?? [],
  }));
}

/** WhatsApp charges in a range, each tied to its order (and customer) where it can be. */
export async function waReport(storeId: number, range: Range) {
  const since = new Date(`${range.since}T00:00:00+05:30`);
  const until = new Date(`${addDays(range.until, 1)}T00:00:00+05:30`);
  const rows = (await db.execute(sql`
    select x.id, x.type, x.amount, x.note, x.ref_id, x.created_at, o.id as order_id,
      coalesce(o.shopify_order_name, case when o.id is not null then '#' || upper(right(o.id, 6)) end) as order_name, o.status as order_status,
      nullif(trim(concat_ws(' ', o.customer->>'firstName', o.customer->>'lastName')), '') as customer,
      coalesce(o.customer->>'phone', wc.phone, cs.customer->>'phone') as phone
    from ${source(storeId)} x
    left join wa_messages wm on x.ref_id like 'wa:%' and wm.wa_message_id = substr(x.ref_id, 4)
    left join wa_conversations wc on wc.id = wm.conversation_id
    left join checkout_sessions cs on x.ref_id like 'rec:%' and cs.id = split_part(x.ref_id, ':', 2)
    left join lateral (
      select o2.* from orders o2 where o2.store_id = ${storeId} and o2.id = coalesce(
        case when x.ref_id like 'order:%' then substr(x.ref_id, 7) end, wm.order_id,
        (select o3.id from orders o3 where o3.store_id = ${storeId} and x.note like '%#%' and o3.shopify_order_name = substring(x.note from '#[A-Za-z0-9-]+') limit 1)
      ) limit 1
    ) o on true
    where x.type like 'wa\\_%' and x.created_at >= ${since.toISOString()}::timestamptz and x.created_at < ${until.toISOString()}::timestamptz
    order by x.created_at desc limit 5000`)) as unknown as {
      id: string; type: string; amount: string | number; note: string | null; ref_id: string; created_at: string | Date;
      order_id: string | null; order_name: string | null; order_status: string | null; customer: string | null; phone: string | null;
    }[];
  return rows.map((r) => ({
    type: r.type, paise: Number(r.amount), note: r.note ?? "", at: new Date(r.created_at).toISOString(),
    order: r.order_id ? { id: r.order_id, name: r.order_name ?? "", cancelled: r.order_status === "cancelled" } : null,
    customer: r.customer, phone: r.phone,
  }));
}
