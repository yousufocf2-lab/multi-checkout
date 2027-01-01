// Lost and stolen parcels, and the money claimed back from the courier.
// • Lost: the courier's own status says the parcel is lost (Delhivery "LOST" and the like).
// • Stolen: an RTO came back and the stock manager checked the piece in as stolen / missing.
// Each one is a claim to follow up: open → claimed → received (the amount counts as income in the P&L on the day it
// came) or rejected. The piece itself already left stock when it shipped, so nothing changes there.
import { and, asc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { db, lostClaims, orders, stockMoves, stockReturns, type LostClaimStatus } from "~/db.server";

import { CLAIM_STATUS } from "./lost-claims";
export { CLAIM_STATUS };

/** Finds new lost / stolen parcels of these stores and opens a claim for each (once). */
export async function refreshLostClaims(storeIds: number[]) {
  if (!storeIds.length) return 0;
  const lost = await db.select({ id: orders.id, storeId: orders.storeId }).from(orders).where(and(
    inArray(orders.storeId, storeIds), sql`${orders.awb} is not null`, sql`${orders.deliveredAt} is null`,
    sql`(${orders.shipStatusRaw} ilike '%lost%' or ${orders.shipStatusRaw} ilike '%missing%')`,
    sql`not exists (select 1 from lost_claims c where c.order_id = ${orders.id})`,
  )).limit(200);
  const stolen = await db.selectDistinct({ id: stockReturns.orderId, storeId: stockReturns.storeId }).from(stockReturns).where(and(
    inArray(stockReturns.storeId, storeIds), eq(stockReturns.condition, "stolen"),
    sql`not exists (select 1 from lost_claims c where c.order_id = ${stockReturns.orderId})`,
  )).limit(200);
  const rows = [...lost.map((o) => ({ ...o, kind: "lost" as const })), ...stolen.map((o) => ({ ...o, kind: "stolen" as const }))];
  if (!rows.length) return 0;
  const value = await db.select({ orderId: stockMoves.orderId, v: sql<number>`sum(${stockMoves.productPaise})::int` }).from(stockMoves)
    .where(inArray(stockMoves.orderId, rows.map((r) => r.id))).groupBy(stockMoves.orderId);
  const valueOf = new Map(value.map((v) => [v.orderId, v.v]));
  const made = await db.insert(lostClaims).values(rows.map((r) => ({ storeId: r.storeId, orderId: r.id, kind: r.kind, valuePaise: valueOf.get(r.id) ?? null })))
    .onConflictDoNothing().returning({ id: lostClaims.id });
  if (made.length) console.log(`[lost] stores ${storeIds.join(",")}: ${made.length} new lost / stolen parcel(s) to claim`);
  return made.length;
}

/** Claims of these stores: still to settle first, then the settled ones of the last 60 days. */
export async function lostClaimsList(storeIds: number[]) {
  if (!storeIds.length) return [];
  await refreshLostClaims(storeIds).catch((e) => console.error("[lost] refresh", e));
  const rows = await db.select({ c: lostClaims, name: orders.shopifyOrderName, awb: orders.awb, courier: orders.courier, customer: orders.customer, total: orders.total, raw: orders.shipStatusRaw, at: orders.shipStatusAt })
    .from(lostClaims).innerJoin(orders, eq(orders.id, lostClaims.orderId))
    .where(and(inArray(lostClaims.storeId, storeIds), sql`(${lostClaims.status} in ('open','claimed') or ${lostClaims.updatedAt} > now() - interval '60 days')`))
    .orderBy(sql`case when ${lostClaims.status} in ('open','claimed') then 0 else 1 end`, asc(lostClaims.createdAt)).limit(200);
  return rows.map(({ c, ...o }) => ({
    id: c.id, orderId: c.orderId, storeId: c.storeId, kind: c.kind, status: c.status, value: c.valuePaise, amount: c.amountPaise, receivedOn: c.receivedOn, note: c.note, by: c.updatedBy,
    since: c.createdAt.toISOString(), name: o.name ?? `#${c.orderId.slice(-6).toUpperCase()}`, awb: o.awb, courier: o.courier, total: o.total,
    customer: [o.customer.firstName, o.customer.lastName].filter(Boolean).join(" "), city: o.customer.city ?? "", raw: o.raw,
  }));
}

/** How many claims still wait (not claimed / claim filed), for alerts. */
export async function openClaimCount(storeIds: number[]) {
  if (!storeIds.length) return 0;
  await refreshLostClaims(storeIds).catch(() => 0);
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(lostClaims).where(and(inArray(lostClaims.storeId, storeIds), inArray(lostClaims.status, ["open", "claimed"])));
  return r?.n ?? 0;
}

export async function updateClaim(storeIds: number[], id: number, input: { status: LostClaimStatus; amountPaise: number | null; receivedOn: string | null; note: string }, by: string) {
  if (!CLAIM_STATUS.some((s) => s.id === input.status)) return { error: "Choose a status." };
  if (input.status === "received" && !(input.amountPaise && input.amountPaise > 0)) return { error: "Enter the amount the courier paid." };
  const day = input.status === "received" ? (input.receivedOn && /^\d{4}-\d{2}-\d{2}$/.test(input.receivedOn) ? input.receivedOn : new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10)) : null;
  const done = await db.update(lostClaims).set({
    status: input.status, amountPaise: input.status === "received" ? input.amountPaise : null, receivedOn: day,
    note: input.note.trim().slice(0, 300) || null, updatedBy: by, updatedAt: new Date(),
  }).where(and(eq(lostClaims.id, id), inArray(lostClaims.storeId, storeIds))).returning({ id: lostClaims.id });
  return done.length ? { ok: input.status === "received" ? "Saved. The money is added to the P&L." : "Saved." } : { error: "Claim not found." };
}

/** Claims the courier has paid: the piece's cost goes into the P&L on the day the money came, next to it. */
export async function paidClaims(storeId: number) {
  return db.select({ orderId: lostClaims.orderId, kind: lostClaims.kind, on: lostClaims.receivedOn, value: lostClaims.valuePaise, items: orders.items, created: orders.createdAt, ship: orders.shipStatus })
    .from(lostClaims).innerJoin(orders, eq(orders.id, lostClaims.orderId)).where(and(eq(lostClaims.storeId, storeId), eq(lostClaims.status, "received")));
}

/** Claim money received in a date range (IST days), for the P&L. */
export async function claimsReceived(storeId: number, from: Date, to: Date) {
  const day = (d: Date) => new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
  const [r] = await db.select({ v: sql<number>`coalesce(sum(${lostClaims.amountPaise}), 0)::int`, n: sql<number>`count(*)::int` }).from(lostClaims)
    .where(and(eq(lostClaims.storeId, storeId), eq(lostClaims.status, "received"), gte(lostClaims.receivedOn, day(from)), lt(lostClaims.receivedOn, day(to))));
  return { paise: r?.v ?? 0, count: r?.n ?? 0 };
}
