// A customer asks Wai to change the delivery address ("address mein near Gurudwara jod do"). Wai records the request
// on the order; the managers (team members who handle orders) and the caller who confirmed it get an alert (an active
// caller instead when that caller is on leave or has left). They open the order, see the chat and the suggested
// change, apply it with one tap and save.
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db, orders, stores, teamMembers, type AddressChange, type Order, type Store } from "~/db.server";
import type { Viewer } from "./auth.server";
import { callersFor } from "./calls.server";
import { pushToPeople } from "./push.server";
import { storePath } from "./store-code";
import { onLeave } from "./team-time.server";

const clean = (v: unknown, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** Managers (orders access) for this store, active and not on leave today. */
async function managersFor(store: Pick<Store, "id" | "ownerId">) {
  if (!store.ownerId) return [];
  const rows = await db.select({ id: teamMembers.id, perms: teamMembers.perms, storeIds: teamMembers.storeIds, expiresAt: teamMembers.expiresAt }).from(teamMembers)
    .where(and(eq(teamMembers.scope, "owner"), eq(teamMembers.ownerId, store.ownerId), eq(teamMembers.active, true))).orderBy(asc(teamMembers.id));
  const ok = rows.filter((m) => m.perms.includes("orders") && (!m.storeIds || m.storeIds.includes(store.id)) && (!m.expiresAt || m.expiresAt > new Date()));
  const away = await onLeave(ok.map((m) => m.id)).catch(() => new Set<number>());
  return ok.filter((m) => !away.has(m.id)).map((m) => m.id);
}

/** The caller who confirmed it if they're still working (not left, not on leave), else any working caller. */
async function callerFor(store: Store, o: Pick<Order, "assignedTo" | "callBy">) {
  const team = await callersFor(store); // active, not expired, not on leave today
  const mine = team.find((m) => m.id === o.assignedTo || (o.callBy && m.name.toLowerCase() === o.callBy.toLowerCase()));
  if (mine) return mine.id;
  return team.length ? team[Math.floor(Math.random() * team.length)].id : null;
}

/** Wai's tool: records the request on the customer's open order and alerts the team. */
export async function requestAddressChange(store: Store, phone: string, convId: number | null, input: { order?: string; request?: string; change?: Record<string, unknown> }) {
  const p = phone.replace(/\D/g, "").slice(-10);
  const rows = await db.select().from(orders)
    .where(and(eq(orders.storeId, store.id), sql`right(regexp_replace(coalesce(${orders.customer}->>'phone', ''), '\\D', '', 'g'), 10) = ${p}`))
    .orderBy(desc(orders.createdAt)).limit(5);
  const open = rows.filter((o) => ["paid", "cod_placed"].includes(o.status) && !o.cancelledAt && !["delivered", "rto", "rto_transit", "returned"].includes(String(o.shipStatus ?? "")));
  const n = String(input.order ?? "").replace(/[^0-9A-Za-z]/g, "");
  const o = n ? open.find((x) => (x.shopifyOrderName ?? "").replace(/[^0-9A-Za-z]/g, "") === n || x.id.slice(-6).toUpperCase() === n.slice(-6).toUpperCase()) ?? open[0] : open[0];
  if (!o) return { error: "No open order of this customer to change. Tell them the team will help, and call tell_team." };
  if (o.shipStatus && !["pickup_pending"].includes(o.shipStatus)) return { error: "This order is already on the way with the courier: the address can't be changed now. Tell the customer that politely; the delivery boy will call them before delivery." };
  const c = input.change ?? {};
  const change: AddressChange = {};
  for (const [k, max] of [["address1", 200], ["address2", 200], ["city", 60], ["state", 60], ["pincode", 6]] as const) {
    const v = clean(c[k], max);
    if (v) change[k] = k === "pincode" ? v.replace(/\D/g, "") : v;
  }
  const text = clean(input.request, 400);
  const [mgrs, caller] = await Promise.all([managersFor(store), callerFor(store, o)]);
  const memberIds = [...new Set([...mgrs, ...(caller ? [caller] : [])])];
  const now = new Date().toISOString();
  await db.update(orders).set({
    addrRequest: { at: now, status: "open", memberIds, convId, text, change },
    timeline: sql`${orders.timeline} || ${JSON.stringify([{ at: now, by: "Wai", text: `Customer asked to change the address: "${text}"` }])}::jsonb`,
  }).where(eq(orders.id, o.id));
  const name = (o.shopifyOrderName ?? `#${o.id.slice(-6).toUpperCase()}`).replace(/^#/, "");
  const who = [o.customer?.firstName, o.customer?.lastName].filter(Boolean).join(" ") || "Customer";
  const push = { title: `${name} · ${who} · Address change`, body: `"${text.slice(0, 140)}"`, link: `${storePath(store.id)}/address-request/${o.id}`, tag: `a${o.id}` };
  if (store.ownerId) for (const id of memberIds) void pushToPeople(store.ownerId, id, push).catch(() => 0);
  console.log(`[addr-request] store ${store.id} order ${name} → members ${memberIds.join(",") || "owner"}`);
  return { order: o.shopifyOrderName ?? o.id, ok: "Sent to the team. Tell the customer the address will be updated by the team shortly." };
}

/** Who may work on it: the people alerted, the store owner, managers, the super admin. */
export function mayHandle(viewer: Viewer, o: Pick<Order, "addrRequest">) {
  if (!o.addrRequest) return false;
  if (viewer.role === "admin" || !viewer.member) return true;
  return o.addrRequest.memberIds.includes(viewer.member.id) || viewer.member.perms.includes("orders");
}

/** Open requests for this login (the alert on every dashboard page). */
export async function openAddressRequests(viewer: Viewer) {
  if (viewer.role !== "owner") return [];
  const own = await db.select({ id: stores.id }).from(stores).where(eq(stores.ownerId, viewer.userId));
  if (!own.length) return [];
  const rows = await db.select({ id: orders.id, storeId: orders.storeId, name: orders.shopifyOrderName, customer: orders.customer, total: orders.total, req: orders.addrRequest })
    .from(orders).where(and(inArray(orders.storeId, own.map((s) => s.id)), sql`${orders.addrRequest}->>'status' = 'open'`))
    .orderBy(desc(sql`${orders.addrRequest}->>'at'`)).limit(30);
  const me = viewer.member?.id ?? null;
  return rows.filter((r) => me == null || r.req?.memberIds.includes(me)).slice(0, 20).map((r) => ({
    id: r.id, name: (r.name ?? `#${r.id.slice(-6).toUpperCase()}`).replace(/^#/, ""),
    customer: [r.customer?.firstName, r.customer?.lastName].filter(Boolean).join(" ") || "Customer", city: r.customer?.city ?? "",
    total: r.total, text: r.req?.text ?? "", at: r.req?.at ?? "", link: `${storePath(r.storeId)}/address-request/${r.id}`,
  }));
}

export async function finishAddressRequest(o: Order, by: string, status: "done" | "closed") {
  if (!o.addrRequest || o.addrRequest.status !== "open") return;
  await db.update(orders).set({ addrRequest: { ...o.addrRequest, status, doneAt: new Date().toISOString(), doneBy: by.slice(0, 80) } }).where(eq(orders.id, o.id));
}
