import { recordOrderForCod } from "./cod.server";
import { ownReply, ownTemplate, sendOwnTemplate } from "./store-wa.server";
import { waImageUrl } from "./wa-img";
import { and, count, desc, eq, gt, inArray, isNotNull, isNull, or } from "drizzle-orm";
import crypto from "node:crypto";
import { blockedCustomers, checkoutOtps, db, orders, stores, walletTransactions, type MessagingSettings, type Order, type Store } from "~/db.server";
import { BLOCK_KINDS, normValue, type BlockKind } from "./blocklist";
import { env } from "./env.server";
import { formatINR } from "./pricing";
import { chargeOtp } from "./otp-billing.server";
import { chargeUsage, getPlatform, getWallet } from "./wallet.server";
import { cancelStoreOrder, tagStoreOrder } from "./platform.server";
import { logOutbound } from "./inbox.server";

// ---------------- providers (platform level; Growpefy pays them and bills the wallet) ----------------

export async function messaging(): Promise<MessagingSettings> {
  const p = await getPlatform();
  const m = p.messaging ?? {};
  return {
    msg91AuthKey: m.msg91AuthKey || process.env.MSG91_AUTH_KEY || undefined,
    msg91TemplateId: m.msg91TemplateId || process.env.MSG91_OTP_TEMPLATE_ID || undefined,
    msg91WidgetId: m.msg91WidgetId || process.env.MSG91_WIDGET_ID || undefined,
    msg91TokenAuth: m.msg91TokenAuth || process.env.MSG91_TOKEN_AUTH || undefined,
    msg91OtpLength: m.msg91OtpLength || Number(process.env.MSG91_OTP_LENGTH) || undefined,
    waPhoneNumberId: m.waPhoneNumberId || process.env.WA_PHONE_NUMBER_ID || undefined,
    waToken: m.waToken || process.env.WA_ACCESS_TOKEN || undefined,
    waTemplate: m.waTemplate || process.env.WA_CONFIRM_TEMPLATE || undefined,
    waLang: m.waLang || "en",
    waButtons: m.waButtons ?? false,
    waVerifyToken: m.waVerifyToken || process.env.WA_VERIFY_TOKEN || undefined,
    waAppSecret: m.waAppSecret || process.env.WA_APP_SECRET || undefined,
    waFollowupTemplate: m.waFollowupTemplate || process.env.WA_FOLLOWUP_TEMPLATE || undefined,
    waRecoveryTemplate: m.waRecoveryTemplate || process.env.WA_RECOVERY_TEMPLATE || undefined,
    waBusinessId: m.waBusinessId || undefined,
    profitOtpPhone: m.profitOtpPhone || undefined,
    profitOtpEmail: m.profitOtpEmail || undefined,
    profitOtpTemplate: m.profitOtpTemplate || undefined,
  };
}
/**
 * How OTPs go out: "api" = our own code via a DLT template (Auth key + Template ID);
 * "widget" = MSG91 OTP Widget (Widget ID + Token auth, no DLT needed), verified server-side with the Auth key.
 * A Template ID wins when both are set.
 */
export function otpMode(m: MessagingSettings): "api" | "widget" | null {
  if (m.msg91AuthKey && m.msg91TemplateId) return "api";
  if (m.msg91AuthKey && m.msg91WidgetId && m.msg91TokenAuth) return "widget";
  return null;
}
export const otpReady = (m: MessagingSettings) => otpMode(m) !== null;
/** What the browser needs to run the MSG91 widget (both values are meant to be public). */
export function widgetPublic(m: MessagingSettings) {
  return otpMode(m) === "widget" ? { widgetId: m.msg91WidgetId!, tokenAuth: m.msg91TokenAuth!, length: m.msg91OtpLength === 6 ? 6 : 4 } : null;
}

/**
 * Checks a widget access token with MSG91 and returns the 10-digit mobile it was issued for, or null.
 * Fails closed: if MSG91 doesn't tell us the number, the token is not accepted.
 * Test widget (ID "test"): tokens look like "test:9876543210".
 */
const ALREADY = "__already__";
export async function verifyWidgetToken(token: string): Promise<string | null> {
  const m = await messaging();
  if (otpMode(m) !== "widget" || !token) return null;
  if (m.msg91WidgetId === "test") { const t = /^test:([6-9]\d{9})$/.exec(token); return t ? t[1] : null; }
  try {
    const res = await fetch("https://control.msg91.com/api/v5/widget/verifyAccessToken", {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ authkey: m.msg91AuthKey, "access-token": token }), signal: AbortSignal.timeout(8000),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || String(body.type ?? "").toLowerCase() !== "success") {
      // Our own earlier check of this token went through (the customer's screen just never got the answer)
      if (/already verif/i.test(String(body.message ?? ""))) return ALREADY;
      console.error("[otp] widget verify:", res.status, body.message);
      return null;
    }
    // The verified number comes back in "message" (or a data field on some accounts)
    const strings: string[] = [];
    const walk = (v: unknown) => { if (typeof v === "string" || typeof v === "number") strings.push(String(v)); else if (v && typeof v === "object") Object.values(v).forEach(walk); };
    walk(body);
    for (const s of strings) { const d = s.replace(/\D/g, "").replace(/^(91|0)(?=[6-9]\d{9}$)/, ""); if (/^[6-9]\d{9}$/.test(d)) return d; }
    console.error("[otp] widget verify: success but no mobile number in response");
    return null;
  } catch (e) {
    console.error("[otp] widget verify:", e instanceof Error ? e.message : e);
    return null;
  }
}
/** Store verified by admin for messages from Growpefy's WhatsApp number. */
export const waApproved = (store: Pick<Store, "waVerify">) => store.waVerify?.status === "approved";

export const waReady = (m: MessagingSettings) => Boolean(m.waPhoneNumberId && m.waToken && m.waTemplate);
/** "test" as the MSG91 key: no SMS is sent and the code is always 123456 (for trying the flow). */
const otpTestMode = (m: MessagingSettings) => m.msg91AuthKey === "test";

// ---------------- block list ----------------

export type BlockInput = { phone?: string; email?: string; pincode?: string; city?: string; state?: string; country?: string };
export type BlockHit = { kind: BlockKind; scope: "cod" | "all" };

/** Is this customer on the store's block list? scope "cod" = only COD is closed, "all" = can't order. */
export async function blockFor(store: Store, input: BlockInput): Promise<BlockHit | null> {
  if (!store.blockEnabled) return null;
  const country = input.country || "IN";
  const pairs = BLOCK_KINDS.map((k) => [k, normValue(k, k === "country" ? country : input[k] ?? "", { country })] as const)
    .filter((p): p is readonly [BlockKind, string] => Boolean(p[1]));
  if (!pairs.length) return null;
  const [hit] = await db.select({ kind: blockedCustomers.kind }).from(blockedCustomers)
    .where(and(eq(blockedCustomers.storeId, store.id), or(...pairs.map(([k, v]) => and(eq(blockedCustomers.kind, k), eq(blockedCustomers.value, v))))))
    .limit(1);
  return hit ? { kind: hit.kind as BlockKind, scope: store.blockCodOnly ? "cod" : "all" } : null;
}

export const BLOCK_MESSAGE = {
  cod: "Cash on Delivery isn't available for these delivery details. You can pay online.",
  all: "We can't take an order with these details. Please contact the store for help.",
};

/** Adds values to the block list (normalised, duplicates ignored). Returns how many were new. */
export async function addBlocks(storeId: number, entries: { kind: BlockKind; value: string }[], source: "manual" | "csv") {
  let added = 0;
  for (let i = 0; i < entries.length; i += 1000) {
    const chunk = entries.slice(i, i + 1000).map((e) => ({ storeId, kind: e.kind, value: e.value, source }));
    if (!chunk.length) continue;
    const rows = await db.insert(blockedCustomers).values(chunk).onConflictDoNothing().returning({ id: blockedCustomers.id });
    added += rows.length;
  }
  return added;
}

// ---------------- OTP ----------------

const OTP_TTL_MS = 10 * 60_000;
const OTP_VALID_FOR_ORDER_MS = 30 * 60_000;
const RESEND_AFTER_MS = 30_000;
const MAX_SENDS_PER_HOUR = 5;
/** Cost control: one OTP + 2 resends per number, then wait (counted per store and phone, any checkout). */
export const OTP_MAX_SENDS = 3;
const OTP_WINDOW_MS = 30 * 60_000;
export const OTP_LIMIT_MSG = "You've asked for the OTP 3 times. Use the last code we sent, or try again in 30 minutes.";

async function phoneSends(storeId: number, phone: string) {
  const rows = await db.select({ id: checkoutOtps.id }).from(checkoutOtps)
    .where(and(eq(checkoutOtps.storeId, storeId), eq(checkoutOtps.phone, phone), isNull(checkoutOtps.verifiedAt), gt(checkoutOtps.createdAt, new Date(Date.now() - OTP_WINDOW_MS))))
    .limit(OTP_MAX_SENDS + 1);
  return rows.length;
}

/** How many more OTPs this number can get right now (widget mode asks before sending). */
export async function otpSendsLeft(store: Store, phone: string) {
  if (!/^[6-9]\d{9}$/.test(phone)) return 0;
  return Math.max(0, OTP_MAX_SENDS - (await phoneSends(store.id, phone)));
}
const MAX_ATTEMPTS = 5;

const hashCode = (id: string, code: string) => crypto.createHmac("sha256", env.sessionSecret).update(`${id}:${code}`).digest("hex");

export async function otpRequired(store: Store, method: "prepaid" | "cod" | "partial") {
  if (!store.otpEnabled || !(method === "prepaid" ? store.otpPrepaid : store.otpCod)) return false;
  return otpReady(await messaging());
}

export async function otpVerified(sessionId: string, phone: string) {
  const [row] = await db.select({ id: checkoutOtps.id }).from(checkoutOtps)
    .where(and(eq(checkoutOtps.sessionId, sessionId), eq(checkoutOtps.phone, phone), isNotNull(checkoutOtps.verifiedAt), gt(checkoutOtps.verifiedAt, new Date(Date.now() - OTP_VALID_FOR_ORDER_MS))))
    .limit(1);
  return Boolean(row);
}

export async function sendOtp(store: Store, sessionId: string, phone: string): Promise<{ ok: true; resendIn: number } | { ok: false; error: string; resendIn?: number }> {
  if (!/^[6-9]\d{9}$/.test(phone)) return { ok: false, error: "Enter a valid 10-digit mobile number" };
  const m = await messaging();
  if (!otpReady(m)) return { ok: false, error: "OTP service isn't available right now" };
  if (otpMode(m) === "widget") return { ok: false, error: "Please refresh the page and try again" }; // the browser sends widget OTPs
  const used = await phoneSends(store.id, phone);
  if (used >= OTP_MAX_SENDS) return { ok: false, error: OTP_LIMIT_MSG, left: 0 } as { ok: false; error: string };

  const recent = await db.select({ createdAt: checkoutOtps.createdAt }).from(checkoutOtps)
    .where(and(eq(checkoutOtps.sessionId, sessionId), gt(checkoutOtps.createdAt, new Date(Date.now() - 3600_000))))
    .orderBy(desc(checkoutOtps.createdAt));
  if (recent.length >= MAX_SENDS_PER_HOUR) return { ok: false, error: "Too many OTP requests. Please try again in a while." };
  const wait = recent[0] ? RESEND_AFTER_MS - (Date.now() - recent[0].createdAt.getTime()) : 0;
  if (wait > 0) return { ok: false, error: "Please wait before requesting a new OTP", resendIn: Math.ceil(wait / 1000) };

  const id = crypto.randomUUID();
  const code = otpTestMode(m) ? "123456" : String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  if (!otpTestMode(m)) {
    try {
      const u = new URL("https://control.msg91.com/api/v5/otp");
      u.searchParams.set("template_id", m.msg91TemplateId!);
      u.searchParams.set("mobile", `91${phone}`);
      u.searchParams.set("otp", code);
      u.searchParams.set("otp_expiry", "10");
      const res = await fetch(u, { method: "POST", headers: { authkey: m.msg91AuthKey!, "Content-Type": "application/json" }, body: JSON.stringify({ store: store.name.slice(0, 30) }), signal: AbortSignal.timeout(10_000) });
      const body = (await res.json().catch(() => ({}))) as { type?: string; message?: string };
      if (!res.ok || body.type !== "success") {
        console.error("[otp] msg91:", res.status, body.message);
        return { ok: false, error: "Couldn't send the OTP. Please try again." };
      }
    } catch (e) {
      console.error("[otp] msg91:", e instanceof Error ? e.message : e);
      return { ok: false, error: "Couldn't send the OTP. Please try again." };
    }
  }
  await db.insert(checkoutOtps).values({ id, storeId: store.id, sessionId, phone, codeHash: hashCode(id, code), expiresAt: new Date(Date.now() + OTP_TTL_MS) });
  // ₹ per OTP from the store's wallet, only after the provider accepted it
  await chargeOtp(store.id, phone, id, `OTP to +91 ${phone.slice(0, 2)}xxxxxx${phone.slice(-2)}`).catch((e) => console.error("[otp] charge:", e));
  return { ok: true, resendIn: RESEND_AFTER_MS / 1000, left: Math.max(0, OTP_MAX_SENDS - used - 1) } as { ok: true; resendIn: number };
}

const masked = (phone: string) => `OTP to +91 ${phone.slice(0, 2)}xxxxxx${phone.slice(-2)}`;

/**
 * Widget mode: the browser tells us each time MSG91 sent (or re-sent) an OTP, so it's counted and charged
 * from the store's wallet like a normal OTP. Rate-limited per checkout session.
 */
export async function recordWidgetSend(store: Store, sessionId: string, phone: string): Promise<{ ok: boolean; left?: number }> {
  if (!/^[6-9]\d{9}$/.test(phone) || otpMode(await messaging()) !== "widget") return { ok: false };
  const used = await phoneSends(store.id, phone);
  const recent = await db.select({ id: checkoutOtps.id }).from(checkoutOtps)
    .where(and(eq(checkoutOtps.sessionId, sessionId), gt(checkoutOtps.createdAt, new Date(Date.now() - 3600_000)))).limit(MAX_SENDS_PER_HOUR + 1);
  if (recent.length >= MAX_SENDS_PER_HOUR + 1) return { ok: false };
  const id = crypto.randomUUID();
  await db.insert(checkoutOtps).values({ id, storeId: store.id, sessionId, phone, codeHash: hashCode(id, crypto.randomUUID()), expiresAt: new Date(Date.now() + OTP_TTL_MS) });
  await chargeOtp(store.id, phone, id, masked(phone)).catch((e) => console.error("[otp] charge:", e));
  return { ok: true, left: Math.max(0, OTP_MAX_SENDS - used - 1) };
}

/** Widget mode: the browser verified the OTP with MSG91; we confirm the token and mark this session's phone verified. */
export async function verifyWidgetOtp(store: Store, sessionId: string, phone: string, token: string): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!/^[6-9]\d{9}$/.test(phone)) return { ok: false, error: "Enter a valid 10-digit mobile number" };
  let verified = await verifyWidgetToken(token);
  if (verified === ALREADY) {
    // The same token was confirmed by us a moment ago (reply lost on a weak connection, or a double tap):
    // fine if this checkout really sent an OTP to this number
    const [recent] = await db.select({ id: checkoutOtps.id, at: checkoutOtps.verifiedAt }).from(checkoutOtps)
      .where(and(eq(checkoutOtps.sessionId, sessionId), eq(checkoutOtps.phone, phone), gt(checkoutOtps.createdAt, new Date(Date.now() - OTP_TTL_MS)))).limit(1);
    if (!recent) return { ok: false, error: "Please tap Resend OTP and enter the new code." };
    if (!recent.at) await db.update(checkoutOtps).set({ verifiedAt: new Date() }).where(eq(checkoutOtps.id, recent.id));
    return { ok: true };
  }
  // MSG91 accepted the code in the browser but its server check failed (timeout, MSG91 error): not the customer's fault
  if (!verified) return acceptAlreadyVerified(store, sessionId, phone, "MSG91 token check failed");
  if (verified !== phone) return { ok: false, error: "The OTP was for a different number." };
  // The send was already recorded (and charged): mark it verified
  const [sent] = await db.select({ id: checkoutOtps.id }).from(checkoutOtps)
    .where(and(eq(checkoutOtps.sessionId, sessionId), eq(checkoutOtps.phone, phone), gt(checkoutOtps.createdAt, new Date(Date.now() - OTP_TTL_MS))))
    .orderBy(desc(checkoutOtps.createdAt)).limit(1);
  if (sent) {
    await db.update(checkoutOtps).set({ verifiedAt: new Date() }).where(eq(checkoutOtps.id, sent.id));
    return { ok: true };
  }
  const id = crypto.randomUUID();
  await db.insert(checkoutOtps).values({ id, storeId: store.id, sessionId, phone, codeHash: hashCode(id, crypto.randomUUID()), expiresAt: new Date(Date.now() + OTP_TTL_MS), verifiedAt: new Date() });
  await chargeOtp(store.id, phone, id, masked(phone)).catch((e) => console.error("[otp] charge:", e));
  return { ok: true };
}

// ---- Server relay: MSG91 sometimes refuses the widget OTP for the customer's network ("IPBlocked", shared
// mobile IPs). Then our server asks MSG91 with the same widget, so the OTP still reaches the customer. ----

/** Marks an OTP check that was skipped because MSG91 couldn't send to this customer at all (order gets tagged). */
export const OTP_SKIPPED_HASH = "msg91-unreachable";
export const OTP_SKIPPED_TAG = "OTP skipped";

async function widgetApi(path: "sendOtpMobile" | "retryOtp" | "verifyOtp", body: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  const m = await messaging();
  if (otpMode(m) !== "widget") return { ok: false, message: "OTP service isn't available right now" };
  try {
    const res = await fetch(`https://control.msg91.com/api/v5/widget/${path}`, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ widgetId: m.msg91WidgetId, tokenAuth: m.msg91TokenAuth, ...body }), signal: AbortSignal.timeout(10_000),
    });
    const r = (await res.json().catch(() => ({}))) as { type?: string; message?: unknown };
    const message = String(r.message ?? "");
    if (!res.ok || String(r.type ?? "").toLowerCase() !== "success") {
      console.error(`[otp] relay ${path}:`, res.status, message.slice(0, 120));
      return { ok: false, message };
    }
    return { ok: true, message };
  } catch (e) {
    console.error(`[otp] relay ${path}:`, e instanceof Error ? e.message : e);
    return { ok: false, message: "" };
  }
}

/**
 * Sends (or re-sends, with reqId) the widget OTP from our server. If MSG91 can't send it from here either,
 * the number is let through without OTP for this checkout, and the order is tagged "OTP skipped" for the calling team.
 */
export async function relaySendOtp(store: Store, sessionId: string, phone: string, reqId: string | null):
  Promise<{ ok: true; reqId: string; left?: number } | { ok: true; skipped: true } | { ok: false; error: string; left?: number }> {
  if (!/^[6-9]\d{9}$/.test(phone)) return { ok: false, error: "Enter a valid 10-digit mobile number" };
  if (otpMode(await messaging()) !== "widget") return { ok: false, error: "Please refresh the page and try again" };
  const left = await otpSendsLeft(store, phone);
  if (left <= 0) return { ok: false, error: OTP_LIMIT_MSG, left: 0 };
  let r = reqId ? await widgetApi("retryOtp", { reqId, retryChannel: 11 }) : { ok: false, message: "" };
  let id = reqId ?? "";
  if (!r.ok) { r = await widgetApi("sendOtpMobile", { identifier: `91${phone}` }); id = r.message; }
  if (r.ok && id) {
    const rec = await recordWidgetSend(store, sessionId, phone);
    console.log(`[otp] relay sent for store ${store.id}`);
    return { ok: true, reqId: id, left: rec.left };
  }
  // MSG91 refused from our server too: don't lose the order; the calling team confirms it
  const id2 = crypto.randomUUID();
  await db.insert(checkoutOtps).values({ id: id2, storeId: store.id, sessionId, phone, codeHash: OTP_SKIPPED_HASH, expiresAt: new Date(Date.now() + OTP_TTL_MS), verifiedAt: new Date() });
  console.warn(`[otp] relay failed for store ${store.id} (${r.message.slice(0, 60)}): OTP skipped for this checkout`);
  return { ok: true, skipped: true };
}

/**
 * The OTP widget says this number's code was already verified, but the page lost the proof (token).
 * If this checkout sent an OTP to this number in the last minutes, let the customer through once; the order gets
 * the "OTP skipped" tag so the calling team confirms it.
 */
export async function acceptAlreadyVerified(store: Store, sessionId: string, phone: string, why = "widget said already verified"): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!/^[6-9]\d{9}$/.test(phone)) return { ok: false, error: "Enter a valid 10-digit mobile number" };
  const rows = await db.select({ id: checkoutOtps.id, hash: checkoutOtps.codeHash }).from(checkoutOtps)
    .where(and(eq(checkoutOtps.sessionId, sessionId), eq(checkoutOtps.phone, phone), gt(checkoutOtps.createdAt, new Date(Date.now() - OTP_TTL_MS))));
  if (!rows.length) return { ok: false, error: "Please tap Resend OTP and enter the new code." };
  if (!rows.some((r) => r.hash === OTP_SKIPPED_HASH)) {
    await db.insert(checkoutOtps).values({ id: crypto.randomUUID(), storeId: store.id, sessionId, phone, codeHash: OTP_SKIPPED_HASH, expiresAt: new Date(Date.now() + OTP_TTL_MS), verifiedAt: new Date() });
  }
  console.warn(`[otp] store ${store.id}: ${why}; customer let through (order tagged "${OTP_SKIPPED_TAG}")`);
  return { ok: true };
}

/** Checks the code for a relayed OTP with MSG91, then confirms the access token like a normal widget OTP. */
export async function relayVerifyOtp(store: Store, sessionId: string, phone: string, reqId: string, otp: string): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!reqId || !/^\d{4,6}$/.test(otp)) return { ok: false, error: "That OTP isn't right. Check and try again." };
  const r = await widgetApi("verifyOtp", { reqId, otp });
  if (!r.ok) {
    if (/invalid|incorrect|wrong|mismatch/i.test(r.message)) return { ok: false, error: "That OTP isn't right. Check and try again." };
    if (/expire|limit|exceed|attempt/i.test(r.message)) return { ok: false, error: "This OTP can't be used any more. Tap Resend OTP and enter the new code." };
    // Anything else is MSG91's side (already verified, blocked, down): don't lose the order
    return acceptAlreadyVerified(store, sessionId, phone, `MSG91 verify failed (${r.message.slice(0, 60)})`);
  }
  return verifyWidgetOtp(store, sessionId, phone, r.message);
}

/** True when this checkout's number was let through without OTP (MSG91 couldn't reach it). */
export async function otpWasSkipped(sessionId: string, phone: string) {
  const [row] = await db.select({ id: checkoutOtps.id }).from(checkoutOtps)
    .where(and(eq(checkoutOtps.sessionId, sessionId), eq(checkoutOtps.phone, phone), eq(checkoutOtps.codeHash, OTP_SKIPPED_HASH))).limit(1);
  return Boolean(row);
}

export async function verifyOtp(sessionId: string, phone: string, code: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const [row] = await db.select().from(checkoutOtps)
    .where(and(eq(checkoutOtps.sessionId, sessionId), eq(checkoutOtps.phone, phone)))
    .orderBy(desc(checkoutOtps.createdAt)).limit(1);
  if (!row) return { ok: false, error: "Request an OTP first" };
  if (row.verifiedAt) return { ok: true };
  if (row.expiresAt < new Date()) return { ok: false, error: "This OTP has expired. Request a new one." };
  if (row.attempts >= MAX_ATTEMPTS) return { ok: false, error: "Too many wrong attempts. Request a new OTP." };
  const good = crypto.timingSafeEqual(Buffer.from(hashCode(row.id, code.replace(/\D/g, ""))), Buffer.from(row.codeHash));
  await db.update(checkoutOtps).set(good ? { verifiedAt: new Date() } : { attempts: row.attempts + 1 }).where(eq(checkoutOtps.id, row.id));
  return good ? { ok: true } : { ok: false, error: "That OTP isn't right. Check and try again." };
}

// ---------------- WhatsApp order confirmation ----------------

/** Sends the order confirmation on WhatsApp if the store turned it on for this payment method. Never throws. */
export async function sendOrderConfirmation(store: Store, order: Order) {
  try {
    if (!store.confirmEnabled || !store.confirmWhatsapp) return;
    if (!(order.paymentMethod === "prepaid" ? store.confirmWaPrepaid : store.confirmWaCod)) return;
    if (order.status !== "paid" && order.status !== "cod_placed") return;
    if (order.callStatus === "confirmed") return; // placed and confirmed on a call (abandoned checkout): nothing to ask
    if (order.confirmStatus === "confirmed") return; // the customer already said yes (Place order on WhatsApp)
    const phone = order.customer.phone;
    if (!/^[6-9]\d{9}$/.test(phone)) return;
    const payText0 = order.paymentMethod === "cod" ? "Cash on Delivery" : order.paymentMethod === "partial" ? `${formatINR(order.amountPaid ?? order.advance ?? 0)} paid, ${formatINR(order.total - (order.advance ?? 0))} on delivery` : "Paid online";
    // The store's own number (its own approved template): sent from there, billed by Meta to the store
    const own = await ownTemplate(store, "ask");
    if (own) {
      if (order.waMessageId) return; // once per order
      const img = store.waOwn?.alerts?.banners?.ask ?? waImageUrl(order.items[0]?.image) ?? `${(process.env.APP_URL ?? "").replace(/\/+$/, "")}/wa/signup-welcome.jpg`;
      const r = await sendOwnTemplate(store, phone, own, [
        { type: "header", parameters: [{ type: "image", image: { link: img } }] },
        { type: "body", parameters: [order.customer.firstName || "there", order.shopifyOrderName || order.id.slice(0, 10).toUpperCase(), formatINR(order.total), payText0].map((text) => ({ type: "text", text: String(text).slice(0, 200) })) },
        ...(["confirm", "cancel"] as const).map((a, i) => ({ type: "button", sub_type: "quick_reply", index: String(i), parameters: [{ type: "payload", payload: `gp:${a}:${order.id}` }] })),
      ]);
      if (!r.id) { console.error(`[whatsapp] order ${order.id}: own-number confirm failed: ${r.error}`); return; }
      await db.update(orders).set({ waMessageId: r.id, confirmStatus: "sent" }).where(eq(orders.id, order.id));
      await logOutbound(store.id, phone, {
        kind: "template", orderId: order.id, waMessageId: r.id, line: "own", name: `${order.customer.firstName} ${order.customer.lastName}`.trim(),
        body: `Order confirmation · ${order.shopifyOrderName ?? order.id} · ${formatINR(order.total)} · ${payText0}\n[✅ Confirm order]  [❌ Cancel order]`, media: { id: "", type: "image", url: img },
      }).catch((e) => console.error("[inbox] log:", e));
      return;
    }
    if (!waApproved(store)) return; // Growpefy's WhatsApp only for verified stores
    const m = await messaging();
    if (!waReady(m)) return;
    // Once per order: the ledger entry is the record that it was sent
    const w = await getWallet(store.id);
    const [done] = await db.select({ id: walletTransactions.id }).from(walletTransactions)
      .where(and(eq(walletTransactions.walletId, w.id), eq(walletTransactions.type, "wa_confirm"), eq(walletTransactions.refId, `order:${order.id}`))).limit(1);
    if (done) return;

    // The store's own photo version (Growpefy template with an image header and Confirm / Cancel buttons), when it set a banner
    const ask = store.waOwn?.alerts?.banners?.ask;
    const payText = order.paymentMethod === "cod" ? "Cash on Delivery" : order.paymentMethod === "partial" ? `${formatINR(order.amountPaid ?? order.advance ?? 0)} paid, ${formatINR(order.total - (order.advance ?? 0))} on delivery` : "Paid online";
    const buttons = (["confirm", "cancel"] as const).map((a, i) => ({ type: "button", sub_type: "quick_reply", index: String(i), parameters: [{ type: "payload", payload: `gp:${a}:${order.id}` }] }));
    const post = (template: unknown) => fetch(`https://graph.facebook.com/v21.0/${m.waPhoneNumberId}/messages`, {
      method: "POST", headers: { Authorization: `Bearer ${m.waToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", to: `91${phone}`, type: "template", template }), signal: AbortSignal.timeout(10_000),
    });
    let photo = false;
    let res: Response | null = null;
    if (ask) {
      res = await post({ name: "gp_order_confirm_ask", language: { code: "en" }, components: [
        { type: "header", parameters: [{ type: "image", image: { link: ask } }] },
        { type: "body", parameters: [order.customer.firstName || "there", order.shopifyOrderName || order.id.slice(0, 10).toUpperCase(), formatINR(order.total), payText, store.name].map((text) => ({ type: "text", text: String(text).slice(0, 200) })) },
        ...buttons] });
      if (res.ok) photo = true;
      else console.error(`[whatsapp] order ${order.id}: photo confirm failed (${res.status}), sending the text one`);
    }
    if (!photo) res = await fetch(`https://graph.facebook.com/v21.0/${m.waPhoneNumberId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${m.waToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp", to: `91${phone}`, type: "template",
        template: {
          name: m.waTemplate, language: { code: m.waLang || "en" },
          components: [{ type: "body", parameters: [
            { type: "text", text: order.customer.firstName || "there" },
            { type: "text", text: store.name },
            { type: "text", text: order.shopifyOrderName || order.id.slice(0, 10).toUpperCase() },
            { type: "text", text: formatINR(order.total) },
            { type: "text", text: order.paymentMethod === "cod" ? "Cash on Delivery" : order.paymentMethod === "partial" ? `${formatINR(order.amountPaid ?? order.advance ?? 0)} paid, ${formatINR(order.total - (order.advance ?? 0))} on delivery` : "Paid online" },
          ] },
          // Quick-reply buttons carry the order id, so the reply webhook knows which order it is
          ...(m.waButtons ? (["confirm", "cancel"] as const).map((a, i) => ({
            type: "button", sub_type: "quick_reply", index: String(i), parameters: [{ type: "payload", payload: `gp:${a}:${order.id}` }],
          })) : [])],
        },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res) return;
    const withButtons = photo || Boolean(m.waButtons);
    const body = (await res.json().catch(() => ({}))) as { messages?: { id: string }[]; error?: { message?: string } };
    if (!res.ok || !body.messages?.length) {
      console.error(`[whatsapp] order ${order.id}:`, res.status, body.error?.message);
      return;
    }
    await db.update(orders).set({ waMessageId: body.messages[0].id, confirmStatus: withButtons ? "sent" : null }).where(eq(orders.id, order.id));
    const tx = await chargeUsage(store.id, "wa_confirm", `order:${order.id}`, `Order confirmation · ${order.shopifyOrderName ?? order.id.slice(0, 10)}`);
    const pay = order.paymentMethod === "cod" ? "Cash on Delivery" : order.paymentMethod === "partial" ? "Partial COD" : "Paid online";
    await logOutbound(store.id, phone, {
      kind: "template", orderId: order.id, waMessageId: body.messages[0].id, chargedPaise: tx?.chargedPaise ?? 0,
      name: `${order.customer.firstName} ${order.customer.lastName}`.trim(),
      body: `Order confirmation · ${order.shopifyOrderName ?? order.id} · ${formatINR(order.total)} · ${pay}${withButtons ? "\n[✅ Confirm order]  [❌ Cancel order]" : ""}`,
    }).catch((e) => console.error("[inbox] log:", e));
  } catch (e) {
    console.error(`[whatsapp] order ${order.id}:`, e instanceof Error ? e.message : e);
  }
}

// ---------------- stats ----------------

/** Completed orders (paid + COD placed). Call confirmation unlocks at 100. */
export async function completedOrders(storeId: number) {
  const [r] = await db.select({ n: count() }).from(orders).where(and(eq(orders.storeId, storeId), inArray(orders.status, ["paid", "cod_placed"])));
  return Number(r?.n ?? 0);
}
export { CALL_UNLOCK_ORDERS } from "./blocklist";

// ---------- WhatsApp replies (Confirm / Cancel buttons) ----------

/** Checks Meta's X-Hub-Signature-256 header against the raw body. */
export function verifyMetaSignature(raw: string, header: string | null, appSecret: string) {
  if (!header?.startsWith("sha256=")) return false;
  const expected = crypto.createHmac("sha256", appSecret).update(raw, "utf8").digest("hex");
  const got = header.slice(7);
  return got.length === expected.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

export async function sendWhatsappText(m: MessagingSettings, to: string, text: string, log?: { storeId: number; orderId: string }) { return sendWhatsappTextGp(m, to, text, log); }
async function sendWhatsappTextGp(m: MessagingSettings, to: string, text: string, log?: { storeId: number; orderId: string }) {
  try {
    const res = await fetch(`https://graph.facebook.com/v21.0/${m.waPhoneNumberId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${m.waToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", to, type: "text", text: { body: text } }),
      signal: AbortSignal.timeout(10_000),
    });
    const j = (await res.json().catch(() => ({}))) as { messages?: { id: string }[] };
    // Automatic answer to a button tap: free (inside the customer's 24-hour window), shown in the inbox
    if (log && j.messages?.length) await logOutbound(log.storeId, to.replace(/^91/, ""), { kind: "auto", body: text, waMessageId: j.messages[0].id, orderId: log.orderId, sentBy: "Growpefy (automatic)" });
  } catch (e) {
    console.error("[whatsapp] reply:", e instanceof Error ? e.message : e);
  }
}

type WaMessage = {
  from?: string; id?: string; type?: string;
  context?: { id?: string };
  button?: { payload?: string; text?: string };
  interactive?: { button_reply?: { id?: string; title?: string } };
};

/**
 * One customer reply from the webhook. Button payload "gp:confirm:<orderId>" / "gp:cancel:<orderId>";
 * if the payload is missing, the replied-to message id or the button text is used.
 */
export async function handleWhatsappReply(msg: WaMessage, ownStore?: Store) {
  const payload = msg.button?.payload ?? msg.interactive?.button_reply?.id ?? "";
  const text = (msg.button?.text ?? msg.interactive?.button_reply?.title ?? "").toLowerCase();
  let action: "confirm" | "cancel" | null = null;
  let orderId: string | null = null;
  const p = /^gp:(confirm|cancel):([A-Z0-9]+)$/.exec(payload);
  if (p) { action = p[1] as "confirm" | "cancel"; orderId = p[2]; }
  else if (/cancel/.test(text)) action = "cancel";
  else if (/confirm/.test(text)) action = "confirm";
  if (!action) return { handled: false as const };

  const [row] = orderId
    ? await db.select().from(orders).where(eq(orders.id, orderId)).limit(1)
    : msg.context?.id ? await db.select().from(orders).where(eq(orders.waMessageId, msg.context.id)).limit(1) : [];
  if (!row) return { handled: false as const };
  // Only the customer the message was sent to can answer for the order
  const from = (msg.from ?? "").replace(/\D/g, "").replace(/^91(?=\d{10}$)/, "");
  if (from !== row.customer.phone) { console.warn(`[whatsapp] reply for ${row.id} from a different number`); return { handled: false as const }; }

  const [store] = await db.select().from(stores).where(eq(stores.id, row.storeId)).limit(1);
  if (!store) return { handled: false as const };
  if (ownStore && ownStore.id !== store.id) return { handled: false as const };
  const m0 = await messaging();
  // The answer goes from the number they tapped on (the store's own, or Growpefy's)
  const m = ownStore ? null : m0;
  const sendWhatsappText = async (_m: unknown, _to: string, text: string, log?: { storeId: number; orderId: string }) => {
    if (ownStore) return ownReply(ownStore, row.customer.phone, text, log?.orderId ?? row.id);
    return sendWhatsappTextGp(m0, `91${row.customer.phone}`, text, log);
  };
  void m;
  const status = action === "confirm" ? "confirmed" : "cancelled";
  const ref = row.shopifyOrderName ?? row.id;
  if (row.confirmStatus === status) return { handled: true as const, status, repeat: true };
  if (row.confirmStatus === "cancelled" && action === "confirm") {
    await sendWhatsappText(m, `91${row.customer.phone}`, `Order ${ref} was already cancelled. Please contact ${store.name} if you'd like to place it again.`, { storeId: store.id, orderId: row.id });
    return { handled: true as const, status: "cancelled" };
  }

  await db.update(orders).set({ confirmStatus: status, confirmAt: new Date(), updatedAt: new Date() }).where(eq(orders.id, row.id));
  // A routing stand-in confirmed by the customer is a real order from now: COD wait time and blocks start
  if (status === "confirmed" && row.standInFor) await recordOrderForCod(row.storeId, row.customer.phone, "cod").catch(() => {});
  // Confirmed on WhatsApp: book it now if the store ships WhatsApp-confirmed orders (the shipping rule decides)
  if (status === "confirmed") void import("./auto-ship.server").then((m) => m.shipNowIfReady(row.storeId, row.id)).catch((e) => console.error("[auto-ship] now", e));
  // Website order already booked with Delhivery: cancel that shipment too
  if (action === "cancel" && row.paymentMethod === "cod" && row.awb) {
    const { cancelBookedShipment } = await import("./auto-ship.server");
    await cancelBookedShipment(store.id, row).catch((e) => console.error("[whatsapp] courier cancel:", e));
  }
  if (row.shopifyOrderId) {
    const err = await tagStoreOrder(store, row.shopifyOrderId, [action === "confirm" ? "WA Confirmed" : "WA Cancelled"]);
    if (err) console.error(`[whatsapp] tag ${row.id}:`, err);
    if (action === "cancel" && store.confirmAutoCancel && row.paymentMethod === "cod") {
      const cErr = await cancelStoreOrder(store, row.shopifyOrderId, "Cancelled by the customer on WhatsApp (Growpefy)");
      if (cErr) console.error(`[whatsapp] cancel ${row.id}:`, cErr);
    }
  }
  await sendWhatsappText(m, `91${row.customer.phone}`, action === "confirm"
    ? `Thank you! Your order ${ref} is confirmed ✅ We'll share tracking details once it ships.`
    : `Your order ${ref} has been cancelled.${row.paymentMethod !== "cod" ? ` ${store.name} will contact you about the refund.` : ""} If this was a mistake, please contact ${store.name}.`, { storeId: store.id, orderId: row.id });
  return { handled: true as const, status };
}
