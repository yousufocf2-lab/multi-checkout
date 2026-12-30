// Payment gateways: up to 3 per store, tried in order.
//  - Fallback 1: if the primary can't start a payment (down, bad keys, timeout), the next one starts it.
//  - Fallback 2: if the customer's payment fails, "Try again" opens the next gateway.
// Every result is confirmed with the gateway server to server (or by its signed return) before an order is marked paid.
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import crypto from "node:crypto";
import { db, orders, stores, type Order, type PayAttempt, type Store, type StoreGateway } from "~/db.server";
import { env } from "../env.server";
import { applyRefunds, finalizeOrder, logPaymentEvent } from "../orders.server";
import { payNowPaise, prepayOpen } from "../payment-methods";
import { formatINR } from "../pricing";
import { checkoutBaseUrl, storeBaseUrl } from "../urls.server";
import { MAX_GATEWAYS, gatewayById } from "./catalog";
import { cashfree } from "./cashfree.server";
import { ccavenue } from "./ccavenue.server";
import { easebuzz, easebuzzEvent, easebuzzUpiLink } from "./easebuzz.server";
import { UPI_APPS, canOpenUpi, isAndroid, upiAppLink, upiAppsFor, type PayMode, type UpiApp } from "../upi-apps";
import { payu } from "./payu.server";
import { paytm } from "./paytm.server";
import { phonepe } from "./phonepe.server";
import { razorpay } from "./razorpay.server";
import type { GatewayAdapter, StartResult, Verification } from "./types";

export const ADAPTERS: Record<string, GatewayAdapter> = { payu, cashfree, razorpay, phonepe, easebuzz, paytm, ccavenue };

/** Path on the store's website that Shopify forwards to Growpefy (App Proxy: prefix "apps", subpath "growpefy"). */
export const PROXY_PATH = "/apps/growpefy";
export const proxyBase = (store: Pick<Store, "storefrontUrl">) => `${store.storefrontUrl.replace(/\/+$/, "")}${PROXY_PATH}`;

type SiteFields = Pick<Store, "storefrontEnabled" | "storefrontDomain" | "storefrontDomainStatus">;
/**
 * The store's own domain when its website runs on Growpefy Store and the domain is live (www.brand.com).
 * Payments start there, so gateways that only accept the registered website (PayU, Cashfree, CCAvenue) see the brand's domain.
 */
export const ownSiteHost = (store: SiteFields) =>
  store.storefrontEnabled && store.storefrontDomainStatus === "live" && store.storefrontDomain ? store.storefrontDomain.toLowerCase() : null;

/**
 * A store that takes payments through another of the owner's stores (Payments → "Take payments through") uses that
 * store's gateway accounts: borrower id → the lender's gateways. Kept in memory, refreshed every minute and on save.
 */
const borrowed = new Map<number, StoreGateway[]>();
export async function refreshBorrowedGateways() {
  try {
    const rows = await db.select({ id: stores.id, owner: stores.ownerId, via: stores.payViaStoreId }).from(stores).where(sql`${stores.payViaStoreId} is not null`);
    const next = new Map<number, StoreGateway[]>();
    for (const r of rows) {
      if (!r.via || r.via === r.id) continue;
      const [lender] = await db.select().from(stores).where(eq(stores.id, r.via)).limit(1);
      if (!lender || lender.ownerId !== r.owner) continue;
      const g = ownGateways(lender).filter((x) => x.on && isConfigured(x));
      if (g.length) next.set(r.id, g);
    }
    borrowed.clear();
    for (const [k, v] of next) borrowed.set(k, v);
  } catch (e) { console.error("[gateways] borrowed:", e instanceof Error ? e.message : e); }
}
setTimeout(() => { void refreshBorrowedGateways(); }, 3000).unref?.();
setInterval(() => { void refreshBorrowedGateways(); }, 60_000).unref?.();

/** The gateways the store itself has saved (what its Payments page edits). */
export function ownGateways(store: Pick<Store, "gateways" | "payuKey" | "payuSalt" | "payuMode">): StoreGateway[] {
  const list = (store.gateways ?? []).filter((g) => ADAPTERS[g.id]).slice(0, MAX_GATEWAYS);
  if (list.length) return list;
  if (store.payuKey && store.payuSalt) return [{ id: "payu", mode: store.payuMode === "live" ? "live" : "test", on: true, creds: { key: store.payuKey, salt: store.payuSalt } }];
  return [];
}

/** The store's gateways in priority order: the lending store's when it takes payments through another store. */
export function storeGateways(store: Pick<Store, "gateways" | "payuKey" | "payuSalt" | "payuMode"> & { id?: number; payViaStoreId?: number | null }): StoreGateway[] {
  if (store.id && store.payViaStoreId) { const b = borrowed.get(store.id); if (b?.length) return b; }
  const list = (store.gateways ?? []).filter((g) => ADAPTERS[g.id]).slice(0, MAX_GATEWAYS);
  if (list.length) return list;
  if (store.payuKey && store.payuSalt) return [{ id: "payu", mode: store.payuMode === "live" ? "live" : "test", on: true, creds: { key: store.payuKey, salt: store.payuSalt } }];
  return [];
}

export const isConfigured = (g: StoreGateway) => {
  const info = gatewayById(g.id);
  return Boolean(info && info.fields.every((f) => f.optional || (g.creds[f.name] ?? "").trim()));
};

/** Gateways that can take payments right now, in order. */
export const activeGateways = (store: Parameters<typeof storeGateways>[0]) => storeGateways(store).filter((g) => g.on && isConfigured(g));
export const onlineReady = (store: Parameters<typeof storeGateways>[0]) => activeGateways(store).length > 0;
export const primaryGatewayName = (store: Parameters<typeof storeGateways>[0]) => gatewayById(activeGateways(store)[0]?.id)?.short ?? null;

/** Where the customer goes to pay: the store's own website when that's switched on, else the checkout domain. */
export const payUrl = (store: Pick<Store, "storefrontUrl" | "payuViaStorefront"> & SiteFields, orderId: string, retry = false) => {
  const own = ownSiteHost(store);
  const at = own ? `https://${own}/pay/${orderId}` : store.payuViaStorefront ? `${proxyBase(store)}/pay/${orderId}` : `/pay/${orderId}`;
  return `${at}${retry ? "?retry=1" : ""}`;
};

/**
 * The store whose website takes this store's online payments (Settings → Payments → "Take payments through"):
 * a Shopify store of the same owner with App Proxy. Null when not set or no longer allowed.
 */
export async function payViaStore(store: Pick<Store, "id" | "payViaStoreId" | "ownerId">) {
  if (!store.payViaStoreId || store.payViaStoreId === store.id) return null;
  const [via] = await db.select().from(stores).where(eq(stores.id, store.payViaStoreId)).limit(1);
  if (!via || via.ownerId !== store.ownerId || !payViaBase(via)) return null;
  return via;
}

/**
 * Where payments run on the lending store's domain: its own website on Growpefy (https://zavli.in),
 * else its Shopify website through App Proxy (https://brand.com/apps/growpefy). Null when it has neither.
 */
export function payViaBase(via: Store) {
  const own = ownSiteHost(via);
  if (own) return `https://${own}`;
  return via.platform === "shopify" && via.storefrontUrl ? proxyBase(via) : null;
}

/** Where the customer goes to pay, taking "Take payments through another store" into account. */
/** Keeps the option picked at checkout (card, net banking…) on the way to the pay page. */
const withMode = (url: string, mode?: PayMode) => (mode ? `${url}${url.includes("?") ? "&" : "?"}m=${mode}` : url);

export async function payUrlFor(store: Store, orderId: string, retry = false, mode?: PayMode) {
  const via = await payViaStore(store);
  const base = via ? payViaBase(via) : null;
  return withMode(base ? `${base}/pay/${orderId}${retry ? "?retry=1" : ""}` : payUrl(store, orderId, retry), mode);
}

/** Each try gets its own id; the first try uses the order id (max 22 chars, fits every gateway). */
const newTxn = (order: Order) => (order.payAttempts.length || order.status === "cod_placed" ? `${order.id}N${crypto.randomBytes(3).toString("hex").toUpperCase().slice(0, 5)}` : order.id);

export async function orderByTxn(txn: string) {
  const [row] = await db.select({ order: orders, store: stores }).from(orders).innerJoin(stores, eq(orders.storeId, stores.id))
    .where(or(eq(orders.id, txn), sql`${orders.payAttempts} @> ${JSON.stringify([{ txn }])}::jsonb`)).limit(1);
  return row ?? null;
}

// ---------------- starting a payment ----------------

export type StartOutcome = { ok: true; result: StartResult; gateway: StoreGateway; txn: string } | { ok: false; error: string };

/**
 * Starts a payment on the first gateway that works. With retry, starts from the gateway after the last one used.
 * `base` is where the customer comes back (the checkout domain, or the store's website through App Proxy).
 */
export async function startPayment(store: Store, order: Order, base: string, opts: { retry?: boolean; mode?: PayMode } = {}): Promise<StartOutcome> {
  const list = activeGateways(store);
  if (!list.length) return { ok: false, error: "Online payment isn't set up for this store." };
  let from = 0;
  if (opts.retry && order.gateway) {
    const i = list.findIndex((g) => g.id === order.gateway);
    from = i >= 0 ? (i + 1) % list.length : 0;
  }
  const errors: string[] = [];
  let current = order;
  for (let k = 0; k < list.length; k++) {
    const g = list[(from + k) % list.length];
    const txn = newTxn(current);
    const returnUrl = `${base}/pg/${g.id}/return?t=${encodeURIComponent(txn)}`;
    const notifyUrl = `${env.appUrl}/pg/${g.id}/webhook`;
    try {
      const result = await ADAPTERS[g.id].start({ store, order: current, cfg: g, txn, amountPaise: payNowPaise(current), returnUrl, notifyUrl, mode: opts.mode });
      const attempt: PayAttempt = { g: g.id, txn, ref: result.ref ?? null, at: new Date().toISOString() };
      const [u] = await db.update(orders).set({
        gateway: g.id, payAttempts: sql`${orders.payAttempts} || ${JSON.stringify([attempt])}::jsonb`, updatedAt: new Date(),
      }).where(eq(orders.id, order.id)).returning();
      if (u) current = u;
      await logPaymentEvent({ storeId: store.id, orderId: order.id, source: g.id, kind: "start", status: k ? "fallback" : "ok", payload: { txn, gateway: g.id } });
      return { ok: true, result, gateway: g, txn };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      errors.push(`${g.id}: ${msg}`);
      console.error(`[pay] ${g.id} couldn't start ${order.id}:`, msg);
      await logPaymentEvent({ storeId: store.id, orderId: order.id, source: g.id, kind: "start", status: "failed", payload: { txn, error: msg.slice(0, 500) } });
    }
  }
  return { ok: false, error: "We couldn't open the payment page right now. Please try again in a minute." };
}

// ---------------- UPI app buttons (PhonePe / Paytm straight from the checkout) ----------------

/** Accounts whose UPI link couldn't be made (seamless not switched on yet…): the buttons rest for a while. */
const upiRest = new Map<string, number>();
const UPI_REST_MS = 10 * 60_000;

/** Can the checkout show UPI app buttons? When the store's first gateway can make a UPI link (Easebuzz). */
export function upiButtonsReady(store: Parameters<typeof storeGateways>[0]) {
  const g = activeGateways(store)[0];
  return g?.id === "easebuzz" && (upiRest.get(g.creds.key ?? "") ?? 0) < Date.now();
}

/** The upi:// link for an order, or null when it can't be made (then the normal payment page opens). */
export async function startUpi(store: Store, order: Order): Promise<string | null> {
  const g = activeGateways(store)[0];
  if (!g || !upiButtonsReady(store)) return null;
  const via = await payViaStore(store);
  const base = (via ? payViaBase(via) : null) ?? checkoutBaseUrl(store);
  const txn = newTxn(order);
  let link: string | null = null, error = "";
  try {
    link = await easebuzzUpiLink({ store, order, cfg: g, txn, amountPaise: payNowPaise(order), returnUrl: `${base}/pg/${g.id}/return?t=${encodeURIComponent(txn)}` });
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    upiRest.set(g.creds.key ?? "", Date.now() + UPI_REST_MS);
    console.error(`[pay] UPI link for ${order.id} (store ${store.id}):`, error);
  }
  // Saved either way: this transaction id is used up at the gateway, the next try gets its own
  const attempt: PayAttempt = { g: g.id, txn, ref: null, at: new Date().toISOString(), ...(link ? { link } : {}) };
  await db.update(orders).set({ gateway: g.id, payAttempts: sql`${orders.payAttempts} || ${JSON.stringify([attempt])}::jsonb`, updatedAt: new Date() }).where(eq(orders.id, order.id));
  await logPaymentEvent({ storeId: store.id, orderId: order.id, source: g.id, kind: "start", status: link ? "upi" : "failed", payload: { txn, ...(error ? { error: error.slice(0, 500) } : {}) } });
  return link;
}

/** The page behind the UPI app: reopen the app, pay another way, and move on by itself once the payment is confirmed. */
export function upiWaitPage(store: Store, order: Order, x: { link: string; app: UpiApp; ua: string; other: string; self: string }) {
  const color = /^#[0-9a-f]{6}$/i.test(store.primaryColor) ? store.primaryColor : "#111827";
  const phone = canOpenUpi(x.ua);
  const name = UPI_APPS.find((a) => a.id === x.app)?.name ?? "UPI app";
  const fallback = `${checkoutBaseUrl(store)}${x.self}`;
  const head = store.logoUrl ? `<img class="l" src="${esc(store.logoUrl)}" alt="${esc(store.name)}">` : `<div class="n">${esc(store.name)}</div>`;
  const cxUrl = `${env.appUrl.replace(/\/+$/, "")}/api/cx-event`;
  const others = [...upiAppsFor(x.ua), ...(isAndroid(x.ua) ? UPI_APPS.filter((a) => a.id === "any") : [])].filter((a) => a.id !== x.app).map((a) => `<a class="o" href="${esc(upiAppLink(a.id, x.link, x.ua, fallback))}">${esc(a.name)}</a>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Complete your payment</title>
<style>body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#fff;color:#1c2430;text-align:center;padding:24px;box-sizing:border-box}
.s{width:40px;height:40px;border-radius:50%;border:4px solid #e5e7eb;border-top-color:${color};animation:r .8s linear infinite;margin:20px auto}@keyframes r{to{transform:rotate(360deg)}}
.l{max-height:40px;max-width:160px;object-fit:contain}.n{font-size:18px;font-weight:600}p{margin:6px 0;color:#4a5361;font-size:14px}
.b,.o{display:block;width:100%;max-width:320px;box-sizing:border-box;border-radius:10px;padding:14px 20px;font-size:15px;font-weight:600;text-decoration:none;margin-top:10px}
.b{background:${color};color:#fff;margin-top:20px}.g{display:grid;grid-template-columns:1fr 1fr;gap:8px;width:100%;max-width:320px;margin-top:10px}.g .o{margin:0;padding:12px 8px;font-size:14px}.o{border:1px solid #d5d9e0;color:#1c2430}.k{margin-top:18px;font-size:14px;color:#4a5361}</style></head>
<body>${head}<div class="s" role="status" aria-label="Waiting for your payment"></div>
<div class="n">Pay ${esc(formatINR(payNowPaise(order)))}${phone && x.app !== "any" ? ` in ${esc(name)}` : ""}</div>
<p>Finish the payment in your UPI app, then come back here. This page updates by itself.</p>
${phone ? `<a class="b" href="${esc(upiAppLink(x.app, x.link, x.ua, fallback))}">Open ${esc(x.app === "any" ? "UPI app" : name)}</a><div class="g">${others}</div>` : ""}
<a class="k" href="${esc(x.other)}">Pay by card, net banking or QR</a>
<script>(function(){var O=${JSON.stringify(order.id)},U=${JSON.stringify(cxUrl)},busy=false,start=Date.now();
function cx(e,d){try{navigator.sendBeacon(U,JSON.stringify({o:O,e:e,d:d||null}))}catch(x){}}
cx("pay_page",{gw:"easebuzz",mode:"upi",app:${JSON.stringify(x.app)},ua:navigator.userAgent.slice(0,220)});
function check(){if(busy||document.visibilityState==="hidden")return;busy=true;fetch(location.pathname+"?check=1",{cache:"no-store"}).then(function(r){return r.json()}).then(function(j){busy=false;if(j.done)location.replace(j.to)}).catch(function(){busy=false})}
setInterval(function(){if(Date.now()-start<900000)check()},4500);
document.addEventListener("visibilitychange",function(){cx(document.visibilityState==="hidden"?"pay_hidden":"pay_visible");if(document.visibilityState!=="hidden"){start=Date.now();setTimeout(check,600)}})})()</script></body></html>`;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The "Opening secure payment" page that hands the customer to the gateway. Plain HTML (also served through App Proxy). */
export function payPage(store: Store, order: Order, out: StartOutcome, backUrl: string) {
  const color = /^#[0-9a-f]{6}$/i.test(store.primaryColor) ? store.primaryColor : "#111827";
  const amount = payNowPaise(order);
  const rest = order.paymentMethod === "partial" ? order.total - amount : 0;
  const head = store.logoUrl ? `<img class="l" src="${esc(store.logoUrl)}" alt="${esc(store.name)}">` : `<div class="n">${esc(store.name)}</div>`;
  // Checkout diagnostics: payment page opened, customer left for the gateway / UPI app, came back with "back"
  const cxUrl = `${env.appUrl.replace(/\/+$/, "")}/api/cx-event`;
  const cx = `<script>(function(){var U=${JSON.stringify(cxUrl)},O=${JSON.stringify(order.id)};function cx(e,d){try{var b=JSON.stringify({o:O,e:e,d:d||null});if(!(navigator.sendBeacon&&navigator.sendBeacon(U,b)))fetch(U,{method:"POST",body:b,keepalive:true,mode:"no-cors"})}catch(x){}}
${out.ok ? `cx("pay_page",{gw:${JSON.stringify(out.gateway.id)},mode:${JSON.stringify(out.gateway.mode)},amount:${amount},ua:navigator.userAgent.slice(0,220)});` : `cx("pay_error",{error:${JSON.stringify(out.ok ? "" : out.error.slice(0, 200))}});`}
document.addEventListener("visibilitychange",function(){cx(document.visibilityState==="hidden"?"pay_hidden":"pay_visible")});
window.addEventListener("pageshow",function(e){if(e.persisted)cx("pay_back")});})()</script>`;
  let body = cx;
  if (!out.ok) {
    body += `<div class="n">Payment couldn't start</div><p>${esc(out.error)}</p><p><a class="b" href="${esc(backUrl)}">Back to checkout</a></p>`;
  } else {
    const r = out.result;
    const by = gatewayById(out.gateway.id)?.short ?? "our payment partner";
    body += `<div class="s" role="status" aria-label="Opening payment"></div><div class="n">Opening secure payment for ${esc(formatINR(amount))}</div>
${rest > 0 ? `<p>Advance now. The remaining ${esc(formatINR(rest))} is paid in cash on delivery.</p>` : ""}<p>Don't close this page or press back.</p>`;
    if (r.type === "form") {
      body += `<form id="f" method="post" action="${esc(r.action)}">${Object.entries(r.fields).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(String(v))}">`).join("")}<noscript><button class="b">Continue to payment</button></noscript></form><script>document.getElementById("f").submit()</script>`;
    } else if (r.type === "redirect") {
      body += `<p><a class="b" id="go" href="${esc(r.url)}">Continue to payment</a></p><script>location.replace(${JSON.stringify(r.url)})</script>`;
    } else {
      body += `<script src="${esc(r.src)}"></script><script>window.addEventListener("load",function(){try{${r.code}}catch(e){document.getElementById("e").style.display="block"}})</script>
<p id="e" style="display:none">The payment window didn't open. <a href="${esc(backUrl)}">Back to checkout</a></p>`;
    }
    body += `<p class="t"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg> Processed securely by ${esc(by)}</p>`;
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Opening secure payment</title>
<style>body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#fff;color:#1c2430;text-align:center;padding:24px}
.s{width:44px;height:44px;border-radius:50%;border:4px solid #e5e7eb;border-top-color:${color};animation:r .8s linear infinite;margin:20px auto}@keyframes r{to{transform:rotate(360deg)}}
.l{max-height:40px;max-width:160px;object-fit:contain}.n{font-size:17px;font-weight:600}p{margin:6px 0;color:#4a5361;font-size:14px}.t{margin-top:18px;font-size:12px;color:#8a93a1;display:flex;gap:6px;align-items:center;justify-content:center}
.b{display:inline-block;background:${color};color:#fff;border:0;border-radius:10px;padding:12px 20px;font-size:15px;font-weight:600;text-decoration:none;margin-top:10px}</style></head>
<body>${head}${body}</body></html>`;
}

export const htmlResponse = (html: string) => new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });

// ---------------- results ----------------

/** Marks the order paid once the gateway confirmed the money. Safe to call many times. */
async function markPaid(store: Store, order: Order, gatewayId: string, txn: string, v: Verification, source: string) {
  const due = payNowPaise(order);
  if (v.amountPaise != null && v.amountPaise !== due) {
    await db.update(orders).set({ error: `${gatewayById(gatewayId)?.short ?? gatewayId} amount ${v.amountPaise} doesn't match the amount due ${due}`, updatedAt: new Date() }).where(eq(orders.id, order.id));
    await logPaymentEvent({ storeId: store.id, orderId: order.id, source, kind: "payment", status: "amount_mismatch", payload: { txn, v: v.raw } as Record<string, unknown> });
    return order;
  }
  const debited = v.debitedPaise ?? due;
  if (order.status === "cod_placed") return markPrepaid(store, order, gatewayId, v, due, debited);
  return finalizeOrder(store, order, {
    status: "paid", amountPaid: debited, bankDiscount: Math.max(0, due - debited),
    gateway: gatewayId, gatewayRef: v.ref, payuMihpayid: gatewayId === "payu" ? v.ref : order.payuMihpayid, error: null,
  });
}

/** A COD order paid online through the WhatsApp offer link: now a paid prepaid order for the lower amount. */
async function markPrepaid(store: Store, order: Order, gatewayId: string, v: Verification, due: number, debited: number) {
  const off = order.total - due;
  const [u] = await db.update(orders).set({
    status: "paid", paymentMethod: "prepaid", total: due, paymentDiscount: order.paymentDiscount + off, amountPaid: debited, bankDiscount: Math.max(0, due - debited),
    gateway: gatewayId, gatewayRef: v.ref, error: null, confirmStatus: "confirmed", updatedAt: new Date(),
    timeline: sql`${orders.timeline} || ${JSON.stringify([{ at: new Date().toISOString(), by: "Customer", text: `Paid online ${formatINR(due)} (was ${formatINR(order.total)} COD, ${order.prepayOffer?.pct ?? 0}% off for paying now)` }])}::jsonb`,
  }).where(and(eq(orders.id, order.id), eq(orders.status, "cod_placed"), sql`(${orders.awb} is null or coalesce(${orders.prepayOffer}->>'shipped', 'false') = 'true')`)).returning();
  if (u) console.log(`[pay] ${order.id}: COD → prepaid ${due} via ${gatewayId}`);
  // Already with the courier: tell it not to collect cash
  if (u?.awb) void import("../prepay-shipped.server").then((m) => m.courierToPrepaid(store, u)).catch((e) => console.error("[prepay-shipped]", e instanceof Error ? e.message : e));
  else console.error(`[pay] ${order.id}: paid ${debited} online but the order changed (shipped or cancelled), check it`);
  return u ?? order;
}

async function markFailed(order: Order, reason: string) {
  const [u] = await db.update(orders).set({ status: "failed", error: reason.slice(0, 500), updatedAt: new Date() })
    .where(and(eq(orders.id, order.id), eq(orders.status, "pending_payment"))).returning();
  return u ?? order;
}

/** Customer came back from the gateway (GET or POST). Returns the order to show. */
export async function handleReturn(gatewayId: string, txn: string, params: Record<string, string>, source: string) {
  const row = txn ? await orderByTxn(txn) : null;
  if (!row) return null;
  const { store } = row;
  let { order } = row;
  await logPaymentEvent({ storeId: store.id, orderId: order.id, source: `${gatewayId}-${source}`, kind: "payment", status: params.status ?? params.STATUS ?? params.order_status ?? null, payload: params });
  if (order.status !== "pending_payment" && order.status !== "failed" && !prepayOpen(order)) return order;
  const cfg = storeGateways(store).find((g) => g.id === gatewayId);
  const adapter = ADAPTERS[gatewayId];
  if (!cfg || !adapter) return order;
  const attempt = order.payAttempts.find((a) => a.txn === txn);
  let v = adapter.fromReturn?.(cfg, params, txn) ?? null;
  if (!v || v.status !== "failure") {
    try { v = await adapter.verify(cfg, txn, attempt?.ref); } catch (e) { console.error(`[pay] verify ${gatewayId} ${txn}:`, e instanceof Error ? e.message : e); }
    if (v) await logPaymentEvent({ storeId: store.id, orderId: order.id, source: `${gatewayId}-${source}`, kind: "verify", status: v.status, payload: { txn, ...gatewayDetail(v.raw) } });
  }
  if (!v) return order;
  if (v.status === "success") order = await markPaid(store, order, gatewayId, txn, v, `${gatewayId}-${source}`);
  else if (v.status === "failure" || v.status === "not_found") order = await markFailed(order, `Payment didn't go through (${gatewayById(gatewayId)?.short ?? gatewayId})`);
  return order;
}

/** Asks the gateways about every try of an order (newest first). Used by the order page, webhooks and the dashboard. */
export async function syncOrderPayment(store: Store, order: Order, source: string): Promise<Order> {
  const prepay = prepayOpen(order) && order.payAttempts.length > 0;
  if (order.paymentMethod !== "prepaid" && order.paymentMethod !== "partial" && !prepay) return order;
  if (order.status !== "pending_payment" && order.status !== "failed" && !prepay) return order;
  const tries: PayAttempt[] = order.payAttempts.length ? [...order.payAttempts].reverse().slice(0, 5) : [{ g: "payu", txn: order.id, at: order.createdAt.toISOString() }];
  const gws = storeGateways(store);
  let latest: Verification["status"] | null = null;
  for (const t of tries) {
    const cfg = gws.find((g) => g.id === t.g);
    if (!cfg || !ADAPTERS[t.g]) continue;
    try {
      const v = await ADAPTERS[t.g].verify(cfg, t.txn, t.ref);
      await logPaymentEvent({ storeId: store.id, orderId: order.id, source: `${t.g}-${source}`, kind: "verify", status: v.status, payload: { txn: t.txn, ...gatewayDetail(v.raw) } });
      if (v.status === "success") return markPaid(store, order, t.g, t.txn, v, `${t.g}-${source}`);
      latest ??= v.status;
    } catch (e) {
      console.error(`[pay] sync ${t.g} ${t.txn}:`, e instanceof Error ? e.message : e);
      latest ??= "pending";
    }
  }
  if (latest === "failure" && order.status === "pending_payment") return markFailed(order, "Payment didn't go through");
  return order;
}

/** The parts of a gateway's answer that explain what happened (PayU: unmappedstatus, error_Message, field9, mode…). */
export function gatewayDetail(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object") return out;
  const KEYS = ["status", "unmappedstatus", "error_Message", "error_message", "error", "field9", "mode", "bankcode", "PG_TYPE", "pg_type", "addedon", "net_amount_debit", "message", "msg"];
  for (const k of KEYS) {
    const v = (raw as Record<string, unknown>)[k];
    if (v != null && v !== "" && (typeof v === "string" || typeof v === "number")) out[k] = String(v).slice(0, 200);
  }
  return out;
}

let recheckTimer: ReturnType<typeof setInterval> | null = null;
let audited = false;

/** Logs the gateway's own answer (status, reason, payment mode, UA) for unpaid online orders of the last 36 hours. */
async function auditRecent() {
  const rows = await db.select({ order: orders, store: stores }).from(orders).innerJoin(stores, eq(orders.storeId, stores.id))
    .where(and(inArray(orders.status, ["failed", "pending_payment"]), inArray(orders.paymentMethod, ["prepaid", "partial"]), sql`${orders.createdAt} > now() - interval '36 hours'`))
    .orderBy(desc(orders.createdAt)).limit(80);
  for (const r of rows) {
    for (const t of [...r.order.payAttempts].reverse().slice(0, 2)) {
      const cfg = storeGateways(r.store).find((g) => g.id === t.g);
      if (!cfg || !ADAPTERS[t.g]) continue;
      try {
        const v = await ADAPTERS[t.g].verify(cfg, t.txn, t.ref);
        const ua = r.order.tracking?.ua ?? "";
        const app = /instagram/i.test(ua) ? "IG" : /FBAN|FBAV|FB_IAB|FB4A|FBIOS/i.test(ua) ? "FB" : "browser";
        const os = /android/i.test(ua) ? "android" : /iphone|ipad/i.test(ua) ? "ios" : "other";
        console.log(`[pay-audit] store ${r.store.id} ${r.order.id} ${t.g}/${cfg.mode} ${os}/${app} amount ${r.order.total} → ${v.status} ${JSON.stringify(gatewayDetail(v.raw))}`);
        if (v.status === "success") await syncOrderPayment(r.store, r.order, "audit");
      } catch (e) {
        console.log(`[pay-audit] ${r.order.id} ${t.g}: error ${e instanceof Error ? e.message : e}`);
      }
    }
  }
}
/**
 * Every 5 minutes: online-payment orders still waiting 10 minutes to 2 days after they were placed are checked with
 * the gateway. Catches payments that went through when the customer never came back to the thank-you page
 * (closed the UPI app, lost network, a redirect that didn't arrive) and no webhook reached us.
 */
export function startPaymentRecheck() {
  if (recheckTimer || !process.env.DATABASE_URL) return;
  const run = async () => {
    try {
      const rows = await db.select({ order: orders, store: stores }).from(orders).innerJoin(stores, eq(orders.storeId, stores.id))
        .where(or(
          and(eq(orders.status, "pending_payment"), sql`${orders.createdAt} < now() - interval '10 minutes'`, sql`${orders.createdAt} > now() - interval '2 days'`),
          // COD orders whose customer opened the pay-now link (WhatsApp offer)
          and(eq(orders.status, "cod_placed"), sql`${orders.prepayOffer} is not null`, sql`(${orders.awb} is null or coalesce(${orders.prepayOffer}->>'shipped', 'false') = 'true')`, sql`jsonb_array_length(${orders.payAttempts}) > 0`, sql`${orders.updatedAt} < now() - interval '10 minutes'`, sql`${orders.updatedAt} > now() - interval '2 days'`)))
        .orderBy(desc(orders.createdAt)).limit(40);
      for (const r of rows) {
        const before = r.order.status;
        const after = await syncOrderPayment(r.store, r.order, "recheck");
        if (after.status !== before) console.log(`[pay] recheck ${r.order.id}: ${before} → ${after.status}`);
      }
      // Once after each start: what the gateway says about recent unpaid online orders (reasons in the logs)
      if (!audited) { audited = true; await auditRecent(); }
    } catch (e) {
      console.error("[pay] recheck:", e instanceof Error ? e.message : e);
    }
  };
  recheckTimer = setInterval(() => void run(), 5 * 60_000);
  recheckTimer.unref?.();
  setTimeout(() => void run(), 30_000).unref?.();
}

/** A gateway's webhook: find our transaction and re-check it with the gateway (the body itself is never trusted). */
export async function handleWebhook(gatewayId: string, body: Record<string, unknown>) {
  const adapter = ADAPTERS[gatewayId];
  const txn = adapter?.webhookTxn?.(body) ?? null;
  const row = txn ? await orderByTxn(txn) : null;
  await logPaymentEvent({ storeId: row?.store.id ?? null, orderId: row?.order.id ?? txn, source: "webhook", kind: `${gatewayId}-webhook`, status: null, payload: body });
  if (!row) {
    // Growpefy's own wallet recharges and plan bills on the same account
    if (txn && /^WR/.test(txn)) { const { confirmRecharge } = await import("../wallet.server"); await confirmRecharge(txn); return { matched: true }; }
    if (txn && /^BI/.test(txn)) { const { confirmBillingInvoice } = await import("../subscription-billing.server"); await confirmBillingInvoice(txn); return { matched: true }; }
    return { matched: false };
  }
  // Refund news: the amount comes from the gateway's own refund status, never from the webhook
  if (gatewayId === "easebuzz" && easebuzzEvent(body).refund_status) {
    const cfg = storeGateways(row.store).find((g) => g.id === gatewayId);
    const ref = row.order.gatewayRef;
    if (cfg && ref && adapter.refunded) await applyRefunds(row.store, row.order, await adapter.refunded(cfg, ref), "webhook");
    return { matched: true };
  }
  await syncOrderPayment(row.store, row.order, "webhook");
  return { matched: true };
}

/** Back to the checkout or order page on the store's own host. */
/** Thank-you page: on the store's domain when the order was placed there (App Proxy), else the store's Growpefy address. */
export const orderPageUrl = (store: Store, order: Order) =>
  order.tracking?.proxyOrigin ? `${order.tracking.proxyOrigin}${PROXY_PATH}/order/${order.id}`
    : `${ownSiteHost(store) ? `https://${ownSiteHost(store)}` : storeBaseUrl(store)}/order/${order.id}`;


