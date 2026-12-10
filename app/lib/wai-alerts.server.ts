// Wai alerts for the delivery manager (NDR / OFD): one live list, shown in the animated popup on every dashboard page.
//  • complaint  – the customer told Wai what really happened; the courier ticket is ready to copy
//  • no_reply   – Wai asked about the failed delivery 2+ hours ago, no answer: call them
//  • asked      – Wai asked, waiting for the customer
//  • replied    – the customer answered (Wai is handling it), open the chat to read
//  • not_sent   – Wai couldn't message (WhatsApp chat closed, template not approved): call them
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { db, orders, stores, waConversations, type Store } from "~/db.server";
import type { Viewer } from "./auth.server";
import { closeIssue, issueBoard, ticketCopied } from "./delivery-issues.server";
import { flipStores } from "./delivery-flips.server";
import { ofdCallersFor } from "./ofd-calls.server";
import { storePath } from "./store-code";
import { ndrInHinglish } from "./wai-calls.server";

export type WaiAlert = {
  key: string; kind: "complaint" | "no_reply" | "asked" | "replied" | "not_sent"; about: "ndr" | "rto" | "other";
  storeId: number; store: string; orderId: string; name: string; customer: string; phone: string; city: string;
  said: string; text: string; at: string; chat: string | null; link: string; issueId?: number; ticket?: string[]; late?: boolean;
};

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
    const issues = await issueBoard(store, me).catch(() => []);
    const withIssue = new Set(issues.map((i) => i.orderId));
    for (const i of issues) {
      out.push({
        key: `i${i.id}`, kind: "complaint", about: "other", storeId: store.id, store: store.name, orderId: i.orderId, name: i.name, customer: i.customer, phone: i.phone, city: i.city,
        said: i.ndrReason ? ndrInHinglish(i.ndrReason) : "", text: `${i.kind}: ${i.summary}${i.wants ? ` · Wants: ${i.wants}` : ""}`, at: i.at,
        chat: i.convId ? `${base}/inbox?c=${i.convId}` : null, link: `${base}/calls?mode=alerts`, issueId: i.id, ticket: i.ticket, late: i.late,
      });
    }
    // Failed deliveries / returns Wai asked about
    const rows = await db.select({ id: orders.id, name: orders.shopifyOrderName, customer: orders.customer, wc: orders.waiCall, ndrReason: orders.ndrReason, ship: orders.shipStatus, ofd: orders.ofdAssignedTo })
      .from(orders).where(and(eq(orders.storeId, store.id), gte(orders.createdAt, new Date(Date.now() - 40 * 86400_000)),
        sql`${orders.waiCall}->>'kind' in ('ndr','rto') and coalesce(${orders.waiCall}->>'seen', '') <> 'true' and (${orders.waiCall}->>'at')::timestamptz >= ${since.toISOString()}::timestamptz`,
        sql`coalesce(${orders.shipStatus}, '') not in ('delivered','returned','cancelled')`, me != null ? sql`(${orders.ofdAssignedTo} is null or ${orders.ofdAssignedTo} = ${me})` : undefined))
      .orderBy(desc(sql`${orders.waiCall}->>'at'`)).limit(60);
    for (const o of rows) {
      if (withIssue.has(o.id) || !o.wc) continue;
      const phone = digits(o.customer.phone);
      const [conv] = await db.select({ id: waConversations.id, lastIn: waConversations.lastInboundAt }).from(waConversations)
        .where(and(eq(waConversations.storeId, store.id), eq(waConversations.phone, phone))).limit(1);
      const at = Date.parse(o.wc.at);
      const replied = !!conv?.lastIn && conv.lastIn.getTime() > at;
      const about = o.wc.kind === "rto" ? "rto" : "ndr";
      const kind: WaiAlert["kind"] = !o.wc.sent ? "not_sent" : replied ? "replied" : Date.now() - at > 2 * 3600_000 ? "no_reply" : "asked";
      const said = about === "ndr" ? (o.wc.reason?.startsWith("4 pm") ? "out for delivery, not delivered by 4 pm" : ndrInHinglish(o.ndrReason)) : "parcel is going back (RTO)";
      const text = kind === "not_sent" ? "Wai couldn't message them (WhatsApp chat closed). Please call the customer."
        : kind === "no_reply" ? "No reply to Wai for 2+ hours. Please call the customer."
        : kind === "replied" ? "The customer replied. Wai is handling it; open the chat to read."
        : about === "rto" ? "Wai asked if they still want it. Waiting for their reply." : "Wai told them what the delivery boy said and asked if it's true. Waiting for their reply.";
      out.push({
        key: `o${o.id}`, kind, about, storeId: store.id, store: store.name, orderId: o.id, name: nameOf(o), customer: [o.customer.firstName, o.customer.lastName].filter(Boolean).join(" "),
        phone, city: o.customer.city ?? "", said, text, at: o.wc.at, chat: conv ? `${base}/inbox?c=${conv.id}` : null, link: `${base}/calls?mode=alerts`,
      });
    }
  }
  const rank: Record<WaiAlert["kind"], number> = { complaint: 0, no_reply: 1, not_sent: 2, replied: 3, asked: 4 };
  return out.sort((a, b) => rank[a.kind] - rank[b.kind] || Date.parse(b.at) - Date.parse(a.at)).slice(0, 60);
}

/** Popup actions: ticket copied (Wai tells the customer), complaint solved, or "Got it" on an order alert. */
export async function waiAlertAction(viewer: Viewer, intent: string, storeId: number, id: string, by: string) {
  const ids = await flipStores(viewer).catch(() => [] as number[]);
  if (!ids.includes(storeId)) return { error: "Not allowed" };
  const [store] = await db.select().from(stores).where(eq(stores.id, storeId)).limit(1);
  if (!store) return { error: "Store not found" };
  if (intent === "copied") return ticketCopied(store, Number(id), by);
  if (intent === "done") return closeIssue(store, Number(id), by);
  if (intent === "seen") {
    await db.update(orders).set({ waiCall: sql`${orders.waiCall} || '{"seen": true}'::jsonb` }).where(and(eq(orders.id, id), eq(orders.storeId, storeId)));
    return { ok: "OK" };
  }
  return { error: "Unknown action" };
}
