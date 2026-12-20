// Wai alerts for the delivery manager (NDR / OFD): one live list, shown in the animated popup on every dashboard page.
//  • complaint  – the customer told Wai what really happened; the courier ticket is ready to copy
//  • no_reply   – Wai asked about the failed delivery 2+ hours ago, no answer: call them
//  • asked      – Wai asked, waiting for the customer
//  • replied    – the customer answered (Wai is handling it), open the chat to read
//  • not_sent   – Wai couldn't message (WhatsApp chat closed, template not approved): call them
import { mailConnected, ndrMailsFor, sendNdrMail } from "./mail.server";
import { and, desc, eq, gte, inArray, or, sql } from "drizzle-orm";
import { db, orders, stores, waConversations, type Store } from "~/db.server";
import type { Viewer } from "./auth.server";
import { atDoorSql, finishedSql, closeIssue, issueBoard, ticketCopied } from "./delivery-issues.server";
import { flipStores } from "./delivery-flips.server";
import { ofdCallersFor } from "./ofd-calls.server";
import { storePath } from "./store-code";
import { aiModel } from "./ai.server";
import { pushToPeople } from "./push.server";
import { waMessages, type WaiCall } from "~/db.server";

/** English complaint notes (written before Wai switched to Hinglish): rewritten once in Hinglish. */
const looksEnglish = (t: string) => / (the|is|and|was|has|not|says|customer is|wants) /i.test(` ${t} `) && !/\b(hai|tha|ki|ke|ka|nahi|chahiye|raha|rahi)\b/i.test(t);
const translating = new Set<number>();
async function toHinglish(id: number, summary: string, wants: string) {
  if (translating.has(id) || !process.env.ANTHROPIC_API_KEY) return;
  translating.add(id);
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": process.env.ANTHROPIC_API_KEY!, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: aiModel(), max_tokens: 300,
        system: "Rewrite both lines in simple Hindi written in Latin letters (Hinglish), short and clear, same meaning. Reply as exactly two lines: first the note, then what the customer wants (or '-' if empty). No labels.",
        messages: [{ role: "user", content: `${summary}\n${wants || "-"}` }],
      }),
      signal: AbortSignal.timeout(25_000),
    });
    const j = (await res.json().catch(() => ({}))) as { content?: { type: string; text?: string }[] };
    const [a, b] = (j.content?.find((x) => x.type === "text")?.text ?? "").trim().split(/\n+/);
    if (!a) return;
    const { deliveryIssues } = await import("~/db.server");
    await db.update(deliveryIssues).set({ summary: a.trim().slice(0, 600), wants: b && b.trim() !== "-" ? b.trim().slice(0, 300) : wants }).where(eq(deliveryIssues.id, id));
  } catch (e) {
    console.error("[wai-alerts] hinglish:", e instanceof Error ? e.message : e);
  } finally {
    translating.delete(id);
  }
}

/** The courier's own words for a failed delivery, as the delivery boy marked it (e.g. "Refused to accept"). */
const courierSaid = (raw: string | null | undefined) => String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, 120);

/**
 * After the customer replied to Wai's NDR / RTO message: a 1–2 line English summary of what they and Wai said,
 * kept on the order and sent to the delivery manager's phone. Made once per new reply, in the background.
 */
const summarising = new Set<string>();
async function summarise(store: Store, o: { id: string; name: string | null; wc: WaiCall; ofd: number | null; customer: string }, convId: number, lastIn: Date) {
  if (summarising.has(o.id) || !process.env.ANTHROPIC_API_KEY) return;
  summarising.add(o.id);
  try {
    const msgs = await db.select({ dir: waMessages.direction, body: waMessages.body, kind: waMessages.kind }).from(waMessages)
      .where(and(eq(waMessages.conversationId, convId), gte(waMessages.createdAt, new Date(Date.parse(o.wc.at) - 60_000)))).orderBy(waMessages.id).limit(30);
    const chat = msgs.map((m) => `${m.dir === "in" ? "Customer" : "Wai"}: ${m.body.slice(0, 400)}`).join("\n").slice(-5000);
    if (!chat) return;
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": process.env.ANTHROPIC_API_KEY!, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: aiModel(), max_tokens: 160,
        system: `You brief the delivery manager of an Indian online store. A parcel ${o.wc.kind === "rto" ? "is going back to us (RTO)" : "failed delivery (NDR)"}; the courier marked: "${courierSaid(o.wc.reason) || "no reason"}". From the WhatsApp chat below, write ONE or TWO short lines in simple Hindi written in Latin letters (Hinglish, like "Customer keh raha hai ki wo ghar par tha, kal 11 baje ke baad delivery chahiye. Wai ne bataya ki delivery manager courier se baat karenge."): what the customer says really happened / wants (when they are available, address detail, whether they still want it) and what Wai told them or did. Plain text, no names of staff, no greeting.`,
        messages: [{ role: "user", content: chat }],
      }),
      signal: AbortSignal.timeout(25_000),
    });
    const j = (await res.json().catch(() => ({}))) as { content?: { type: string; text?: string }[] };
    const summary = (j.content?.find((b) => b.type === "text")?.text ?? "").trim().slice(0, 400);
    if (!summary) return;
    await db.update(orders).set({ waiCall: sql`${orders.waiCall} || ${JSON.stringify({ summary, summaryAt: lastIn.toISOString(), seen: false })}::jsonb` }).where(eq(orders.id, o.id));
    const { deliveryManagerFor } = await import("./delivery-issues.server");
    const mgr = await deliveryManagerFor(store, o.ofd).catch(() => null);
    if (store.ownerId) await pushToPeople(store.ownerId, mgr, {
      title: `💬 ${(o.name ?? "").replace(/^#/, "")} · ${o.customer || "Customer"} replied`, body: summary.slice(0, 180),
      link: `${storePath(store.id)}/inbox?c=${convId}`, tag: `r${o.id}`, look: "alert",
    }).catch(() => 0);
  } catch (e) {
    console.error("[wai-alerts] summary:", e instanceof Error ? e.message : e);
  } finally {
    summarising.delete(o.id);
  }
}

export type WaiAlert = {
  key: string; kind: "complaint" | "no_reply" | "asked" | "replied" | "not_sent" | "no_money" | "later_date" | "refused" | "boy" | "received"; about: "ndr" | "rto" | "other";
  storeId: number; store: string; orderId: string; orderLink: string; name: string; customer: string; phone: string; city: string;
  said: string; text: string; summary?: string; at: string; chat: string | null; link: string; issueId?: number; ticket?: string[]; late?: boolean;
  /** Delivery boy's number / screenshots the customer gave Wai (out for delivery) */
  boy?: { phone?: string; shots: string[]; said?: string };
  /** The store's mailbox is connected: the delivery manager can mail the courier's NDR team (level 1, then 2) */
  mail?: { level1?: { at: string; ticket: string | null }; level2?: { at: string }; ready: boolean };
  /** open: still to act on · solved: the parcel got delivered · failed: going back (RTO code verified, or RTO for 2+ days) */
  state?: "open" | "solved" | "failed";
};

/** Where an alert belongs now: delivered → Solved; RTO with the code verified, or RTO for 2 days → Failed; else Open. */
function stateOf(o: { shipStatus: string | null; deliveredAt: Date | null; rtoStartedAt: Date | null; shipStatusAt: Date | null; shipStatusRaw: string | null; ndrReason: string | null }): "open" | "solved" | "failed" {
  if (o.shipStatus === "delivered" || o.deliveredAt) return "solved";
  if (["rto_transit", "rto", "returned"].includes(o.shipStatus ?? "")) {
    if (/verif/i.test(`${o.shipStatusRaw ?? ""} ${o.ndrReason ?? ""}`) || o.shipStatus !== "rto_transit") return "failed";
    const since = (o.rtoStartedAt ?? o.shipStatusAt)?.getTime() ?? Date.now();
    return Date.now() - since >= 48 * 3600_000 ? "failed" : "open";
  }
  return "open";
}

const nameOf = (o: { name: string | null; id: string }) => o.name ?? `#${o.id.slice(-6).toUpperCase()}`;
const digits = (p: unknown) => String(p ?? "").replace(/\D/g, "").slice(-10);

async function meIn(store: Store, viewer: Viewer) {
  if (viewer.role !== "owner" || !viewer.member) return null;
  const team = await ofdCallersFor(store).catch(() => []);
  return team.some((t) => t.id === viewer.member!.id) ? viewer.member.id : null;
}

export async function waiAlerts(viewer: Viewer): Promise<WaiAlert[]> {
  const ids = await flipStores(viewer).catch(() => [] as number[]);
  if (!ids.length) return [];
  const list = await db.select().from(stores).where(inArray(stores.id, ids));
  const out: WaiAlert[] = [];
  const since = new Date(Date.now() - 36 * 3600_000);
  for (const store of list) {
    const me = await meIn(store, viewer);
    const base = storePath(store.id);
    // Complaints Wai wrote up (with the ticket)
    const issues = await issueBoard(store, me, true).catch(() => []);
    const withIssue = new Set(issues.map((i) => i.orderId));
    for (const i of issues) {
      if (looksEnglish(`${i.summary} ${i.wants}`)) void toHinglish(i.id, i.summary, i.wants);
      out.push({
        key: `i${i.id}`, kind: "complaint", about: "other", storeId: store.id, store: store.name, orderId: i.orderId, orderLink: `/dashboard/orders/${encodeURIComponent(i.orderId)}`, name: i.name, customer: i.customer, phone: i.phone, city: i.city,
        said: courierSaid(i.ndrReason), text: `${i.kind}: ${i.summary}${i.wants ? ` · Wants: ${i.wants}` : ""}`, at: i.at,
        chat: i.convId ? `${base}/inbox?c=${i.convId}` : null, link: `${base}/calls?mode=alerts`, issueId: i.id, ticket: i.ticket, late: i.late,
      });
    }
    // No money right now / wants it much later: an alert only, no courier ticket
    const flags = await db.select({ id: orders.id, name: orders.shopifyOrderName, customer: orders.customer, f: orders.waiFlag, ndrReason: orders.ndrReason })
      .from(orders).where(and(eq(orders.storeId, store.id), gte(orders.createdAt, new Date(Date.now() - 40 * 86400_000)),
        sql`${orders.waiFlag} is not null and coalesce(${orders.waiFlag}->>'seen', '') <> 'true' and (${orders.waiFlag}->>'at')::timestamptz >= ${new Date(Date.now() - 72 * 3600_000).toISOString()}::timestamptz`,
        // "Customer already has it" stays up whatever the courier's status (it may still show in transit)
        or(atDoorSql(), finishedSql(), sql`${orders.waiFlag}->>'kind' = 'received'`), me != null ? sql`(${orders.waiFlag}->>'kind' = 'received' or ${orders.ofdAssignedTo} is null or ${orders.ofdAssignedTo} = ${me})` : undefined))
      .limit(40);
    for (const o of flags) {
      if (!o.f) continue;
      const phone = digits(o.customer.phone);
      const [conv] = await db.select({ id: waConversations.id }).from(waConversations).where(and(eq(waConversations.storeId, store.id), eq(waConversations.phone, phone))).limit(1);
      out.push({
        key: `f${o.id}`, kind: o.f.kind, about: "ndr", storeId: store.id, store: store.name, orderId: o.id, orderLink: `/dashboard/orders/${encodeURIComponent(o.id)}`, name: nameOf(o),
        customer: [o.customer.firstName, o.customer.lastName].filter(Boolean).join(" "), phone, city: o.customer.city ?? "", said: courierSaid(o.ndrReason),
        text: o.f.kind === "received" ? `EMERGENCY: customer kehta hai parcel mil gaya, lekin courier par abhi "${o.f.status ?? "not delivered"}" hai. Turant courier ko mail karke Delivered mark karwao, warna RTO ho jayega.${o.f.shots ? ` Customer ne ${o.f.shots} photo bheji (chat mein).` : " Wai photos maang raha hai."}`
          : o.f.kind === "refused" ? "Customer ne khud parcel cancel karne ko kaha. Wai ne do baar samjhaya, phir bhi nahi maane. Ticket nahi bana."
          : o.f.kind === "no_money" ? "Customer ne kaha abhi paise nahi hain. Wai samjha raha hai. Ticket nahi bana." : `Customer ${o.f.date ? `${o.f.date} ko` : "3 din ke baad"} delivery maang raha hai. Wai 3 din ke andar lene ke liye samjha raha hai. Ticket nahi bana.`,
        summary: o.f.said || undefined, at: o.f.at, chat: conv ? `${base}/inbox?c=${conv.id}` : null, link: `${base}/calls?mode=alerts`,
      });
    }
    // Failed deliveries / returns Wai asked about
    const rows = await db.select({ id: orders.id, name: orders.shopifyOrderName, customer: orders.customer, wc: orders.waiCall, ndrReason: orders.ndrReason, ship: orders.shipStatus, ofd: orders.ofdAssignedTo })
      .from(orders).where(and(eq(orders.storeId, store.id), gte(orders.createdAt, new Date(Date.now() - 40 * 86400_000)),
        sql`${orders.waiCall}->>'kind' in ('ndr','rto') and coalesce(${orders.waiCall}->>'seen', '') <> 'true' and (${orders.waiCall}->>'at')::timestamptz >= ${since.toISOString()}::timestamptz`,
        or(atDoorSql(), finishedSql()), me != null ? sql`(${orders.ofdAssignedTo} is null or ${orders.ofdAssignedTo} = ${me})` : undefined))
      .orderBy(desc(sql`${orders.waiCall}->>'at'`)).limit(80);
    for (const o of rows) {
      if (withIssue.has(o.id) || !o.wc) continue;
      const phone = digits(o.customer.phone);
      const [conv] = await db.select({ id: waConversations.id, lastIn: waConversations.lastInboundAt }).from(waConversations)
        .where(and(eq(waConversations.storeId, store.id), eq(waConversations.phone, phone))).limit(1);
      const at = Date.parse(o.wc.at);
      const replied = !!conv?.lastIn && conv.lastIn.getTime() > at;
      const about = o.wc.kind === "rto" ? "rto" : "ndr";
      const kind: WaiAlert["kind"] = !o.wc.sent ? "not_sent" : replied ? "replied" : Date.now() - at > 2 * 3600_000 ? "no_reply" : "asked";
      const said = about === "ndr" ? (o.wc.reason?.startsWith("4 pm") ? "Out for delivery, not delivered by 4 pm" : courierSaid(o.ndrReason) || "No reason given") : `RTO started${o.ndrReason ? ` · last NDR: ${courierSaid(o.ndrReason)}` : ""}`;
      // The customer answered after Wai's message: a short summary for the delivery manager (made once per new reply)
      if (replied && conv && (!o.wc.summaryAt || Date.parse(o.wc.summaryAt) < conv.lastIn!.getTime() || (o.wc.summary && looksEnglish(o.wc.summary))))
        void summarise(store, { id: o.id, name: o.name, wc: o.wc, ofd: o.ofd, customer: [o.customer.firstName, o.customer.lastName].filter(Boolean).join(" ") }, conv.id, conv.lastIn!);
      const text = kind === "not_sent" ? "Wai couldn't message them (WhatsApp chat closed). Please call the customer."
        : kind === "no_reply" ? "No reply to Wai for 2+ hours. Please call the customer."
        : kind === "replied" ? (o.wc.summary ? "The customer replied:" : "The customer replied. Summary coming…")
        : about === "rto" ? "Wai asked if they still want it. Waiting for their reply." : "Wai told them what the delivery boy said and asked if it's true. Waiting for their reply.";
      out.push({
        key: `o${o.id}`, kind, about, storeId: store.id, store: store.name, orderId: o.id, orderLink: `/dashboard/orders/${encodeURIComponent(o.id)}`, name: nameOf(o), customer: [o.customer.firstName, o.customer.lastName].filter(Boolean).join(" "),
        phone, city: o.customer.city ?? "", said, text, ...(replied && o.wc.summary ? { summary: o.wc.summary } : {}), at: o.wc.at, chat: conv ? `${base}/inbox?c=${conv.id}` : null, link: `${base}/calls?mode=alerts`,
      });
    }
  }
  // Delivery boy's number / screenshot from the customer: on that order's alert, or an alert of its own
  if (out.length || ids.length) {
    for (const store of list) {
      const me = await meIn(store, viewer);
      const base = storePath(store.id);
      const boys = await db.select({ id: orders.id, name: orders.shopifyOrderName, customer: orders.customer, b: orders.deliveryBoy, ndrReason: orders.ndrReason })
        .from(orders).where(and(eq(orders.storeId, store.id), gte(orders.createdAt, new Date(Date.now() - 40 * 86400_000)),
          sql`${orders.deliveryBoy} is not null and coalesce(${orders.deliveryBoy}->>'seen', '') <> 'true' and (${orders.deliveryBoy}->>'at')::timestamptz >= ${new Date(Date.now() - 36 * 3600_000).toISOString()}::timestamptz`,
          or(atDoorSql(), finishedSql()), me != null ? sql`(${orders.ofdAssignedTo} is null or ${orders.ofdAssignedTo} = ${me})` : undefined)).limit(40);
      for (const o of boys) {
        if (!o.b) continue;
        const boy = { phone: o.b.phone, shots: (o.b.shots ?? []).map((m) => `${base}/inbox/media/${m}`), said: o.b.said };
        const same = out.find((a) => a.orderId === o.id);
        if (same) { same.boy = boy; continue; }
        const phone = digits(o.customer.phone);
        const [conv] = await db.select({ id: waConversations.id }).from(waConversations).where(and(eq(waConversations.storeId, store.id), eq(waConversations.phone, phone))).limit(1);
        out.push({
          key: `b${o.id}`, kind: "boy", about: "ndr", storeId: store.id, store: store.name, orderId: o.id, orderLink: `/dashboard/orders/${encodeURIComponent(o.id)}`, name: nameOf(o),
          customer: [o.customer.firstName, o.customer.lastName].filter(Boolean).join(" "), phone, city: o.customer.city ?? "", said: courierSaid(o.ndrReason),
          text: "Customer ne Wai ko delivery boy ki jaankari di hai. Delivery boy se baat karke parcel deliver karwayein.", at: o.b.at,
          chat: conv ? `${base}/inbox?c=${conv.id}` : null, link: `${base}/calls?mode=alerts`, boy,
        });
      }
    }
  }
  // NDR escalation by mail, where the store connected its mailbox
  for (const store of list.filter((s) => mailConnected(s))) {
    const mine = out.filter((a) => a.storeId === store.id && a.orderId);
    const sent = await ndrMailsFor(store.id, [...new Set(mine.map((a) => a.orderId))]).catch(() => new Map());
    for (const a of mine) a.mail = { ...(sent.get(a.orderId) ?? {}), ready: Boolean(store.mailbox?.ndrTo) };
  }
  // Each alert's tab from the parcel's status now
  const ids2 = [...new Set(out.map((a) => a.orderId))];
  if (ids2.length) {
    const st = await db.select({ id: orders.id, shipStatus: orders.shipStatus, deliveredAt: orders.deliveredAt, rtoStartedAt: orders.rtoStartedAt, shipStatusAt: orders.shipStatusAt, shipStatusRaw: orders.shipStatusRaw, ndrReason: orders.ndrReason })
      .from(orders).where(inArray(orders.id, ids2));
    const by = new Map(st.map((o) => [o.id, stateOf(o)]));
    for (const a of out) a.state = by.get(a.orderId) ?? "open";
  }
  // Open: newest first. Solved / Failed: newest first too.
  return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 120);
}

/** Popup actions: ticket copied (Wai tells the customer), complaint solved, or "Got it" on an order alert. */
export async function waiAlertAction(viewer: Viewer, intent: string, storeId: number, id: string, by: string, extra: { ticket?: string; note?: string } = {}) {
  const ids = await flipStores(viewer).catch(() => [] as number[]);
  if (!ids.includes(storeId)) return { error: "Not allowed" };
  const [store] = await db.select().from(stores).where(eq(stores.id, storeId)).limit(1);
  if (!store) return { error: "Store not found" };
  if (intent === "copied") return ticketCopied(store, Number(id), by);
  if (intent === "done") return closeIssue(store, Number(id), by);
  if (intent === "seen_boy") {
    await db.update(orders).set({ deliveryBoy: sql`${orders.deliveryBoy} || '{"seen": true}'::jsonb` }).where(and(eq(orders.id, id), eq(orders.storeId, storeId)));
    return { ok: "OK" };
  }
  if (intent === "seen_flag") {
    await db.update(orders).set({ waiFlag: sql`${orders.waiFlag} || '{"seen": true}'::jsonb` }).where(and(eq(orders.id, id), eq(orders.storeId, storeId)));
    return { ok: "OK" };
  }
  if (intent === "ndr1" || intent === "ndr2") return sendNdrMail(store, id, intent === "ndr1" ? 1 : 2, extra.ticket ?? "", by, extra.note ?? "")
    .then((r) => ("ok" in r ? { ok: intent === "ndr1" ? "Mail sent to the courier" : "Escalation sent" } : r));
  if (intent === "seen") {
    await db.update(orders).set({ waiCall: sql`${orders.waiCall} || '{"seen": true}'::jsonb` }).where(and(eq(orders.id, id), eq(orders.storeId, storeId)));
    return { ok: "OK" };
  }
  return { error: "Unknown action" };
}
