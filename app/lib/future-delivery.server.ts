// Future delivery: the customer wants the parcel on a later date ("25 December ko chahiye"). The order waits and is
// shipped automatically (longest delivery time for the customer's state + 1 day) before that date.
import { eq } from "drizzle-orm";
import { db, orders, type Order } from "~/db.server";
import { shipDayFor } from "./delivery-window";

const IST = 5.5 * 3600_000;
const today = () => new Date(Date.now() + IST).toISOString().slice(0, 10);
const nice = (d: string) => new Date(`${d}T12:00:00+05:30`).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });

/** Sets (or clears, with an empty date) the date the customer wants the order. */
export async function setDeliverOn(o: Order, raw: string, by: string) {
  const date = raw.trim();
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: "Pick a date." };
  if (o.awb || o.courierRef) return { error: "This order is already booked with the courier." };
  if (!["paid", "cod_placed"].includes(o.status) || o.cancelledAt) return { error: "Only open orders can be scheduled." };
  if (date) {
    const max = new Date(Date.now() + IST + 60 * 86400_000).toISOString().slice(0, 10);
    if (date <= today()) return { error: "Pick a date after today." };
    if (date > max) return { error: "Pick a date within the next 60 days." };
  }
  const ship = date ? shipDayFor(date, o.customer) : null;
  const text = date
    ? `Future delivery: customer wants it on ${nice(date)}. Ships on ${ship! <= today() ? "the next run (today)" : nice(ship!)}.`
    : "Future delivery removed: ships as usual.";
  const timeline = [...(o.timeline ?? []), { at: new Date().toISOString(), by, text }].slice(-80);
  await db.update(orders).set({ deliverOn: date || null, timeline, updatedAt: new Date() }).where(eq(orders.id, o.id));
  return { ok: date ? `Scheduled: delivery by ${nice(date)}, ships ${ship! <= today() ? "today" : `on ${nice(ship!)}`}.` : "Future delivery removed." };
}

/** "Ships 19 Dec · for 25 Dec" for cards, or null. */
export function futureLabel(o: Pick<Order, "deliverOn" | "customer">) {
  if (!o.deliverOn) return null;
  return { deliverOn: o.deliverOn, shipOn: shipDayFor(o.deliverOn, o.customer) };
}
