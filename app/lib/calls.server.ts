// Calling team: employees who phone customers to confirm orders. New orders are shared out round-robin;
// each caller sees full details (with the mobile number) only for their own orders, and a summary of teammates' work.
import { servedIds, tagsFor } from "./served.server";
import { recordOrderForCod } from "./cod.server";
import { riskFor } from "./risk.server";
import { OUTSOURCE_TAG } from "./order-route";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { stopWaiForCancel } from "./inbox-rules.server";
import { onLeave } from "./team-time.server";
import { SHIP_STATUS_LABELS } from "./rto-shield";
import { db, orderCallEvents, orders, stores, teamMembers, type Order, type OrderEvent, type Store } from "~/db.server";
import { cancelOrders } from "./order-actions.server";

export const CALL_PERM = "confirm";
/** With CALL_PERM: no new orders, only follow-ups other callers set, 24 hours after they set them */
export const FOLLOW_ONLY = "followups_only";
const FOLLOW_HANDOFF_MS = 24 * 3600_000;
const CALL_PAGE_SIZE = 50;
const WINDOW_DAYS = 14; // orders older than this aren't put in anyone's queue

/** "CiberModa Smartwatch, Gimbal" → ["cibermoda smartwatch", "gimbal"] (empty = every product). */
export function parseCallProducts(raw: string | null | undefined) {
  return [...new Set(String(raw ?? "").split(/[,\n]/).map((w) => w.trim().toLowerCase().replace(/\s+/g, " ")).filter((w) => w.length >= 2))].slice(0, 20);
}

/** True when a product title has every word of one of the entries ("cibermoda smartwatch" matches "CiberModa AI-Core Smartwatch"). */
export function orderHas(items: { title?: string }[] | null, entries: string[]) {
  const titles = (items ?? []).map((l) => String(l.title ?? "").toLowerCase());
  return entries.some((e) => {
    const words = e.split(" ").filter(Boolean);
    return titles.some((t) => words.every((w) => t.includes(w)));
  });
}

/** Active team members of this store's owner who have the calling permission (explicitly), oldest first. */
export async function callersFor(store: Pick<Store, "id" | "ownerId">) {
  if (!store.ownerId) return [];
  const rows = await db.select({ id: teamMembers.id, name: teamMembers.name, perms: teamMembers.perms, storeIds: teamMembers.storeIds, expiresAt: teamMembers.expiresAt, callProducts: teamMembers.callProducts })
    .from(teamMembers).where(and(eq(teamMembers.scope, "owner"), eq(teamMembers.ownerId, store.ownerId), eq(teamMembers.active, true))).orderBy(asc(teamMembers.id));
  const callers = rows.filter((m) => m.perms.includes(CALL_PERM) && (!m.storeIds || m.storeIds.includes(store.id)) && (!m.expiresAt || m.expiresAt > new Date()));
  // Approved full-day leave today: no new orders (a break doesn't stop them)
  const away = await onLeave(callers.map((m) => m.id)).catch(() => new Set<number>());
  return callers.filter((m) => !away.has(m.id)).map((m) => ({ id: m.id, name: m.name, products: parseCallProducts(m.callProducts), followOnly: m.perms.includes(FOLLOW_ONLY) }));
}

type Caller = Awaited<ReturnType<typeof callersFor>>[number];

/**
 * Who may call this order. Callers limited to some products get every order with those products (and nothing else);
 * all other orders go to the callers without a product limit.
 */
function eligibleFor(items: { title?: string }[] | null, team: Caller[]) {
  const special = team.filter((m) => m.products.length && orderHas(items, m.products));
  return special.length ? special : team.filter((m) => !m.products.length);
}

const open = (storeId: number) => and(
  eq(orders.storeId, storeId), inArray(orders.status, ["paid", "cod_placed"]), isNull(orders.awb), isNull(orders.courierRef),
  or(isNull(orders.callStatus), eq(orders.callStatus, "follow_up")),
  gte(orders.createdAt, new Date(Date.now() - WINDOW_DAYS * 86400_000)),
);

/**
 * Follow-ups another caller set 24+ hours ago go to the follow-up callers (in turn), into their To call, and stay with them.
 * A follow-up a follow-up caller sets stays with them.
 */
async function handOffFollowUps(store: Store, everyone: Caller[]) {
  const fol = everyone.filter((m) => m.followOnly);
  if (!fol.length) return 0;
  const served = await servedIds(store.id);
  const rows = await db.select({ id: orders.id, items: orders.items }).from(orders).where(and(
    inArray(orders.storeId, served), inArray(orders.status, ["paid", "cod_placed"]), eq(orders.callStatus, "follow_up"), isNull(orders.awb), isNull(orders.courierRef),
    lt(orders.callAt, new Date(Date.now() - FOLLOW_HANDOFF_MS)), gte(orders.createdAt, new Date(Date.now() - 30 * 86400_000)),
    or(isNull(orders.assignedTo), sql`${orders.assignedTo} not in (${sql.join(fol.map((m) => sql`${m.id}`), sql`, `)})`),
  )).orderBy(asc(orders.callAt)).limit(500);
  let i = 0;
  for (const o of rows) {
    const pool = fol.some((m) => m.products.length) ? eligibleFor(o.items, fol) : fol;
    const m = (pool.length ? pool : fol)[i++ % (pool.length || fol.length)];
    // In her To call: she calls it fresh, and puts it in her own follow-up if she wants
    await db.update(orders).set({ assignedTo: m.id, assignedAt: new Date(), assignPinned: true, callStatus: null, followUpAt: null }).where(eq(orders.id, o.id));
  }
  if (rows.length) console.log(`[calls] store ${store.id}: ${rows.length} follow-up(s) older than 24h handed to ${fol.map((m) => m.name).join(", ")}`);
  return rows.length;
}

/** One-time (24 Dec 2026, asked on chat): Shaziya becomes the follow-up caller, and every follow-up waiting now goes to her. */
export async function shaziyaFollowUpsDec24() {
  const ms = await db.select().from(teamMembers).where(and(eq(teamMembers.scope, "owner"), eq(teamMembers.active, true), sql`lower(${teamMembers.name}) like '%shaziya%'`));
  for (const m of ms) {
    if (m.perms.includes(FOLLOW_ONLY) || !m.ownerId) continue;
    await db.update(teamMembers).set({ perms: [...new Set([...m.perms, CALL_PERM, FOLLOW_ONLY])] }).where(eq(teamMembers.id, m.id));
    const own = await db.select({ id: stores.id }).from(stores).where(eq(stores.ownerId, m.ownerId));
    const sids = new Set<number>();
    for (const s of own) if (!m.storeIds || m.storeIds.includes(s.id)) for (const x of await servedIds(s.id)) sids.add(x);
    if (!sids.size) continue;
    const moved = await db.update(orders).set({ assignedTo: m.id, assignedAt: new Date(), assignPinned: true }).where(and(
      inArray(orders.storeId, [...sids]), inArray(orders.status, ["paid", "cod_placed"]), eq(orders.callStatus, "follow_up"), isNull(orders.awb), isNull(orders.courierRef),
      gte(orders.createdAt, new Date(Date.now() - 30 * 86400_000)), or(isNull(orders.assignedTo), sql`${orders.assignedTo} <> ${m.id}`),
    )).returning({ id: orders.id });
    console.log(`[calls] ${m.name} (${m.id}) is now the follow-up caller; ${moved.length} follow-up(s) moved to her`);
  }
}

/** Gives every waiting order (none, or a caller who left) to the next caller in turn. */
export async function assignCalls(store: Store) {
  const everyone = await callersFor(store);
  if (!everyone.length) return 0;
  // Follow-up callers keep the orders they have, but get no new ones (only follow-ups, see handOffFollowUps)
  const ids = everyone.map((m) => m.id);
  const team = everyone.filter((m) => !m.followOnly);
  const moved = await handOffFollowUps(store, everyone).catch((e) => { console.error("[calls] follow-up handoff", store.id, e); return 0; });
  if (!team.length) return moved;
  const limited = team.some((m) => m.products.length);
  // This team also calls the orders of stores it serves (e.g. A One Market)
  const served = await servedIds(store.id);
  // Every order of the last 14 days gets a caller, also ones already shipped or prepaid, so the team sees all of them
  const rows = await db.select({ id: orders.id, assignedTo: orders.assignedTo, assignPinned: orders.assignPinned, callStatus: orders.callStatus, callBy: orders.callBy, items: orders.items, createdAt: orders.createdAt,
    name: orders.shopifyOrderName, customer: orders.customer, total: orders.total, paymentMethod: orders.paymentMethod, awb: orders.awb }).from(orders)
    .where(and(inArray(orders.storeId, served), inArray(orders.status, ["paid", "cod_placed"]), gte(orders.createdAt, new Date(Date.now() - WINDOW_DAYS * 86400_000))))
    .orderBy(asc(orders.createdAt)).limit(1000);
  const limitedIds = new Set(team.filter((m) => m.products.length).map((m) => m.id));
  const folIds = new Set(everyone.filter((m) => m.followOnly).map((m) => m.id)); // their orders stay with them
  const drop: string[] = [];
  const waiting = rows.flatMap((o) => {
    // Confirmed by Wai on WhatsApp: no caller needed
    if (o.callStatus === "confirmed" && o.callBy === "Wai" && o.assignedTo == null) return [];
    // A follow-up stays with the caller who set it, and an order the owner / a manager moved stays where they put it
    if (o.assignedTo != null && (o.callStatus === "follow_up" || o.assignPinned)) return [];
    const pool = limited ? eligibleFor(o.items, team) : team;
    if (!pool.length) {
      // Nobody may call it (only product-limited callers, and it isn't their product): take it off their list until called
      if (o.assignedTo != null && limitedIds.has(o.assignedTo) && (o.callStatus == null || o.callStatus === "follow_up")) drop.push(o.id);
      return [];
    }
    // An order already confirmed on a call stays with whoever confirmed it (e.g. the abandoned-checkout caller who placed it)
    const free = o.assignedTo == null || (!ids.includes(o.assignedTo) && o.callStatus !== "confirmed");
    // Product limits: an order nobody has acted on yet (not called, or in follow-up) moves to the right caller
    const wrong = limited && o.assignedTo != null && !pool.some((m) => m.id === o.assignedTo) && !folIds.has(o.assignedTo) && (o.callStatus == null || o.callStatus === "follow_up");
    return free || wrong ? [{ id: o.id, pool, o }] : [];
  });
  if (drop.length) await db.update(orders).set({ assignedTo: null, assignedAt: null }).where(and(inArray(orders.storeId, served), inArray(orders.id, drop)));
  if (!waiting.length) return drop.length + moved;
  let rr = store.callRr ?? 0;
  for (const o of waiting) {
    const m = o.pool[rr % o.pool.length];
    rr++;
    const [got] = await db.update(orders).set({ assignedTo: m.id, assignedAt: new Date() }).where(and(eq(orders.id, o.id), or(isNull(orders.assignedTo), sql`${orders.assignedTo} <> ${m.id}`))).returning({ id: orders.id });
    // Their phone app: a new order to call (only fresh ones still to call, not a reshuffle of old orders)
    const x = o.o;
    if (got && store.ownerId && !x.awb && x.callStatus == null && Date.now() - x.createdAt.getTime() < 6 * 3600_000) {
      void import("./push.server").then((p) => p.pushAssigned(store.ownerId!, m.id, { id: x.id, name: x.name, customer: x.customer, total: x.total, paymentMethod: x.paymentMethod, items: x.items })).catch(() => 0);
    }
  }
  await db.update(stores).set({ callRr: rr % 1_000_000 }).where(eq(stores.id, store.id));
  return waiting.length;
}

const istStart = () => { const d = new Date(Date.now() + 5.5 * 3600_000); d.setUTCHours(0, 0, 0, 0); return new Date(d.getTime() - 5.5 * 3600_000); };

type Mine = Pick<Order, "id" | "shopifyOrderName" | "createdAt" | "paymentMethod" | "status" | "total" | "subtotal" | "shipping" | "advance" | "amountPaid" | "items" | "customer" | "confirmStatus" | "callStatus" | "followUpAt" | "staffNote" | "customerNote" | "callAt" | "callBy" | "assignedTo" | "timeline" | "awb" | "courier" | "courierRef" | "undoUntil" | "shipStatus" | "manualTags" | "deliverOn" | "callBrief" | "waiCall" | "tracking">;

export const CALL_TABS = ["to_call", "follow_up", "wai", "confirmed", "cancelled", "shipped", "all"] as const;
export type CallTab = (typeof CALL_TABS)[number];

/**
 * Which tab an assigned order belongs to. Every assigned order is always in exactly one tab, so nothing disappears:
 * confirmed / cancelled on the call, or cancelled by the owner; shipped orders stay where they are.
 * Confirmed or cancelled on WhatsApp stays with the caller (To call / Follow-up): only the calling team moves an order on.
 */
const bucket = sql<CallTab>`case
  when ${orders.callStatus} = 'confirmed' then 'confirmed'
  when ${orders.callStatus} = 'cancelled' or ${orders.status} = 'cancelled' then 'cancelled'
  when ${orders.callStatus} = 'follow_up' then 'follow_up'
  when ${orders.callStatus} = 'wai' then 'wai'
  else 'to_call' end`; // a WhatsApp "confirm" doesn't move the order: it stays in To call (with a double tick) until the team calls

/**
 * Everything the calling page shows. `me` = the caller's team member id (null for the owner / a manager, who see all,
 * phone numbers included). `since`/`until` are IST dates (YYYY-MM-DD). Each tab counts by the day of its own event:
 * To call / Follow-up / All by when the order came in, Confirmed / Cancelled by when it was confirmed or cancelled,
 * Shipped by when it shipped — an order placed on the 17th and confirmed on the 20th counts on the 20th.
 */
export async function callBoard(store: Store, me: number | null, tab: CallTab, since: string, until: string, query = "", requestedPage = 1) {
  await assignCalls(store);
  const team = await callersFor(store);
  const served = await servedIds(store.id);
  const tags = await tagsFor(store.id); // client store → badge ("A1")
  const dayStart = istStart().toISOString();
  const from = new Date(`${since}T00:00:00+05:30`);
  const to = new Date(new Date(`${until}T00:00:00+05:30`).getTime() + 86400_000);
  // Orders nobody has acted on yet stay on the board whatever dates are picked, so a caller can't forget them:
  // not called yet (and not shipped) from the last 14 days, and every follow-up from the last 30 days.
  const carried = sql`((${bucket} = 'to_call' and ${orders.status} in ('paid','cod_placed') and ${orders.awb} is null and ${orders.courierRef} is null and ${orders.createdAt} >= now() - (case when ${orders.assignPinned} then interval '30 days' else interval '14 days' end))
    or (${bucket} = 'follow_up' and ${orders.status} in ('paid','cod_placed') and ${orders.createdAt} >= now() - interval '30 days')
    or (${bucket} = 'wai' and ${orders.status} in ('paid','cod_placed') and ${orders.createdAt} >= now() - interval '14 days'))`;
  // The day an order belongs to in each tab
  const when = sql`(case
    when ${bucket} = 'confirmed' then coalesce(${orders.callAt}, ${orders.createdAt})
    when ${bucket} = 'cancelled' then coalesce(case when ${orders.callStatus} = 'cancelled' then ${orders.callAt} end, ${orders.cancelledAt}, ${orders.createdAt})
    else ${orders.createdAt} end)`;
  const inRange = (at: SQL) => sql`(${at} >= ${from.toISOString()}::timestamptz and ${at} < ${to.toISOString()}::timestamptz)`;
  const mine = and(
    inArray(orders.storeId, served),
    me == null ? undefined : eq(orders.assignedTo, me), // owner / managers: every order of the store
    inArray(orders.status, ["paid", "cod_placed", "cancelled"]),
  );
  const base = and(mine, or(inRange(when), carried));
  const cols = {
    id: orders.id, shopifyOrderName: orders.shopifyOrderName, createdAt: orders.createdAt, paymentMethod: orders.paymentMethod, status: orders.status, manualTags: orders.manualTags,
    total: orders.total, subtotal: orders.subtotal, shipping: orders.shipping, advance: orders.advance, amountPaid: orders.amountPaid, items: orders.items, customer: orders.customer, confirmStatus: orders.confirmStatus,
    callStatus: orders.callStatus, followUpAt: orders.followUpAt, staffNote: orders.staffNote, customerNote: orders.customerNote, deliverOn: orders.deliverOn,
    callAt: orders.callAt, callBy: orders.callBy, assignedTo: orders.assignedTo, timeline: orders.timeline, awb: orders.awb, courier: orders.courier, courierRef: orders.courierRef, undoUntil: orders.undoUntil, shipStatus: orders.shipStatus,
    callBrief: orders.callBrief, waiCall: orders.waiCall, storeId: orders.storeId, tracking: orders.tracking,
  };
  const term = query.replace(/[\\%_]/g, "\\$&");
  const mobile = query.replace(/\D/g, "").replace(/^(91|0)(?=\d{10}$)/, "");
  const match = query ? or(
    sql`${orders.shopifyOrderName} ilike ${`%${term}%`}`,
    sql`right(${orders.id}, 6) ilike ${term.replace(/^#/, "")}`,
    sql`trim(concat_ws(' ', ${orders.customer}->>'firstName', ${orders.customer}->>'lastName')) ilike ${`%${term}%`}`,
    mobile.length === 10 ? sql`${orders.customer}->>'phone' = ${mobile}` : undefined,
  ) : undefined;
  const shipped = and(mine, sql`(${orders.awb} is not null or ${orders.courierRef} is not null)`, inRange(sql`coalesce(${orders.shippedAt}, ${orders.createdAt})`));
  const tabScope = tab === "all" ? base : tab === "shipped" ? shipped : and(base, sql`${bucket} = ${tab}`);
  const listScope = and(tabScope, match);
  const [counts, [ship], searchCount] = await Promise.all([
    db.select({ tab: bucket, n: sql<number>`count(*)::int` }).from(orders).where(base).groupBy(bucket),
    db.select({ n: sql<number>`count(*)::int` }).from(orders).where(shipped),
    match ? db.select({ n: sql<number>`count(*)::int` }).from(orders).where(listScope) : null,
  ]);
  const n = Object.fromEntries(counts.map((c) => [c.tab, c.n])) as Partial<Record<CallTab, number>>;
  const all = Object.values(n).reduce((total, count) => total + (count ?? 0), 0);
  const total = searchCount?.[0]?.n ?? (tab === "all" ? all : tab === "shipped" ? ship.n : n[tab] ?? 0);
  const pages = Math.max(1, Math.ceil(total / CALL_PAGE_SIZE));
  const page = Number.isSafeInteger(requestedPage) ? Math.max(1, Math.min(requestedPage, pages)) : 1;
  const offset = (page - 1) * CALL_PAGE_SIZE;
  const list = await db.select({ ...cols, tab: bucket }).from(orders).where(listScope)
    .orderBy(tab === "follow_up" ? sql`${orders.followUpAt} asc nulls last`
      : tab === "shipped" ? sql`coalesce(${orders.shippedAt}, ${orders.createdAt}) desc`
      : tab === "confirmed" || tab === "cancelled" ? sql`${when} desc` : desc(orders.createdAt), desc(orders.id))
    .limit(CALL_PAGE_SIZE).offset(offset);

  // Team summary: per caller, open work now and what they did today
  const stats = await db.select({
    m: orders.assignedTo,
    waiting: sql<number>`count(*) filter (where ${bucket} = 'to_call' and ${orders.status} in ('paid','cod_placed'))::int`,
    follow: sql<number>`count(*) filter (where ${bucket} = 'follow_up' and ${orders.status} in ('paid','cod_placed'))::int`,
    confirmed: sql<number>`count(*) filter (where ${orders.callStatus} = 'confirmed' and ${orders.callAt} >= ${dayStart}::timestamptz)::int`,
    cancelled: sql<number>`count(*) filter (where ${orders.callStatus} = 'cancelled' and ${orders.callAt} >= ${dayStart}::timestamptz)::int`,
  }).from(orders).where(and(inArray(orders.storeId, served), inArray(orders.assignedTo, team.length ? team.map((t) => t.id) : [-1]),
    gte(orders.createdAt, new Date(Date.now() - 60 * 86400_000)))).groupBy(orders.assignedTo);
  const byM = new Map(stats.map((r) => [r.m, r]));

  const nameOf = new Map(team.map((t) => [t.id, t.name]));
  // A short note from the customer's WhatsApp chat for the caller (made in the background, shows on the next refresh)
  void import("./wai-calls.server").then((w) => w.makeBriefs(store, list.filter((o) => o.tab === "to_call" || o.tab === "follow_up").map((o) => ({ id: o.id, phone: String(o.customer?.phone ?? "").replace(/\D/g, "").slice(-10), brief: o.callBrief })))).catch(() => {});
  // Their earlier cancelled orders (why), for the note
  const phones = [...new Set(list.map((o) => String(o.customer?.phone ?? "").replace(/\D/g, "").slice(-10)).filter((p) => p.length === 10))];
  const before = phones.length ? await db.select({ phone: sql<string>`right(regexp_replace(coalesce(${orders.customer}->>'phone', ''), '\D', '', 'g'), 10)`, id: orders.id, name: orders.shopifyOrderName, reason: orders.cancelReason, at: orders.createdAt })
    .from(orders).where(and(inArray(orders.storeId, served), eq(orders.status, "cancelled"), sql`right(regexp_replace(coalesce(${orders.customer}->>'phone', ''), '\D', '', 'g'), 10) in (${sql.join(phones.map((p) => sql`${p}`), sql`, `)})`)).limit(200) : [];
  // Network risk: this mobile number's returns on every store, and the courier's record on this pincode / hub
  const risks = await riskFor(store.id, list.map((o) => ({ id: o.id, phone: o.customer.phone, pin: o.customer.pincode, courier: o.courier }))).catch(() => new Map());
  // Same customer ordering again within 3 days: same mobile number, or the same phone/browser (device id) with another
  // number. Name + address alone isn't used (different people can share them); the IP changes on mobile data.
  const ph = (x: unknown) => String(x ?? "").replace(/\D/g, "").slice(-10);
  const devOf = (t: Record<string, unknown> | null | undefined) => {
    const fbp = typeof t?.fbp === "string" && /^fb\.\d\.\d{10,}\.\d+$/.test(t.fbp) ? t.fbp : "";
    const first = (t?.attr as { f?: { at?: number } } | undefined)?.f?.at;
    return { fbp, first: typeof first === "number" && first > 0 ? String(first) : "" };
  };
  const twinPhones = [...new Set(list.map((o) => ph(o.customer?.phone)).filter((p) => p.length === 10))];
  const fbps = [...new Set(list.map((o) => devOf(o.tracking).fbp).filter(Boolean))];
  const firsts = [...new Set(list.map((o) => devOf(o.tracking).first).filter(Boolean))];
  const oldest = list.reduce((a, o) => Math.min(a, o.createdAt.getTime()), Date.now());
  const inList = (col: SQL, vals: string[]) => vals.length ? sql`${col} in (${sql.join(vals.map((v) => sql`${v}`), sql`, `)})` : undefined;
  const near = list.length && (twinPhones.length || fbps.length || firsts.length) ? await db.select({ id: orders.id, name: orders.shopifyOrderName, at: orders.createdAt, status: orders.status, customer: orders.customer, tracking: orders.tracking })
    .from(orders).where(and(inArray(orders.storeId, served), gte(orders.createdAt, new Date(oldest - 3 * 86400_000)), inArray(orders.status, ["paid", "cod_placed", "cancelled"]), isNotNull(orders.shopifyOrderName),
      or(inList(sql`right(regexp_replace(${orders.customer}->>'phone', '\\D', '', 'g'), 10)`, twinPhones), inList(sql`${orders.tracking}->>'fbp'`, fbps), inList(sql`${orders.tracking}->'attr'->'f'->>'at'`, firsts))))
    .limit(2000) : [];
  const twinsOf = (o: Mine) => {
    const me = devOf(o.tracking), myPhone = ph(o.customer?.phone);
    return near.filter((x) => {
      if (x.id === o.id || Math.abs(x.at.getTime() - o.createdAt.getTime()) > 3 * 86400_000) return false;
      const d = devOf(x.tracking);
      return (myPhone.length === 10 && ph(x.customer?.phone) === myPhone) || (!!me.fbp && d.fbp === me.fbp) || (!!me.first && d.first === me.first);
    }).slice(0, 3).map((x) => ({ name: x.name ?? `#${x.id.slice(-6).toUpperCase()}`, cancelled: x.status === "cancelled", otherPhone: ph(x.customer?.phone) !== myPhone }));
  };
  const full = (o: Mine & { tab: CallTab; storeId: number }) => ({
    twins: twinsOf(o),
    client: tags.get(o.storeId) ?? null, // an order of a store this team serves
    risk: risks.get(o.id) ?? null,
    id: o.id, name: o.shopifyOrderName ?? `#${o.id.slice(-6).toUpperCase()}`, at: o.createdAt.toISOString(), method: o.paymentMethod, status: o.status,
    outsource: (o.manualTags ?? []).includes(OUTSOURCE_TAG) ? "Outsource" : (o.manualTags ?? []).find((t) => /^old store/i.test(t)) ?? null,
    total: o.total, toCollect: o.paymentMethod === "cod" ? o.total : o.paymentMethod === "partial" ? o.total - (o.amountPaid ?? o.advance ?? 0) : 0,
    items: o.items.map((l) => ({ title: l.title, variant: l.variantTitle, qty: l.quantity, variantId: l.variantId, productId: l.productId, image: l.image, pricePaise: l.pricePaise, comparePaise: l.comparePaise })),
    subtotal: o.subtotal, shippingPaise: o.shipping,
    customer: { ...o.customer, phone: "" }, wa: o.confirmStatus, call: o.callStatus, tab: o.tab, followUpAt: o.followUpAt?.toISOString() ?? null,
    staffNote: o.staffNote ?? "", customerNote: o.customerNote ?? "", callAt: o.callAt?.toISOString() ?? null, callBy: o.callBy,
    undoUntil: o.callStatus === "confirmed" && !o.awb && !o.courierRef && o.undoUntil && o.undoUntil > new Date() ? o.undoUntil.toISOString() : null,
    deliverOn: o.deliverOn ?? null,
    shipped: o.awb ? { awb: o.awb, courier: o.courier, status: o.shipStatus ? SHIP_STATUS_LABELS[o.shipStatus] ?? o.shipStatus : "Shipped", tone: o.shipStatus === "delivered" ? "green" : o.shipStatus && ["rto", "returned", "rto_transit"].includes(o.shipStatus) ? "red" : "blue" } : null,
    assignee: o.assignedTo != null ? nameOf.get(o.assignedTo) ?? "Former member" : null,
    log: (o.timeline ?? []).slice(-4).reverse() as OrderEvent[],
    brief: o.callBrief || null,
    wai: o.waiCall && o.tab === "wai" ? { reason: o.waiCall.reason ?? null, at: o.waiCall.at, sent: o.waiCall.sent ?? null } : null,
    byWai: o.callBy === "Wai" && o.callStatus === "confirmed",
    earlier: before.filter((b) => b.id !== o.id && b.at < o.createdAt && b.phone === String(o.customer?.phone ?? "").replace(/\D/g, "").slice(-10)).slice(0, 2)
      .map((b) => ({ name: b.name ?? `#${b.id.slice(-6).toUpperCase()}`, reason: (b.reason ?? "").replace(/^Cancelled on call:?\s*/i, "") || "no reason" })),
  });
  return {
    me, team: team.map((t) => ({ ...t, ...(byM.get(t.id) ?? { waiting: 0, follow: 0, confirmed: 0, cancelled: 0 }), you: t.id === me })),
    counts: { to_call: n.to_call ?? 0, follow_up: n.follow_up ?? 0, wai: n.wai ?? 0, confirmed: n.confirmed ?? 0, cancelled: n.cancelled ?? 0, shipped: ship.n, all },
    orders: list.map(full),
    pagination: { page, pages, total, offset },
  };
}

/** A teammate's orders, without mobile numbers or street address (for callers looking at a colleague's work). */
export async function teammateOrders(store: Store, memberId: number, hidePhones: boolean) {
  const rows = await db.select({
    id: orders.id, name: orders.shopifyOrderName, at: orders.createdAt, method: orders.paymentMethod, total: orders.total, customer: orders.customer,
    call: orders.callStatus, followUpAt: orders.followUpAt, callAt: orders.callAt,
  }).from(orders).where(and(inArray(orders.storeId, await servedIds(store.id)), eq(orders.assignedTo, memberId), gte(orders.createdAt, new Date(Date.now() - WINDOW_DAYS * 86400_000))))
    .orderBy(desc(orders.createdAt)).limit(150);
  return rows.map((r) => ({
    id: r.id, name: r.name ?? `#${r.id.slice(-6).toUpperCase()}`, at: r.at.toISOString(), method: r.method, total: r.total,
    customer: `${r.customer.firstName} ${r.customer.lastName}`.trim(), city: r.customer.city,
    phone: hidePhones ? null : r.customer.phone,
    call: r.call, followUpAt: r.followUpAt?.toISOString() ?? null, callAt: r.callAt?.toISOString() ?? null,
  }));
}

const stamp = (by: string, text: string): OrderEvent => ({ at: new Date().toISOString(), by, text });

/** A confirmation made by mistake can be undone for this long; the courier gets the order only after it. */
export const UNDO_MINUTES = 30;

/** Confirmed by mistake: back to To call, if it hasn't gone to the courier yet. Only within the undo time. */
export async function undoConfirm(store: Store, orderId: string, me: number | null, by: string) {
  return db.transaction(async (tx) => {
    const [o] = await tx.select().from(orders).where(and(eq(orders.id, orderId), eq(orders.storeId, store.id))).for("update");
    if (!o) return { error: "Order not found." };
    if (me !== null && o.assignedTo !== me) return { error: "This order is assigned to someone else." };
    if (o.callStatus !== "confirmed" || !["paid", "cod_placed"].includes(o.status)) return { error: "This order isn't confirmed any more." };
    const now = new Date();
    if (!o.undoUntil || o.undoUntil <= now) return { error: `The ${UNDO_MINUTES} minutes to undo are over.` };
    // Sent by hand meanwhile (Ship all / booked from the order), or being booked right now
    const booking = o.shipBookAt && o.callAt && o.shipBookAt > o.callAt && o.shipBookAt <= now && now.getTime() - o.shipBookAt.getTime() < 3 * 60_000;
    if (o.awb || o.courierRef || booking) return { error: "This order has already gone to the courier. Tell your manager." };
    await tx.update(orders).set({
      callStatus: null, callAt: null, callBy: null, followUpAt: null, undoUntil: null, updatedAt: now,
      timeline: sql`${orders.timeline} || ${JSON.stringify([stamp(by, "Confirmation undone: back to To call")])}::jsonb`,
    }).where(eq(orders.id, o.id));
    return { ok: "Undone. The order is back in To call." };
  });
}

/** Confirm / follow-up / cancel from a call. A caller may only act on their own orders. */
export async function recordCall(store: Store, orderId: string, me: number | null, by: string, act: { kind: "confirmed" | "follow_up" | "cancelled"; followUpAt?: Date | null; note?: string; reason?: string }) {
  const note = (act.note ?? "").trim().slice(0, 300);
  const text = act.kind === "confirmed" ? "Confirmed on call"
    : act.kind === "follow_up" ? `Follow-up${act.followUpAt ? ` at ${act.followUpAt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}` : ""}`
    : `Cancelled on call${act.reason ? `: ${act.reason}` : ""}`;
  const saved = await db.transaction(async (tx) => {
    const [order] = await tx.select().from(orders).where(and(eq(orders.id, orderId), eq(orders.storeId, store.id))).for("update");
    if (!order) return { error: "Order not found." };
    if (me !== null && order.assignedTo !== me) return { error: "This order is assigned to someone else." };
    if (!["paid", "cod_placed"].includes(order.status)) return { error: "This order isn't open any more." };

    const now = new Date();
    await tx.update(orders).set({
      callStatus: act.kind, callAt: now, callBy: by.slice(0, 120), updatedAt: now,
      undoUntil: act.kind !== "confirmed" ? null : order.callStatus === "confirmed" ? order.undoUntil : order.awb || order.courierRef ? null : new Date(now.getTime() + UNDO_MINUTES * 60_000),
      followUpAt: act.kind === "follow_up" ? act.followUpAt ?? new Date(now.getTime() + 3600_000) : null,
      ...(note ? { staffNote: order.staffNote ? `${order.staffNote}\n${note}` : note } : {}),
      timeline: sql`${orders.timeline} || ${JSON.stringify([stamp(by, note ? `${text} (${note})` : text)])}::jsonb`,
    }).where(and(eq(orders.id, order.id), eq(orders.storeId, store.id)));
    await tx.update(orderCallEvents).set({ resolvedAt: now }).where(and(
      eq(orderCallEvents.storeId, store.id), eq(orderCallEvents.orderId, order.id),
      eq(orderCallEvents.kind, "skip"), isNull(orderCallEvents.resolvedAt),
    ));
    return { order };
  });
  if (!saved.order) return { error: saved.error! };
  const o = saved.order;
  // A routing stand-in confirmed on the call is a real order from now: COD wait time and blocks start
  if (act.kind === "confirmed" && o.standInFor) await recordOrderForCod(store.id, o.customer.phone, "cod").catch(() => {});
  // Cancelled on the call: Wai stops replying to this customer until someone turns it back on
  if (act.kind === "cancelled") await stopWaiForCancel(store.id, o.customer?.phone).catch((e) => console.error("[calls] wai stop", e instanceof Error ? e.message : e));
  // A COD order cancelled on the call is cancelled for real (shipment stopped, stock back). Paid orders stay for the owner to refund.
  if (act.kind === "cancelled" && o.paymentMethod === "cod") {
    await cancelOrders(store, [o.id], { refund: false, reason: `Cancelled on call${act.reason ? `: ${act.reason}` : ""}`, by });
  }
  // Wrong number: Wai asks once on WhatsApp whether they placed it (a reply brings it back to the caller; no reply, nothing more)
  if (act.kind === "cancelled" && /wrong number/i.test(act.reason ?? "")) await import("./wai-calls.server").then((w) => w.wrongNumberCheck(store, o.id, by)).catch((e) => console.error("[calls] wrong number", e instanceof Error ? e.message : e));
  // Confirmed on the call: the booking timer sends it to the courier once the undo time is over (the store's shipping rule still decides)
  return { ok: act.kind === "confirmed" ? "Order confirmed." : act.kind === "follow_up" ? "Moved to follow-up." : o.paymentMethod === "cod" ? "Order cancelled." : "Marked cancelled. The owner will cancel and refund this paid order." };
}

/** Owner / manager: move an order to another caller. */
export async function reassign(store: Store, orderId: string, memberId: number) {
  const team = await callersFor(store);
  if (!team.some((t) => t.id === memberId)) return { error: "Choose someone from the calling team." };
  await db.update(orders).set({ assignedTo: memberId, assignedAt: new Date(), assignPinned: true }).where(and(eq(orders.id, orderId), inArray(orders.storeId, await servedIds(store.id))));
  return { ok: "Order reassigned." };
}

/** Owner / manager: move the orders they ticked to one caller. They stay with that caller (auto-assign won't move them back). */
export async function moveOrders(store: Store, ids: string[], toId: number) {
  const team = await callersFor(store);
  const to = team.find((t) => t.id === toId);
  if (!to) return { error: "Choose someone from the calling team." };
  const list = [...new Set(ids)].filter(Boolean).slice(0, 500);
  if (!list.length) return { error: "Tick the orders to move." };
  const moved = await db.update(orders).set({ assignedTo: toId, assignedAt: new Date(), assignPinned: true }).where(and(
    inArray(orders.id, list), inArray(orders.storeId, await servedIds(store.id)),
  )).returning({ id: orders.id });
  return { ok: `Moved ${moved.length} order${moved.length === 1 ? "" : "s"} to ${to.name}.` };
}

/** Owner / manager: every order of one caller not called yet goes to another caller (follow-ups stay). */
export async function moveOpenOrders(store: Store, fromId: number, toId: number) {
  const team = await callersFor(store);
  if (!team.some((t) => t.id === toId)) return { error: "Choose someone from the calling team to move the orders to." };
  if (!fromId || fromId === toId) return { error: "Choose two different callers." };
  const moved = await db.update(orders).set({ assignedTo: toId, assignedAt: new Date(), assignPinned: true }).where(and(
    inArray(orders.storeId, await servedIds(store.id)), eq(orders.assignedTo, fromId), inArray(orders.status, ["paid", "cod_placed"]),
    isNull(orders.callStatus), isNull(orders.awb), isNull(orders.courierRef), // follow-ups stay with the caller who set them
  )).returning({ id: orders.id });
  const to = team.find((t) => t.id === toId)!.name;
  return { ok: moved.length ? `Moved ${moved.length} order${moved.length === 1 ? "" : "s"} to ${to}.` : "No open orders to move." };
}

/** Runs with the auto-ship timer: new orders reach callers within minutes even if nobody has the page open. */
export async function assignAllCalls() {
  const owners = await db.selectDistinct({ ownerId: teamMembers.ownerId }).from(teamMembers)
    .where(and(eq(teamMembers.scope, "owner"), eq(teamMembers.active, true), sql`${teamMembers.perms} @> ${JSON.stringify([CALL_PERM])}::jsonb`));
  const ids = owners.map((o) => o.ownerId).filter((x): x is number => x != null);
  if (!ids.length) return;
  for (const s of await db.select().from(stores).where(inArray(stores.ownerId, ids))) await assignCalls(s).catch((e) => console.error("[calls] assign", s.id, e));
}

/**
 * Fix for shaziyaFollowUpsDec24 (24 Dec 2026, told on chat): the follow-up caller is only Fusion Prime #8's Shaziya.
 * Zavli's Shaziya works on main orders and Zavli has no follow-up caller. A Shaziya outside Fusion #8 gets her normal
 * calling back, and every follow-up moved to her goes back to the caller who set it (callBy). Fusion's Shaziya keeps
 * only #8's follow-ups (and the stores #8 serves).
 */
export async function shaziyaFixDec24() {
  const HOST = 8;
  const [host] = await db.select().from(stores).where(eq(stores.id, HOST)).limit(1);
  if (!host?.ownerId) return;
  const fusionIds = await servedIds(HOST);
  const ms = await db.select().from(teamMembers).where(and(eq(teamMembers.scope, "owner"), sql`lower(${teamMembers.name}) like '%shaz%'`));
  for (const m of ms) console.log(`[calls] fix: ${m.name} (${m.id}) owner ${m.ownerId} stores ${JSON.stringify(m.storeIds)} active ${m.active} perms ${m.perms.join(",")}`);
  const isFusion = (m: (typeof ms)[number]) => m.ownerId === host.ownerId && (!m.storeIds || m.storeIds.includes(HOST));
  for (const m of ms) {
    const fusion = isFusion(m);
    if (!fusion && m.perms.includes(FOLLOW_ONLY)) {
      await db.update(teamMembers).set({ perms: m.perms.filter((p) => p !== FOLLOW_ONLY) }).where(eq(teamMembers.id, m.id));
      console.log(`[calls] fix: ${m.name} (${m.id}) is not Fusion #8's: back to normal calling`);
    }
    // Follow-ups moved to her today that she didn't set: back to who set them, unless she is Fusion's and it is a #8 order
    const rows = await db.select({ id: orders.id, storeId: orders.storeId, callBy: orders.callBy }).from(orders).where(and(
      eq(orders.assignedTo, m.id), eq(orders.callStatus, "follow_up"), gte(orders.assignedAt, new Date("2026-12-24T08:54:00Z")),
      sql`lower(trim(coalesce(${orders.callBy}, ''))) <> ${m.name.trim().toLowerCase()}`,
    )).limit(2000);
    const back = rows.filter((o) => !fusion || !fusionIds.includes(o.storeId));
    if (!back.length) continue;
    const team = await db.select({ id: teamMembers.id, name: teamMembers.name, ownerId: teamMembers.ownerId }).from(teamMembers).where(and(eq(teamMembers.scope, "owner"), eq(teamMembers.ownerId, m.ownerId!)));
    let restored = 0, freed = 0;
    for (const o of back) {
      const who = team.find((t) => t.id !== m.id && o.callBy && t.name.trim().toLowerCase() === o.callBy.trim().toLowerCase());
      await db.update(orders).set({ assignedTo: who?.id ?? null, assignedAt: new Date(), assignPinned: false }).where(eq(orders.id, o.id));
      who ? restored++ : freed++;
    }
    console.log(`[calls] fix: ${back.length} follow-up(s) taken back from ${m.name} (${m.id}): ${restored} to the caller who set them, ${freed} back in the queue`);
  }
  // Fusion #8's Shaziya: make sure she is the follow-up caller there, with #8's follow-ups
  for (const m of ms.filter((x) => isFusion(x) && x.active && !x.perms.includes(FOLLOW_ONLY))) {
    await db.update(teamMembers).set({ perms: [...new Set([...m.perms, CALL_PERM, FOLLOW_ONLY])] }).where(eq(teamMembers.id, m.id));
    const moved = await db.update(orders).set({ assignedTo: m.id, assignedAt: new Date(), assignPinned: true }).where(and(
      inArray(orders.storeId, fusionIds), inArray(orders.status, ["paid", "cod_placed"]), eq(orders.callStatus, "follow_up"), isNull(orders.awb), isNull(orders.courierRef),
      gte(orders.createdAt, new Date(Date.now() - 30 * 86400_000)), or(isNull(orders.assignedTo), sql`${orders.assignedTo} <> ${m.id}`),
    )).returning({ id: orders.id });
    console.log(`[calls] fix: ${m.name} (${m.id}) is Fusion #8's follow-up caller; ${moved.length} #8 follow-up(s) moved to her`);
  }
}

/** 24 Dec 2026 (told on chat): the follow-ups handed to Fusion's Shaziya go in her To call, not her Follow-up. */
export async function shaziyaToCallDec24() {
  const r = await db.update(orders).set({ callStatus: null, followUpAt: null }).where(and(
    eq(orders.assignedTo, 13), eq(orders.callStatus, "follow_up"), gte(orders.assignedAt, new Date("2026-12-24T08:54:00Z")),
    sql`lower(trim(coalesce(${orders.callBy}, ''))) <> 'shaziya khan'`,
    sql`not exists (select 1 from order_call_events e where e.order_id = "orders"."id" and e.created_at >= '2026-12-24T08:54:00Z' and e.kind in ('manual','provider'))`,
  )).returning({ id: orders.id });
  if (r.length) console.log(`[calls] ${r.length} handed-over follow-up(s) moved to Shaziya Khan's To call`);
}
