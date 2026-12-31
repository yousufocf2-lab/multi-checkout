// A store's own WhatsApp Business number (Meta Cloud API).
// The store makes its own Meta app, adds its number, and pastes the Phone number ID, WhatsApp Business Account ID,
// a permanent access token and the app secret here. Meta then sends that number's messages to
// /webhooks/wa-own/<storeId>, signed with the store's app secret.
// - Anyone can message the store's own number; each customer becomes a conversation in the store's inbox (line = "own").
// - Replies to those customers go out from the store's own number. Meta bills the store directly, so the wallet isn't charged.
// - The token and app secret are kept encrypted and never sent to the browser.
import { randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db, stores, waConversations, waMessages, type Store, type WaMedia, type WaOwn } from "~/db.server";
import { seal, unseal } from "./couriers/common.server";

const GRAPH = "https://graph.facebook.com/v23.0";

/** True once the store's own number is connected (safe to call in loaders; reads no secrets). */
export const ownConnected = (w: WaOwn | null | undefined) => Boolean(w?.phoneNumberId && w?.token && w?.connectedAt);

/** Normalised customer number: 10 digits for India, full international digits otherwise. */
export function normPhone(raw: string | undefined) {
  const d = (raw ?? "").replace(/\D/g, "");
  if (/^91\d{10}$/.test(d)) return d.slice(2);
  if (/^\d{10}$/.test(d)) return d;
  return /^\d{8,15}$/.test(d) ? d : "";
}
export const waTo = (phone: string) => (phone.length === 10 ? `91${phone}` : phone);

type Graph = { error?: { message?: string; code?: number; error_subcode?: number; error_user_msg?: string } } & Record<string, unknown>;
async function graph(path: string, token: string, init?: { method?: string; body?: unknown }) {
  const res = await fetch(`${GRAPH}/${path}`, {
    method: init?.method ?? "GET",
    headers: { Authorization: `Bearer ${token}`, ...(init?.body ? { "Content-Type": "application/json" } : {}) },
    body: init?.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(12_000),
  });
  const j = (await res.json().catch(() => ({}))) as Graph;
  const e = j.error;
  return { ok: res.ok && !e, j, error: e ? `${e.error_user_msg || e.message || "WhatsApp error"}${e.code ? ` (#${e.code}${e.error_subcode ? `/${e.error_subcode}` : ""})` : ""}` : res.ok ? null : `WhatsApp error ${res.status}` };
}

/** Checks the details with Meta, subscribes the app to the number's messages and saves everything. */
export async function connectOwn(store: Store, input: { phoneNumberId: string; wabaId: string; token: string; appSecret: string; pin?: string }) {
  const phoneNumberId = input.phoneNumberId.replace(/\D/g, "");
  let wabaId = input.wabaId.replace(/\D/g, "");
  const prev = store.waOwn ?? {};
  // Leaving the token / secret empty keeps the saved one (so they never have to be shown again)
  const token = input.token.trim() || unseal(prev.token);
  const appSecret = input.appSecret.trim() || unseal(prev.appSecret);
  if (!phoneNumberId || !wabaId) return { ok: false as const, error: "Enter the Phone number ID and the WhatsApp Business Account ID" };
  if (!token) return { ok: false as const, error: "Enter the permanent access token" };
  if (!/^[a-f0-9]{32}$/i.test(appSecret)) return { ok: false as const, error: "The app secret is 32 letters and numbers (Meta app → App settings → Basic)" };

  const num = await graph(`${phoneNumberId}?fields=display_phone_number,verified_name,quality_rating,platform_type,status,account_mode,code_verification_status`, token);
  if (!num.ok) return { ok: false as const, error: `Meta didn't accept these details: ${num.error}` };
  console.log(`[wa-own] store ${store.id}: number ${phoneNumberId} platform ${num.j.platform_type} status ${num.j.status} mode ${num.j.account_mode} code ${num.j.code_verification_status}`);
  // A number added in Business Manager must be registered for the Cloud API before it can send (two-step PIN)
  const pin = (input.pin ?? "").replace(/\D/g, "");
  if (pin) {
    if (pin.length !== 6) return { ok: false as const, error: "The two-step verification PIN is 6 digits" };
    const reg = await graph(`${phoneNumberId}/register`, token, { method: "POST", body: { messaging_product: "whatsapp", pin } });
    console.log(`[wa-own] store ${store.id}: register ${reg.ok ? "ok" : reg.error}`);
    if (!reg.ok) return { ok: false as const, error: `Meta didn't register the number for sending: ${reg.error}. Use the number's two-step verification PIN (WhatsApp Manager → Phone numbers → ⚙ → Two-step verification).` };
  } else if (num.j.platform_type && num.j.platform_type !== "CLOUD_API") {
    return { ok: false as const, error: `This number isn't registered to send through the Cloud API yet (Meta says: ${String(num.j.platform_type)}). Enter its 6-digit two-step verification PIN below and press Save & check; we'll register it.` };
  }
  // Which WhatsApp accounts this token may manage (Meta lists them per permission)
  const dbg = await graph(`debug_token?input_token=${encodeURIComponent(token)}`, token);
  const scopes = ((dbg.j.data as { granular_scopes?: { scope: string; target_ids?: string[] }[] } | undefined)?.granular_scopes ?? []);
  const manageIds = scopes.find((g) => g.scope === "whatsapp_business_management")?.target_ids ?? [];
  const scopeNames = scopes.map((g) => g.scope);
  console.log(`[wa-own] store ${store.id}: connect phone ${phoneNumberId} waba ${wabaId}; token scopes ${JSON.stringify(scopes)}`);
  let sub = await graph(`${wabaId}/subscribed_apps`, token, { method: "POST" });
  if (!sub.ok && manageIds.length && !manageIds.includes(wabaId)) {
    // The ID typed in isn't the account the token was given: try the one Meta says it has
    for (const id of manageIds) {
      const again = await graph(`${id}/subscribed_apps`, token, { method: "POST" });
      if (again.ok) { wabaId = id; sub = again; break; }
    }
  }
  if (!sub.ok) {
    console.log(`[wa-own] store ${store.id}: subscribe failed: ${sub.error}`);
    const why = !scopeNames.includes("whatsapp_business_management")
      ? "The token doesn't have the whatsapp_business_management permission. Generate a new token and tick it."
      : !manageIds.length
        ? "The token has the permission, but no WhatsApp account is attached to it. In System users → Assign assets, give this system user the WhatsApp account with full access, then generate a new token."
        : `The token can manage WhatsApp account ID ${manageIds.join(", ")}, not ${wabaId}. Put that ID in "WhatsApp Business Account ID".`;
    return { ok: false as const, error: `Number found, but Meta didn't let us subscribe to its messages (${sub.error}). ${why}` };
  }

  const next: WaOwn = {
    ...prev, phoneNumberId, wabaId, token: seal(token), appSecret: seal(appSecret),
    verifyToken: prev.verifyToken || randomBytes(18).toString("hex"),
    displayPhone: String(num.j.display_phone_number ?? ""), verifiedName: String(num.j.verified_name ?? ""),
    quality: String(num.j.quality_rating ?? ""), connectedAt: prev.connectedAt && prev.phoneNumberId === phoneNumberId ? prev.connectedAt : new Date().toISOString(),
  };
  // One number can belong to one store only
  const [taken] = await db.select({ id: stores.id }).from(stores)
    .where(and(sql`${stores.waOwn}->>'phoneNumberId' = ${phoneNumberId}`, sql`${stores.id} <> ${store.id}`)).limit(1);
  if (taken) return { ok: false as const, error: "This WhatsApp number is already connected to another store" };
  await db.update(stores).set({ waOwn: next }).where(eq(stores.id, store.id));
  return { ok: true as const, w: next };
}

export async function saveOwnFollowup(store: Store, template: string, lang: string) {
  const w = { ...(store.waOwn ?? {}), followupTemplate: template.trim().replace(/[^a-z0-9_]/gi, "").toLowerCase().slice(0, 120), followupLang: lang.trim().slice(0, 10) || "en" };
  await db.update(stores).set({ waOwn: w }).where(eq(stores.id, store.id));
}

/** Disconnect keeps the webhook verify token (so reconnecting doesn't need a new webhook) and the chats. */
export async function disconnectOwn(store: Store) {
  const prev = store.waOwn ?? {};
  await db.update(stores).set({ waOwn: { verifyToken: prev.verifyToken } }).where(eq(stores.id, store.id));
}

export const ownSecret = (w: WaOwn) => unseal(w.appSecret);
export const ownToken = (w: WaOwn) => unseal(w.token);

/** Live check from Meta: number name + quality. */
export async function ownHealth(w: WaOwn) {
  if (!ownConnected(w)) return null;
  const r = await graph(`${w.phoneNumberId}?fields=display_phone_number,verified_name,quality_rating,name_status`, unseal(w.token)).catch(() => null);
  if (!r) return { ok: false, error: "Couldn't reach Meta" };
  return r.ok ? { ok: true, error: null, quality: String(r.j.quality_rating ?? ""), nameStatus: String(r.j.name_status ?? "") } : { ok: false, error: r.error };
}

/** Sends from the store's own number. */
export async function postOwn(w: WaOwn, body: Record<string, unknown>) {
  const r = await graph(`${w.phoneNumberId}/messages`, unseal(w.token), { method: "POST", body: { messaging_product: "whatsapp", ...body } });
  const id = (r.j.messages as { id: string }[] | undefined)?.[0]?.id ?? null;
  if (id) return { id, error: null };
  // Refused straight away (no webhook comes for these): counts towards "messages are not going out"
  const code = (r.j.error as { code?: number } | undefined)?.code;
  if (code != null && w.phoneNumberId) void storeByOwnPhoneId(w.phoneNumberId).then((s) => (s ? import("./wa-down.server").then((m) => m.noteWaFailure(s.id, code, `${code} ${r.error ?? ""}`)) : undefined)).catch((e) => console.error("[wa-down]", e));
  return { id: null, error: r.error ?? "Couldn't send" };
}

/** A customer wrote to the store's own number: their conversation in this store's inbox. */
export async function recordOwnInbound(storeId: number, phone: string, waId: string, kind: string, body: string, profileName?: string, media: WaMedia | null = null) {
  const [dupe] = await db.select({ id: waMessages.id }).from(waMessages).where(eq(waMessages.waMessageId, waId)).limit(1);
  if (dupe) return null; // Meta retries webhooks
  const now = new Date();
  const [conv] = await db.insert(waConversations).values({ storeId, phone, name: (profileName ?? "").slice(0, 80), line: "own", lastInboundAt: now, lastMessageAt: now, unread: 1 })
    .onConflictDoUpdate({
      target: [waConversations.storeId, waConversations.phone],
      set: {
        line: "own", lastInboundAt: now, lastMessageAt: now, unread: sql`${waConversations.unread} + 1`,
        ...(profileName ? { name: sql`case when ${waConversations.name} = '' then ${profileName.slice(0, 80)} else ${waConversations.name} end` } : {}),
      },
    }).returning();
  await db.insert(waMessages).values({ conversationId: conv.id, storeId, direction: "in", kind, body: body.slice(0, 4000) || "(empty)", waMessageId: waId, media });
  return conv;
}

export async function storeByOwnPhoneId(phoneNumberId: string) {
  const [s] = await db.select().from(stores).where(sql`${stores.waOwn}->>'phoneNumberId' = ${phoneNumberId}`).limit(1);
  return s ?? null;
}

export async function markWebhookSeen(store: Store) {
  const last = store.waOwn?.lastWebhookAt ? new Date(store.waOwn.lastWebhookAt).getTime() : 0;
  if (Date.now() - last < 10 * 60_000) return; // once every 10 minutes is enough
  await db.update(stores).set({ waOwn: sql`${stores.waOwn} || ${JSON.stringify({ lastWebhookAt: new Date().toISOString() })}::jsonb` }).where(eq(stores.id, store.id));
}

/** Once at start: each store's own WhatsApp number health (quality, limit, can it send), in the logs. */
export async function logOwnHealth() {
  await import("./wa-down.server").then((m) => m.logAlertReach()).catch((e) => console.error("[wa-down] reach", e));
  const list = await db.select({ id: stores.id, w: stores.waOwn }).from(stores).where(sql`${stores.waOwn}->>'connectedAt' is not null`);
  for (const s of list) {
    const token = unseal(s.w.token);
    if (!token || !s.w.phoneNumberId) continue;
    const n = await graph(`${s.w.phoneNumberId}?fields=display_phone_number,verified_name,quality_rating,messaging_limit_tier,status,name_status,throughput,account_mode`, token).catch((e) => ({ error: String(e) }));
    console.log(`[wa-own] store ${s.id} number: ${JSON.stringify(n).slice(0, 500)}`);
    if (s.w.wabaId) {
      const w = await graph(`${s.w.wabaId}?fields=name,account_review_status,business_verification_status,health_status`, token).catch((e) => ({ error: String(e) }));
      console.log(`[wa-own] store ${s.id} account: ${JSON.stringify(w).slice(0, 1500)}`);
    }
  }
}
