// Team performance: what each calling team member did in a period, across the three calling jobs
// (order confirmation, abandoned checkouts, out for delivery), and what it led to (deliveries, revenue).
import { and, asc, eq, sql } from "drizzle-orm";
import { db, teamMembers, type Store } from "~/db.server";

const CALL_PERMS = ["confirm", "abandoned_calls", "ofd_calls"];

export type MemberStats = {
  id: number; name: string; roles: string[];
  confirm: { assigned: number; attempts: number; skipped: number; confirmed: number; cancelled: number; followUp: number; delivered: number; rto: number; revenue: number; avgMins: number | null };
  abandoned: { assigned: number; converted: number; lost: number; followUp: number; revenue: number; delivered: number; deliveredRevenue: number };
  ofd: { calls: number; parcels: number; ready: number; followUp: number; denied: number; delivered: number; rto: number; revenue: number };
  actions: number; deliveredRevenue: number; deliveredOrders: number;
  /** Of the orders they worked on (any job): how many went back, and how many in all (delivery rate = delivered ÷ (delivered + RTO)) */
  rtoOrders: number; workedOrders: number;
};

/** Wai's work in the period: it chats instead of calling. */
export type WaiStats = {
  chats: number; replies: number; confirmed: number; cancelled: number; handedOver: number; ndrChats: number;
  delivered: number; rto: number; open: number; deliveredRevenue: number; confirmedValue: number;
};

type Row = Record<string, unknown>;
const n = (v: unknown) => Number(v ?? 0) || 0;
const rows = async (q: ReturnType<typeof sql>) => (await db.execute(q)) as unknown as Row[];

export async function teamMembersFor(store: Pick<Store, "id" | "ownerId">) {
  if (!store.ownerId) return [];
  const list = await db.select({ id: teamMembers.id, name: teamMembers.name, perms: teamMembers.perms, storeIds: teamMembers.storeIds, active: teamMembers.active })
    .from(teamMembers).where(and(eq(teamMembers.scope, "owner"), eq(teamMembers.ownerId, store.ownerId))).orderBy(asc(teamMembers.id));
  return list.filter((m) => (!m.storeIds || m.storeIds.includes(store.id)) && m.perms.some((p) => CALL_PERMS.includes(p)))
    .map((m) => ({ id: m.id, name: m.name, active: m.active, roles: m.perms.filter((p) => CALL_PERMS.includes(p)) }));
}

export async function teamReport(store: Store, from: Date, to: Date) {
  const members = await teamMembersFor(store);
  const ids = members.map((m) => m.id);
  const S = store.id;
  const blank = (m: (typeof members)[number]): MemberStats => ({
    id: m.id, name: m.name, roles: m.roles,
    confirm: { assigned: 0, attempts: 0, skipped: 0, confirmed: 0, cancelled: 0, followUp: 0, delivered: 0, rto: 0, revenue: 0, avgMins: null },
    abandoned: { assigned: 0, converted: 0, lost: 0, followUp: 0, revenue: 0, delivered: 0, deliveredRevenue: 0 },
    ofd: { calls: 0, parcels: 0, ready: 0, followUp: 0, denied: 0, delivered: 0, rto: 0, revenue: 0 },
    actions: 0, deliveredRevenue: 0, deliveredOrders: 0, rtoOrders: 0, workedOrders: 0,
  });
  const by = new Map(members.map((m) => [m.id, blank(m)]));
  const wai = await waiStats(store, from, to).catch(() => null);
  if (!ids.length) return { members: [] as MemberStats[], daily: [] as { day: string; member: number; kind: string; n: number }[], wai, team: null as null | { deliveredOrders: number; deliveredRevenue: number; rtoOrders: number; workedOrders: number } };
  const idList = sql.join(ids.map((id) => sql`${id}`), sql`, `);
  const F = from.toISOString(), T = to.toISOString();

  const [confirm, assigned, attempts, aband, abAssigned, ofd, delivered, daily, whole] = await Promise.all([
    rows(sql`select assigned_to m, call_status s, count(*)::int c,
        count(*) filter (where ship_status = 'delivered')::int d,
        count(*) filter (where ship_status in ('rto','rto_transit','returned'))::int r,
        coalesce(sum(total) filter (where ship_status = 'delivered'), 0)::bigint rev,
        avg(extract(epoch from call_at - created_at) / 60) filter (where call_status in ('confirmed','cancelled')) mins
      from orders where store_id = ${S} and assigned_to in (${idList}) and call_at >= ${F}::timestamptz and call_at < ${T}::timestamptz and call_status is not null
      group by 1, 2`),
    rows(sql`select assigned_to m, count(*)::int c from orders where store_id = ${S} and assigned_to in (${idList}) and created_at >= ${F}::timestamptz and created_at < ${T}::timestamptz group by 1`),
    rows(sql`select member_id m, count(*) filter (where kind in ('manual','provider'))::int a, count(distinct order_id) filter (where kind = 'skip')::int s
      from order_call_events where store_id = ${S} and member_id in (${idList}) and created_at >= ${F}::timestamptz and created_at < ${T}::timestamptz group by 1`),
    rows(sql`select cs.call_assigned_to m, cs.call_status s, count(*)::int c,
        coalesce(sum(o.total), 0)::bigint rev,
        count(o.id) filter (where o.ship_status = 'delivered')::int d,
        coalesce(sum(o.total) filter (where o.ship_status = 'delivered'), 0)::bigint drev
      from checkout_sessions cs left join orders o on o.id = cs.call_order_id
      where cs.store_id = ${S} and cs.call_assigned_to in (${idList}) and cs.call_at >= ${F}::timestamptz and cs.call_at < ${T}::timestamptz and cs.call_status is not null
      group by 1, 2`),
    rows(sql`select call_assigned_to m, count(*)::int c from checkout_sessions where store_id = ${S} and call_assigned_to in (${idList}) and call_assigned_at >= ${F}::timestamptz and call_assigned_at < ${T}::timestamptz group by 1`),
    rows(sql`with ev as (
        select member_id m, order_id, outcome, row_number() over (partition by member_id, order_id order by created_at desc) rn, count(*) over (partition by member_id) calls
        from ofd_call_events where store_id = ${S} and member_id in (${idList}) and created_at >= ${F}::timestamptz and created_at < ${T}::timestamptz)
      select ev.m, max(ev.calls)::int calls, count(*)::int parcels,
        count(*) filter (where outcome = 'ready')::int ready, count(*) filter (where outcome = 'follow_up')::int fu, count(*) filter (where outcome = 'denied')::int denied,
        count(*) filter (where o.ship_status = 'delivered')::int d, count(*) filter (where o.ship_status in ('rto','rto_transit','returned'))::int r,
        coalesce(sum(o.total) filter (where o.ship_status = 'delivered'), 0)::bigint rev
      from ev join orders o on o.id = ev.order_id where ev.rn = 1 group by 1`),
    // Orders each member worked on (any job), counted once: how many were delivered (and the money), how many went back
    rows(sql`select t.m, count(*) filter (where o.ship_status = 'delivered')::int c, coalesce(sum(o.total) filter (where o.ship_status = 'delivered'), 0)::bigint rev,
        count(*) filter (where o.ship_status in ('rto','rto_transit','returned'))::int r, count(*)::int w from (
        select assigned_to m, id oid from orders where store_id = ${S} and assigned_to in (${idList}) and call_status = 'confirmed' and call_at >= ${F}::timestamptz and call_at < ${T}::timestamptz
        union select call_assigned_to, call_order_id from checkout_sessions where store_id = ${S} and call_assigned_to in (${idList}) and call_order_id is not null and call_order_id <> 'pending' and call_at >= ${F}::timestamptz and call_at < ${T}::timestamptz
        union select member_id, order_id from ofd_call_events where store_id = ${S} and member_id in (${idList}) and created_at >= ${F}::timestamptz and created_at < ${T}::timestamptz
      ) t join orders o on o.id = t.oid group by 1`),
    rows(sql`select to_char(x.ts at time zone 'Asia/Kolkata', 'YYYY-MM-DD') as day, x.m, x.kind, count(*)::int as n from (
        select call_at as ts, assigned_to as m, 'confirm' as kind from orders where store_id = ${S} and assigned_to in (${idList}) and call_at >= ${F}::timestamptz and call_at < ${T}::timestamptz and call_status is not null
        union all select created_at, member_id, 'confirm' from order_call_events where store_id = ${S} and member_id in (${idList}) and kind in ('manual','provider') and created_at >= ${F}::timestamptz and created_at < ${T}::timestamptz
        union all select call_at, call_assigned_to, 'abandoned' from checkout_sessions where store_id = ${S} and call_assigned_to in (${idList}) and call_at >= ${F}::timestamptz and call_at < ${T}::timestamptz and call_status is not null
        union all select created_at, member_id, 'ofd' from ofd_call_events where store_id = ${S} and member_id in (${idList}) and created_at >= ${F}::timestamptz and created_at < ${T}::timestamptz
      ) x group by 1, 2, 3 order by 1`),
    // The whole team, each order counted once (a caller's confirmation and the delivery manager's OFD call are the same order)
    rows(sql`select count(*) filter (where o.ship_status = 'delivered')::int c, coalesce(sum(o.total) filter (where o.ship_status = 'delivered'), 0)::bigint rev,
        count(*) filter (where o.ship_status in ('rto','rto_transit','returned'))::int r, count(*)::int w from (
        select id oid from orders where store_id = ${S} and assigned_to in (${idList}) and call_status = 'confirmed' and call_at >= ${F}::timestamptz and call_at < ${T}::timestamptz
        union select call_order_id from checkout_sessions where store_id = ${S} and call_assigned_to in (${idList}) and call_order_id is not null and call_order_id <> 'pending' and call_at >= ${F}::timestamptz and call_at < ${T}::timestamptz
        union select order_id from ofd_call_events where store_id = ${S} and member_id in (${idList}) and created_at >= ${F}::timestamptz and created_at < ${T}::timestamptz
      ) t join orders o on o.id = t.oid`),
  ]);

  for (const r of confirm) {
    const x = by.get(n(r.m)); if (!x) continue;
    const c = n(r.c);
    if (r.s === "confirmed") { x.confirm.confirmed += c; x.confirm.delivered += n(r.d); x.confirm.rto += n(r.r); x.confirm.revenue += n(r.rev); }
    else if (r.s === "cancelled") x.confirm.cancelled += c;
    else if (r.s === "follow_up") x.confirm.followUp += c;
    if (r.mins != null && (r.s === "confirmed" || r.s === "cancelled")) {
      const prev = x.confirm.avgMins, done = x.confirm.confirmed + x.confirm.cancelled;
      x.confirm.avgMins = prev == null ? n(r.mins) : (prev * (done - c) + n(r.mins) * c) / Math.max(1, done);
    }
  }
  for (const r of assigned) { const x = by.get(n(r.m)); if (x) x.confirm.assigned = n(r.c); }
  for (const r of attempts) { const x = by.get(n(r.m)); if (x) { x.confirm.attempts = n(r.a); x.confirm.skipped = n(r.s); } }
  for (const r of aband) {
    const x = by.get(n(r.m)); if (!x) continue;
    const c = n(r.c);
    if (r.s === "converted") { x.abandoned.converted += c; x.abandoned.revenue += n(r.rev); x.abandoned.delivered += n(r.d); x.abandoned.deliveredRevenue += n(r.drev); }
    else if (r.s === "not_interested") x.abandoned.lost += c;
    else if (r.s === "follow_up") x.abandoned.followUp += c;
  }
  for (const r of abAssigned) { const x = by.get(n(r.m)); if (x) x.abandoned.assigned = n(r.c); }
  for (const r of ofd) {
    const x = by.get(n(r.m)); if (!x) continue;
    Object.assign(x.ofd, { calls: n(r.calls), parcels: n(r.parcels), ready: n(r.ready), followUp: n(r.fu), denied: n(r.denied), delivered: n(r.d), rto: n(r.r), revenue: n(r.rev) });
  }
  for (const r of delivered) { const x = by.get(n(r.m)); if (x) { x.deliveredOrders = n(r.c); x.deliveredRevenue = n(r.rev); x.rtoOrders = n(r.r); x.workedOrders = n(r.w); } }
  const dailyOut = daily.map((r) => ({ day: String(r.day), member: n(r.m), kind: String(r.kind), n: n(r.n) }));
  for (const d of dailyOut) { const x = by.get(d.member); if (x) x.actions += d.n; }
  const list = [...by.values()].filter((m) => members.find((x) => x.id === m.id)?.active || m.actions > 0);
  const w = whole[0];
  const team = { deliveredOrders: n(w?.c), deliveredRevenue: n(w?.rev), rtoOrders: n(w?.r), workedOrders: n(w?.w) };
  return { members: list, daily: dailyOut, wai, team };
}

/** What Wai did in the period: chats answered, orders it confirmed or cancelled (and what happened to them), chats handed to a person. */
export async function waiStats(store: Pick<Store, "id">, from: Date, to: Date): Promise<WaiStats | null> {
  const S = store.id, F = from.toISOString(), T = to.toISOString();
  const [[m], [o], [h], [nd]] = await Promise.all([
    rows(sql`select count(distinct conversation_id)::int chats, count(*)::int replies from wa_messages
      where store_id = ${S} and direction = 'out' and sent_by = 'Wai' and created_at >= ${F}::timestamptz and created_at < ${T}::timestamptz`),
    rows(sql`select count(*) filter (where call_status = 'confirmed')::int conf, count(*) filter (where call_status = 'cancelled')::int canc,
        count(*) filter (where call_status = 'confirmed' and ship_status = 'delivered')::int d,
        count(*) filter (where call_status = 'confirmed' and ship_status in ('rto','rto_transit','returned'))::int r,
        coalesce(sum(total) filter (where call_status = 'confirmed' and ship_status = 'delivered'), 0)::bigint drev,
        coalesce(sum(total) filter (where call_status = 'confirmed'), 0)::bigint cval
      from orders where store_id = ${S} and call_by = 'Wai' and call_at >= ${F}::timestamptz and call_at < ${T}::timestamptz`),
    rows(sql`select count(*)::int c from wa_conversations where store_id = ${S} and ai->'handoff' is not null and ai->'handoff' <> 'null'::jsonb
      and (ai->'handoff'->>'at')::timestamptz >= ${F}::timestamptz and (ai->'handoff'->>'at')::timestamptz < ${T}::timestamptz`),
    rows(sql`select count(*)::int c from orders where store_id = ${S} and (wai_call->>'kind') in ('ndr','rto') and (wai_call->>'at')::timestamptz >= ${F}::timestamptz and (wai_call->>'at')::timestamptz < ${T}::timestamptz`),
  ]);
  const out: WaiStats = {
    chats: n(m?.chats), replies: n(m?.replies), confirmed: n(o?.conf), cancelled: n(o?.canc), handedOver: n(h?.c), ndrChats: n(nd?.c),
    delivered: n(o?.d), rto: n(o?.r), open: Math.max(0, n(o?.conf) - n(o?.d) - n(o?.r)), deliveredRevenue: n(o?.drev), confirmedValue: n(o?.cval),
  };
  return out.chats || out.confirmed || out.cancelled || out.ndrChats ? out : null;
}
