// Wai helps the calling team and the delivery manager on WhatsApp:
//  • a customer who chats and clearly wants their order: Wai confirms it itself (tag "Confirmed by Wai"), no caller needed
//  • the caller couldn't reach them (Not reachable / No incoming / Switched off / Busy): Wai messages them and confirms
//    or cancels from their reply; no reply in 24 h → back to the caller's follow-up
//  • the caller was told it's a wrong number: the order is cancelled and Wai asks once whether they ordered it
//  • the call-back time of a follow-up comes: the caller gets an alert and Wai reminds the customer (confirm here, or
//    "executive se baat karni hai" → the caller gets an alert)
//  • a failed delivery (NDR) or a parcel going back (RTO): Wai asks what happened / whether they still want it
//  • after 4 pm, a parcel out for delivery and still not delivered: Wai asks whether it came
// First messages go in the open chat (24 h) as text; otherwise as an approved template (no buttons: they just reply).
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { db, orderCallEvents, orders, stores, waConversations, waMessages, type ConvAi, type Order, type Store, type WaiCall } from "~/db.server";
import { aiModel, aiReady } from "./ai.server";
import { deliveryWindow } from "./delivery-window";
import { logOutbound, sendGrowpefy, sendReply, windowOpen } from "./inbox.server";
import { pushToPeople } from "./push.server";
import { waApproved } from "./rto.server";
import { storePath } from "./store-code";
import { sendOwnTemplate, usesOwnNumber } from "./store-wa.server";
import { extraDefs, GP_LANG, GP_T, gpTemplateApproved, OWN_T, ownTemplateApproved, type ExtraKey } from "./wa-gp-templates.server";
import { ownConnected } from "./wa-own.server";

const WAI = "Wai";
export const WAI_TAG = "Confirmed by Wai";
/** Caller couldn't talk to the customer: Wai takes over on WhatsApp. */
export const NO_ANSWER: Record<string, string> = { not_reachable: "Not reachable", no_incoming: "No incoming calls", switched_off: "Switched off", busy: "Didn't pick up" };
export const WRONG_NUMBER = "Wrong number";

const IST = 330 * 60_000;
const istDay = (d: Date = new Date()) => new Date(d.getTime() + IST).toISOString().slice(0, 10);
const istMins = (d: Date = new Date()) => { const x = new Date(d.getTime() + IST); return x.getUTCHours() * 60 + x.getUTCMinutes(); };
const p10 = (raw: string | null | undefined) => String(raw ?? "").replace(/\D/g, "").slice(-10);
const samePhone = (p: string) => sql`right(regexp_replace(coalesce(${orders.customer}->>'phone', ''), '\\D', '', 'g'), 10) = ${p}`;
const nameOf = (o: Pick<Order, "shopifyOrderName" | "id">) => o.shopifyOrderName ?? `#${o.id.slice(-6).toUpperCase()}`;
const first = (o: Pick<Order, "customer">) => (o.customer?.firstName || "").trim().split(/\s+/)[0]?.slice(0, 40) || "Customer";
const who = (o: Pick<Order, "customer">) => [o.customer?.firstName, o.customer?.lastName].filter(Boolean).join(" ") || "Customer";
const stamp = (text: string, by = WAI) => JSON.stringify([{ at: new Date().toISOString(), by, text }]);
const shortProduct = (o: Pick<Order, "items">) => (o.items[0]?.title ?? "aapka product").split("|")[0].trim().slice(0, 60);

/** Wai is switched on and can send on this store (its own number, or Growpefy's once verified). */
async function waiOn(store: Store) {
  const { waAiActive } = await import("./wa-ai.server");
  return waAiActive(store);
}

async function convFor(storeId: number, phone: string) {
  const [c] = await db.select().from(waConversations).where(and(eq(waConversations.storeId, storeId), eq(waConversations.phone, phone))).limit(1);
  return c ?? null;
}

async function setReach(convId: number, reach: ConvAi["reach"]) {
  await db.update(waConversations).set({ ai: sql`coalesce(${waConversations.ai}, '{}'::jsonb) || ${JSON.stringify({ reach })}::jsonb` }).where(eq(waConversations.id, convId));
}

const text = (t: string) => ({ type: "text", text: t.replace(/[\n\t]+/g, " ").replace(/ {4,}/g, "   ").slice(0, 200) });

/**
 * Wai's first message about an order: as text when the chat is open, else the approved template.
 * `params` are the template's variables without the store name (Growpefy's number adds it).
 */
export async function reachOut(store: Store, o: Order, kind: WaiCall["kind"], chat: string, tpl: { key: ExtraKey; params: string[] }, reason?: string): Promise<{ sent: "chat" | "template" } | { error: string }> {
  const phone = p10(o.customer?.phone);
  if (!/^[6-9]\d{9}$/.test(phone)) return { error: "No valid mobile number on the order." };
  if (!(await waiOn(store))) return { error: "Wai isn't on for this store." };
  let conv = await convFor(store.id, phone);
  let sent: "chat" | "template" | null = null;
  let error = "";
  if (conv && windowOpen(conv.lastInboundAt)) {
    const r = await sendReply(store, conv.id, chat, WAI);
    if (r.ok) sent = "chat"; else error = r.error ?? "Couldn't send";
  }
  if (!sent) {
    const preview = `🤖 ${chat.split("\n")[0].slice(0, 160)}`;
    if (usesOwnNumber(store) && ownConnected(store.waOwn) && await ownTemplateApproved(store, OWN_T[tpl.key]).catch(() => false)) {
      const r = await sendOwnTemplate(store, phone, OWN_T[tpl.key], [{ type: "body", parameters: tpl.params.map(text) }]);
      if (r.id) { conv = await logOutbound(store.id, phone, { kind: "template", body: preview, waMessageId: r.id, orderId: o.id, name: who(o), sentBy: WAI, line: "own" }); sent = "template"; }
      else error = r.error ?? "Couldn't send";
    } else if (waApproved(store) && await gpTemplateApproved(GP_T[tpl.key]).catch(() => false)) {
      const r = await sendGrowpefy(store, phone, { type: "template", template: { name: GP_T[tpl.key], language: { code: GP_LANG }, components: [{ type: "body", parameters: [...tpl.params, store.name].map(text) }] } }, "wa_tracking", "Wai message");
      if (r.id) { conv = await logOutbound(store.id, phone, { kind: "template", body: preview, waMessageId: r.id, orderId: o.id, name: who(o), sentBy: WAI, line: "growpefy", chargedPaise: (r as { chargedPaise?: number }).chargedPaise ?? 0 }); sent = "template"; }
      else error = r.error ?? "Couldn't send";
    } else if (!error) error = "The chat is closed (no message from the customer in 24 h) and this message's WhatsApp template isn't approved by Meta yet.";
  }
  if (!sent) return { error: error || "Couldn't send" };
  if (conv) await setReach(conv.id, { orderId: o.id, order: nameOf(o).replace(/^#/, ""), kind, ...(reason ? { reason } : {}), at: new Date().toISOString() });
  console.log(`[wai-calls] store ${store.id} order ${nameOf(o)}: ${kind} sent (${sent})`);
  return { sent };
}

/** The 5 messages as the owner will see them (for the approval note). */
export const reachTemplates = () => extraDefs().map((d) => ({ name: d.name, text: d.text }));

// ---------------------------------------------------------------- calling team

/** Caller: Not reachable / No incoming / Switched off / Busy → Wai messages the customer; the order leaves the caller's list. */
export async function noAnswer(store: Store, orderId: string, me: number | null, by: string, reasonKey: string) {
  const reason = NO_ANSWER[reasonKey] ?? "Not reachable";
  const [o] = await db.select().from(orders).where(and(eq(orders.id, orderId), eq(orders.storeId, store.id))).limit(1);
  if (!o) return { error: "Order not found." };
  if (me !== null && o.assignedTo !== me) return { error: "This order is assigned to someone else." };
  if (!["paid", "cod_placed"].includes(o.status) || o.cancelledAt) return { error: "This order isn't open any more." };
  const now = new Date();
  const r = await reachOut(store, o, "nudge",
    `Namaste ${first(o)} ji 🙏 Aapke order ${nameOf(o)} (${shortProduct(o)}) ke liye humne aapko call kiya tha, par baat nahi ho payi.\n\nKya aap ye order confirm karte hain? Bas yahin "Haan" likh dijiye, taaki hum ise jaldi ship kar sakein.`,
    { key: "nudge", params: [first(o), nameOf(o)] }, reason);
  const resolveSkips = db.update(orderCallEvents).set({ resolvedAt: now }).where(and(eq(orderCallEvents.storeId, store.id), eq(orderCallEvents.orderId, o.id), eq(orderCallEvents.kind, "skip"), isNull(orderCallEvents.resolvedAt)));
  if ("error" in r) {
    // WhatsApp can't reach them right now: a normal follow-up in an hour, as before
    await db.update(orders).set({
      callStatus: "follow_up", callAt: now, callBy: by.slice(0, 120), followUpAt: new Date(now.getTime() + 3600_000), updatedAt: now,
      timeline: sql`${orders.timeline} || ${stamp(`${reason} on call. Follow-up in 1 hour (WhatsApp: ${r.error})`, by)}::jsonb`,
    }).where(eq(orders.id, o.id));
    await resolveSkips;
    return { ok: `${reason}: moved to Follow-up, call again in 1 hour. (Wai couldn't message: ${r.error})` };
  }
  const wc: WaiCall = { kind: "nudge", reason, at: now.toISOString(), memberId: me ?? o.assignedTo ?? null, by: by.slice(0, 80), sent: r.sent };
  await db.update(orders).set({
    callStatus: "wai", callAt: now, callBy: by.slice(0, 120), followUpAt: null, updatedAt: now, waiCall: wc,
    timeline: sql`${orders.timeline} || ${stamp(`${reason} on call. Wai messaged the customer on WhatsApp`, by)}::jsonb`,
  }).where(eq(orders.id, o.id));
  await resolveSkips;
  return { ok: `${reason}: Wai has messaged the customer on WhatsApp. If they don't reply in 24 hours, it comes back to your Follow-up.` };
}

/** After a caller cancels with "Wrong number": Wai asks once whether they ordered it. No reply → Wai never writes again. */
export async function wrongNumberCheck(store: Store, orderId: string, by: string) {
  const [o] = await db.select().from(orders).where(and(eq(orders.id, orderId), eq(orders.storeId, store.id))).limit(1);
  if (!o) return;
  const r = await reachOut(store, o, "wrong",
    `Namaste 🙏 Order ${nameOf(o)} ke liye humne is number par call kiya tha, par bataya gaya ki ye number order karne wale ka nahi hai.\n\nKya ye order aapne kiya tha? Agar haan, to yahin reply kar dijiye. Agar nahi, to is message ko ignore kar dein.`,
    { key: "wrong", params: [nameOf(o)] });
  const wc: WaiCall = { kind: "wrong", at: new Date().toISOString(), memberId: o.assignedTo ?? null, by: by.slice(0, 80), sent: "error" in r ? null : r.sent, ...("error" in r ? { error: r.error.slice(0, 200) } : {}) };
  await db.update(orders).set({ waiCall: wc, timeline: sql`${orders.timeline} || ${stamp("error" in r ? `Wrong number: Wai couldn't message (${r.error})` : "Wrong number: Wai asked on WhatsApp whether they placed this order")}::jsonb` }).where(eq(orders.id, o.id));
}

/** The customer's open orders (newest first) that still need a confirmation. */
async function openUnconfirmed(store: Store, phone: string) {
  const rows = await db.select().from(orders).where(and(eq(orders.storeId, store.id), samePhone(p10(phone)))).orderBy(desc(orders.createdAt)).limit(5);
  return rows.filter((o) => ["cod_placed", "paid"].includes(o.status) && !o.cancelledAt && !o.awb && !o.courierRef
    && (o.callStatus == null || o.callStatus === "follow_up" || o.callStatus === "wai"));
}
export const needsConfirm = (o: Pick<Order, "status" | "cancelledAt" | "awb" | "courierRef" | "callStatus" | "paymentMethod">) =>
  o.status === "cod_placed" && !o.cancelledAt && !o.awb && !o.courierRef && (o.callStatus == null || o.callStatus === "follow_up" || o.callStatus === "wai");

async function setConfirmAsk(convId: number, confirmAsk: ConvAi["confirmAsk"]) {
  await db.update(waConversations).set({ ai: sql`coalesce(${waConversations.ai}, '{}'::jsonb) || ${JSON.stringify({ confirmAsk })}::jsonb` }).where(eq(waConversations.id, convId));
}

/** Too short to deliver to (e.g. just a town name): Wai asks for the full address before confirming. */
export function addressTooShort(o: Pick<Order, "customer">) {
  const line = [o.customer?.address1, o.customer?.address2].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  const words = line.split(/[\s,]+/).filter((w) => w.length > 1).length;
  return line.length < 20 || words < 3;
}

const inr = (paise: number) => `₹${Math.round(paise / 100).toLocaleString("en-IN")}`;

/** The order summary Wai sends before confirming: product, price, the expected date, and the question (in bold). */
export function confirmAskText(o: Order) {
  const { min, max } = deliveryWindow(o.customer);
  const by = new Date(Date.now() + IST + (max + 1) * 86400_000);
  const date = by.toLocaleDateString("en-IN", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });
  const items = o.items.map((l) => `• ${l.title.split("|")[0].trim()}${l.variantTitle ? ` (${l.variantTitle})` : ""}${l.quantity > 1 ? ` × ${l.quantity}` : ""}`).join("\n");
  const pay = o.paymentMethod === "cod" ? "Cash on Delivery, parcel milne par dena hai" : "Online paid";
  return `Ji sir 🙏 Aapka order ye raha:
${items}
Total: *${inr(o.total)}* (${pay})

Delivery: ship hone ke baad ${min}–${max} din, yaani lagbhag *${date}* tak aapke paas pahunch jayega.
Zyadatar parcel is date se pehle hi pahunch jaate hain. Kabhi-kabhi thoda zyada samay lag sakta hai, par aisa bahut kam hota hai.

*Sir, to kya main ye order confirm karke ship kar sakta hun?*`;
}

const ADDRESS_ASK = (o: Order) => `Ji sir 🙏 Aapka order ${nameOf(o)} bhejne ke liye humein aapka poora address chahiye, taaki parcel aaram se aap tak pahunch sake.

Kripya ye likh dijiye: *makaan number, gali / mohalla, area aur koi paas ka landmark* (jaise mandir, school, dukaan).`;

/** Just "ok" (not a clear yes). */
const isOk = (t: string) => /^(ok+|okay|okey|oky|k+|ok+ (sir|ji|bhai|hai|h))$/i.test(t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim());

/** Sends the summary (or the address request) in the open chat and remembers it. */
async function sendAsk(store: Store, convId: number, o: Order, stage: "ask" | "addr") {
  const r = await sendReply(store, convId, stage === "addr" ? ADDRESS_ASK(o) : confirmAskText(o), WAI);
  if (r.ok) await setConfirmAsk(convId, { orderId: o.id, at: new Date().toISOString(), stage });
  return r;
}

/**
 * Wai's tool: the customer wants their order. Before confirming, Wai always sends the order summary (price, expected
 * date) with "Sir, to kya main ye order confirm karke ship kar sakta hun?". A typed yes then confirms it. A plain
 * "OK" gets one "OK se matlab confirm?"; a second "OK" leaves it to the caller. A too-short address is asked first.
 * A button tap never confirms.
 */
export async function confirmForCustomer(store: Store, conv: { id: number; phone: string; ai: ConvAi | null }, num: string, why: string) {
  const rows = await openUnconfirmed(store, conv.phone);
  const n = num.replace(/[^0-9A-Za-z]/g, "");
  const o = n ? rows.find((x) => (x.shopifyOrderName ?? "").replace(/[^0-9A-Za-z]/g, "") === n || x.id.slice(-6).toUpperCase() === n.slice(-6).toUpperCase()) : rows[0];
  if (!o) return { error: "No order of this customer is waiting for confirmation (it may already be confirmed or shipped). Just answer them." };
  const [last] = await db.select({ kind: waMessages.kind, body: waMessages.body }).from(waMessages)
    .where(and(eq(waMessages.conversationId, conv.id), eq(waMessages.direction, "in"))).orderBy(desc(waMessages.id)).limit(1);
  if (last?.kind !== "text") return { error: "Their last message isn't typed (a button tap can be a mistake). Ask them in words whether to confirm the order." };
  const ask = conv.ai?.confirmAsk?.orderId === o.id && Date.now() - Date.parse(conv.ai.confirmAsk.at) < 72 * 3600_000 ? conv.ai.confirmAsk : null;
  if (ask?.toCaller) return { error: "Don't confirm: our executive will call them. Tell them in one line that our team will call shortly to confirm." };
  if (addressTooShort(o)) {
    if (ask?.stage === "addr") return { error: "Their address is still too short. If they just gave it, call address_change with the full address first, then confirm_order again. Otherwise ask again for house number, gali/mohalla, area and a landmark." };
    const r = await sendAsk(store, conv.id, o, "addr");
    return r.ok ? { sent: true, tell: "The request for their full address was just sent. Reply with exactly [[quiet]]." } : { error: r.error ?? "Couldn't send" };
  }
  if (!ask || ask.stage !== "ask") {
    const r = await sendAsk(store, conv.id, o, "ask");
    return r.ok ? { sent: true, tell: "The order summary and the question 'confirm karke ship kar sakta hun?' were just sent. Reply with exactly [[quiet]]." } : { error: r.error ?? "Couldn't send" };
  }
  if (isOk(last.body)) {
    if (!ask.okAsked) {
      await setConfirmAsk(conv.id, { ...ask, okAsked: true });
      return { error: "They only wrote OK. Don't confirm yet. Ask exactly: 'Sir, kya *OK* se aapka matlab hai ki main aapka order confirm karke ship kar doon? Kripya *Haan* ya *Nahi* likh dijiye 🙏'" };
    }
    await setConfirmAsk(conv.id, { ...ask, toCaller: true });
    return { error: "They wrote OK again. Don't confirm. Tell them in one line that our team will call them shortly to confirm the order." };
  }
  const now = new Date();
  const tags = [...new Set([...(o.manualTags ?? []), WAI_TAG])];
  const wc = o.waiCall && o.callStatus === "wai" ? { ...o.waiCall, outcome: "confirmed" as const, repliedAt: now.toISOString() } : o.waiCall;
  // Wai's own confirmation: off every caller's list, and not in any caller's orders or incentive (assignedTo / callBy)
  const [done] = await db.update(orders).set({
    callStatus: "confirmed", callAt: now, callBy: WAI, confirmStatus: "confirmed", followUpAt: null, assignedTo: null, assignedAt: null,
    manualTags: tags, waiCall: wc, updatedAt: now,
    timeline: sql`${orders.timeline} || ${stamp(`Confirmed by Wai on WhatsApp: "${(why || last.body).slice(0, 160)}"`)}::jsonb`,
  }).where(and(eq(orders.id, o.id), eq(orders.storeId, store.id), isNull(orders.cancelledAt), isNull(orders.awb))).returning({ id: orders.id });
  if (!done) return { error: "Couldn't confirm it (it changed meanwhile). Just answer them." };
  await db.update(orderCallEvents).set({ resolvedAt: now }).where(and(eq(orderCallEvents.storeId, store.id), eq(orderCallEvents.orderId, o.id), eq(orderCallEvents.kind, "skip"), isNull(orderCallEvents.resolvedAt)));
  if (o.standInFor) await import("./cod.server").then((m) => m.recordOrderForCod(store.id, o.customer.phone, "cod")).catch(() => {});
  await setConfirmAsk(conv.id, null);
  if (conv.ai?.reach) await setReach(conv.id, null);
  void import("./auto-ship.server").then((m) => m.shipNowIfReady(store.id, o.id)).catch((e) => console.error("[wai-calls] ship", e));
  console.log(`[wai-calls] store ${store.id}: Wai confirmed ${nameOf(o)}`);
  return { confirmed: true, order: nameOf(o), tell: "Thank them warmly in one or two lines: the order is confirmed and will be shipped soon. No call needed." };
}

/**
 * Catch-up: customers who wrote to us in the last 24 hours (the chat is still open) about an order from the last
 * 3 days that no caller has confirmed yet (not called, or in follow-up / with Wai), where Wai hasn't asked yet:
 * Wai sends the summary and the confirm question (or asks for the full address first).
 */
async function catchUp(store: Store, now: Date) {
  const convs = await db.select().from(waConversations).where(and(eq(waConversations.storeId, store.id), gte(waConversations.lastInboundAt, new Date(now.getTime() - 23 * 3600_000)))).limit(200);
  let sent = 0;
  for (const c of convs) {
    if (sent >= 15) break;
    const ai = c.ai;
    if (ai?.blocked || (ai?.handoff && !ai.handoff.soft)) continue;
    if (c.line === "own" ? !ownConnected(store.waOwn) : !waApproved(store)) continue;
    const o = (await openUnconfirmed(store, c.phone)).find((x) => x.status === "cod_placed" && x.createdAt.getTime() > now.getTime() - 3 * 86400_000);
    if (!o || ai?.confirmAsk?.orderId === o.id) continue;
    // They typed something after placing it, and no person from the team replied in the last 6 hours
    const recent = await db.select({ dir: waMessages.direction, kind: waMessages.kind, by: waMessages.sentBy, at: waMessages.createdAt }).from(waMessages)
      .where(and(eq(waMessages.conversationId, c.id), gte(waMessages.createdAt, o.createdAt))).orderBy(desc(waMessages.id)).limit(40);
    if (!recent.some((m) => m.dir === "in" && m.kind === "text")) continue;
    if (recent.some((m) => m.dir === "out" && m.by && m.by !== WAI && m.at.getTime() > now.getTime() - 6 * 3600_000)) continue;
    const r = await sendAsk(store, c.id, o, addressTooShort(o) ? "addr" : "ask");
    if (r.ok) { sent++; console.log(`[wai-calls] store ${store.id} order ${nameOf(o)}: catch-up ${addressTooShort(o) ? "address" : "confirm"} question sent`); }
  }
}

/** Wai's tool: the customer wants to talk to a person about their order → the caller gets an alert right away. */
export async function requestCall(store: Store, conv: { id: number; phone: string; ai: ConvAi | null }, note: string) {
  const rows = await openUnconfirmed(store, conv.phone);
  const o = rows.find((x) => x.id === conv.ai?.reach?.orderId) ?? rows[0];
  if (!o) return { error: "No open order to call about. Call handoff (reason call) instead." };
  const now = new Date();
  const { callersFor } = await import("./calls.server");
  const team = await callersFor(store).catch(() => []);
  const fresh = team.filter((m) => !m.followOnly);
  const caller = team.find((m) => m.id === o.assignedTo)?.id ?? (fresh.length ? fresh[Math.floor(Math.random() * fresh.length)].id : null);
  const wc: WaiCall = { ...(o.waiCall ?? { kind: "followup", at: now.toISOString() }), outcome: "call_asked", wantsCall: note.slice(0, 200), repliedAt: now.toISOString() };
  await db.update(orders).set({
    callStatus: "follow_up", followUpAt: now, assignedTo: caller ?? o.assignedTo, waiCall: wc, updatedAt: now,
    timeline: sql`${orders.timeline} || ${stamp(`Customer wants to talk on a call${note ? `: "${note.slice(0, 140)}"` : ""}`)}::jsonb`,
  }).where(eq(orders.id, o.id));
  if (store.ownerId) void pushToPeople(store.ownerId, caller, {
    title: `📞 ${nameOf(o).replace(/^#/, "")} · ${who(o)} wants to talk`, body: note ? `"${note.slice(0, 140)}"` : "Your follow-up customer asked for a call. Call now.",
    link: `${storePath(store.id)}/calls?tab=follow_up`, tag: `c${o.id}`, look: "alert",
  }).catch(() => 0);
  if (conv.ai?.reach) await setReach(conv.id, null);
  return { ok: true, tell: "Tell them our executive will call them shortly. Don't give a name." };
}

// ---------------------------------------------------------------- the timer

/** One pass: follow-up reminders, no-reply returns, NDR / RTO messages, 4 pm check. 9 am – 8 pm IST only. */
export async function runWaiCalls(now = new Date()) {
  const m = istMins(now);
  if (m < 9 * 60 || m >= 20 * 60) return;
  const list = await db.select().from(stores).where(sql`${stores.waAi}->>'on' = 'true'`);
  for (const store of list) {
    try { if (await waiOn(store)) await storePass(store, now); }
    catch (e) { console.error(`[wai-calls] store ${store.id}:`, e instanceof Error ? e.message : e); }
  }
}

async function storePass(store: Store, now: Date) {
  await catchUp(store, now).catch((e) => console.error(`[wai-calls] catch-up ${store.id}:`, e instanceof Error ? e.message : e));
  const recent = gte(orders.createdAt, new Date(now.getTime() - 30 * 86400_000));
  const base = and(eq(orders.storeId, store.id), recent);

  // 1. Follow-up time came: the caller gets an alert, Wai reminds the customer (once per follow-up time)
  const due = await db.select().from(orders).where(and(base, eq(orders.callStatus, "follow_up"), inArray(orders.status, ["cod_placed", "paid"]), isNull(orders.cancelledAt), isNull(orders.awb),
    lt(orders.followUpAt, now), gte(orders.followUpAt, new Date(now.getTime() - 6 * 3600_000)),
    sql`(${orders.waiCall} is null or ${orders.waiCall}->>'kind' <> 'followup' or (${orders.waiCall}->>'at')::timestamptz < ${orders.followUpAt})`,
    sql`coalesce(${orders.waiCall}->>'outcome', '') <> 'call_asked'`)).limit(50);
  for (const o of due) {
    const r = await reachOut(store, o, "followup",
      `Namaste ${first(o)} ji 🙏 Aapke order ${nameOf(o)} (${shortProduct(o)}) ka confirmation abhi baaki hai.\n\nAap yahin "Haan" likhkar order confirm kar sakte hain, ya bataiye to hamare executive aapse baat kar lenge.`,
      { key: "reminder", params: [first(o), nameOf(o), shortProduct(o)] });
    const wc: WaiCall = { kind: "followup", at: now.toISOString(), memberId: o.assignedTo ?? null, sent: "error" in r ? null : r.sent, ...("error" in r ? { error: r.error.slice(0, 200) } : {}) };
    await db.update(orders).set({ waiCall: wc }).where(eq(orders.id, o.id));
    if (store.ownerId && o.assignedTo) void pushToPeople(store.ownerId, o.assignedTo, {
      title: `⏰ Follow-up now · ${nameOf(o).replace(/^#/, "")} · ${who(o)}`, body: "error" in r ? "Call time. Call the customer now." : "Call time. Wai has also reminded the customer on WhatsApp.",
      link: `${storePath(store.id)}/calls?tab=follow_up`, tag: `f${o.id}`, look: "order",
    }).catch(() => 0);
  }

  // 2. Wai's "not reachable" message got no answer in 24 hours: back to the caller's follow-up
  const quiet = await db.select().from(orders).where(and(base, eq(orders.callStatus, "wai"), isNull(orders.cancelledAt),
    sql`(${orders.waiCall}->>'at')::timestamptz < ${new Date(now.getTime() - 24 * 3600_000).toISOString()}::timestamptz`)).limit(100);
  for (const o of quiet) {
    await db.update(orders).set({
      callStatus: "follow_up", followUpAt: now, waiCall: { ...(o.waiCall ?? { kind: "nudge", at: now.toISOString() }), outcome: "back_to_caller" },
      timeline: sql`${orders.timeline} || ${stamp("No reply on WhatsApp in 24 hours: back to the caller's follow-up")}::jsonb`,
    }).where(and(eq(orders.id, o.id), eq(orders.callStatus, "wai")));
    if (store.ownerId && o.assignedTo) void pushToPeople(store.ownerId, o.assignedTo, {
      title: `⏰ Call again · ${nameOf(o).replace(/^#/, "")} · ${who(o)}`, body: "No reply on WhatsApp. Please call once more.",
      link: `${storePath(store.id)}/calls?tab=follow_up`, tag: `f${o.id}`, look: "order",
    }).catch(() => 0);
  }

  const today = istDay(now);
  // 3. Failed delivery today: Wai asks what happened (the delivery manager gets the complaint from Wai's tool)
  const ndr = await db.select().from(orders).where(and(base, eq(orders.shipStatus, "ndr"), isNotNull(orders.awb), gte(orders.ndrAt, new Date(now.getTime() - 20 * 3600_000)),
    sql`not (coalesce(${orders.waiCall}->>'kind', '') = 'ndr' and coalesce(${orders.waiCall}->>'day', '') = ${today})`)).limit(100);
  for (const o of ndr) {
    const why = (o.ndrReason ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || "Customer not available";
    const said = ndrInHinglish(o.ndrReason);
    const r = await reachOut(store, o, "ndr",
      `Namaste ${first(o)} ji 🙏 Aapka order ${nameOf(o)} aaj deliver nahi ho paya. Delivery boy ka kehna hai ki *${said}*.\n\nKya ye sahi hai? Agar aap ghar par the ya aapko koi call nahi aaya, to yahin bata dijiye. Hamare delivery manager turant courier se baat karke dobara delivery karwayenge.`,
      { key: "ndr", params: [first(o), nameOf(o), said] }, `${why} (told the customer: ${said})`);
    await db.update(orders).set({ waiCall: { kind: "ndr", reason: why, day: today, at: now.toISOString(), sent: "error" in r ? null : r.sent, ...("error" in r ? { error: r.error.slice(0, 200) } : {}) } }).where(eq(orders.id, o.id));
  }

  // 3b. Wai asked about the failed delivery 2+ hours ago and the customer hasn't replied: tell the delivery manager
  const asked = await db.select().from(orders).where(and(base, eq(orders.shipStatus, "ndr"), sql`${orders.waiCall}->>'kind' = 'ndr' and ${orders.waiCall}->>'sent' is not null
    and coalesce(${orders.waiCall}->>'noReply', '') <> 'true' and (${orders.waiCall}->>'at')::timestamptz < ${new Date(now.getTime() - 2 * 3600_000).toISOString()}::timestamptz`)).limit(50);
  for (const o of asked) {
    const conv = await convFor(store.id, p10(o.customer?.phone));
    if (conv?.lastInboundAt && conv.lastInboundAt.getTime() > Date.parse(o.waiCall!.at)) continue; // they replied: Wai handles it
    await db.update(orders).set({ waiCall: { ...o.waiCall!, noReply: true } }).where(eq(orders.id, o.id));
    const { deliveryManagerFor } = await import("./delivery-issues.server");
    const mgr = await deliveryManagerFor(store, o.ofdAssignedTo ?? null).catch(() => null);
    if (store.ownerId) void pushToPeople(store.ownerId, mgr, {
      title: `🚨 ${nameOf(o).replace(/^#/, "")} · NDR · no reply from ${who(o)}`,
      body: `Courier marked: ${(o.ndrReason ?? "no reason").slice(0, 80)}. Customer didn't answer Wai in 2 hours. Please call them.`,
      link: `${storePath(store.id)}/calls?mode=alerts`, tag: `n${o.id}`, look: "alert",
    }).catch(() => 0);
  }

  // 4. Parcel going back (RTO started in the last 2 days): last chance, does the customer still want it?
  const rto = await db.select().from(orders).where(and(base, eq(orders.shipStatus, "rto_transit"), isNull(orders.deliveredAt),
    sql`coalesce(${orders.rtoStartedAt}, ${orders.shipStatusAt}) >= ${new Date(now.getTime() - 48 * 3600_000).toISOString()}::timestamptz`,
    sql`coalesce(${orders.waiCall}->>'kind', '') <> 'rto'`)).limit(100);
  for (const o of rto) {
    const r = await reachOut(store, o, "rto",
      `Namaste ${first(o)} ji 🙏 Aapka order ${nameOf(o)} deliver nahi ho paya aur ab wapas ja raha hai.\n\nKya aapko abhi bhi ye order chahiye? Yahin bata dijiye, hum ise rukwakar dobara delivery ki koshish karenge.`,
      { key: "rto", params: [first(o), nameOf(o)] });
    await db.update(orders).set({ waiCall: { kind: "rto", at: now.toISOString(), sent: "error" in r ? null : r.sent, ...("error" in r ? { error: r.error.slice(0, 200) } : {}) } }).where(eq(orders.id, o.id));
  }

  // 5. After 4 pm: out for delivery today and still not delivered → ask (only where the order alerts don't already send the 4 pm check)
  if (istMins(now) >= 16 * 60 && !(store.waOwn?.alerts?.on)) {
    const ofd = await db.select().from(orders).where(and(base, eq(orders.shipStatus, "out_for_delivery"), gte(orders.ofdAt, new Date(now.getTime() - 14 * 3600_000)),
      lt(orders.ofdAt, new Date(now.getTime() - 2 * 3600_000)), sql`coalesce(${orders.waAlerts}->>'checkDay', '') <> ${today}`)).limit(100);
    for (const o of ofd) {
      if (istDay(o.ofdAt!) !== today) continue;
      await db.update(orders).set({ waAlerts: sql`${orders.waAlerts} || ${JSON.stringify({ checkDay: today })}::jsonb` }).where(eq(orders.id, o.id));
      const conv = await convFor(store.id, p10(o.customer?.phone));
      if (!conv || !windowOpen(conv.lastInboundAt)) continue; // no template for this one: only in an open chat
      const r = await sendReply(store, conv.id, `Namaste ${first(o)} ji 🙏 Aapka order ${nameOf(o)} aaj delivery ke liye nikla tha. Kya aapko parcel mil gaya? Koi dikkat ho to yahin bata dijiye, hamare delivery manager turant madad karenge.`, WAI);
      if (r.ok) await setReach(conv.id, { orderId: o.id, order: nameOf(o).replace(/^#/, ""), kind: "ndr", reason: "4 pm check: out for delivery, not delivered yet", at: now.toISOString() });
    }
  }
}

/** The courier's NDR reason in the customer's words: "delivery boy ka kehna hai ki …". */
export function ndrInHinglish(raw: string | null | undefined) {
  const r = String(raw ?? "").toLowerCase();
  if (/refus|reject|not (want|interest)|cancel/.test(r)) return "aapne parcel lene se mana kar diya";
  if (/not reachable|unreachable|not contactable|contact|phone|switch|no response|not answer|not respond|busy|call/.test(r)) return "aapka phone nahi lag raha tha";
  if (/address|incomplete|wrong|not found|untraceable|locate/.test(r)) return "aapka address theek se nahi mil paya";
  if (/resched|next day|later|future|another day|tomorrow/.test(r)) return "aapne delivery kisi aur din karne ko kaha";
  if (/cash|cod|amount|money|payment/.test(r)) return "aapke paas payment ke paise taiyar nahi the";
  if (/entry|restricted|out of (delivery )?area|oda|security|gate/.test(r)) return "aapke area mein entry nahi mil payi";
  if (/available|unavailable|door|lock|home|premises|absent|closed|shut/.test(r)) return "aap ghar par nahi the";
  return raw ? `delivery nahi ho payi ("${String(raw).replace(/\s+/g, " ").trim().slice(0, 60)}")` : "delivery nahi ho payi";
}

let started = false;
export function startWaiCalls() {
  if (started || !process.env.DATABASE_URL) return;
  started = true;
  setTimeout(() => void runWaiCalls().catch(() => {}), 90_000).unref?.();
  setInterval(() => void runWaiCalls().catch((e) => console.error("[wai-calls]", e instanceof Error ? e.message : e)), 5 * 60_000).unref?.();
}

// ---------------------------------------------------------------- pre-call note

/**
 * A 2–3 line note for the caller from the customer's WhatsApp chat: what they asked, how keen they seem, what to stress.
 * Made once per order (when there's a chat), kept on the order.
 */
const briefing = new Set<string>();
export async function makeBriefs(store: Store, list: { id: string; phone: string; brief: string | null }[]) {
  if (!aiReady() || !process.env.ANTHROPIC_API_KEY) return;
  const todo = list.filter((o) => o.brief == null && /^\d{10}$/.test(o.phone) && !briefing.has(o.id)).slice(0, 4);
  for (const o of todo) briefing.add(o.id);
  for (const o of todo) {
    try {
      const conv = await convFor(store.id, o.phone);
      if (!conv) { await db.update(orders).set({ callBrief: "" }).where(eq(orders.id, o.id)); continue; }
      const msgs = await db.select({ dir: waMessages.direction, kind: waMessages.kind, body: waMessages.body, by: waMessages.sentBy }).from(waMessages)
        .where(eq(waMessages.conversationId, conv.id)).orderBy(desc(waMessages.id)).limit(30);
      const typed = msgs.filter((x) => x.dir === "in" && x.kind === "text");
      if (!typed.length) { await db.update(orders).set({ callBrief: "" }).where(eq(orders.id, o.id)); continue; }
      const chat = msgs.reverse().filter((x) => x.kind !== "template").map((x) => `${x.dir === "in" ? "Customer" : x.by === WAI ? "Wai" : "Team"}: ${x.body.slice(0, 300)}`).join("\n").slice(-4000);
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": process.env.ANTHROPIC_API_KEY!, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({
          model: aiModel(), max_tokens: 250,
          system: `You brief a phone caller of an Indian online store before they call a customer to confirm a Cash-on-Delivery order.
From the WhatsApp chat, write at most 3 short lines in simple Hinglish (Latin letters):
1) what the customer asked or worried about, 2) how keen they seem (bahut interested / thoda doubt / shak mein), 3) "Bolna: …" one thing the caller should stress.
No names of team members, no greetings, no markdown.`,
          messages: [{ role: "user", content: chat }],
        }),
        signal: AbortSignal.timeout(25_000),
      });
      const j = (await res.json().catch(() => ({}))) as { content?: { type: string; text?: string }[] };
      const brief = (j.content?.find((b) => b.type === "text")?.text ?? "").trim().slice(0, 500);
      if (brief) await db.update(orders).set({ callBrief: brief }).where(eq(orders.id, o.id));
    } catch (e) {
      console.error("[wai-calls] brief:", e instanceof Error ? e.message : e);
    } finally {
      briefing.delete(o.id);
    }
  }
}

// ---------------------------------------------------------------- reports

const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);

/** Calling report for one IST day: each caller and Wai — confirmed, cancelled, not reachable, wrong numbers; and the
 *  last 30 days' delivery result of the orders each one confirmed. */
export async function callReport(store: Store, day: string, me: number | null) {
  const from = new Date(`${day}T00:00:00+05:30`), to = new Date(from.getTime() + 86400_000);
  const { callersFor } = await import("./calls.server");
  const team = await callersFor(store).catch(() => []);
  const names = new Map(team.map((t) => [t.id, t.name]));
  const rows = await db.select({ m: orders.assignedTo, by: orders.callBy, call: orders.callStatus, callAt: orders.callAt, reason: orders.cancelReason, wc: orders.waiCall, status: orders.status })
    .from(orders).where(and(eq(orders.storeId, store.id), sql`(${orders.callAt} >= ${from.toISOString()}::timestamptz and ${orders.callAt} < ${to.toISOString()}::timestamptz
      or (${orders.waiCall}->>'at')::timestamptz >= ${from.toISOString()}::timestamptz and (${orders.waiCall}->>'at')::timestamptz < ${to.toISOString()}::timestamptz)`)).limit(5000);
  type Row = { key: string; name: string; confirmed: number; cancelled: number; wrong: number; noAnswer: number; followUp: number; reasons: Record<string, number> };
  const by = new Map<string, Row>();
  const row = (key: string, name: string) => by.get(key) ?? (by.set(key, { key, name, confirmed: 0, cancelled: 0, wrong: 0, noAnswer: 0, followUp: 0, reasons: {} }), by.get(key)!);
  const inDay = (iso: string | Date | null | undefined) => { if (!iso) return false; const t = new Date(iso).getTime(); return t >= from.getTime() && t < to.getTime(); };
  for (const r of rows) {
    const isWai = r.by === WAI;
    const key = isWai ? "wai" : String(r.m ?? r.wc?.memberId ?? "x");
    const x = row(key, isWai ? "Wai" : names.get(Number(key)) ?? r.by ?? "Former member");
    if (inDay(r.callAt)) {
      if (r.call === "confirmed") x.confirmed++;
      else if (r.call === "follow_up") x.followUp++;
      else if (r.call === "cancelled") {
        x.cancelled++;
        const why = (r.reason ?? "").replace(/^Cancelled on call:?\s*/i, "") || "No reason";
        if (/wrong number/i.test(why)) x.wrong++;
        x.reasons[why] = (x.reasons[why] ?? 0) + 1;
      }
    }
    if (r.wc && r.wc.kind === "nudge" && inDay(r.wc.at)) { const y = r.wc.memberId != null ? row(String(r.wc.memberId), names.get(r.wc.memberId) ?? r.wc.by ?? "Caller") : x; y.noAnswer++; }
  }
  // Delivery result of what each one confirmed (orders confirmed in the last 30 days and shipped)
  const since = new Date(Date.now() - 30 * 86400_000);
  const res = await db.select({ m: orders.assignedTo, by: orders.callBy, ship: orders.shipStatus, n: sql<number>`count(*)::int` }).from(orders)
    .where(and(eq(orders.storeId, store.id), eq(orders.callStatus, "confirmed"), gte(orders.callAt, since), isNotNull(orders.awb)))
    .groupBy(orders.assignedTo, orders.callBy, orders.shipStatus);
  const outcome = new Map<string, { shipped: number; delivered: number; rto: number }>();
  for (const r of res) {
    const key = r.by === WAI ? "wai" : String(r.m ?? "x");
    const o = outcome.get(key) ?? { shipped: 0, delivered: 0, rto: 0 };
    o.shipped += r.n;
    if (r.ship === "delivered") o.delivered += r.n;
    if (r.ship === "rto" || r.ship === "rto_transit" || r.ship === "returned") o.rto += r.n;
    outcome.set(key, o);
  }
  for (const k of outcome.keys()) if (!by.has(k) && k !== "x") row(k, k === "wai" ? "Wai" : names.get(Number(k)) ?? "Former member");
  const list = [...by.values()].filter((r) => r.key !== "x").filter((r) => me == null || r.key === String(me) || r.key === "wai").map((r) => {
    const o = outcome.get(r.key) ?? { shipped: 0, delivered: 0, rto: 0 };
    const closed = o.delivered + o.rto;
    return { ...r, reasons: Object.entries(r.reasons).sort((a, b) => b[1] - a[1]).slice(0, 4), shipped30: o.shipped, delivered30: o.delivered, rto30: o.rto, deliveredPct: pct(o.delivered, closed) };
  });
  list.sort((a, b) => (a.key === "wai" ? 1 : b.key === "wai" ? -1 : b.confirmed - a.confirmed));
  return { day, rows: list };
}

/** Delivery manager's report: today in numbers, and the last 7 days' complaints by delivery centre as a ready email to Delhivery. */
export async function deliveryReport(store: Store) {
  const now = new Date();
  const start = new Date(`${istDay(now)}T00:00:00+05:30`);
  const today = and(eq(orders.storeId, store.id), isNotNull(orders.awb));
  const [t] = await db.select({
    ofd: sql<number>`count(*) filter (where ${orders.ofdAt} >= ${start.toISOString()}::timestamptz)::int`,
    delivered: sql<number>`count(*) filter (where ${orders.deliveredAt} >= ${start.toISOString()}::timestamptz)::int`,
    ndr: sql<number>`count(*) filter (where ${orders.ndrAt} >= ${start.toISOString()}::timestamptz)::int`,
    rto: sql<number>`count(*) filter (where ${orders.rtoStartedAt} >= ${start.toISOString()}::timestamptz)::int`,
    waiNdr: sql<number>`count(*) filter (where ${orders.waiCall}->>'kind' = 'ndr' and ${orders.waiCall}->>'day' = ${istDay(now)} and ${orders.waiCall}->>'sent' is not null)::int`,
    waiRto: sql<number>`count(*) filter (where ${orders.waiCall}->>'kind' = 'rto' and (${orders.waiCall}->>'at')::timestamptz >= ${start.toISOString()}::timestamptz and ${orders.waiCall}->>'sent' is not null)::int`,
  }).from(orders).where(and(today, gte(orders.createdAt, new Date(now.getTime() - 40 * 86400_000))));
  const { deliveryIssues } = await import("~/db.server");
  const issues = await db.select().from(deliveryIssues).where(and(eq(deliveryIssues.storeId, store.id), gte(deliveryIssues.createdAt, new Date(now.getTime() - 7 * 86400_000)))).limit(1000);
  const todayIssues = issues.filter((i) => i.createdAt >= start);
  const solvedToday = issues.filter((i) => i.doneAt && i.doneAt >= start).length;
  // Weekly evidence: complaints that point at the courier, by delivery centre
  const courierKinds = ["no_call", "fake_ndr", "not_delivered", "delay"];
  const bad = issues.filter((i) => courierKinds.includes(i.kind));
  const ords = bad.length ? await db.select({ id: orders.id, awb: orders.awb, hub: orders.hub, name: orders.shopifyOrderName, courier: orders.courier }).from(orders).where(inArray(orders.id, [...new Set(bad.map((i) => i.orderId))])) : [];
  const byId = new Map(ords.map((o) => [o.id, o]));
  const hubs = new Map<string, { hub: string; count: number; kinds: Record<string, number>; awbs: string[] }>();
  for (const i of bad) {
    const o = byId.get(i.orderId);
    if (!o?.awb || (o.courier && !/delhivery/i.test(o.courier))) continue;
    const h = hubs.get(o.hub ?? "Unknown") ?? { hub: o.hub ?? "Unknown", count: 0, kinds: {}, awbs: [] };
    h.count++; h.kinds[i.kind] = (h.kinds[i.kind] ?? 0) + 1;
    if (!h.awbs.includes(o.awb)) h.awbs.push(o.awb);
    hubs.set(h.hub, h);
  }
  const hubList = [...hubs.values()].sort((a, b) => b.count - a.count);
  const KIND_EN: Record<string, string> = { no_call: "the delivery person did not call the customer", fake_ndr: "the delivery was marked failed although the customer was available", not_delivered: "the parcel was not delivered on time", delay: "the delivery was delayed" };
  const email = hubList.length ? `Subject: Delivery complaints from our customers, last 7 days (${hubList.reduce((n, h) => n + h.count, 0)} shipments)

Dear Delhivery team,

Over the last 7 days our customers reported the following problems with deliveries. In each case the customer was reachable on WhatsApp and wanted the parcel.

${hubList.map((h) => `${h.hub}: ${h.count} complaint${h.count === 1 ? "" : "s"} (${Object.entries(h.kinds).map(([k, n]) => `${n} × ${KIND_EN[k] ?? k}`).join("; ")})
AWB: ${h.awbs.join(", ")}`).join("\n\n")}

Please look into these delivery centres, re-attempt the open shipments and share the action taken.

Regards,
${store.name}` : "";
  return {
    today: { ...t, complaints: todayIssues.length, solved: solvedToday, open: issues.filter((i) => !i.doneAt).length },
    week: { hubs: hubList.slice(0, 20), email },
  };
}
