// Follow-up reminders: an order whose follow-up time has come and that nobody has called since.
// Copying the number or calling from the reminder is a call attempt, and that moves the reminder on to the next one.
import { and, asc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { db, orders, stores } from "~/db.server";
import type { Viewer } from "~/lib/auth.server";
import { recordAttempt } from "~/lib/order-call-events.server";
import { storePath } from "~/lib/store-code";

/**
 * Which orders' reminders this login gets: a caller their own orders (order confirmation and / or delivery-day
 * calls, by permission); the owner the store's unassigned ones.
 */
async function scope(viewer: Viewer): Promise<{ who: SQL | undefined; ofdWho: SQL | undefined; memberId: number | null; by: string } | null> {
  if (viewer.role !== "owner") return null;
  if (viewer.member) {
    const m = viewer.member;
    const confirm = m.perms.includes("confirm"), ofd = m.perms.includes("ofd_calls");
    if (!confirm && !ofd) return null;
    return { who: confirm ? eq(orders.assignedTo, m.id) : undefined, ofdWho: ofd ? eq(orders.ofdAssignedTo, m.id) : undefined, memberId: m.id, by: m.name };
  }
  const own = await db.select({ id: stores.id }).from(stores).where(eq(stores.ownerId, viewer.userId));
  if (!own.length) return null;
  const mine = inArray(orders.storeId, own.map((s) => s.id));
  return { who: and(mine, isNull(orders.assignedTo)), ofdWho: and(mine, isNull(orders.ofdAssignedTo)), memberId: null, by: viewer.name };
}

const due = sql`${orders.callStatus} = 'follow_up' and ${orders.status} in ('paid','cod_placed') and ${orders.followUpAt} <= now()
  and ${orders.followUpAt} >= now() - interval '7 days'
  and not exists (select 1 from order_call_events e where e.order_id = "orders"."id" and e.kind in ('manual','provider') and e.created_at >= "orders"."follow_up_at")`;

// Delivery-day call follow-ups: the parcel is still out (or failed) and the call-back time has come
const ofdDue = sql`${orders.ofdCallStatus} = 'follow_up' and ${orders.shipStatus} in ('out_for_delivery','ndr')
  and ${orders.ofdFollowUpAt} <= now() and ${orders.ofdFollowUpAt} >= now() - interval '2 days'`;
const ofdNote = sql<string | null>`(select e.note from ofd_call_events e where e.order_id = "orders"."id" and e.outcome = 'follow_up' order by e.created_at desc limit 1)`;

export async function dueFollowUps(viewer: Viewer) {
  const sc = await scope(viewer);
  if (!sc) return [];
  const cols = { id: orders.id, storeId: orders.storeId, name: orders.shopifyOrderName, customer: orders.customer, total: orders.total, method: orders.paymentMethod, items: orders.items };
  const [rows, ofd] = await Promise.all([
    sc.who ? db.select({ ...cols, followUpAt: orders.followUpAt, note: orders.staffNote }).from(orders).where(and(sc.who, due)).orderBy(asc(orders.followUpAt)).limit(20) : [],
    sc.ofdWho ? db.select({ ...cols, followUpAt: orders.ofdFollowUpAt, note: ofdNote }).from(orders).where(and(sc.ofdWho, ofdDue)).orderBy(asc(orders.ofdFollowUpAt)).limit(20) : [],
  ]);
  const item = (r: (typeof rows)[number], kind: "confirm" | "ofd") => ({
    id: r.id, kind, name: r.name ?? `#${r.id.slice(-6).toUpperCase()}`,
    customer: `${r.customer.firstName ?? ""} ${r.customer.lastName ?? ""}`.trim() || "Customer", city: r.customer.city ?? "",
    total: r.total, cod: r.method === "cod", followUpAt: r.followUpAt!.toISOString(),
    note: (r.note ?? "").split("\n").filter(Boolean).pop() ?? "",
    items: r.items.map((l) => `${l.title}${l.quantity > 1 ? ` ×${l.quantity}` : ""}`).join(", "),
    link: kind === "ofd"
      ? `${storePath(r.storeId, "calls")}?mode=ofd&tab=follow_up&q=${encodeURIComponent(r.name ?? r.id.slice(-6))}`
      : `${storePath(r.storeId, "calls")}?tab=follow_up&q=${encodeURIComponent(r.name ?? r.id.slice(-6))}`,
  });
  return [...rows.map((r) => item(r, "confirm")), ...ofd.map((r) => item(r, "ofd"))].sort((a, b) => a.followUpAt.localeCompare(b.followUpAt));
}

/** Copy / call from the reminder: one call attempt, and the customer's number back. */
export async function followUpAttempt(viewer: Viewer, orderId: string, kind: "confirm" | "ofd" = "confirm") {
  const sc = await scope(viewer);
  const who = kind === "ofd" ? sc?.ofdWho : sc?.who;
  if (!sc || !who) return { error: "Not allowed." };
  const [o] = await db.select({ id: orders.id, storeId: orders.storeId, customer: orders.customer }).from(orders).where(and(eq(orders.id, orderId), who)).limit(1);
  if (!o) return { error: "Order not found." };
  const phone = String(o.customer.phone ?? "").replace(/\D/g, "").slice(-10);
  if (phone.length !== 10) return { error: "No valid customer number." };
  if (kind === "ofd") {
    // the reminder has done its job: it won't come back for this call-back time
    const ev = { at: new Date().toISOString(), by: sc.by, text: "Delivery call: called back from the follow-up reminder" };
    await db.update(orders).set({ ofdFollowUpAt: null, timeline: sql`${orders.timeline} || ${JSON.stringify([ev])}::jsonb` }).where(eq(orders.id, o.id));
  } else await recordAttempt(o.storeId, o.id, sc.memberId, sc.by);
  return { phone };
}
