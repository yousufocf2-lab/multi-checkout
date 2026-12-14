// Dashboard Wai for the team: everything about one order (who it was assigned to, who confirmed it, status, NDR,
// courier mails and tickets), a short summary of the customer's WhatsApp chat, and the NDR mail to the courier.
import { and, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { db, deliveryIssues, mailMessages, orders, teamMembers, waConversations, waMessages, type Store } from "~/db.server";
import { mailConnected, ndrMailsFor, sendNdrMail } from "./mail.server";
import { SHIP_STATUS_LABELS, type ShipStatus } from "./rto-shield";

export const TEAM_TOOLS = [
  {
    name: "order_info",
    description: "Everything about one order, by order number, phone or AWB: who it was assigned to for the confirmation call, who confirmed it (\"Wai\" means you yourself confirmed it on WhatsApp), call status, shipping status, courier and AWB, out-for-delivery attempts and who handles the delivery call, NDR reason, what the customer told Wai (complaint, already received, delivery boy), courier tickets and the NDR mails sent to the courier.",
    input_schema: { type: "object", properties: { query: { type: "string", description: "Order number (e.g. 1234 or #1234), the customer's phone, or the AWB." } }, required: ["query"] },
  },
  {
    name: "chat_summary",
    description: "The customer's WhatsApp chat with the store (Wai and the team), by order number or phone. Returns the latest messages; summarise them in a few short lines.",
    input_schema: { type: "object", properties: { query: { type: "string", description: "Order number or the customer's phone." } }, required: ["query"] },
  },
] as const;

export const MAIL_TOOL = {
  name: "send_ndr_mail",
  description: "Sends the NDR mail for a shipped, not-delivered order to the courier's NDR team (level 1), or escalates it (level 2, after level 1 was sent). The mail is written in professional English from the order's facts and the problem; the problem can be in Hindi / Hinglish. Needs the courier's ticket number (for level 2 the level-1 ticket is reused if none is given).",
  input_schema: {
    type: "object",
    properties: {
      order: { type: "string", description: "Order number, phone or AWB." },
      ticket: { type: "string", description: "The courier's ticket number." },
      problem: { type: "string", description: "The problem in the user's own words. Leave empty to use what the customer already told Wai." },
      level: { type: "number", enum: [1, 2] },
    },
    required: ["order"],
  },
} as const;

const ist = (d: Date | string | null | undefined) => (d ? new Date(new Date(d).getTime() + 5.5 * 3600_000).toISOString().slice(0, 16).replace("T", " ") : null);

async function findOne(store: Store, qIn: string) {
  const q = String(qIn ?? "").trim().replace(/^#/, "").slice(0, 60);
  if (!q) return null;
  const digits = q.replace(/\D/g, "");
  const conds = [eq(orders.shopifyOrderName, `#${q}`), eq(orders.shopifyOrderName, q), eq(orders.id, q), eq(orders.awb, q)];
  if (digits.length >= 10) conds.push(sql`right(regexp_replace(${orders.customer}->>'phone', '\\D', '', 'g'), 10) = ${digits.slice(-10)}`);
  let [o] = await db.select().from(orders).where(and(eq(orders.storeId, store.id), or(...conds))).orderBy(desc(orders.createdAt)).limit(1);
  if (!o && digits.length >= 3 && digits.length < 10) [o] = await db.select().from(orders).where(and(eq(orders.storeId, store.id), ilike(orders.shopifyOrderName, `%${digits}`))).orderBy(desc(orders.createdAt)).limit(1);
  return o ?? null;
}

const phone10 = (p: string | null | undefined) => String(p ?? "").replace(/\D/g, "").slice(-10);

async function orderInfo(store: Store, i: Record<string, unknown>) {
  const o = await findOne(store, String(i.query ?? ""));
  if (!o) return { error: "No order found for that number in this store." };
  const ids = [o.assignedTo, o.ofdAssignedTo].filter((x): x is number => typeof x === "number");
  const people = ids.length ? await db.select({ id: teamMembers.id, name: teamMembers.name }).from(teamMembers).where(inArray(teamMembers.id, ids)) : [];
  const who = (id: number | null) => (id == null ? null : people.find((p) => p.id === id)?.name ?? `member #${id}`);
  const issues = await db.select({ summary: deliveryIssues.summary, wants: deliveryIssues.wants, ticket: deliveryIssues.ticket, status: deliveryIssues.status, at: deliveryIssues.createdAt, ticketBy: deliveryIssues.ticketBy })
    .from(deliveryIssues).where(and(eq(deliveryIssues.storeId, store.id), eq(deliveryIssues.orderId, o.id))).orderBy(desc(deliveryIssues.createdAt)).limit(5);
  const mails = await db.select({ kind: mailMessages.kind, ticket: mailMessages.ticket, at: mailMessages.at, sentBy: mailMessages.sentBy, to: mailMessages.toAddr, direction: mailMessages.direction, subject: mailMessages.subject })
    .from(mailMessages).where(and(eq(mailMessages.storeId, store.id), eq(mailMessages.orderId, o.id))).orderBy(desc(mailMessages.at)).limit(10);
  const [chat] = await db.select({ id: waConversations.id }).from(waConversations)
    .where(and(eq(waConversations.storeId, store.id), sql`right(regexp_replace(${waConversations.phone}, '\\D', '', 'g'), 10) = ${phone10(o.customer?.phone)}`)).limit(1);
  const c = o.customer;
  const waiConfirmed = o.callBy === "Wai";
  return {
    order: o.shopifyOrderName || o.id, placed: ist(o.createdAt), status: o.status, payment: o.paymentMethod,
    customer: `${c?.firstName ?? ""} ${c?.lastName ?? ""}`.trim(), phone: c?.phone ?? "", city: [c?.city, c?.state, c?.pincode].filter(Boolean).join(", "),
    items: (o.items ?? []).map((x) => `${x.title}${x.quantity > 1 ? ` x${x.quantity}` : ""}`).join(", "),
    confirmationCall: {
      assignedTo: who(o.assignedTo), assignedAt: ist(o.assignedAt), callStatus: o.callStatus ?? "not called yet",
      by: waiConfirmed ? "Wai (you yourself, on WhatsApp)" : o.callBy, at: ist(o.callAt), callAttempts: o.callAttempts,
      ...(waiConfirmed ? { note: "You (Wai) handled this on WhatsApp: say \"ye order maine confirm kiya tha\" (or \"maine handle kiya tha\" if not confirmed)." } : {}),
      whatsappConfirmation: o.confirmStatus ?? null, brief: o.callBrief ?? null,
    },
    ...(o.cancelledAt ? { cancelled: { at: ist(o.cancelledAt), by: o.cancelledBy, reason: o.cancelReason } } : {}),
    shipping: {
      status: o.shipStatus ? SHIP_STATUS_LABELS[o.shipStatus as ShipStatus] ?? o.shipStatus : "not shipped", courier: o.courier, awb: o.awb, shippedAt: ist(o.shippedAt), deliveredAt: ist(o.deliveredAt),
      ofdAttempts: o.ofdAttempts, lastOfd: ist(o.ofdAt), ndrReason: o.ndrReason, ndrAt: ist(o.ndrAt),
      deliveryCall: o.ofdAssignedTo || o.ofdCallStatus ? { handledBy: who(o.ofdAssignedTo), status: o.ofdCallStatus, by: o.ofdCallBy, at: ist(o.ofdCallAt) } : null,
    },
    customerToldWai: [o.waiFlag ? `${o.waiFlag.kind}: ${o.waiFlag.said}` : "", o.deliveryBoy?.phone ? `delivery boy's number: ${o.deliveryBoy.phone}` : "", o.selfCancel ? `asked to cancel: ${o.selfCancel.said}` : ""].filter(Boolean),
    complaintsAndTickets: issues.length
      ? issues.map((x) => ({ at: ist(x.at), problem: x.summary, wants: x.wants, tickets: x.ticket, ticketBy: x.ticketBy, status: x.status }))
      : "no complaint or ticket",
    courierMails: mails.length
      ? mails.map((m) => ({ at: ist(m.at), type: m.kind === "ndr1" ? "NDR mail (level 1)" : m.kind === "ndr2" ? "Escalation (level 2)" : m.direction === "in" ? "reply received" : "mail sent", ticket: m.ticket, sentBy: m.sentBy, to: m.direction === "out" ? m.to : undefined, subject: m.subject }))
      : "no mail sent to the courier yet",
    hasWhatsAppChat: Boolean(chat),
  };
}

async function chatSummary(store: Store, i: Record<string, unknown>) {
  const q = String(i.query ?? "").trim();
  const digits = q.replace(/\D/g, "");
  let phone = digits.length >= 10 ? digits.slice(-10) : "";
  let orderName: string | null = null;
  if (!phone) {
    const o = await findOne(store, q);
    if (!o) return { error: "No order found for that number in this store." };
    phone = phone10(o.customer?.phone);
    orderName = o.shopifyOrderName || o.id;
  }
  if (!phone) return { error: "That order has no phone number." };
  const [conv] = await db.select({ id: waConversations.id, name: waConversations.name }).from(waConversations)
    .where(and(eq(waConversations.storeId, store.id), sql`right(regexp_replace(${waConversations.phone}, '\\D', '', 'g'), 10) = ${phone}`)).limit(1);
  if (!conv) return { order: orderName, phone, chat: "No WhatsApp chat with this customer." };
  const msgs = await db.select({ dir: waMessages.direction, kind: waMessages.kind, body: waMessages.body, by: waMessages.sentBy, at: waMessages.createdAt })
    .from(waMessages).where(eq(waMessages.conversationId, conv.id)).orderBy(desc(waMessages.createdAt)).limit(60);
  return {
    order: orderName, phone, customer: conv.name,
    note: "Summarise in 3-6 short lines: what the customer wants or complained about, what Wai / the team told them, and where it stands now. Don't paste the messages.",
    messages: msgs.reverse().map((m) => `${ist(m.at)} ${m.dir === "in" ? "Customer" : m.by === "Wai" || !m.by ? "Wai" : `Team (${m.by})`}: ${m.body.slice(0, 400)}`),
  };
}

async function sendMailTool(store: Store, i: Record<string, unknown>, by: string) {
  if (!mailConnected(store)) return { error: "Mail isn't connected for this store." };
  const o = await findOne(store, String(i.order ?? ""));
  if (!o) return { error: "No order found for that number in this store." };
  if (!o.awb) return { error: "This order isn't shipped yet (no AWB)." };
  const level = Number(i.level) === 2 ? 2 : 1;
  const problem = String(i.problem ?? "").trim();
  const sent = (await ndrMailsFor(store.id, [o.id])).get(o.id);
  if (level === 1 && sent?.level1 && !i.ticket) return { error: `The level-1 mail was already sent (ticket ${sent.level1.ticket ?? "-"}). Ask whether to escalate (level 2) or send again with a ticket.` };
  const r = await sendNdrMail(store, o.id, level, String(i.ticket ?? ""), by, problem, !problem);
  if ("error" in r) return r;
  return { ok: true, order: o.shopifyOrderName || o.id, to: r.to, subject: r.subject, mail: r.text, note: "Sent. Tell the user it went, to whom, and show the mail text." };
}

export async function runTeamTool(store: Store, name: string, input: Record<string, unknown>, by: string) {
  if (name === "order_info") return orderInfo(store, input);
  if (name === "chat_summary") return chatSummary(store, input);
  if (name === "send_ndr_mail") return sendMailTool(store, input, by);
  return null;
}

export const teamPrompt = (mail: boolean) => `Orders for the team: when anyone (a team member or the owner) asks about one order ("1234 kise assign hua", "kisne confirm kiya", "status kya hai", "mail gaya?", "ticket bana?"), call order_info and answer every part they asked from it in short lines. If confirmationCall.by is Wai, you yourself confirmed it: say "ye order maine (Wai ne) WhatsApp par confirm kiya tha". "Chat ka summary batao" for an order or phone → chat_summary, then summarise it in a few short lines (never paste the whole chat).
${mail ? `NDR mail to the courier: when the user gives an order with its problem and/or the courier's ticket number and asks to mail it ("iska mail bhej do"), call send_ndr_mail straight away (this is the one action that needs no "Kar dun?" — the user already asked). Pass their problem as they wrote it (any language) — the mail is written in English for them. If they didn't give the ticket number, ask for it first. "Escalate karo" → level 2. After sending, say it went and to which address, and show the mail.` : "You can't send mails to the courier for this store (Mail isn't connected)."}`;
