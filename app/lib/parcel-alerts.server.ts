// Parcel alerts for the delivery-day team, from the courier's live scans:
//   • Doubtful NDR – a failed delivery that looks fake (marked where the rider left from, at night, too quick…):
//     call the customer; if nobody came, a courier ticket is written and a re-attempt requested.
//   • RTO just started – last chance: call the customer; if they still want it, a ticket asks the courier to stop the RTO.
//   • Stuck – no new scan for 4+ days: raise a ticket.
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { db, orders, type Store } from "~/db.server";
import { createTicket } from "./ofd-tickets.server";
import { reattemptOrders } from "./ofd-calls.server";
import { flipsFor } from "./delivery-flips.server";

export const NDR_FLAG_LABELS: Record<string, string> = {
  marked_at_hub: "Marked at the delivery centre, not at the customer",
  night: "Marked at night",
  no_trip_that_day: "Not sent out for delivery that day",
  too_quick: "Marked within 20 minutes of leaving",
};
const STUCK_DAYS = 4;

const pick = {
  id: orders.id, name: orders.shopifyOrderName, customer: orders.customer, method: orders.paymentMethod, total: orders.total,
  awb: orders.awb, courier: orders.courier, ship: orders.shipStatus, raw: orders.shipStatusRaw, ndrReason: orders.ndrReason, ndrAt: orders.ndrAt,
  ndrCheck: orders.ndrCheck, rtoSave: orders.rtoSave, rtoStartedAt: orders.rtoStartedAt, scanAt: orders.scanAt, statusAt: orders.shipStatusAt,
  hub: orders.hub, attempts: orders.ofdAttempts, assigned: orders.ofdAssignedTo,
};

export async function alertBoard(store: Store, me: number | null) {
  const mine = me != null ? eq(orders.ofdAssignedTo, me) : undefined;
  const now = Date.now();
  const [ndr, rto, stuck] = await Promise.all([
    db.select(pick).from(orders).where(and(eq(orders.storeId, store.id), mine, eq(orders.shipStatus, "ndr"), isNotNull(orders.ndrCheck),
      sql`${orders.ndrCheck}->>'verdict' is null`, sql`jsonb_array_length(coalesce(${orders.ndrCheck}->'flags', '[]'::jsonb)) > 0`,
      gt(orders.ndrAt, new Date(now - 6 * 86400_000)))).orderBy(desc(orders.ndrAt)).limit(100),
    db.select(pick).from(orders).where(and(eq(orders.storeId, store.id), mine, eq(orders.shipStatus, "rto_transit"), isNotNull(orders.rtoSave),
      sql`${orders.rtoSave}->>'verdict' is null`, or(isNull(orders.rtoStartedAt), gt(orders.rtoStartedAt, new Date(now - 3 * 86400_000))))).orderBy(desc(orders.rtoStartedAt)).limit(100),
    db.select(pick).from(orders).where(and(eq(orders.storeId, store.id), mine, isNotNull(orders.awb),
      inArray(orders.shipStatus, ["in_transit", "ndr", "out_for_delivery", "rto_transit"]), gt(orders.createdAt, new Date(now - 45 * 86400_000)),
      or(lt(orders.scanAt, new Date(now - STUCK_DAYS * 86400_000)), and(isNull(orders.scanAt), lt(orders.shipStatusAt, new Date(now - (STUCK_DAYS + 1) * 86400_000)))),
      sql`not exists (select 1 from ofd_tickets t where t.order_id = "orders"."id" and t.status <> 'solved')`)).orderBy(asc(orders.scanAt)).limit(100),
  ]);
  const view = (o: (typeof ndr)[number]) => ({
    id: o.id, name: o.name ?? `#${o.id.slice(-6).toUpperCase()}`, customer: `${o.customer.firstName} ${o.customer.lastName}`.trim(), phone: o.customer.phone,
    city: o.customer.city, pin: o.customer.pincode, cod: o.method !== "prepaid", total: o.total, awb: o.awb, courier: o.courier, ship: o.ship,
    ndrReason: o.ndrReason, ndrAt: o.ndrAt?.toISOString() ?? null, flags: (o.ndrCheck?.flags ?? []).map((f) => NDR_FLAG_LABELS[f] ?? f),
    rtoStartedAt: o.rtoStartedAt?.toISOString() ?? null, scanAt: (o.scanAt ?? o.statusAt)?.toISOString() ?? null, hub: o.hub, attempts: o.attempts,
  });
  return { ndr: ndr.map(view), rto: rto.map(view), stuck: stuck.map(view), flips: await flipsFor([store.id], { unseen: true }) };
}

export async function alertCounts(storeId: number, me: number | null) {
  const mine = me != null ? sql`and ${orders.ofdAssignedTo} = ${me}` : sql``;
  const [r] = await db.execute<{ n: number }>(sql`select (
      (select count(*) from orders where store_id = ${storeId} ${mine} and ship_status = 'ndr' and ndr_check is not null and ndr_check->>'verdict' is null
         and jsonb_array_length(coalesce(ndr_check->'flags', '[]'::jsonb)) > 0 and ndr_at > now() - interval '6 days')
    + (select count(*) from orders where store_id = ${storeId} ${mine} and ship_status = 'rto_transit' and rto_save is not null and rto_save->>'verdict' is null
         and (rto_started_at is null or rto_started_at > now() - interval '3 days'))
    + (select count(*) from orders where store_id = ${storeId} and delivery_flip is not null and delivery_flip->'seen' is null
         and (delivery_flip->>'at')::timestamptz > now() - interval '30 days')
    )::int as n`);
  return Number(r?.n ?? 0);
}

async function own(store: Store, id: string, me: number | null) {
  const [o] = await db.select({ id: orders.id, assigned: orders.ofdAssignedTo, ndrCheck: orders.ndrCheck, ndrReason: orders.ndrReason, scanAt: orders.scanAt, hub: orders.hub })
    .from(orders).where(and(eq(orders.id, id), eq(orders.storeId, store.id))).limit(1);
  if (!o) return { error: "Order not found." } as const;
  if (me != null && o.assigned !== me) return { error: "This parcel is assigned to someone else." } as const;
  return { o } as const;
}

export async function ndrVerdict(store: Store, id: string, me: number | null, by: string, verdict: "fake" | "genuine") {
  const r = await own(store, id, me);
  if ("error" in r) return { error: r.error };
  await db.update(orders).set({ ndrCheck: { ...(r.o.ndrCheck ?? { flags: [], at: new Date().toISOString() }), verdict, by, verdictAt: new Date().toISOString() } }).where(eq(orders.id, id));
  if (verdict === "genuine") return { ok: "Marked as a genuine attempt." };
  const t = await createTicket(store, id, null, by, `Customer says the delivery agent did not come or call. The failed delivery "${r.o.ndrReason ?? "NDR"}" is wrong. Customer is available and wants the parcel. Please re-attempt delivery and take action on the agent.`, { any: true });
  const re = await reattemptOrders(store, [id], by).catch(() => ({ error: "Re-attempt failed" }));
  return { ok: `${"error" in t ? "Ticket not created" : "Ticket ready in Tickets"} · ${"error" in re ? "re-attempt not sent" : "re-attempt requested"}.` };
}

export async function rtoVerdict(store: Store, id: string, me: number | null, by: string, verdict: "wants" | "refused" | "no_answer") {
  const r = await own(store, id, me);
  if ("error" in r) return { error: r.error };
  await db.update(orders).set({ rtoSave: { verdict, by, at: new Date().toISOString() } }).where(eq(orders.id, id));
  if (verdict !== "wants") return { ok: verdict === "refused" ? "Noted: customer doesn't want it." : "Noted: no answer." };
  const t = await createTicket(store, id, null, by, "Customer confirmed on call that they want this parcel. Please stop the RTO and deliver it again.", { any: true });
  return "error" in t ? { error: t.error } : { ok: "Ticket ready in Tickets. Raise it with the courier now." };
}

export async function stuckTicket(store: Store, id: string, me: number | null, by: string) {
  const r = await own(store, id, me);
  if ("error" in r) return { error: r.error };
  const since = r.o.scanAt ? r.o.scanAt.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" }) : "several days";
  const t = await createTicket(store, id, null, by, `No movement on this parcel since ${since}${r.o.hub ? ` (last at ${r.o.hub})` : ""}. Please check where it is and deliver it, or confirm if it is lost.`, { any: true });
  return "error" in t ? { error: t.error } : { ok: "Ticket ready in Tickets." };
}
