// Delivery complaints from WhatsApp, made easy for the delivery manager.
// Wai notices a delivery problem on a shipped order (rider didn't call / didn't come, fake NDR, wants it today, angry,
// wants to cancel…) and calls delivery_issue: a card with Wai's summary and a ready courier ticket in professional
// English (split into parts of up to 300 characters, Delhivery's limit) goes to the store's delivery manager:
//   the order's delivery-day caller → anyone with delivery-day calls → an Administrator → the store owner.
// Their phone gets an alert at once. When they copy the ticket, Wai tells the customer the complaint is filed.
// Not acted on within 30 working minutes (9 am – 7 pm): the store owner gets an alert too.
// The customer is never told a name: only "hamare delivery manager".
import { and, asc, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { db, deliveryIssues, orders, stores, teamMembers, waMessages, type Store } from "~/db.server";
import { ofdCallersFor } from "./ofd-calls.server";
import { sendReply } from "./inbox.server";
import { pushToPeople } from "./push.server";
import { formatINR } from "./pricing";
import { SHIP_STATUS_LABELS, type ShipStatus } from "./rto-shield";

export const ISSUE_KINDS: Record<string, string> = {
  no_call: "Rider didn't call",
  not_delivered: "Not delivered yet",
  fake_ndr: "Fake failed delivery",
  wants_today: "Wants it today",
  address: "Address / phone problem",
  delay: "Late delivery",
  wants_cancel: "Wants to cancel",
  reschedule: "Wants another day",
  stop_rto: "Wants it: stop the return",
  other: "Delivery problem",
};

const START_H = 9, END_H = 19, SLA_MIN = 30;
const istHour = (d: Date) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "numeric", hour12: false }).format(d)) % 24;
export const inWorkingHours = (d = new Date()) => { const h = istHour(d); return h >= START_H && h < END_H; };
/** 30 working minutes from now (outside 9–7: 9:30 am the next working morning). */
function dueFrom(now = new Date()) {
  if (inWorkingHours(now)) return new Date(now.getTime() + SLA_MIN * 60_000);
  const ist = new Date(now.getTime() + 5.5 * 3600_000);
  const day = istHour(now) >= END_H ? new Date(ist.getTime() + 86400_000) : ist;
  const ymd = day.toISOString().slice(0, 10);
  return new Date(`${ymd}T${String(START_H).padStart(2, "0")}:${String(SLA_MIN).padStart(2, "0")}:00+05:30`);
}

/** Who handles delivery complaints on this order: its delivery-day caller, anyone doing delivery-day calls, an Administrator, else the owner (null). */
export async function deliveryManagerFor(store: Pick<Store, "id" | "ownerId">, assigned: number | null) {
  const ofd = await ofdCallersFor(store);
  if (assigned && ofd.some((m) => m.id === assigned)) return assigned;
  if (ofd.length) return ofd[0].id;
  if (!store.ownerId) return null;
  const admins = await db.select({ id: teamMembers.id, storeIds: teamMembers.storeIds, expiresAt: teamMembers.expiresAt }).from(teamMembers)
    .where(and(eq(teamMembers.scope, "owner"), eq(teamMembers.ownerId, store.ownerId), eq(teamMembers.active, true), eq(teamMembers.role, "admin"))).orderBy(asc(teamMembers.id));
  return admins.find((m) => (!m.storeIds || m.storeIds.includes(store.id)) && (!m.expiresAt || m.expiresAt > new Date()))?.id ?? null;
}

/** "Text … text" → parts of at most 300 characters (Delhivery's ticket box), split at sentences, numbered when more than one. */
export function ticketParts(text: string, max = 300) {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return [clean];
  const room = max - 6; // "(1/3) "
  const chunks: string[] = [];
  for (const sen of clean.match(/[^.!?]+[.!?]*/g) ?? [clean]) {
    let t = sen.trim();
    while (t.length > room) { const cut = t.lastIndexOf(" ", room); const at = cut > 40 ? cut : room; chunks.push(t.slice(0, at).trim()); t = t.slice(at).trim(); }
    if (t) chunks.push(t);
  }
  const parts: string[] = [];
  for (const ch of chunks) {
    if (parts.length && (parts[parts.length - 1] + " " + ch).length <= room) parts[parts.length - 1] += " " + ch;
    else parts.push(ch);
  }
  return parts.map((p, i) => `(${i + 1}/${parts.length}) ${p}`);
}

/**
 * The delivery manager only deals with parcels at the customer's door: out for delivery, a failed delivery (NDR) in
 * the last few days, or going back after one. A parcel still in transit is Wai's own job (no ticket, no alert).
 */
export function atDoor(o: { shipStatus?: string | null; rtoStartedAt?: Date | null; shipStatusAt?: Date | null }) {
  // The parcel's status right now: once it shows "in transit" again it is Wai's, whatever happened before.
  // Going back (RTO in transit): only while it can still be stopped (the first 48 hours, as Wai's last-chance message)
  if (o.shipStatus === "rto_transit") {
    const at = o.rtoStartedAt ?? o.shipStatusAt;
    return !at || Date.now() - at.getTime() < RTO_SAVE_HOURS * 3600_000;
  }
  return o.shipStatus === "out_for_delivery" || o.shipStatus === "ndr";
}
export const RTO_SAVE_HOURS = 48;
/** The same rule in SQL. */
/** Delivered or going back in the last 7 days: shown under Solved / Failed in the notifications. */
export const finishedSql = () => sql`(${orders.shipStatus} in ('delivered','rto_transit','rto','returned') and coalesce(${orders.shipStatusAt}, ${orders.deliveredAt}, now()) > now() - interval '7 days')`;
export const atDoorSql = () => sql`(${orders.shipStatus} in ('out_for_delivery','ndr') or (${orders.shipStatus} = 'rto_transit' and coalesce(${orders.rtoStartedAt}, ${orders.shipStatusAt}, now()) > now() - interval '48 hours'))`;
const IN_TRANSIT = "This parcel is still IN TRANSIT (not out for delivery yet), so it is not a complaint for the delivery manager: nothing was sent to anyone. Handle it yourself as GETTING A PARCEL DELIVERED / IN TRANSIT says: use expectedDelivery from ORDERS, be warm and patient, and never promise a date.";

const digits = (s: string | null | undefined) => String(s ?? "").replace(/\D/g, "").slice(-10);

/** Wai: the customer has a delivery problem on a shipped order. Opens (or updates) the card and alerts the delivery manager. */
export async function reportDeliveryIssue(store: Store, conv: { id: number; phone: string }, input: { order?: string; kind?: string; summary?: string; wants?: string; angry?: boolean; ticket?: string }) {
  const rows = (await db.select().from(orders).where(and(eq(orders.storeId, store.id), sql`right(regexp_replace(${orders.customer}->>'phone', '\\D', '', 'g'), 10) = ${digits(conv.phone)}`))
    .orderBy(desc(orders.createdAt)).limit(6)).filter((o) => o.awb && !o.deliveredAt && !o.cancelledAt && !["rto", "returned", "cancelled", "delivered"].includes(o.shipStatus ?? ""));
  const n = String(input.order ?? "").replace(/[^0-9A-Za-z]/g, "");
  const o = (n && rows.find((x) => (x.shopifyOrderName ?? "").replace(/[^0-9A-Za-z]/g, "") === n)) || rows[0];
  if (!o) return { error: "No order of this customer is with the courier right now. If it's about another problem, use handoff." };
  if (!atDoor(o)) return { inTransit: true, note: IN_TRANSIT };
  const kind = ISSUE_KINDS[String(input.kind)] ? String(input.kind) : "other";
  // The courier's fault, not the customer's: a "cancel" they said earlier no longer counts against them
  if ((kind === "fake_ndr" || kind === "no_call" || kind === "stop_rto") && o.selfCancel) await db.update(orders).set({ selfCancel: null }).where(eq(orders.id, o.id));
  const name = o.shopifyOrderName ?? `#${o.id.slice(-6).toUpperCase()}`;
  const c = o.customer;
  const head = `Complaint for AWB ${o.awb} (order ${name.replace(/^#/, "")}).`;
  const contact = ` Customer: ${[c.firstName, c.lastName].filter(Boolean).join(" ")}, mobile ${digits(c.phone)} (reachable), ${[c.address1, c.city, c.pincode].filter(Boolean).join(", ")}.`;
  const ticket = ticketParts(`${head} ${String(input.ticket ?? "").trim()}${contact}`);
  const summary = String(input.summary ?? "").trim().slice(0, 500);
  const wants = String(input.wants ?? "").trim().slice(0, 200);

  const [open] = await db.select().from(deliveryIssues).where(and(eq(deliveryIssues.storeId, store.id), eq(deliveryIssues.orderId, o.id), inArray(deliveryIssues.status, ["open", "ticket"]))).limit(1);
  const working = inWorkingHours();
  const promise = working
    ? "Hamare delivery manager ko aapki shikayat bhej di gayi hai. Wo 30 minute ke andar courier company se baat karke aapke order par kaam shuru kar denge."
    : "Hamare delivery manager ko aapki shikayat bhej di gayi hai. Kal subah 9 baje ke baad sabse pehle aapke order par courier company se baat ki jayegi.";
  if (open) {
    await db.update(deliveryIssues).set({
      summary: summary || open.summary, wants: wants || open.wants, angry: open.angry || Boolean(input.angry), kind,
      ticket: input.ticket ? ticket : open.ticket, updatedAt: new Date(),
    }).where(eq(deliveryIssues.id, open.id));
    return { ok: true, already: true, tell: open.status === "ticket" ? "The complaint is already filed with the courier. Reassure them, the delivery manager is on it; don't promise a time." : promise, never: "Never tell any team member's name." };
  }
  const memberId = await deliveryManagerFor(store, o.ofdAssignedTo);
  const [row] = await db.insert(deliveryIssues).values({
    storeId: store.id, orderId: o.id, convId: conv.id, memberId, kind, summary, wants, angry: Boolean(input.angry), ticket, dueAt: dueFrom(),
  }).returning();
  if (store.ownerId) {
    await pushToPeople(store.ownerId, memberId, {
      title: `${num(name)} · ${c.city ?? ""} · ${ISSUE_KINDS[kind]} · ${formatINR(o.total)}${o.paymentMethod === "cod" ? " COD" : ""}`,
      body: `${summary || ISSUE_KINDS[kind]}${input.angry ? " · Customer is angry" : ""}`.slice(0, 240),
      link: "/dashboard/calls", tag: `di${row.id}`,
    }).catch(() => 0);
  }
  console.log(`[delivery-issue] store ${store.id} ${name}: ${kind} → ${memberId ? `member ${memberId}` : "owner"}`);
  return { ok: true, tell: promise, never: "Never tell any team member's name: say 'hamare delivery manager'. Don't hand the chat off; keep helping them." };
}
const num = (name: string) => name.replace(/^#/, "");

/**
 * Not a complaint, so no courier ticket: the customer of a parcel with the courier says they have no money right now,
 * or wants it delivered more than 3 days later. Wai keeps convincing them; the delivery manager just gets an alert.
 */
export async function deliveryNote(store: Store, conv: { id: number; phone: string }, input: { order?: string; kind?: string; said?: string; date?: string }) {
  const rows = (await db.select().from(orders).where(and(eq(orders.storeId, store.id), sql`right(regexp_replace(${orders.customer}->>'phone', '\\D', '', 'g'), 10) = ${digits(conv.phone)}`))
    .orderBy(desc(orders.createdAt)).limit(6)).filter((o) => o.awb && !o.deliveredAt && !o.cancelledAt && !["rto", "returned", "cancelled", "delivered"].includes(o.shipStatus ?? ""));
  const n = String(input.order ?? "").replace(/[^0-9A-Za-z]/g, "");
  const o = (n && rows.find((x) => (x.shopifyOrderName ?? "").replace(/[^0-9A-Za-z]/g, "") === n)) || rows[0];
  if (!o) return { error: "No order of this customer is with the courier right now." };
  if (!atDoor(o)) return { inTransit: true, note: IN_TRANSIT };
  const kind = input.kind === "later_date" ? "later_date" : input.kind === "refused" ? "refused" : "no_money";
  const said = String(input.said ?? "").trim().slice(0, 300);
  const date = String(input.date ?? "").trim().slice(0, 40) || undefined;
  const same = o.waiFlag && o.waiFlag.kind === kind && !o.waiFlag.seen;
  await db.update(orders).set({ waiFlag: { kind, said, ...(date ? { date } : {}), at: same ? o.waiFlag!.at : new Date().toISOString() } }).where(eq(orders.id, o.id));
  const name = o.shopifyOrderName ?? `#${o.id.slice(-6).toUpperCase()}`;
  if (!same && store.ownerId) {
    const memberId = await deliveryManagerFor(store, o.ofdAssignedTo);
    await pushToPeople(store.ownerId, memberId, {
      title: `${num(name)} · ${o.customer.city ?? ""} · ${kind === "refused" ? "Customer wants to cancel" : kind === "no_money" ? "No money right now" : `Wants delivery later${date ? ` (${date})` : ""}`} · ${formatINR(o.total)}${o.paymentMethod === "cod" ? " COD" : ""}`,
      body: (said || (kind === "refused" ? "Customer ne khud parcel cancel karne ko kaha." : kind === "no_money" ? "Customer ne kaha abhi paise nahi hain." : "Customer 3 din ke baad delivery maang raha hai.")) + (kind === "refused" ? " Wai ne samjhaya, nahi maane." : " Wai samjha raha hai."),
      link: "/dashboard/calls?mode=alerts", tag: `wf${o.id}`,
    }).catch(() => 0);
  }
  console.log(`[delivery-note] store ${store.id} ${name}: ${kind}${date ? ` ${date}` : ""}`);
  return { ok: true, note: "The delivery manager has been told (no ticket). Keep convincing them politely as your instructions say. Never tell any team member's name." };
}

/**
 * After Wai tried (twice) to keep it, the customer still says in their own words to cancel an order that already
 * shipped. Remembered on the order: if it then goes back (RTO), their next Cash on Delivery order costs ₹100 more.
 * At the door (out for delivery / NDR) the delivery manager also gets an alert (no ticket); in transit nobody does.
 */
export async function refuseParcel(store: Store, conv: { id: number; phone: string }, input: { order?: string; said?: string }) {
  const rows = (await db.select().from(orders).where(and(eq(orders.storeId, store.id), sql`right(regexp_replace(${orders.customer}->>'phone', '\\D', '', 'g'), 10) = ${digits(conv.phone)}`))
    .orderBy(desc(orders.createdAt)).limit(6)).filter((o) => (o.awb || o.courierRef) && !o.deliveredAt && !o.cancelledAt && !["rto", "returned", "cancelled", "delivered"].includes(o.shipStatus ?? ""));
  const n = String(input.order ?? "").replace(/[^0-9A-Za-z]/g, "");
  const o = (n && rows.find((x) => (x.shopifyOrderName ?? "").replace(/[^0-9A-Za-z]/g, "") === n)) || rows[0];
  if (!o) return { error: "No order of this customer is with the courier right now." };
  const said = String(input.said ?? "").trim().slice(0, 300);
  await db.update(orders).set({ selfCancel: { at: new Date().toISOString(), said } }).where(eq(orders.id, o.id));
  console.log(`[delivery-note] store ${store.id} ${o.shopifyOrderName ?? o.id}: the customer asked to cancel after shipping`);
  if (atDoor(o)) await deliveryNote(store, conv, { order: o.shopifyOrderName ?? "", kind: "refused", said });
  return { ok: true, tell: "Say politely, e.g. 'Theek hai sir, aapki baat note kar li gayi hai.' Don't argue more, don't tell them to refuse the parcel, and never say a team member's name." };
}

/** The delivery manager copied the ticket: Wai tells the customer at once that the complaint is filed. */
export async function ticketCopied(store: Store, id: number, by: string) {
  const [i] = await db.select().from(deliveryIssues).where(and(eq(deliveryIssues.id, id), eq(deliveryIssues.storeId, store.id))).limit(1);
  if (!i) return { error: "Not found" };
  if (i.status !== "open") return { ok: "Copied." };
  await db.update(deliveryIssues).set({ status: "ticket", ticketAt: new Date(), ticketBy: by, updatedAt: new Date() }).where(eq(deliveryIssues.id, i.id));
  const [o] = await db.select({ name: orders.shopifyOrderName }).from(orders).where(eq(orders.id, i.orderId)).limit(1);
  if (i.convId) {
    const text = `Sir, hamare delivery manager ne courier company mein aapke order ${num(o?.name ?? "")} ki complaint darj kar di hai 🙏 Courier team ab aapse sampark karke delivery karegi. Jaise hi koi update aayega, hum aapko yahin batayenge.`;
    const r = await sendReply(store, i.convId, text, "Wai").catch(() => null);
    if (!r?.ok) console.log(`[delivery-issue] ${i.id}: couldn't tell the customer (${r && !r.ok ? r.error : "error"})`);
  }
  return { ok: "Copied. Paste it in Delhivery. The customer has been told the complaint is filed." };
}

export async function closeIssue(store: Store, id: number, by: string) {
  await db.update(deliveryIssues).set({ status: "done", doneAt: new Date(), doneBy: by, updatedAt: new Date() })
    .where(and(eq(deliveryIssues.id, id), eq(deliveryIssues.storeId, store.id)));
  return { ok: "Closed." };
}

/** Cards for the Calls page: a delivery manager sees theirs, a manager / owner sees all. */
export async function issueBoard(store: Store, me: number | null, withFinished = false) {
  const rows = await db.select({ i: deliveryIssues, name: orders.shopifyOrderName, customer: orders.customer, total: orders.total, method: orders.paymentMethod, awb: orders.awb, ship: orders.shipStatus, ndrReason: orders.ndrReason, attempts: orders.ofdAttempts, rtoStartedAt: orders.rtoStartedAt, shipStatusAt: orders.shipStatusAt })
    .from(deliveryIssues).innerJoin(orders, eq(orders.id, deliveryIssues.orderId))
    .where(and(eq(deliveryIssues.storeId, store.id), inArray(deliveryIssues.status, ["open", "ticket"]), me != null ? eq(deliveryIssues.memberId, me) : undefined))
    .orderBy(asc(deliveryIssues.createdAt)).limit(100);
  // A complaint on a parcel still in transit waits (Wai handles the customer) until it is out for delivery / NDR
  const finished = (r: { ship: string | null; shipStatusAt: Date | null }) => withFinished && ["delivered", "rto_transit", "rto", "returned"].includes(r.ship ?? "") && (!r.shipStatusAt || r.shipStatusAt > new Date(Date.now() - 7 * 86400_000));
  return rows.filter((r) => atDoor({ shipStatus: r.ship, rtoStartedAt: r.rtoStartedAt, shipStatusAt: r.shipStatusAt }) || finished(r)).map(({ i, ...o }) => ({
    id: i.id, orderId: i.orderId, convId: i.convId, kind: ISSUE_KINDS[i.kind] ?? i.kind, summary: i.summary, wants: i.wants, angry: i.angry, ticket: i.ticket,
    status: i.status, at: i.createdAt.toISOString(), dueAt: i.dueAt?.toISOString() ?? null, late: i.status === "open" && !!i.dueAt && i.dueAt < new Date(), ticketBy: i.ticketBy,
    name: o.name ?? `#${i.orderId.slice(-6).toUpperCase()}`, customer: [o.customer.firstName, o.customer.lastName].filter(Boolean).join(" "), phone: digits(o.customer.phone),
    city: o.customer.city ?? "", pin: o.customer.pincode ?? "", total: o.total, cod: o.method === "cod", awb: o.awb, ship: o.ship, ndrReason: o.ndrReason, attempts: o.attempts ?? 0,
  }));
}

export async function issueCount(storeId: number, me: number | null) {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(deliveryIssues).innerJoin(orders, eq(orders.id, deliveryIssues.orderId))
    .where(and(eq(deliveryIssues.storeId, storeId), eq(deliveryIssues.status, "open"), me != null ? eq(deliveryIssues.memberId, me) : undefined,
      atDoorSql()));
  return Number(r?.n ?? 0);
}

/** Every 5 minutes: complaints nobody acted on within 30 working minutes go up to the store owner. */
async function escalate() {
  const late = await db.select().from(deliveryIssues).where(and(eq(deliveryIssues.status, "open"), isNull(deliveryIssues.escalatedAt), lt(deliveryIssues.dueAt, new Date()))).limit(50);
  if (!late.length || !inWorkingHours()) return;
  for (const i of late) {
    await db.update(deliveryIssues).set({ escalatedAt: new Date() }).where(eq(deliveryIssues.id, i.id));
    const [s] = await db.select({ ownerId: stores.ownerId, name: stores.name }).from(stores).where(eq(stores.id, i.storeId)).limit(1);
    const [o] = await db.select({ name: orders.shopifyOrderName, customer: orders.customer, shipStatus: orders.shipStatus, rtoStartedAt: orders.rtoStartedAt, shipStatusAt: orders.shipStatusAt }).from(orders).where(eq(orders.id, i.orderId)).limit(1);
    if (!s?.ownerId || !o || !atDoor(o)) continue;
    if (i.memberId == null) continue; // already the owner's
    await pushToPeople(s.ownerId, null, {
      title: `${num(o?.name ?? "")} · No action for 30 min · ${ISSUE_KINDS[i.kind] ?? "Delivery problem"}`,
      body: `${s.name}: ${i.summary || "Customer complained about the delivery"}`.slice(0, 240), link: "/dashboard/calls", tag: `de${i.id}`,
    }).catch(() => 0);
    console.log(`[delivery-issue] ${i.id}: escalated to the owner`);
  }
}

let started = false;
/** Serious case: the customer told Wai they HAVE the parcel, and the courier then marked it a failed delivery (NDR) or started
 *  sending it back. Wai mails the courier's NDR team once, by AWB (no ticket needed). Out for delivery alone never mails. */
async function mailReceivedButNdr() {
  const { mailConnected, ndrMailsFor, sendNdrMail } = await import("./mail.server");
  const rows = await db.select({ id: orders.id, storeId: orders.storeId, name: orders.shopifyOrderName, awb: orders.awb }).from(orders)
    .where(and(sql`${orders.waiFlag}->>'kind' = 'received'`, inArray(orders.shipStatus, ["ndr", "rto_transit"]), sql`${orders.awb} is not null`,
      isNull(orders.cancelledAt), sql`(${orders.waiFlag}->>'at')::timestamptz > now() - interval '10 days'`)).limit(30);
  for (const o of rows) {
    const [store] = await db.select().from(stores).where(eq(stores.id, o.storeId)).limit(1);
    if (!store || !mailConnected(store) || !store.mailbox?.ndrTo) continue;
    const sent = (await ndrMailsFor(store.id, [o.id])).get(o.id);
    if (sent?.level1) continue; // already mailed (by Wai or the team)
    const r = await sendNdrMail(store, o.id, 1, "", "Wai", "The customer has already received this parcel (they told us on WhatsApp), but it is marked as not delivered. Please mark it Delivered and stop the return (RTO).", true, true);
    console.log(`[delivery-issue] store ${store.id} ${o.name ?? o.id}: customer has it but courier shows NDR/RTO → ${"ok" in r ? `mailed the courier (AWB ${o.awb})` : `mail not sent: ${r.error}`}`);
  }
}

export function startIssueWatcher() {
  if (started) return;
  started = true;
  setInterval(() => void escalate().catch((e) => console.error("[delivery-issue] escalate", e instanceof Error ? e.message : e)), 5 * 60_000).unref?.();
  setInterval(() => void mailReceivedButNdr().catch((e) => console.error("[delivery-issue] received mail", e instanceof Error ? e.message : e)), 10 * 60_000).unref?.();
}

/**
 * Out for delivery: the customer gave Wai the delivery boy's number and / or sent a screenshot (of his call, SMS or
 * the courier's message). Kept on the order and sent to the delivery manager, who sees it in the Wai alerts.
 */
export async function deliveryBoy(store: Store, conv: { id: number; phone: string }, input: { order?: string; phone?: string; screenshot?: boolean; said?: string }) {
  const rows = (await db.select().from(orders).where(and(eq(orders.storeId, store.id), sql`right(regexp_replace(${orders.customer}->>'phone', '\\D', '', 'g'), 10) = ${digits(conv.phone)}`))
    .orderBy(desc(orders.createdAt)).limit(6)).filter((o) => (o.awb || o.courierRef) && !o.deliveredAt && !o.cancelledAt && !["rto", "returned", "cancelled", "delivered"].includes(o.shipStatus ?? ""));
  const n = String(input.order ?? "").replace(/[^0-9A-Za-z]/g, "");
  const o = (n && rows.find((x) => (x.shopifyOrderName ?? "").replace(/[^0-9A-Za-z]/g, "") === n)) || rows.find((x) => atDoor(x)) || rows[0];
  if (!o) return { error: "No order of this customer is with the courier right now." };
  const raw = String(input.phone ?? "").replace(/\D/g, "").replace(/^(91|0)(?=\d{10}$)/, "");
  const phone = /^\d{10}$/.test(raw) ? raw : undefined;
  // Photos the customer sent in this chat in the last 3 hours
  const shots = input.screenshot
    ? (await db.select({ id: waMessages.id }).from(waMessages).where(and(eq(waMessages.conversationId, conv.id), eq(waMessages.direction, "in"),
        sql`${waMessages.media}->>'type' = 'image'`, sql`${waMessages.createdAt} > now() - interval '3 hours'`)).orderBy(desc(waMessages.id)).limit(4)).map((m) => m.id)
    : [];
  if (!phone && !shots.length) return { error: "No 10-digit number and no photo found. Ask them to type the number or send the screenshot." };
  const prev = o.deliveryBoy;
  const merged = {
    phone: phone ?? prev?.phone, shots: [...new Set([...(prev?.shots ?? []), ...shots])].slice(-6),
    said: String(input.said ?? "").trim().slice(0, 200) || prev?.said, at: new Date().toISOString(), seen: false,
  };
  await db.update(orders).set({ deliveryBoy: merged }).where(eq(orders.id, o.id));
  const name = o.shopifyOrderName ?? `#${o.id.slice(-6).toUpperCase()}`;
  if (store.ownerId) {
    const memberId = await deliveryManagerFor(store, o.ofdAssignedTo);
    await pushToPeople(store.ownerId, memberId, {
      title: `🛵 ${num(name)} · ${o.customer.city ?? ""} · Delivery boy ${merged.phone ? merged.phone : "screenshot"}`,
      body: `${merged.phone ? `Delivery boy number: ${merged.phone}` : ""}${merged.phone && shots.length ? " · " : ""}${shots.length ? `${shots.length} screenshot` : ""}${merged.said ? ` · ${merged.said}` : ""}`.slice(0, 240),
      link: "/dashboard/calls?mode=alerts", tag: `db${o.id}`,
    }).catch(() => 0);
  }
  console.log(`[delivery-boy] store ${store.id} ${name}: ${merged.phone ?? "-"} · ${shots.length} shot(s)`);
  return { ok: true, tell: "Thank them in one short line, e.g. 'Shukriya! Hamare delivery manager delivery boy se baat karke aapka parcel jaldi pahunchwa denge.' Never share any team member's name." };
}

/**
 * Wai: a customer complains about the PRODUCT (return, wrong item, damaged, colour / size change, not working…), which
 * only happens once they have it, but the courier doesn't show it Delivered (in transit, out for delivery, NDR, going back).
 * The customer said yes, they got it: an emergency. Noted on the order, and the delivery manager, the store owner and the
 * store's administrators get an alert right away, so the team gets the courier to mark it Delivered (it mustn't go RTO).
 * Called again when the customer sends the photos (outer parcel with label, the product, label close-up).
 */
export async function parcelReceived(store: Store, conv: { id: number; phone: string }, input: { order?: string; said?: string; photos?: boolean }) {
  const rows = (await db.select().from(orders).where(and(eq(orders.storeId, store.id), sql`right(regexp_replace(${orders.customer}->>'phone', '\\D', '', 'g'), 10) = ${digits(conv.phone)}`))
    .orderBy(desc(orders.createdAt)).limit(6)).filter((o) => (o.awb || o.courierRef) && !o.cancelledAt);
  const n = String(input.order ?? "").replace(/[^0-9A-Za-z]/g, "");
  const o = (n && rows.find((x) => (x.shopifyOrderName ?? "").replace(/[^0-9A-Za-z]/g, "") === n))
    || rows.find((x) => !x.deliveredAt && x.shipStatus !== "delivered") || rows[0];
  if (!o) return { error: "This customer has no order that was shipped. Handle the complaint as your other instructions say." };
  if (o.deliveredAt || o.shipStatus === "delivered") return { delivered: true, note: "This order IS marked Delivered, so nothing is wrong with the courier status. Handle the complaint as your other instructions say (return / replacement / damaged product)." };
  const status = (o.shipStatus ? SHIP_STATUS_LABELS[o.shipStatus as ShipStatus] ?? o.shipStatus : "With the courier");
  const shots = input.photos
    ? (await db.select({ id: waMessages.id }).from(waMessages).where(and(eq(waMessages.conversationId, conv.id), eq(waMessages.direction, "in"),
        sql`${waMessages.media}->>'type' = 'image'`, sql`${waMessages.createdAt} > now() - interval '6 hours'`)).limit(10)).length
    : 0;
  const prev = o.waiFlag?.kind === "received" && !o.waiFlag.seen ? o.waiFlag : null;
  const said = String(input.said ?? "").trim().slice(0, 300) || prev?.said || "";
  const allShots = Math.max(shots, prev?.shots ?? 0);
  await db.update(orders).set({ waiFlag: { kind: "received", said, status, at: prev?.at ?? new Date().toISOString(), shots: allShots } }).where(eq(orders.id, o.id));
  const name = o.shopifyOrderName ?? `#${o.id.slice(-6).toUpperCase()}`;
  // Alert on the first report, and again when the photos come in
  if ((!prev || (shots > 0 && shots > (prev.shots ?? 0))) && store.ownerId) {
    const people = new Set<number | null>([null]); // the store owner
    const ofd = await ofdCallersFor(store);
    const mgr = o.ofdAssignedTo && ofd.some((m) => m.id === o.ofdAssignedTo) ? o.ofdAssignedTo : ofd[0]?.id;
    if (mgr) people.add(mgr); // the delivery (OFD) manager
    const admins = await db.select({ id: teamMembers.id, storeIds: teamMembers.storeIds, expiresAt: teamMembers.expiresAt }).from(teamMembers)
      .where(and(eq(teamMembers.scope, "owner"), eq(teamMembers.ownerId, store.ownerId), eq(teamMembers.active, true), eq(teamMembers.role, "admin")));
    for (const a of admins) if ((!a.storeIds || a.storeIds.includes(store.id)) && (!a.expiresAt || a.expiresAt > new Date())) people.add(a.id);
    const push = prev
      ? { title: `🚨 ${num(name)} · ${allShots} photo${allShots === 1 ? "" : "s"} aayi · courier par abhi ${status}`, body: `Customer ne parcel ki photos bhej di hain (chat mein dekho). Courier se turant Delivered mark karwao.` }
      : { title: `🚨 ${num(name)} · ${o.customer.city ?? ""} · Parcel mil gaya, courier par abhi ${status}`, body: `${said ? `${said} · ` : ""}Customer kehta hai parcel mil gaya. Turant courier ko mail karke Delivered mark karwao, warna RTO ho jayega.`.slice(0, 240) };
    for (const m of people) await pushToPeople(store.ownerId, m, { ...push, link: "/dashboard/calls?mode=alerts", tag: `rcv${o.id}` }).catch(() => 0);
  }
  console.log(`[delivery-note] store ${store.id} ${name}: customer has the parcel, courier shows ${status} (${allShots} photo(s))`);
  return allShots
    ? { ok: true, tell: "Thank them for the photos in one short line, e.g. 'Shukriya! Photos mil gayi hain.' Don't promise any date: the 3 working days message goes out by itself. Never say a team member's name." }
    : { ok: true, tell: "Also call product_issue now if you haven't, and ask for the 3 photos in the words PRODUCT COMPLAINT gives ('Aap chinta na karein…'). Never say a team member's name." };
}
