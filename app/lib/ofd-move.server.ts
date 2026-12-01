// One-off (delete after use): take the OFD calling permission away from Fareen and give all OFD parcels to Aryan
// (aruuawasthi55@gmail.com), in that owner's stores. Logs before / after.
import { and, eq, ilike, inArray, isNotNull, sql } from "drizzle-orm";
import { db, orders, stores, teamMembers } from "~/db.server";
import { OFD_PERM, assignOfd, ofdCallersFor } from "./ofd-calls.server";

let done = false;
export async function runOfdMove() {
  if (done) return; done = true;
  try {
    const [aryan] = await db.select().from(teamMembers).where(eq(teamMembers.login, "aruuawasthi55@gmail.com")).limit(1);
    if (!aryan || aryan.scope !== "owner" || !aryan.ownerId) { console.log("[ofd-move] Aryan's login not found / not a store team member"); return; }
    const fareens = await db.select().from(teamMembers).where(and(eq(teamMembers.scope, "owner"), eq(teamMembers.ownerId, aryan.ownerId), ilike(teamMembers.name, "%fareen%")));
    console.log(`[ofd-move] Aryan #${aryan.id} "${aryan.name}" perms=${JSON.stringify(aryan.perms)} stores=${JSON.stringify(aryan.storeIds)} active=${aryan.active}`);
    for (const f of fareens) console.log(`[ofd-move] Fareen #${f.id} "${f.name}" login=${f.login.replace(/.(?=.{4})/g, "*")} perms=${JSON.stringify(f.perms)} stores=${JSON.stringify(f.storeIds)} active=${f.active}`);
    if (fareens.length !== 1) { console.log(`[ofd-move] expected 1 Fareen, found ${fareens.length}; nothing changed`); return; }
    const fareen = fareens[0];
    const ownerStores = await db.select().from(stores).where(eq(stores.ownerId, aryan.ownerId));
    const sids = ownerStores.map((s) => s.id);
    const before = await db.select({ who: orders.ofdAssignedTo, store: orders.storeId, n: sql<number>`count(*)::int` }).from(orders)
      .where(and(inArray(orders.storeId, sids), inArray(orders.shipStatus, ["out_for_delivery", "ndr"]), isNotNull(orders.ofdAt), sql`${orders.ofdAt} > now() - interval '4 days'`))
      .groupBy(orders.ofdAssignedTo, orders.storeId);
    console.log(`[ofd-move] open OFD/NDR before (member,store,n): ${JSON.stringify(before)}`);

    await db.update(teamMembers).set({ perms: fareen.perms.filter((p) => p !== OFD_PERM) }).where(eq(teamMembers.id, fareen.id));
    if (!aryan.perms.includes(OFD_PERM)) await db.update(teamMembers).set({ perms: [...aryan.perms, OFD_PERM] }).where(eq(teamMembers.id, aryan.id));
    // Fareen's open parcels: hand them straight to Aryan in the stores he can see
    const aryanStores = aryan.storeIds ?? sids;
    const moved = await db.update(orders).set({ ofdAssignedTo: aryan.id })
      .where(and(eq(orders.ofdAssignedTo, fareen.id), inArray(orders.storeId, aryanStores), inArray(orders.shipStatus, ["out_for_delivery", "ndr"]))).returning({ id: orders.id });
    console.log(`[ofd-move] moved ${moved.length} open OFD/NDR parcels from Fareen to Aryan`);
    for (const s of ownerStores) {
      const n = await assignOfd(s);
      const callers = await ofdCallersFor(s);
      console.log(`[ofd-move] store ${s.id} ${s.name}: callers now ${JSON.stringify(callers.map((c) => c.name))}, newly assigned ${n}`);
    }
    const after = await db.select({ who: orders.ofdAssignedTo, store: orders.storeId, n: sql<number>`count(*)::int` }).from(orders)
      .where(and(inArray(orders.storeId, sids), inArray(orders.shipStatus, ["out_for_delivery", "ndr"]), isNotNull(orders.ofdAt), sql`${orders.ofdAt} > now() - interval '4 days'`))
      .groupBy(orders.ofdAssignedTo, orders.storeId);
    console.log(`[ofd-move] open OFD/NDR after (member,store,n): ${JSON.stringify(after)}`);
  } catch (e) { console.error("[ofd-move] failed:", e instanceof Error ? e.message : e); }
}
