// New orders and deliveries for the live alerts on every dashboard page (store owners and their team).
// Owners hear about every order and delivery in their stores; a team member hears about new orders in their
// stores and deliveries of the orders they confirmed (that's their incentive growing).
import { and, desc, eq, gt, inArray, isNotNull, or, sql } from "drizzle-orm";
import { db, orders, stores } from "~/db.server";
import type { Viewer } from "./auth.server";
import { stateName } from "./states";

export type LiveEvent = { key: string; kind: "order" | "delivered"; at: string; store: string; name: string; customer: string; amount: number; items: string; mine: boolean; place: string; pay: string };

const cache = new Map<string, { at: number; v: LiveEvent[] }>();

/** Deliveries waiting to be celebrated go back at most this far (someone away for a weekend still gets theirs). */
const HELD_DELIVERIES_MS = 3 * 86400_000;

/** delSince: the last delivery this person already saw celebrated; deliveries after it come back even if older than 30 min. */
export async function liveEvents(viewer: Viewer, since: Date, delSince?: Date): Promise<LiveEvent[]> {
  if (viewer.role !== "owner") return [];
  const floor = new Date(Math.max(since.getTime(), Date.now() - 30 * 60_000)); // never more than 30 min back
  const delFloor = delSince ? new Date(Math.min(floor.getTime(), Math.max(delSince.getTime(), Date.now() - HELD_DELIVERIES_MS))) : floor;
  const ck = `${viewer.userId}:${viewer.member?.id ?? 0}:${Math.floor(floor.getTime() / 15_000)}:${Math.floor(delFloor.getTime() / 15_000)}`;
  const hit = cache.get(ck);
  if (hit && Date.now() - hit.at < 12_000) return hit.v;
  let own = await db.select({ id: stores.id, name: stores.name }).from(stores).where(and(eq(stores.ownerId, viewer.userId), eq(stores.active, true)));
  const mem = viewer.member;
  if (mem?.storeIds) own = own.filter((s) => mem.storeIds!.includes(s.id));
  if (!own.length) return [];
  const ids = own.map((s) => s.id);
  const nameOf = new Map(own.map((s) => [s.id, s.name]));
  const cols = { id: orders.id, storeId: orders.storeId, name: orders.shopifyOrderName, customer: orders.customer, total: orders.total, items: orders.items,
    paymentMethod: orders.paymentMethod, createdAt: orders.createdAt, deliveredAt: orders.deliveredNoticedAt, assignedTo: orders.assignedTo, callBy: orders.callBy };
  const mineSql = mem ? or(eq(orders.assignedTo, mem.id), sql`lower(${orders.callBy}) = ${mem.name.toLowerCase()}`) : undefined;
  const [placed, delivered] = await Promise.all([
    db.select(cols).from(orders).where(and(inArray(orders.storeId, ids), gt(orders.createdAt, floor), inArray(orders.status, ["paid", "cod_placed"])))
      .orderBy(desc(orders.createdAt)).limit(20),
    db.select(cols).from(orders).where(and(inArray(orders.storeId, ids), isNotNull(orders.deliveredNoticedAt), gt(orders.deliveredNoticedAt, delFloor), mineSql))
      .orderBy(desc(orders.deliveredNoticedAt)).limit(20),
  ]);
  const ev = (o: (typeof placed)[number], kind: LiveEvent["kind"]): LiveEvent => ({
    key: `${kind}:${o.id}`, kind, at: (kind === "order" ? o.createdAt : o.deliveredAt!).toISOString(), store: nameOf.get(o.storeId) ?? "",
    name: o.name ?? `#${o.id.slice(-6).toUpperCase()}`, customer: [o.customer?.firstName, o.customer?.lastName].filter(Boolean).join(" ") || "Customer",
    amount: o.total, items: o.items.map((l) => l.title.split("|")[0].trim()).join(", ").slice(0, 120),
    place: [o.customer?.city, o.customer?.state ? stateName(o.customer.state) : ""].filter(Boolean).join(", "), pay: o.paymentMethod === "cod" ? "COD" : "Prepaid",
    mine: !!mem && (o.assignedTo === mem.id || (o.callBy ?? "").toLowerCase() === mem.name.toLowerCase()),
  });
  const v = [...placed.map((o) => ev(o, "order")), ...delivered.map((o) => ev(o, "delivered"))].sort((a, b) => a.at.localeCompare(b.at));
  cache.set(ck, { at: Date.now(), v });
  if (cache.size > 500) cache.clear();
  return v;
}
