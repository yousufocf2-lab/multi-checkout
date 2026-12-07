// Inbox and Wai rules that run on their own:
// - a customer with a delivered order on a "hide" store is never shown in its inbox and Wai never replies;
// - on a "stop after delivery" store, Wai stops replying once the customer's order is delivered (the chat stays);
// - on every store, Wai stops once an order of the customer is cancelled on a confirmation call.
// The last two stop Wai until someone in the team turns it back on for that customer.
import { and, eq, gt, isNotNull, sql, type SQL } from "drizzle-orm";
import { db, orders, platformSettings, waConversations, type InboxRules, type Store } from "~/db.server";
import { setWaiBlocked } from "./wa-ai.server";

let cache: { at: number; rules: Required<InboxRules> } | null = null;

export async function inboxRules(): Promise<Required<InboxRules>> {
  if (cache && Date.now() - cache.at < 30_000) return cache.rules;
  const [row] = await db.select({ s: platformSettings.specialLogic }).from(platformSettings).where(eq(platformSettings.id, 1)).limit(1);
  const r = row?.s?.inboxRules ?? {};
  const ids = (v: unknown) => (Array.isArray(v) ? [...new Set(v.map(Number).filter((n) => Number.isInteger(n) && n > 0))] : []);
  cache = { at: Date.now(), rules: { hideDelivered: ids(r.hideDelivered), stopWaiDelivered: ids(r.stopWaiDelivered), waiRules: { text: String(r.waiRules?.text ?? "").slice(0, 6000), storeIds: ids(r.waiRules?.storeIds) } } };
  return cache.rules;
}
export function clearInboxRulesCache() { cache = null; }

/** The super admin's own rules for Wai on this store ("" if none): they come before the store's own info. */
export async function waiOwnerRules(storeId: number) {
  const r = (await inboxRules()).waiRules;
  return r.storeIds.includes(storeId) ? r.text.trim() : "";
}

/** The order's customer phone is this 10-digit number (orders keep it as typed: 10 digits, or with 91 / +91). */
const samePhone = (phoneCol: SQL | typeof waConversations.phone) =>
  sql`(${orders.customer}->>'phone') in (${phoneCol}, '91' || ${phoneCol}, '+91' || ${phoneCol})`;

/** SQL for the inbox list: true when the conversation must stay hidden (its store hides delivered customers). */
export async function hiddenConversationSql(storeId: number): Promise<SQL | undefined> {
  const r = await inboxRules();
  if (!r.hideDelivered.includes(storeId)) return undefined;
  return sql`not exists (select 1 from ${orders} where ${orders.storeId} = ${waConversations.storeId} and ${samePhone(waConversations.phone)} and ${orders.deliveredAt} is not null)`;
}

async function hasOrder(storeId: number, phone: string, cond: SQL) {
  const [o] = await db.select({ id: orders.id }).from(orders).where(and(eq(orders.storeId, storeId), samePhone(sql`${phone}`), cond)).limit(1);
  return Boolean(o);
}

/**
 * Checked before Wai replies. True = stay quiet. Delivery / cancel stops are saved on the conversation,
 * so the team sees "Wai is off for this customer" and can turn it back on.
 */
export async function waiAutoStopped(store: Store, conv: { id: number; phone: string; ai: { allowedAt?: string } | null }) {
  try {
    const r = await inboxRules();
    const phone = conv.phone.slice(-10);
    if (r.hideDelivered.includes(store.id) && await hasOrder(store.id, phone, isNotNull(orders.deliveredAt))) return true;
    const since = conv.ai?.allowedAt ? new Date(conv.ai.allowedAt) : new Date(0);
    if (await hasOrder(store.id, phone, and(eq(orders.callStatus, "cancelled"), gt(orders.callAt, since))!)) {
      await setWaiBlocked(store.id, conv.id, "Rule: order cancelled on a call");
      return true;
    }
    if (r.stopWaiDelivered.includes(store.id) && await hasOrder(store.id, phone, gt(orders.deliveredAt, since))) {
      await setWaiBlocked(store.id, conv.id, "Rule: order delivered");
      return true;
    }
    return false;
  } catch (e) {
    console.error("[inbox-rules]", e instanceof Error ? e.message : e);
    return false;
  }
}

/** An order was cancelled on a confirmation call: stop Wai for that customer right away (if they have a chat). */
export async function stopWaiForCancel(storeId: number, phone: string | null | undefined) {
  const p = String(phone ?? "").replace(/\D/g, "").slice(-10);
  if (p.length !== 10) return;
  const [c] = await db.select({ id: waConversations.id, ai: waConversations.ai }).from(waConversations).where(and(eq(waConversations.storeId, storeId), eq(waConversations.phone, p))).limit(1);
  if (c && !c.ai?.blocked) await setWaiBlocked(storeId, c.id, "Rule: order cancelled on a call");
}
