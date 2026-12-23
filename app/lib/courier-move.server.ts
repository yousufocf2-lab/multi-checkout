// One-time move (23 Dec 2026, asked on chat): Fusion Prime's orders that went to the OLD Delhivery account today because
// the new "LoveGear" account's wallet was low. Each one not picked up yet is cancelled on the old account and booked on
// the new one. From now on the old account never books (its "Books orders" stays off), so nothing goes back there.
import { and, eq, gte, ilike, inArray, isNotNull, ne } from "drizzle-orm";
import { courierAccounts, db, orders, stores } from "~/db.server";
import { bookOrder } from "./auto-ship.server";
import { cancelDelhiveryShipment } from "./couriers/delhivery.server";

const HOST = 8;
const FROM = new Date("2026-12-23T00:00:00+05:30");
const UNTIL = new Date("2026-12-26T00:00:00+05:30"); // stops looking after this
let running = false;

export async function moveOldBookingsDec23() {
  if (running || Date.now() > UNTIL.getTime()) return;
  running = true;
  try {
    const accs = await db.select().from(courierAccounts).where(and(eq(courierAccounts.storeId, HOST), eq(courierAccounts.courier, "delhivery")));
    const fresh = accs.find((a) => /lovegear \(new\)/i.test(a.name ?? ""));
    if (!fresh?.creds.token || !fresh.creds.pickupName) return;
    const old = accs.filter((a) => a.id !== fresh.id);
    // The old accounts book nothing any more (the owner's choice); the new one books
    for (const a of old) if (a.autoShip) { await db.update(courierAccounts).set({ autoShip: false }).where(eq(courierAccounts.id, a.id)); console.log(`[courier-move] ${a.name ?? a.id}: "Books orders" turned off`); }
    if (!fresh.autoShip) await db.update(courierAccounts).set({ autoShip: true }).where(eq(courierAccounts.id, fresh.id));
    if (!old.length) return;
    const { servedIds } = await import("./served.server");
    const ids = await servedIds(HOST);
    const list = await db.select().from(orders).where(and(
      inArray(orders.storeId, ids), inArray(orders.courierAccountId, old.map((a) => a.id)), eq(orders.courier, "delhivery"),
      isNotNull(orders.awb), eq(orders.shipStatus, "pickup_pending"), gte(orders.shipBookAt, FROM), ne(orders.status, "cancelled"),
    )).limit(200);
    if (!list.length) return;
    console.log(`[courier-move] ${list.length} order(s) booked on the old account today, not picked up: moving to ${fresh.name}`);
    const storeOf = new Map((await db.select().from(stores).where(inArray(stores.id, [...new Set(list.map((o) => o.storeId))]))).map((s) => [s.id, s]));
    let moved = 0, waiting = 0, kept = 0;
    for (const o of list) {
      const from = old.find((a) => a.id === o.courierAccountId)!;
      const store = storeOf.get(o.storeId);
      if (!store || !from.creds.token || !o.awb) continue;
      // 1. Cancel on the old account. If Delhivery refuses (already picked up), it stays where it is
      const c = await cancelDelhiveryShipment(from.creds.token, o.awb);
      if (!c.ok) { kept++; console.warn(`[courier-move] ${o.shopifyOrderName ?? o.id} ${o.awb}: not cancelled on the old account (${c.error}), left as it is`); continue; }
      // 2. Off the old AWB; then book on the new account. If that fails (e.g. wallet low) the order waits and the timer books it there
      await db.update(orders).set({ awb: null, courierAccountId: null, courierRef: null, shipStatus: null, shipStatusRaw: null, shipStatusAt: null, shipError: null, shipBookAt: null })
        .where(eq(orders.id, o.id));
      const r = await bookOrder(store, { ...o, awb: null }, fresh);
      if (r.ok) { moved++; console.log(`[courier-move] ${o.shopifyOrderName ?? o.id}: old ${o.awb} cancelled → new ${"awb" in r ? r.awb : ""}`); }
      else { waiting++; console.warn(`[courier-move] ${o.shopifyOrderName ?? o.id}: old ${o.awb} cancelled, new account didn't take it yet (${r.error}); it books there on its own later`); }
    }
    console.log(`[courier-move] done: ${moved} moved, ${waiting} waiting for the new account, ${kept} left on the old one`);
  } finally {
    running = false;
  }
}
