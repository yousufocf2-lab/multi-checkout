// Push notifications to the Growpefy phone app (Firebase Cloud Messaging, HTTP v1).
// Needs FIREBASE_SERVICE_ACCOUNT (the service account JSON) in the environment; without it nothing is sent.
// A watcher sends a push for every new order (owner + team members of that store) and every delivery
// (owner, and the team member who confirmed that order).
import { createSign } from "node:crypto";
import { and, eq, gt, inArray, isNotNull, isNull, lte } from "drizzle-orm";
import { db, orders, pushTokens, stores, teamMembers, type OrderCustomer } from "~/db.server";
import { stateName } from "./states";
import { effectivePerms, seesAllDeliveries } from "./team";
import { channelFor, prefsWithDefaults, type SoundKind } from "./notify-prefs";

type Account = { project_id: string; client_email: string; private_key: string };
let account: Account | null | undefined;
function serviceAccount(): Account | null {
  if (account !== undefined) return account;
  try {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT?.trim();
    const a = raw ? (JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8")) as Account) : null;
    account = a?.private_key && a.client_email && a.project_id ? a : null;
  } catch { account = null; console.error("[push] FIREBASE_SERVICE_ACCOUNT is not valid JSON"); }
  return account;
}
export const pushReady = () => !!serviceAccount();

let access: { token: string; until: number } | null = null;
async function accessToken() {
  const a = serviceAccount();
  if (!a) return null;
  if (access && access.until > Date.now() + 60_000) return access.token;
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: a.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })}`;
  const sig = createSign("RSA-SHA256").update(body).sign(a.private_key, "base64url");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    signal: AbortSignal.timeout(15_000),
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${body}.${sig}` }),
  });
  const j = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (!j.access_token) { console.error("[push] token:", r.status, j.error ?? ""); return null; }
  access = { token: j.access_token, until: Date.now() + (j.expires_in ?? 3600) * 1000 };
  return access.token;
}

/** How a notification looks: its colour and banner picture (public/push/<look>.png), so each kind is told apart at a glance. */
export type PushLook = "order" | "ofd" | "delivered" | "alert";
const LOOK: Record<PushLook, string> = { order: "#4F46E5", ofd: "#EA580C", delivered: "#059669", alert: "#DC2626" };
export type Push = { title: string; body: string; link?: string; channel?: string; tag?: string; look?: PushLook };
const banner = (look: PushLook) => `${(process.env.APP_URL || "https://growpefy.com").replace(/\/+$/, "")}/push/${look}.png`;

async function sendOne(token: string, p: Push, bearer: string, project: string) {
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${project}/messages:send`, {
    signal: AbortSignal.timeout(15_000),
    method: "POST", headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
    body: JSON.stringify({ message: {
      token, notification: { title: p.title, body: p.body, ...(p.look ? { image: banner(p.look) } : {}) },
      data: { link: p.link ?? "/dashboard", look: p.look ?? "" },
      android: { priority: "HIGH", notification: { channel_id: p.channel ?? "o_sale", tag: p.tag, color: p.look ? LOOK[p.look] : "#0B5D4B", icon: "ic_stat_growpefy", notification_priority: "PRIORITY_MAX", visibility: "PUBLIC" } },
    } }),
  });
  if (r.ok) return true;
  const t = await r.text().catch(() => "");
  if (r.status === 404 || /UNREGISTERED|INVALID_ARGUMENT.*registration/i.test(t)) await db.delete(pushTokens).where(eq(pushTokens.token, token));
  else console.error("[push] send:", r.status, t.slice(0, 160));
  return false;
}

/** Sends one push to these app installs. */
export async function pushTo(tokens: string[], p: Push) {
  const a = serviceAccount();
  if (!a || !tokens.length) return 0;
  const bearer = await accessToken();
  if (!bearer) return 0;
  let n = 0;
  for (const t of [...new Set(tokens)]) if (await sendOne(t, p, bearer, a.project_id).catch(() => false)) n++;
  return n;
}

type TokenRow = { token: string; memberId: number | null; prefs: unknown };
/** Sends a push of a kind to these installs, each on the channel of its own chosen sound (or the quiet one). */
export async function pushKind(rows: TokenRow[], kind: SoundKind, p: Omit<Push, "channel">) {
  const by = new Map<string, string[]>();
  for (const r of rows) {
    const ch = channelFor(kind, prefsWithDefaults(r.prefs as never, r.memberId != null));
    by.set(ch, [...(by.get(ch) ?? []), r.token]);
  }
  let n = 0;
  const look: PushLook = p.look ?? (kind === "delivered" ? "delivered" : kind === "alert" ? "alert" : "order");
  for (const [channel, tokens] of by) n += await pushTo(tokens, { ...p, channel, look });
  return n;
}

/**
 * An order given to one team member (a call to confirm, a parcel out for delivery): only their installs get it,
 * with the new-order sound. Respects their "new orders" switch.
 */
export async function pushAssigned(userId: number, memberId: number, o: { id: string; name: string | null; customer: OrderCustomer | null; total: number; paymentMethod: string | null; items: { title: string }[] }, opts: { ofd?: boolean } = {}) {
  if (!pushReady()) return 0;
  const rows = await db.select({ token: pushTokens.token, memberId: pushTokens.memberId, prefs: pushTokens.prefs }).from(pushTokens)
    .where(and(eq(pushTokens.userId, userId), eq(pushTokens.memberId, memberId)));
  const want = rows.filter((r) => prefsWithDefaults(r.prefs, true).orders);
  if (!want.length) return 0;
  const name = o.name ?? `#${o.id.slice(-6).toUpperCase()}`;
  return pushKind(want, "order", {
    look: opts.ofd ? "ofd" : "order",
    title: opts.ofd ? `🚚 ${num(name)} · Out for delivery · ${inr(o.total)}` : `🛒 ${head(name, o.customer, o.total)}`,
    body: opts.ofd ? [fullName(o.customer), place(o.customer), payOf(o.paymentMethod)].filter(Boolean).join(" · ") : line(o.customer, o.paymentMethod, o.items),
    link: "/dashboard/calls", tag: `${opts.ofd ? "f" : "o"}${o.id}`,
  });
}

/** Urgent alert to a member (their installs) or, with memberId null, to the owner's own installs. */
export async function pushToPeople(userId: number, memberId: number | null, p: Push) {
  const rows = await db.select({ token: pushTokens.token, memberId: pushTokens.memberId, prefs: pushTokens.prefs }).from(pushTokens)
    .where(and(eq(pushTokens.userId, userId), memberId == null ? isNull(pushTokens.memberId) : eq(pushTokens.memberId, memberId)));
  const want = rows.filter((r) => prefsWithDefaults(r.prefs, r.memberId != null).alerts);
  return pushKind(want, "alert", { ...p, title: /^\p{Extended_Pictographic}/u.test(p.title) ? p.title : `🚨 ${p.title}` });
}

/** This install's settings (only for the account it belongs to). */
export async function tokenPrefs(token: string, userId: number, memberId: number | null) {
  const [t] = await db.select().from(pushTokens).where(and(eq(pushTokens.token, token), eq(pushTokens.userId, userId), memberId == null ? isNull(pushTokens.memberId) : eq(pushTokens.memberId, memberId))).limit(1);
  return t ?? null;
}
export async function saveTokenPrefs(token: string, userId: number, memberId: number | null, prefs: unknown) {
  const p = prefsWithDefaults(prefs as never, memberId != null);
  const done = await db.update(pushTokens).set({ prefs: p }).where(and(eq(pushTokens.token, token), eq(pushTokens.userId, userId), memberId == null ? isNull(pushTokens.memberId) : eq(pushTokens.memberId, memberId))).returning({ token: pushTokens.token });
  return done.length > 0 ? p : null;
}

export async function savePushToken(token: string, userId: number, memberId: number | null, platform: string) {
  if (!/^[\w:-]{20,4096}$/.test(token)) return false;
  await db.insert(pushTokens).values({ token, userId, memberId, platform: platform.slice(0, 20) || "android" })
    .onConflictDoUpdate({ target: pushTokens.token, set: { userId, memberId, platform: platform.slice(0, 20) || "android", seenAt: new Date() } });
  return true;
}
export async function dropPushToken(token: string) {
  await db.delete(pushTokens).where(eq(pushTokens.token, token));
}

// ---------- watcher: new orders and deliveries ----------
const inr = (p: number) => "₹" + Math.round(p / 100).toLocaleString("en-IN");
const who = (c: { firstName?: string | null; lastName?: string | null; city?: string | null } | null) =>
  [[c?.firstName, c?.lastName].filter(Boolean).join(" ") || "Customer", c?.city].filter(Boolean).join(", ");
const fullName = (c: { firstName?: string | null; lastName?: string | null } | null) => [c?.firstName, c?.lastName].filter(Boolean).join(" ") || "Customer";
const place = (c: { city?: string | null; state?: string | null } | null) => [c?.city, c?.state ? stateName(c.state) : ""].filter(Boolean).join(", ");
const payOf = (m: string | null) => (m === "cod" ? "COD" : "Prepaid");
/** "34872 · Rahul Kumar · ₹1,899" (order number first, no #) */
const head = (name: string, c: Parameters<typeof fullName>[0], total: number) => `${num(name)} · ${fullName(c)} · ${inr(total)}`;
const num = (name: string) => name.replace(/^#/, "");
/** "Rahul Kumar · House 12, Katiya Tola, Lucknow, Uttar Pradesh" */
const whoWhere = (c: { firstName?: string | null; lastName?: string | null; address1?: string | null; city?: string | null; state?: string | null } | null) =>
  [fullName(c), [c?.address1?.trim().slice(0, 60), place(c)].filter(Boolean).join(", ")].filter(Boolean).join(" · ");
/** "Lucknow, Uttar Pradesh · COD · Product" */
const line = (c: Parameters<typeof place>[0], method: string | null, items: { title: string }[]) => [place(c), payOf(method), what(items)].filter(Boolean).join(" · ");
const what = (items: { title: string; quantity?: number }[]) => items.map((l) => l.title.split("|")[0].trim()).join(", ").slice(0, 90);

const t0 = (id: string) => `/dashboard/orders/${id}`;

async function tick(since: Date, until: Date) {
  const cols = { id: orders.id, storeId: orders.storeId, name: orders.shopifyOrderName, customer: orders.customer, total: orders.total, items: orders.items,
    paymentMethod: orders.paymentMethod, assignedTo: orders.assignedTo, callBy: orders.callBy };
  const [placed, delivered] = await Promise.all([
    db.select(cols).from(orders).where(and(gt(orders.createdAt, since), lte(orders.createdAt, until), inArray(orders.status, ["paid", "cod_placed"]))).limit(200),
    // Newly delivered: marked as noticed first, so each one is announced once (even across restarts)
    db.update(orders).set({ deliveredNoticedAt: new Date() }).where(and(isNotNull(orders.deliveredAt), isNull(orders.deliveredNoticedAt)))
      .returning(cols),
  ]);
  if (delivered.length) console.log(`[push] ${delivered.length} deliver${delivered.length === 1 ? "y" : "ies"} noticed (store ${[...new Set(delivered.map((o) => o.storeId))].join(", ")})`);
  if (!pushReady()) return;
  if (!placed.length && !delivered.length) return;
  if (delivered.length > 50) { console.log(`[push] ${delivered.length} deliveries noticed at once: not announced`); return; }
  const storeIds = [...new Set([...placed, ...delivered].map((o) => o.storeId))];
  const st = await db.select({ id: stores.id, name: stores.name, ownerId: stores.ownerId }).from(stores).where(inArray(stores.id, storeIds));
  const owners = [...new Set(st.map((s) => s.ownerId).filter((x): x is number => x != null))];
  if (!owners.length) return;
  const tokens = await db.select().from(pushTokens).where(inArray(pushTokens.userId, owners));
  if (!tokens.length) return;
  const memberIds = [...new Set(tokens.map((t) => t.memberId).filter((x): x is number => x != null))];
  const members = memberIds.length ? await db.select({ id: teamMembers.id, name: teamMembers.name, storeIds: teamMembers.storeIds, active: teamMembers.active, perms: teamMembers.perms }).from(teamMembers).where(inArray(teamMembers.id, memberIds)) : [];
  const memberOf = new Map(members.map((m) => [m.id, m]));
  const storeOf = new Map(st.map((s) => [s.id, s]));

  for (const o of placed) {
    const s = storeOf.get(o.storeId);
    if (!s?.ownerId) continue;
    const to = tokens.filter((t) => t.userId === s.ownerId && prefsWithDefaults(t.prefs, t.memberId != null).orders
      && (t.memberId == null || (memberOf.get(t.memberId)?.active && (!memberOf.get(t.memberId)!.storeIds || memberOf.get(t.memberId)!.storeIds!.includes(s.id)))));
    const name = o.name ?? `#${o.id.slice(-6).toUpperCase()}`;
    const p = (member: boolean) => ({ title: `🛒 ${head(name, o.customer, o.total)}`, body: line(o.customer, o.paymentMethod, o.items),
      link: member ? "/dashboard/calls" : `/dashboard/orders/${o.id}`, tag: `o${o.id}` });
    await pushKind(to.filter((t) => t.memberId == null), "order", p(false));
    // Team members get an order only when it's given to them (pushAssigned, from the call / delivery-day queues)
  }
  for (const o of delivered) {
    const s = storeOf.get(o.storeId);
    if (!s?.ownerId) continue;
    const name = o.name ?? `#${o.id.slice(-6).toUpperCase()}`;
    // Managers and the out-for-delivery person: every delivery of the store is theirs
    const mineOf = (t: (typeof tokens)[number]) => t.memberId != null && ((seesAllDeliveries(effectivePerms("owner", memberOf.get(t.memberId)?.perms ?? [])) && !!memberOf.get(t.memberId)?.active && (!memberOf.get(t.memberId)!.storeIds || memberOf.get(t.memberId)!.storeIds!.includes(s.id))) || t.memberId === o.assignedTo || (!!o.callBy && memberOf.get(t.memberId)?.name.toLowerCase() === o.callBy.toLowerCase()));
    const inStore = (t: (typeof tokens)[number]) => t.memberId == null || (!!memberOf.get(t.memberId)?.active && (!memberOf.get(t.memberId)!.storeIds || memberOf.get(t.memberId)!.storeIds!.includes(s.id)));
    const wants = (t: (typeof tokens)[number]) => { const d = prefsWithDefaults(t.prefs, t.memberId != null).deliveries; return d === "all" ? inStore(t) : d === "mine" ? mineOf(t) : false; };
    const rows = tokens.filter((t) => t.userId === s.ownerId && wants(t));
    // Delivered: its own premium look. Emoji, order number, Delivered, amount; below only name and address
    const d = { title: `🎉 ${num(name)} · Delivered ✅ · ${inr(o.total)}`, body: whoWhere(o.customer), tag: `d${o.id}`, look: "delivered" as const };
    await pushKind(rows.filter((t) => !mineOf(t)), "delivered", { ...d, link: t0(o.id) });
    await pushKind(rows.filter(mineOf), "delivered", { ...d, link: "/dashboard/my-pay" });
  }
}

declare global {
  // eslint-disable-next-line no-var
  var __pushWatcher: ReturnType<typeof setInterval> | undefined;
}
export function startPushWatcher() {
  if (globalThis.__pushWatcher || !process.env.DATABASE_URL) return;
  let since = new Date(Date.now() - 30_000);
  let busy = 0; // when the running round started (0 = none)
  globalThis.__pushWatcher = setInterval(() => {
    // A round stuck for 3 minutes (a send that never answered) must not stop deliveries being noticed for good
    if (busy && Date.now() - busy < 180_000) return;
    if (busy) console.error("[push] watcher: last round stuck, starting a new one");
    busy = Date.now();
    const until = new Date(Date.now() - 5_000); // a few seconds back so rows still being written aren't missed
    tick(since, until).then(() => { since = until; }).catch((e) => console.error("[push] watcher:", e instanceof Error ? e.message : e)).finally(() => { busy = 0; });
  }, 20_000);
}
