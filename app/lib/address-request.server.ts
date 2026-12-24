// A customer asks Wai to change the delivery address ("address mein near Gurudwara jod do"). Wai records the request
// on the order; the managers (team members who handle orders) and the caller who confirmed it get an alert (an active
// caller instead when that caller is on leave or has left). They open the order, see the chat and the suggested
// change, apply it with one tap and save.
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db, orders, stores, teamMembers, waMessages, type AddressChange, type Order, type Store } from "~/db.server";
import { updateOrderAddress } from "./order-edit.server";
import { addressFromPin, pinFromText } from "./pin-address.server";
import type { Viewer } from "./auth.server";
import { callersFor } from "./calls.server";
import { pushToPeople } from "./push.server";
import { storePath } from "./store-code";
import { onLeave } from "./team-time.server";

const clean = (v: unknown, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
export const WAI_ADDRESS_TAG = "Address changed by Wai";
/** Not an address: map coordinates, "location pin", "WhatsApp", "pending"… (Wai must never write those on the parcel). */
const notAddress = (v: string) => /-?\d{1,3}\.\d{3,}\s*,\s*-?\d{1,3}\.\d{3,}/.test(v) || /whats\s*app|location\s*pin|\bpin shared\b|pending|maps\.google|goo\.gl|https?:/i.test(v);

/** The customer's latest 📍 location in this chat (last 3 days), if they sent one. */
async function latestPin(convId: number | null) {
  if (!convId) return null;
  const rows = await db.select({ body: waMessages.body, kind: waMessages.kind, at: waMessages.createdAt }).from(waMessages)
    .where(and(eq(waMessages.conversationId, convId), eq(waMessages.direction, "in"), sql`${waMessages.createdAt} > now() - interval '3 days'`))
    .orderBy(desc(waMessages.id)).limit(30);
  for (const m of rows) {
    if (m.kind !== "location" && !/maps\.google\.com\/\?q=/.test(m.body)) continue;
    const pin = pinFromText(m.body);
    if (pin) return pin;
  }
  return null;
}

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
  const fresh = team.filter((m) => !m.followOnly);
  return fresh.length ? fresh[Math.floor(Math.random() * fresh.length)].id : null;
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
    if (v && !notAddress(v)) change[k] = k === "pincode" ? v.replace(/\D/g, "") : v;
  }
  const text = clean(input.request, 400);
  // The customer sent their 📍 location: write a real address from the map (never the coordinates) and, while the
  // parcel hasn't left, change it right away (tag "Address changed by Wai"); the team is told.
  const pin = await latestPin(convId);
  let map: string | undefined;
  if (pin) {
    const a = await addressFromPin(pin.lat, pin.lng, change.address1 && !/^(near|opp|opposite|behind|paas)\b/i.test(change.address1) ? change.address1 : "").catch(() => null);
    map = a?.map ?? `https://maps.google.com/?q=${pin.lat.toFixed(6)},${pin.lng.toFixed(6)}`;
    if (a?.address && a.pincode && a.city) {
      const landmark = [change.address2, a.landmark].filter(Boolean).join(", ").slice(0, 200);
      const next: AddressChange = { address1: a.address, ...(landmark ? { address2: landmark } : {}), city: a.city, state: a.state, pincode: a.pincode };
      const cu = o.customer;
      const r = await updateOrderAddress(store, o, {
        firstName: cu.firstName, lastName: cu.lastName, phone: String(cu.phone ?? "").replace(/\D/g, "").slice(-10), email: cu.email ?? "",
        address1: next.address1!, address2: next.address2 ?? cu.address2 ?? "", city: next.city!, state: next.state!, pincode: next.pincode!,
      }, "Wai (customer's location pin)");
      if (!("error" in r)) {
        const now = new Date().toISOString();
        await db.update(orders).set({
          manualTags: sql`(select coalesce(jsonb_agg(distinct t), '[]'::jsonb) from jsonb_array_elements_text(${orders.manualTags} || ${JSON.stringify([WAI_ADDRESS_TAG])}::jsonb) t)`,
          addrRequest: { at: now, status: "done", memberIds: [], convId, text, change: next, map, byWai: true, doneAt: now, doneBy: "Wai" },
        }).where(eq(orders.id, o.id));
        const name = (o.shopifyOrderName ?? `#${o.id.slice(-6).toUpperCase()}`).replace(/^#/, "");
        const mgrs = await managersFor(store);
        const full = [next.address1, next.address2, next.city, next.pincode].filter(Boolean).join(", ");
        if (store.ownerId) for (const id of mgrs.length ? mgrs : [null]) void pushToPeople(store.ownerId, id, { title: `${name} · Address changed by Wai`, body: full.slice(0, 160), link: `${storePath(store.id)}/address-request/${o.id}`, tag: `a${o.id}` }).catch(() => 0);
        console.log(`[addr-request] store ${store.id} order ${name}: changed by Wai from the location pin`);
        return { order: o.shopifyOrderName ?? o.id, changed: true, newAddress: full, tell: "Tell the customer the address is updated, show the new address in one line, and ask them to tell you if anything (house number / landmark) should be added." };
      }
    }
  }
  if (!Object.keys(change).length) return { error: pin
    ? "Couldn't read an address from their location on the map. Ask them to type the full address (house number, street/area, landmark, pincode)."
    : "Nothing to change yet: there's no location (📍) from them in this chat. Ask them to send their current location (📎 → Location → Send your current location) or type the full new address, then call address_change again." };
  // Order not confirmed or shipped yet (Wai is getting it ready): Wai writes the fuller address on the order itself
  if (!o.awb && !o.courierRef && o.status === "cod_placed" && o.callStatus !== "confirmed" && !o.cancelledAt) {
    const cu = o.customer;
    const next = { address1: change.address1 ?? cu.address1, address2: change.address2 ?? cu.address2 ?? "", city: change.city ?? cu.city, state: change.state ?? cu.state, pincode: change.pincode ?? cu.pincode };
    const r = await updateOrderAddress(store, o, {
      firstName: cu.firstName, lastName: cu.lastName, phone: String(cu.phone ?? "").replace(/\D/g, "").slice(-10), email: cu.email ?? "",
      address1: next.address1, address2: next.address2, city: next.city, state: next.state, pincode: next.pincode,
    }, "Wai (customer's message)");
    if (!("error" in r)) {
      const now = new Date().toISOString();
      await db.update(orders).set({
        manualTags: sql`(select coalesce(jsonb_agg(distinct t), '[]'::jsonb) from jsonb_array_elements_text(${orders.manualTags} || ${JSON.stringify([WAI_ADDRESS_TAG])}::jsonb) t)`,
        addrRequest: { at: now, status: "done", memberIds: [], convId, text, change, byWai: true, doneAt: now, doneBy: "Wai" },
      }).where(eq(orders.id, o.id));
      const full = [next.address1, next.address2, next.city, next.pincode].filter(Boolean).join(", ");
      return { order: o.shopifyOrderName ?? o.id, changed: true, newAddress: full, tell: "Address saved on the order. If they were about to confirm, call confirm_order now (it sends the summary); otherwise tell them in one line it's updated." };
    }
  }
  const [mgrs, caller] = await Promise.all([managersFor(store), callerFor(store, o)]);
  const memberIds = [...new Set([...mgrs, ...(caller ? [caller] : [])])];
  const now = new Date().toISOString();
  await db.update(orders).set({
    addrRequest: { at: now, status: "open", memberIds, convId, text, change, ...(map ? { map } : {}) },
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
