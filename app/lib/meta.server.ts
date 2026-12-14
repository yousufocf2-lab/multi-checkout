import crypto from "node:crypto";
import { orderValuePaise } from "./payment-methods";
import type { Order, Store } from "~/db/schema";

// ---------------- helpers ----------------

type Json = Record<string, unknown>;

export class MetaError extends Error {}

/** Never let a token leak into an error message shown on the dashboard. */
export const scrubToken = (msg: string) => msg.replace(/access_token=[^&\s"']+/g, "access_token=•••").replace(/EAA[A-Za-z0-9]{20,}/g, "EAA•••");

async function safeFetch(url: string, init?: RequestInit) {
  try {
    return await fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(12_000) });
  } catch (e) {
    const cause = (e as { cause?: { code?: string } })?.cause?.code;
    throw new MetaError(`Couldn't reach Meta${cause ? ` (${cause})` : ""}. Check your internet connection and try again.`);
  }
}

/** Ads (Marketing API) versions expire about a year after release; never call one older than this. */
export const MARKETING_API_MIN = "v25.0";
export function marketingVersion(v?: string | null) {
  const n = Number(/^v(\d+)\.\d+$/.exec(v ?? "")?.[1] ?? 0);
  return n >= Number(MARKETING_API_MIN.slice(1, 3)) ? v! : MARKETING_API_MIN;
}
function graphBase(store: Store) {
  return `https://graph.facebook.com/${marketingVersion(store.metaApiVersion)}`;
}

export function actId(store: Store) {
  const id = (store.metaAdAccountId ?? "").replace(/\D/g, "");
  if (!id) throw new MetaError("Ad account ID is not set");
  return `act_${id}`;
}

/** Meta answering "temporarily unavailable": stop asking for a few minutes, so pages open at once (saved spend is used). */
const metaDownUntil = new Map<number, number>();
const META_PAUSE_MS = 3 * 60_000;

async function graphGet<T = Json>(store: Store, path: string, params: Record<string, string> = {}): Promise<T> {
  if (!store.metaAccessToken) throw new MetaError("Meta access token is not set");
  if ((metaDownUntil.get(store.id) ?? 0) > Date.now()) throw new MetaError("Service temporarily unavailable");
  const qs = new URLSearchParams({ ...params, access_token: store.metaAccessToken });
  // Meta's "temporarily unavailable" / "unknown error" (codes 1, 2) and 5xx: one quick retry, then pause asking
  for (let attempt = 0; ; attempt++) {
    const res = await safeFetch(`${graphBase(store)}/${path}?${qs}`);
    const body = (await res.json().catch(() => ({}))) as Json & { error?: { message?: string; code?: number; error_subcode?: number; type?: string; is_transient?: boolean; fbtrace_id?: string } };
    if (res.ok && !body.error) return body as T;
    const e = body.error;
    const transient = res.status >= 500 || e?.is_transient || e?.code === 1 || e?.code === 2;
    console.error(`[meta] store ${store.id} ${path.split("?")[0]}: ${res.status} code ${e?.code ?? "-"}/${e?.error_subcode ?? "-"} ${e?.type ?? ""} trace ${e?.fbtrace_id ?? "-"} · ${scrubToken(e?.message ?? "")}${transient && attempt < 1 ? " · retrying" : ""}`);
    if (transient && attempt < 1) { await new Promise((r) => setTimeout(r, 800)); continue; }
    if (transient) metaDownUntil.set(store.id, Date.now() + META_PAUSE_MS);
    throw new MetaError(scrubToken(e?.message ?? `Meta API ${res.status}`));
  }
}

/** Follows paging.next up to `maxPages`. */
async function graphGetAll<T = Json>(store: Store, path: string, params: Record<string, string>, maxPages = 5) {
  const out: T[] = [];
  let page = await graphGet<{ data: T[]; paging?: { next?: string } }>(store, path, params);
  out.push(...(page.data ?? []));
  for (let i = 1; i < maxPages && page.paging?.next; i++) {
    const res = await safeFetch(page.paging.next);
    page = (await res.json()) as typeof page;
    out.push(...(page.data ?? []));
  }
  return out;
}

type ActionRow = { action_type: string; value: string };

const PURCHASE_TYPES = ["omni_purchase", "purchase", "offsite_conversion.fb_pixel_purchase"];

function pickAction(rows: ActionRow[] | undefined, types = PURCHASE_TYPES): number {
  if (!rows) return 0;
  for (const t of types) {
    const hit = rows.find((r) => r.action_type === t);
    if (hit) return Number(hit.value) || 0;
  }
  return 0;
}

const num = (v: unknown) => (v == null || v === "" ? 0 : Number(v) || 0);

// ---------------- account ----------------

export type MetaAccount = {
  id: string;
  name: string;
  currency: string;
  timezone: string;
  status: string;
  isPrepaid: boolean;
  amountSpent: number; // rupees (lifetime)
  balance: number; // rupees (Meta's "balance" field: amount due on postpaid accounts)
  available: number | null; // rupees of prepaid funds left, when Meta reports it
  spendCap: number | null; // rupees
  fundingSource: string | null;
  disableReason: string | null;
};

const ACCOUNT_STATUS: Record<number, string> = {
  1: "Active", 2: "Disabled", 3: "Unsettled", 7: "Pending risk review", 8: "Pending settlement",
  9: "In grace period", 100: "Pending closure", 101: "Closed", 201: "Any active", 202: "Any closed",
};

export async function fetchAccount(store: Store): Promise<MetaAccount> {
  const a = await graphGet<Json>(store, actId(store), {
    fields: "name,currency,timezone_name,account_status,amount_spent,balance,spend_cap,is_prepay_account,funding_source_details,disable_reason",
  });
  // amount_spent / balance / spend_cap are in minor units (paise for INR)
  const fsd = a.funding_source_details as { display_string?: string } | undefined;
  const cap = num(a.spend_cap);
  return {
    id: String(a.id ?? ""),
    name: String(a.name ?? ""),
    currency: String(a.currency ?? "INR"),
    timezone: String(a.timezone_name ?? ""),
    status: ACCOUNT_STATUS[num(a.account_status)] ?? String(a.account_status ?? ""),
    isPrepaid: Boolean(a.is_prepay_account),
    amountSpent: num(a.amount_spent) / 100,
    balance: num(a.balance) / 100,
    available: availableFunds(fsd?.display_string, Boolean(a.is_prepay_account), num(a.balance) / 100),
    spendCap: cap > 0 ? cap / 100 : null,
    fundingSource: fsd?.display_string ?? null,
    disableReason: a.disable_reason ? String(a.disable_reason) : null,
  };
}

/**
 * Prepaid accounts show funds as text, e.g. "Available balance (₹1,234.56 INR)".
 * Falls back to the balance field for prepaid accounts when the text has no amount.
 */
function availableFunds(display: string | undefined, prepaid: boolean, balance: number): number | null {
  const m = display?.match(/balance[^\d-]*(-?[\d,]+(?:\.\d+)?)/i);
  if (m) {
    const v = Number(m[1].replace(/,/g, ""));
    if (Number.isFinite(v)) return v;
  }
  return prepaid ? balance : null;
}

// ---------------- insights ----------------

export type InsightTotals = {
  spend: number;
  impressions: number;
  reach: number;
  clicks: number;
  linkClicks: number;
  ctr: number;
  cpc: number;
  cpm: number;
  purchases: number;
  purchaseValue: number;
  addToCart: number;
  initiateCheckout: number;
  costPerPurchase: number | null;
  roas: number | null;
};

const INSIGHT_FIELDS = "spend,impressions,reach,clicks,inline_link_clicks,ctr,cpc,cpm,actions,action_values";

function toTotals(r: Json | undefined): InsightTotals {
  const actions = r?.actions as ActionRow[] | undefined;
  const values = r?.action_values as ActionRow[] | undefined;
  const spend = num(r?.spend);
  const purchases = pickAction(actions);
  const purchaseValue = pickAction(values);
  return {
    spend,
    impressions: num(r?.impressions),
    reach: num(r?.reach),
    clicks: num(r?.clicks),
    linkClicks: num(r?.inline_link_clicks),
    ctr: num(r?.ctr),
    cpc: num(r?.cpc),
    cpm: num(r?.cpm),
    purchases,
    purchaseValue,
    addToCart: pickAction(actions, ["omni_add_to_cart", "add_to_cart", "offsite_conversion.fb_pixel_add_to_cart"]),
    initiateCheckout: pickAction(actions, ["omni_initiated_checkout", "initiate_checkout", "offsite_conversion.fb_pixel_initiate_checkout"]),
    costPerPurchase: purchases > 0 ? spend / purchases : null,
    roas: spend > 0 ? purchaseValue / spend : null,
  };
}

export type DateRange = { since: string; until: string }; // YYYY-MM-DD

export async function fetchInsights(store: Store, range: DateRange) {
  const time_range = JSON.stringify(range);
  const [summary, daily, campaigns] = await Promise.all([
    graphGet<{ data: Json[] }>(store, `${actId(store)}/insights`, { fields: INSIGHT_FIELDS, time_range, level: "account" }),
    graphGetAll<Json>(store, `${actId(store)}/insights`, {
      fields: "spend,impressions,clicks,actions,action_values", time_range, level: "account", time_increment: "1", limit: "100",
    }),
    graphGetAll<Json>(store, `${actId(store)}/insights`, {
      fields: `campaign_id,campaign_name,${INSIGHT_FIELDS}`, time_range, level: "campaign", limit: "100",
    }),
  ]);

  return {
    totals: toTotals(summary.data?.[0]),
    daily: daily
      .map((d) => ({ date: String(d.date_start), ...toTotals(d) }))
      .sort((a, b) => a.date.localeCompare(b.date)),
    campaigns: campaigns
      .map((c) => ({ id: String(c.campaign_id), name: String(c.campaign_name ?? ""), ...toTotals(c) }))
      .sort((a, b) => b.spend - a.spend),
  };
}

// ---------------- recharges / billing ----------------

export type Recharge = { time: string; amount: number | null; label: string; status: string | null };

/**
 * Prepaid recharges & billing charges. Meta exposes this unevenly:
 * 1) `transactions` edge (billing), 2) fallback: account `activities` funding events.
 */
export async function fetchRecharges(store: Store, range: DateRange): Promise<{ items: Recharge[]; source: string; note?: string }> {
  const since = Math.floor(new Date(`${range.since}T00:00:00+05:30`).getTime() / 1000);
  const until = Math.floor(new Date(`${range.until}T23:59:59+05:30`).getTime() / 1000);

  try {
    const rows = await graphGetAll<Json>(store, `${actId(store)}/transactions`, {
      fields: "time,amount,status,charge_type,billing_reason,payment_option,tx_type",
      time_start: String(since), time_stop: String(until), limit: "100",
    });
    return {
      source: "transactions",
      items: rows.map((r) => ({
        time: new Date(num(r.time) * 1000).toISOString(),
        amount: parseMoney(r.amount),
        label: [r.charge_type, r.billing_reason, r.payment_option].filter(Boolean).join(" · ") || "Charge",
        status: r.status ? String(r.status) : null,
      })),
    };
  } catch (e1) {
    try {
      const rows = await graphGetAll<Json>(store, `${actId(store)}/activities`, {
        fields: "event_type,event_time,translated_event_type,extra_data",
        since: String(since), until: String(until), limit: "100",
      });
      const funding = rows.filter((r) => /fund|billing|payment|charge/i.test(String(r.event_type ?? "")));
      return {
        source: "activities",
        note: "Billing API access isn't available for this account, so funding events are shown from the account activity log.",
        items: funding.map((r) => ({
          time: String(r.event_time ?? ""),
          amount: amountFromExtra(r.extra_data),
          label: String(r.translated_event_type ?? r.event_type ?? "Event"),
          status: null,
        })),
      };
    } catch (e2) {
      return {
        source: "none",
        items: [],
        note: `Meta did not return recharge history (${(e1 as Error).message}). Check Business Settings → Billing.`,
      };
    }
  }
}

function parseMoney(v: unknown): number | null {
  if (v == null) return null;
  if (typeof v === "object") {
    const o = v as { amount?: unknown; amount_in_hundredths?: unknown };
    if (o.amount_in_hundredths != null) return num(o.amount_in_hundredths) / 100;
    if (o.amount != null) return num(o.amount);
    return null;
  }
  return num(v) / 100; // bare numbers are minor units
}

function amountFromExtra(extra: unknown): number | null {
  try {
    const d = typeof extra === "string" ? JSON.parse(extra) : extra;
    const raw = (d as Json)?.new_value ?? (d as Json)?.amount ?? (d as Json)?.funding_amount;
    if (raw == null) return null;
    const n = typeof raw === "object" ? num((raw as Json).amount) : num(raw);
    return Number.isFinite(n) && n > 0 ? n / 100 : null;
  } catch {
    return null;
  }
}

// ---------------- connection test ----------------

export async function testMeta(store: Store) {
  const a = await fetchAccount(store);
  let pixel: string | null = null;
  if (store.metaPixelId) {
    const p = await graphGet<Json>({ ...store, metaAccessToken: store.metaCapiToken || store.metaAccessToken }, store.metaPixelId, { fields: "name" });
    pixel = String(p.name ?? store.metaPixelId);
  }
  return { account: a, pixel };
}

// ---------------- Conversions API (Purchase) ----------------

const sha = (v: string) => crypto.createHash("sha256").update(v.trim().toLowerCase()).digest("hex");

export function shouldTrackPurchase(store: Store, order: Order) {
  // Routed orders (special logic): only the original store's pixel (the thank-you page shows that store)
  if (order.tracking?.outsource && (order.tracking.outsource.from !== store.id || order.tracking.outsource.noPixel)) return false;
  if (!store.metaPixelId || !(store.metaCapiToken || store.metaAccessToken)) return false;
  if (order.status === "paid") return true;
  return order.status === "cod_placed" && store.metaFireCodPurchase;
}

export function purchaseValue(order: Order) {
  return orderValuePaise(order) / 100;
}

/** Server-side Purchase event, deduplicated with the browser pixel via event_id = order.id. */
export async function sendCapiPurchase(store: Store, order: Order) {
  if (!shouldTrackPurchase(store, order)) return false;
  const c = order.customer;
  const t = order.tracking ?? {};
  const user_data: Json = {
    ph: [sha(`91${c.phone}`)],
    fn: c.firstName ? [sha(c.firstName)] : undefined,
    ln: c.lastName ? [sha(c.lastName)] : undefined,
    em: c.email ? [sha(c.email)] : undefined,
    ct: c.city ? [sha(c.city.replace(/\s+/g, ""))] : undefined,
    st: c.state ? [sha(c.state)] : undefined,
    zp: c.pincode ? [sha(c.pincode)] : undefined,
    country: [sha("in")],
    external_id: [sha(c.phone)],
    client_ip_address: t.ip,
    client_user_agent: t.ua,
    fbp: t.fbp,
    fbc: t.fbc,
  };
  const body = {
    data: [
      {
        event_name: "Purchase",
        // When the order was placed (Meta takes events up to 7 days old; late sends keep the real time)
        event_time: Math.floor(Math.max(new Date(order.createdAt).getTime(), Date.now() - 6.9 * 86_400_000) / 1000),
        event_id: order.id,
        action_source: "website",
        event_source_url: t.sourceUrl,
        user_data,
        custom_data: {
          currency: "INR",
          value: purchaseValue(order),
          order_id: order.id,
          content_type: "product",
          content_ids: order.items.map((l) => l.variantId),
          num_items: order.items.reduce((s, l) => s + l.quantity, 0),
          payment_method: order.paymentMethod,
        },
      },
    ],
  };
  const token = store.metaCapiToken || store.metaAccessToken!;
  const res = await safeFetch(`${graphBase(store)}/${store.metaPixelId}/events?access_token=${encodeURIComponent(token)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new MetaError(scrubToken(`CAPI ${res.status}: ${await res.text()}`));
  return true;
}

// ---------------- spend for dashboards ----------------

const spendCache = new Map<string, { at: number; value: SpendSummary }>();
export type SpendSummary = { spend: number; purchases: number; series: Record<string, number>; error: string | null; saved?: boolean };

const istDay = (d = new Date()) => new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
const plusDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
const LIVE_DAYS = 3; // the last few days still change (late attribution); older days come from what we saved

/** Save Meta's spend for these days; days Meta returns nothing for are saved as ₹0, so they aren't asked again. */
async function saveDays(storeId: number, rows: Json[], since?: string, until?: string) {
  const byDay = new Map<string, { spend: number; purchases: number }>();
  if (since && until) for (let d = since; d <= until; d = plusDays(d, 1)) byDay.set(d, { spend: 0, purchases: 0 });
  for (const r of rows) if (/^\d{4}-\d{2}-\d{2}$/.test(String(r.date_start))) byDay.set(String(r.date_start), { spend: num(r.spend), purchases: pickAction(r.actions as ActionRow[] | undefined) });
  const vals = [...byDay].map(([day, v]) => ({ storeId, day, ...v, updatedAt: new Date() }));
  if (!vals.length) return;
  const { db, adSpendDaily } = await import("~/db.server");
  const { sql } = await import("drizzle-orm");
  for (let i = 0; i < vals.length; i += 200) {
    await db.insert(adSpendDaily).values(vals.slice(i, i + 200)).onConflictDoUpdate({
      target: [adSpendDaily.storeId, adSpendDaily.day],
      set: { spend: sql`excluded.spend`, purchases: sql`excluded.purchases`, updatedAt: sql`excluded.updated_at` },
    });
  }
}

async function savedRows(storeId: number, since: string, until: string) {
  const { db, adSpendDaily } = await import("~/db.server");
  const { and, eq, gte, lte } = await import("drizzle-orm");
  return db.select().from(adSpendDaily).where(and(eq(adSpendDaily.storeId, storeId), gte(adSpendDaily.day, since), lte(adSpendDaily.day, until)));
}

/** Ask Meta for one short stretch of days (a light query it can answer even on a bad day) and save it. */
async function fetchDays(store: Store, since: string, until: string) {
  const rows = await graphGetAll<Json>(store, `${actId(store)}/insights`, {
    fields: "spend,actions", time_range: JSON.stringify({ since, until }), level: "account", limit: "100", time_increment: "1",
  }, 3);
  await saveDays(store.id, rows, since, until);
}

/** Make sure the days in the range are saved: the last few days always fresh, older missing days in 7-day pieces. */
async function ensureSaved(store: Store, since: string, until: string, maxPieces = 12) {
  const today = istDay();
  const liveFrom = plusDays(today, -(LIVE_DAYS - 1));
  const have = new Set((await savedRows(store.id, since, until)).filter((r) => r.day < liveFrom).map((r) => r.day));
  const missing: string[] = [];
  for (let d = since; d <= until && d < liveFrom; d = plusDays(d, 1)) if (!have.has(d)) missing.push(d);
  // Group missing days into stretches of up to 7 days, newest first
  const pieces: [string, string][] = [];
  for (const d of missing.reverse()) {
    const last = pieces[pieces.length - 1];
    if (last && plusDays(d, 1) === last[0] && (Date.parse(last[1]) - Date.parse(d)) / 86400_000 < 6) last[0] = d;
    else pieces.push([d, d]);
  }
  let error: string | null = null;
  // The live days first (they matter most today)
  if (until >= liveFrom) {
    try { await fetchDays(store, since > liveFrom ? since : liveFrom, until > today ? today : until); } catch (e) { error = e instanceof Error ? e.message : String(e); }
  }
  for (const [a, b] of pieces.slice(0, maxPieces)) {
    try { await fetchDays(store, a, b); } catch (e) { error = e instanceof Error ? e.message : String(e); break; }
  }
  return { error, missing: Math.max(0, pieces.length - maxPieces) };
}

/** Ad spend for a range, bucketed by day or month (hourly ranges return totals only). Cached 5 min.
 *  Built from the spend saved day by day: Meta is asked only for the last few days and for days not saved yet,
 *  in short pieces, so a long range (last month, the P&L) never depends on one heavy query. */
export async function fetchSpend(store: Store, range: DateRange, granularity: "hour" | "day" | "month"): Promise<SpendSummary> {
  const key = `${store.id}:${range.since}:${range.until}:${granularity}`;
  const hit = spendCache.get(key);
  if (hit && Date.now() - hit.at < (hit.value.error ? 2 * 60_000 : 5 * 60_000)) return hit.value;

  // Meta keeps ~37 months of insights
  const minSince = new Date();
  minSince.setMonth(minSince.getMonth() - 36);
  const since = range.since < minSince.toISOString().slice(0, 10) ? minSince.toISOString().slice(0, 10) : range.since;
  const until = range.until > istDay() ? istDay() : range.until;

  let value: SpendSummary;
  try {
    const r = since <= until ? await ensureSaved(store, since, until, 3) : { error: null, missing: 0 };
    const rows = since <= until ? await savedRows(store.id, since, until) : [];
    const series: Record<string, number> = {};
    if (granularity !== "hour") for (const x of rows) { const k = granularity === "day" ? x.day : x.day.slice(0, 7); series[k] = (series[k] ?? 0) + x.spend; }
    const err = r.error ? scrubToken(r.error) : null;
    if (err) console.error(`[meta] store ${store.id}: some days not loaded (${err}), using saved spend ${since}..${until}`);
    value = {
      spend: rows.reduce((a, x) => a + x.spend, 0), purchases: rows.reduce((a, x) => a + x.purchases, 0), series,
      // Only an error when Meta gave nothing at all for this range
      error: err && !rows.length ? err : null, saved: Boolean(err),
    };
  } catch (e) {
    value = { spend: 0, purchases: 0, series: {}, error: scrubToken(e instanceof Error ? e.message : String(e)) };
  }
  spendCache.set(key, { at: Date.now(), value });
  return value;
}

/** Fill the saved spend for the last 120 days of every store with Meta (only days not saved yet), every 30 minutes. */
async function saveRecentSpend() {
  const { db, stores } = await import("~/db.server");
  const { and, eq, isNotNull } = await import("drizzle-orm");
  const list = await db.select().from(stores).where(and(isNotNull(stores.metaAdAccountId), isNotNull(stores.metaAccessToken), eq(stores.active, true)));
  for (const s of list) {
    const r = await ensureSaved(s, plusDays(istDay(), -120), istDay(), 20).catch((e) => ({ error: String(e), missing: 0 }));
    if (r.error) console.error(`[meta] store ${s.id} saving spend: ${scrubToken(r.error)}${r.missing ? ` (${r.missing} pieces left)` : ""}`);
  }
}
let spendSaver = false;
export function startSpendSaver() {
  if (spendSaver) return;
  spendSaver = true;
  setTimeout(() => void saveRecentSpend().catch(() => 0), 90_000).unref?.();
  setInterval(() => void saveRecentSpend().catch(() => 0), 30 * 60_000).unref?.();
}

// ---------------- Conversions API (Delivered) ----------------

/** "Delivered" custom event when the courier delivers, to the pixel of the store whose ads brought the order. */
export async function sendCapiDelivered(store: Store, order: Order) {
  if (!store.metaDelivered || !store.metaPixelId || !(store.metaCapiToken || store.metaAccessToken) || !order.deliveredAt) return false;
  const at = new Date(order.deliveredAt).getTime();
  if (Date.now() - at > 6.9 * 86_400_000) return false; // Meta takes events up to 7 days old
  const c = order.customer;
  const t = order.tracking ?? {};
  const body = {
    data: [{
      event_name: "Delivered",
      event_time: Math.floor(at / 1000),
      event_id: `${order.id}:delivered`,
      action_source: "website",
      event_source_url: t.sourceUrl,
      user_data: {
        ph: [sha(`91${c.phone}`)], fn: c.firstName ? [sha(c.firstName)] : undefined, ln: c.lastName ? [sha(c.lastName)] : undefined,
        em: c.email ? [sha(c.email)] : undefined, ct: c.city ? [sha(c.city.replace(/\s+/g, ""))] : undefined, st: c.state ? [sha(c.state)] : undefined,
        zp: c.pincode ? [sha(c.pincode)] : undefined, country: [sha("in")], external_id: [sha(c.phone)],
        client_ip_address: t.ip, client_user_agent: t.ua, fbp: t.fbp, fbc: t.fbc,
      },
      custom_data: { currency: "INR", value: purchaseValue(order), order_id: order.id, payment_method: order.paymentMethod },
    }],
  };
  const token = store.metaCapiToken || store.metaAccessToken!;
  const res = await safeFetch(`${graphBase(store)}/${store.metaPixelId}/events?access_token=${encodeURIComponent(token)}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  if (!res.ok) throw new MetaError(scrubToken(`CAPI Delivered ${res.status}: ${await res.text()}`));
  return true;
}
