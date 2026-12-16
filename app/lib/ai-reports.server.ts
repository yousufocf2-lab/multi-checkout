// Wai's read-only reports: everything the dashboard shows that the data tools didn't cover yet.
// Remittance, abandoned checkouts, wallet balance (read only), Meta ads by campaign, team performance, live visitors,
// WhatsApp inbox and product reviews. Scoped to the one store.
import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import { catalogItems, checkoutSessions, db, orders, productReviews, waConversations, wallets, walletTransactions, type Store } from "~/db.server";
import { addDays } from "./dates";
import { metaReady } from "./ads.server";
import { liveSnapshot } from "./live.server";
import { fetchInsights } from "./meta.server";
import { remittance } from "./remittance.server";
import { teamReport } from "./team-report.server";

type In = Record<string, unknown>;
const todayIST = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const isDay = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
function win(i: In) {
  const until = isDay(i.until) ? i.until : todayIST();
  const since = isDay(i.since) ? i.since : until;
  const [a, b] = since <= until ? [since, until] : [until, since];
  return { since: a, until: b, from: new Date(`${a}T00:00:00+05:30`), to: new Date(`${addDays(b, 1)}T00:00:00+05:30`) };
}
const R = (paise: number) => Math.round(paise) / 100;

export async function remittanceReport(store: Store, i: In) {
  const w = win(i);
  const pay = i.payment === "cod" || i.payment === "prepaid" ? i.payment : "all";
  const r = await remittance(store.id, { preset: "custom", since: w.since, until: w.until }, pay as never);
  const t = r.totals as Record<string, number>;
  return {
    range: { since: w.since, until: w.until }, note: "Money from orders DELIVERED in this period (by delivery date). COD = cash the courier collected and owes the store; prepaid = paid online.",
    totals: Object.fromEntries(Object.entries(t).map(([k, v]) => [k, /orders/i.test(k) ? v : Math.round(v)])),
    couriers: (r.couriers as Record<string, unknown>[]).map((c) => Object.fromEntries(Object.entries(c).map(([k, v]) => [k, typeof v === "number" && !/orders/i.test(k) ? Math.round(v) : v]))),
    orders: r.list.slice(0, 30).map((o) => ({ order: o.name, method: o.method, amount: Math.round(o.amount), courier: o.courier, awb: o.awb, customer: o.customer, city: o.city, delivered: o.at.slice(0, 10) })),
    totalOrdersInList: r.listTotal,
  };
}

export async function abandonedCheckouts(store: Store, i: In) {
  const w = win(i);
  const where = and(
    eq(checkoutSessions.storeId, store.id), gte(checkoutSessions.createdAt, w.from), lt(checkoutSessions.createdAt, w.to),
    sql`${checkoutSessions.updatedAt} < now() - interval '30 minutes'`,
    sql`not exists (select 1 from ${orders} o where o.session_id = ${checkoutSessions.id} and o.status in ('paid','cod_placed'))`,
  );
  const [agg] = await db.select({
    n: sql<number>`count(*)::int`, value: sql<string>`coalesce(sum(${checkoutSessions.cartValue}), 0)`,
    withPhone: sql<number>`count(*) filter (where coalesce(${checkoutSessions.customer}->>'phone', '') <> '')::int`,
  }).from(checkoutSessions).where(where);
  const limit = Math.max(1, Math.min(50, Number(i.limit) || 25));
  const rows = await db.select({ at: checkoutSessions.createdAt, c: checkoutSessions.customer, value: checkoutSessions.cartValue, items: checkoutSessions.items, call: checkoutSessions.callStatus, sent: checkoutSessions.recoverySent, paid: checkoutSessions.paymentAttempted })
    .from(checkoutSessions).where(and(where, sql`coalesce(${checkoutSessions.customer}->>'phone', '') <> ''`)).orderBy(desc(checkoutSessions.createdAt)).limit(limit);
  return {
    range: { since: w.since, until: w.until }, abandoned: agg?.n ?? 0, withPhone: agg?.withPhone ?? 0, cartValue: Math.round(R(Number(agg?.value ?? 0))),
    list: rows.map((r) => {
      const c = (r.c ?? {}) as Record<string, string>;
      const items = (Array.isArray(r.items) ? r.items : []) as { title?: string; quantity?: number }[];
      return {
        at: new Date(r.at.getTime() + 5.5 * 3600_000).toISOString().slice(0, 16).replace("T", " "), name: `${c.firstName ?? ""} ${c.lastName ?? ""}`.trim(), phone: c.phone ?? "",
        city: c.city ?? "", cart: Math.round(R(r.value ?? 0)), items: items.map((x) => `${x.title ?? ""}${(x.quantity ?? 1) > 1 ? ` x${x.quantity}` : ""}`).join(", ").slice(0, 120),
        triedPaying: Boolean(r.paid), whatsappReminders: r.sent ?? 0, callStatus: r.call ?? null,
      };
    }),
  };
}

export async function walletReport(store: Store) {
  const [w] = await db.select().from(wallets).where(eq(wallets.storeId, store.id)).limit(1);
  if (!w) return { note: "No wallet yet." };
  const tx = await db.select().from(walletTransactions).where(eq(walletTransactions.walletId, w.id)).orderBy(desc(walletTransactions.createdAt)).limit(15);
  return {
    balance: R(Number(w.balancePaise)), note: "Read only. Recharges are done by the owner on the Wallet page.",
    recent: tx.map((t) => ({ at: t.createdAt.toISOString().slice(0, 10), type: t.type, amount: R(Number(t.amountPaise)), balanceAfter: R(Number(t.balanceAfterPaise)), note: t.note })),
  };
}

export async function adsReport(store: Store, i: In) {
  if (!metaReady(store)) return { note: "Meta ads account isn't connected for this store (Growth → Ads)." };
  const w = win(i);
  const r = await fetchInsights(store, { since: w.since, until: w.until });
  const slim = (x: Record<string, unknown>) => Object.fromEntries(Object.entries(x).filter(([, v]) => v != null && v !== "").map(([k, v]) => [k, typeof v === "number" ? Math.round(v * 100) / 100 : v]));
  return {
    range: { since: w.since, until: w.until }, account: slim(r.totals as Record<string, unknown>),
    campaigns: r.campaigns.slice(0, 25).map((c) => slim(c as Record<string, unknown>)),
    daily: r.daily.slice(-31).map((d) => slim(d as Record<string, unknown>)),
    note: "Numbers are from Meta (purchases = what Meta counts). Compare with orders_by_source for orders Growpefy saw from Meta ads.",
  };
}

export async function teamPerformance(store: Store, i: In) {
  const w = win(i);
  const r = await teamReport(store, w.from, w.to);
  const wai = r.wai;
  return {
    range: { since: w.since, until: w.until }, members: r.members,
    // The whole team with each order counted once (don't add up members: two people can work on one order)
    wholeTeam: r.team,
    // Wai (you) on WhatsApp: orders you confirmed / cancelled yourself, and how they went
    wai: wai ? {
      confirmedByYou: wai.confirmed, cancelledByYou: wai.cancelled, ofThoseDelivered: wai.delivered, ofThoseRto: wai.rto, ofThoseStillOpen: wai.open,
      confirmedValue: Math.round(wai.confirmedValue / 100), deliveredValue: Math.round(wai.deliveredRevenue / 100),
      chatsYouReplied: wai.chats, repliesSent: wai.replies, chatsHandedToTeam: wai.handedOver, failedDeliveryChats: wai.ndrChats,
    } : { confirmedByYou: 0, note: "No Wai activity in this period." },
    note: "\"wai\" is you (Wai): answer questions about what you did from it, in the first person (\"maine X orders confirm kiye\").",
  };
}

export async function liveNow(store: Store) {
  const s = await liveSnapshot(store.id);
  return {
    onlineNow: s.total, stages: s.stages, devices: s.devices, cartValue: Math.round(R(s.cartValuePaise)), topPages: s.pages, sources: s.sources,
    peakToday: s.peak, visitors: s.visitors.slice(0, 20).map((v) => ({ name: v.name, where: v.where, page: v.page, stage: v.stage, device: v.device, source: v.source, cart: v.cartQty ? Math.round(R(v.cartPaise)) : 0 })),
    recentEvents: s.events.slice(0, 10).map((e) => ({ at: new Date(e.at + 5.5 * 3600_000).toISOString().slice(11, 16), text: e.text, sub: e.sub })),
  };
}

export async function inboxSummary(store: Store) {
  const rows = await db.select().from(waConversations).where(eq(waConversations.storeId, store.id)).orderBy(desc(waConversations.lastMessageAt)).limit(25);
  const last = rows.length ? await db.execute(sql`select distinct on (conversation_id) conversation_id, body, direction from wa_messages where conversation_id in (${sql.join(rows.map((r) => sql`${r.id}`), sql`, `)}) order by conversation_id, created_at desc`) : [];
  const by = new Map((last as unknown as { conversation_id: number; body: string; direction: string }[]).map((m) => [m.conversation_id, m]));
  return {
    unreadChats: rows.filter((r) => r.unread > 0).length,
    chats: rows.map((r) => ({ name: r.name, phone: r.phone, unread: r.unread, lastAt: r.lastMessageAt.toISOString().slice(0, 16).replace("T", " "), last: by.get(r.id) ? `${by.get(r.id)!.direction === "in" ? "Customer" : "Store"}: ${by.get(r.id)!.body.slice(0, 120)}` : "" })),
    note: "Replying from chat isn't available; open the inbox to reply.",
  };
}

export async function reviewsReport(store: Store, i: In) {
  const rows = await db.select({ r: productReviews, product: catalogItems.title }).from(productReviews)
    .leftJoin(catalogItems, eq(catalogItems.id, productReviews.productId))
    .where(and(eq(productReviews.storeId, store.id), i.status === "pending" || i.status === "approved" || i.status === "rejected" ? eq(productReviews.status, i.status) : undefined))
    .orderBy(desc(productReviews.createdAt)).limit(30);
  const [agg] = await db.select({ n: sql<number>`count(*)::int`, avg: sql<string>`round(avg(${productReviews.rating})::numeric, 2)` }).from(productReviews).where(eq(productReviews.storeId, store.id));
  return {
    total: agg?.n ?? 0, averageRating: Number(agg?.avg ?? 0),
    latest: rows.map(({ r, product }) => ({ product, rating: r.rating, title: r.title, text: (r.body ?? "").slice(0, 200), by: r.authorName, status: r.status, verified: r.verified, at: r.createdAt.toISOString().slice(0, 10) })),
  };
}

const RANGE = { since: { type: "string", description: "YYYY-MM-DD" }, until: { type: "string", description: "YYYY-MM-DD" } };
export const REPORT_TOOLS = [
  { name: "remittance_report", description: "COD remittance and prepaid money from delivered orders in a date range (by delivery date): totals, per courier, and the orders. Use for 'remittance kitna hai', 'courier se kitna paisa aana hai'. For 'ab tak' use a wide range (e.g. since the first order).", input_schema: { type: "object", properties: { ...RANGE, payment: { type: "string", enum: ["all", "cod", "prepaid"] } } } },
  { name: "abandoned_checkouts", description: "Abandoned checkouts in a date range: count, cart value, and the latest ones with name, phone, city, cart, items, reminders sent and call status.", input_schema: { type: "object", properties: { ...RANGE, limit: { type: "number" } } } },
  { name: "wallet_balance", description: "Growpefy wallet balance and the latest wallet transactions (read only).", input_schema: { type: "object", properties: {} } },
  { name: "ads_report", description: "Meta ads for a date range from the ad account: spend, purchases, cost per purchase, ROAS, CTR etc. for the account, each campaign and each day.", input_schema: { type: "object", properties: RANGE } },
  { name: "team_performance", description: "Each team member's work in a date range: order confirmation calls (confirmed, cancelled, delivered, RTO), abandoned-cart calls (converted), delivery calls. Also YOUR OWN work (Wai): orders you confirmed or cancelled on WhatsApp and how many of them were delivered — use it for \"tumne kitne orders confirm kiye\".", input_schema: { type: "object", properties: RANGE } },
  { name: "live_visitors", description: "Who is on the website right now: count, checkout stage, devices, cart value, pages, sources, visitors and recent events.", input_schema: { type: "object", properties: {} } },
  { name: "whatsapp_inbox", description: "Latest WhatsApp chats with customers: name, phone, unread count and the last message.", input_schema: { type: "object", properties: {} } },
  { name: "product_reviews", description: "Product reviews: total, average rating and the latest reviews (optionally by status: approved / pending / rejected).", input_schema: { type: "object", properties: { status: { type: "string", enum: ["approved", "pending", "rejected"] } } } },
] as const;

export async function runReport(store: Store, name: string, input: In) {
  switch (name) {
    case "remittance_report": return remittanceReport(store, input);
    case "abandoned_checkouts": return abandonedCheckouts(store, input);
    case "wallet_balance": return walletReport(store);
    case "ads_report": return adsReport(store, input);
    case "team_performance": return teamPerformance(store, input);
    case "live_visitors": return liveNow(store);
    case "whatsapp_inbox": return inboxSummary(store);
    case "product_reviews": return reviewsReport(store, input);
    default: return null;
  }
}
