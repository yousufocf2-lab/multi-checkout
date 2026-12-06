// "Changed their mind": an order was cancelled on a confirmation call, then the customer writes on WhatsApp that they
// want it after all. Wai spots that and sends the order back to the caller who cancelled it (a red alert). The caller
// sees only that customer's chat, can reply, and can bring the order back (only orders Wai sent to them).
import { pushToPeople } from "./push.server";
import { and, desc, eq, gt, gte, isNull, or, sql } from "drizzle-orm";
import { catalogVariants, db, orders, stores, waConversations, waMessages, type Order, type OrderEvent, type OrderRevive, type Store } from "~/db.server";
import type { Viewer } from "~/lib/auth.server";
import { storePath } from "~/lib/store-code";
import { aiModel } from "./ai.server";

const API = "https://api.anthropic.com/v1/messages";
const WINDOW_DAYS = 10;

const samePhone = (phone: string) => sql`(${orders.customer}->>'phone') in (${phone}, ${"91" + phone}, ${"+91" + phone})`;

/** A short yes / no from the AI: does the customer want the cancelled order after all? */
async function wantsItBack(items: string, chat: string): Promise<boolean> {
  const res = await fetch(API, {
    method: "POST",
    headers: { "x-api-key": process.env.ANTHROPIC_API_KEY ?? "", "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: aiModel(), max_tokens: 5,
      system: "An online store's order was cancelled on a phone call. Read the customer's WhatsApp messages written after that. Answer only YES or NO: does the customer want this order (or the same product) after all, or still think the order is on its way (e.g. asks if it is confirmed, when it will come, says 'mujhe chahiye', 'cancel mat karo', 'bhej do')? Complaints, refund questions, 'no thanks' or unrelated talk = NO.",
      messages: [{ role: "user", content: `Order: ${items}\n\nCustomer messages after the cancel:\n${chat}` }],
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const j = (await res.json().catch(() => ({}))) as { content?: { type: string; text?: string }[] };
  return /^\s*yes/i.test(j.content?.find((b) => b.type === "text")?.text ?? "");
}

/**
 * Runs before Wai replies (also while Wai is off after the cancel). If the customer's call-cancelled order is
 * wanted after all, it goes back to the caller. Returns true when it did.
 */
export async function checkRevive(store: Store, conv: { id: number; phone: string }) {
  try {
    const phone = conv.phone.slice(-10);
    const [o] = await db.select().from(orders).where(and(
      eq(orders.storeId, store.id), samePhone(phone), eq(orders.status, "cancelled"), eq(orders.callStatus, "cancelled"),
      gte(orders.callAt, new Date(Date.now() - WINDOW_DAYS * 86_400_000)), isNull(orders.revive),
    )).orderBy(desc(orders.callAt)).limit(1);
    if (!o?.callAt) return false;
    // A newer order already placed: nothing to bring back
    const [newer] = await db.select({ id: orders.id }).from(orders).where(and(eq(orders.storeId, store.id), samePhone(phone), gt(orders.createdAt, o.createdAt), or(eq(orders.status, "cod_placed"), eq(orders.status, "paid")))).limit(1);
    if (newer) return false;
    const msgs = await db.select({ body: waMessages.body, kind: waMessages.kind }).from(waMessages)
      .where(and(eq(waMessages.conversationId, conv.id), eq(waMessages.direction, "in"), gt(waMessages.createdAt, o.callAt))).orderBy(desc(waMessages.id)).limit(6);
    const chat = msgs.reverse().map((m) => m.body).filter(Boolean).join("\n").slice(0, 1500);
    if (!chat) return false;
    const items = o.items.map((l) => `${l.title.split("|")[0].trim()} × ${l.quantity}`).join(", ");
    if (!(await wantsItBack(items, chat))) return false;
    const revive: OrderRevive = { at: new Date().toISOString(), status: "open", memberId: o.assignedTo ?? null, convId: conv.id, message: msgs.at(-1)?.body?.slice(0, 300) ?? "" };
    const ev: OrderEvent = { at: revive.at, by: "Wai", text: "Customer wants this order after all. Sent back to the caller." } as OrderEvent;
    const [done] = await db.update(orders).set({ revive, timeline: sql`${orders.timeline} || ${JSON.stringify([ev])}::jsonb`, updatedAt: new Date() })
      .where(and(eq(orders.id, o.id), isNull(orders.revive))).returning({ id: orders.id });
    if (done) console.log(`[revive] store ${store.id} order ${o.shopifyOrderName ?? o.id} → caller ${o.assignedTo ?? "owner"}`);
    if (done && store.ownerId) void pushToPeople(store.ownerId, o.assignedTo ?? null, {
      title: `🚨 Customer wants order ${o.shopifyOrderName ?? ""} back`.replace("  ", " "),
      body: `${[o.customer?.firstName, o.customer?.lastName].filter(Boolean).join(" ") || "Customer"}: "${revive.message.slice(0, 120)}"`,
      link: `${storePath(store.id)}/revive/${o.id}`, channel: "alerts", tag: `r${o.id}`,
    }).catch(() => 0);
    return Boolean(done);
  } catch (e) {
    console.error("[revive]", e instanceof Error ? e.message : e);
    return false;
  }
}

/** Who may work on a revived order: the caller it went to, or the owner / a manager. */
export function mayRevive(viewer: Viewer, o: Pick<Order, "revive">) {
  if (!o.revive) return false;
  if (viewer.role === "admin") return true;
  if (!viewer.member) return true; // store owner
  return o.revive.memberId === viewer.member.id || viewer.member.perms.includes("orders");
}

/** Open "wants it back" alerts for this login (red alert on every dashboard page). */
export async function openRevives(viewer: Viewer) {
  if (viewer.role !== "owner") return [];
  let who;
  if (viewer.member) who = sql`(${orders.revive}->>'memberId')::int = ${viewer.member.id}`;
  else {
    const own = await db.select({ id: stores.id }).from(stores).where(eq(stores.ownerId, viewer.userId));
    if (!own.length) return [];
    who = sql`${orders.storeId} in (${sql.join(own.map((s) => sql`${s.id}`), sql`, `)}) and ${orders.revive}->>'memberId' is null`;
  }
  const rows = await db.select({ id: orders.id, storeId: orders.storeId, name: orders.shopifyOrderName, customer: orders.customer, total: orders.total, items: orders.items, revive: orders.revive })
    .from(orders).where(and(sql`${orders.revive}->>'status' = 'open'`, who)).orderBy(desc(sql`${orders.revive}->>'at'`)).limit(20);
  return rows.map((r) => ({
    id: r.id, name: r.name ?? `#${r.id.slice(-6).toUpperCase()}`, customer: [r.customer?.firstName, r.customer?.lastName].filter(Boolean).join(" ") || "Customer", city: r.customer?.city ?? "",
    total: r.total, items: r.items.map((l) => l.title.split("|")[0].trim()).join(", "), message: r.revive?.message ?? "", at: r.revive?.at ?? "",
    link: `${storePath(r.storeId)}/revive/${r.id}`,
  }));
}

/** Brings a call-cancelled order back: Cash on Delivery again, confirmed on the call. */
export async function restoreOrder(store: Store, o: Order, by: string): Promise<{ ok: true; note?: string } | { error: string }> {
  if (!o.revive || o.revive.status !== "open") return { error: "This order isn't waiting to be brought back." };
  if (o.status !== "cancelled") return { error: "This order isn't cancelled." };
  if (o.paymentMethod !== "cod") return { error: "Only Cash on Delivery orders can be brought back here." };
  const now = new Date();
  const events = [{ at: now.toISOString(), by, text: "Order brought back: the customer wanted it after all (confirmed on a call)" }] as OrderEvent[];
  const [done] = await db.update(orders).set({
    status: "cod_placed", cancelledAt: null, cancelReason: null, cancelledBy: null, callStatus: "confirmed", callAt: now,
    ...(o.shipStatus === "cancelled" ? { shipStatus: null, awb: null, courierRef: null } : {}),
    revive: { ...o.revive, status: "restored", doneAt: now.toISOString(), doneBy: by.slice(0, 80) },
    timeline: sql`${orders.timeline} || ${JSON.stringify(events)}::jsonb`, updatedAt: now,
  }).where(and(eq(orders.id, o.id), eq(orders.status, "cancelled"))).returning({ id: orders.id });
  if (!done) return { error: "The order changed. Reload and try again." };
  // Stock that went back on the cancel comes off again (Growpefy products)
  for (const l of o.items) {
    if (!/^gp:\d+$/.test(String(l.variantId ?? ""))) continue;
    await db.update(catalogVariants).set({ stock: sql`greatest(${catalogVariants.stock} - ${l.quantity}, 0)` })
      .where(and(eq(catalogVariants.id, Number(String(l.variantId).slice(3))), eq(catalogVariants.storeId, store.id), sql`${catalogVariants.stock} is not null`));
  }
  // Wai may talk to this customer again
  await db.update(waConversations).set({ ai: sql`coalesce(${waConversations.ai}, '{}'::jsonb) || ${JSON.stringify({ blocked: null, allowedAt: now.toISOString() })}::jsonb` })
    .where(and(eq(waConversations.id, o.revive.convId), eq(waConversations.storeId, store.id)));
  const shopify = Boolean(o.shopifyOrderId && !o.shopifyOrderId.startsWith("gp:"));
  return { ok: true, note: shopify ? `It's active again here. In ${store.platform === "woocommerce" ? "WooCommerce" : "Shopify"} it stays cancelled.` : undefined };
}

/** The customer doesn't want it after all: the alert goes away. */
export async function closeRevive(o: Order, by: string) {
  if (!o.revive || o.revive.status !== "open") return;
  await db.update(orders).set({ revive: { ...o.revive, status: "closed", doneAt: new Date().toISOString(), doneBy: by.slice(0, 80) } }).where(eq(orders.id, o.id));
}
