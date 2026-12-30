// Growpefy's own collections (wallet recharges and plan bills) through a store's gateway.
// Special setting: platform_settings.gateway_store_id. When that store's first gateway is Easebuzz (live), Growpefy
// takes its payments there too, with the return URL on that store's website. Otherwise Growpefy's PayU account is used.
// A payment can have been opened on either, so checking one always asks both.
import { eq } from "drizzle-orm";
import { db, platformSettings, stores, type PlatformSettings, type Store } from "~/db.server";
import { verifyPayment, type PayuCreds } from "./payu.server";
import { easebuzz, easebuzzLink } from "./gateways/easebuzz.server";
import { liveSiteHost } from "./urls.server";

export type PlatformCheck = { status: "success" | "failure" | "pending" | "not_found"; amountPaise: number | null; ref: string | null; gateway: "easebuzz" | "payu" | null };

async function gatewayStore(): Promise<Store | null> {
  const [p] = await db.select({ id: platformSettings.gatewayStoreId }).from(platformSettings).where(eq(platformSettings.id, 1)).limit(1);
  if (!p?.id) return null;
  return (await db.select().from(stores).where(eq(stores.id, p.id)).limit(1))[0] ?? null;
}

/** The Easebuzz account new Growpefy payments start on, or null (then PayU is used). */
async function currentEasebuzz() {
  const store = await gatewayStore();
  if (!store) return null;
  const { ownGateways, isConfigured } = await import("./gateways/index.server");
  const first = ownGateways(store).find((g) => g.on && isConfigured(g));
  const host = liveSiteHost(store);
  return first?.id === "easebuzz" && first.mode === "live" && host ? { cfg: first, base: `https://${host}` } : null;
}

export async function platformGatewayName(): Promise<"Easebuzz" | "PayU"> {
  return (await currentEasebuzz().catch(() => null)) ? "Easebuzz" : "PayU";
}

/** Opens a Growpefy payment on Easebuzz. Null = not switched on, or Easebuzz couldn't start it: use PayU. */
export async function startPlatformPayment(x: { txnid: string; amountPaise: number; product: string; payer: { name: string; email: string; phone: string } }): Promise<string | null> {
  try {
    const e = await currentEasebuzz();
    if (!e) return null;
    const back = `${e.base}/wallet/online/return`;
    const { url } = await easebuzzLink(e.cfg, { txn: x.txnid, amountPaise: x.amountPaise, product: x.product, name: x.payer.name, email: x.payer.email, phone: x.payer.phone, returnUrl: back, udf1: "growpefy" });
    return url;
  } catch (err) {
    console.error(`[wallet] Easebuzz couldn't start ${x.txnid}, using PayU:`, err instanceof Error ? err.message : err);
    return null;
  }
}

/** What happened to a Growpefy payment, asked server to server on every account it could have been opened on. */
export async function verifyPlatformPayment(payu: PayuCreds, txnid: string): Promise<PlatformCheck> {
  const seen: PlatformCheck[] = [];
  let error: unknown = null;
  const store = await gatewayStore();
  if (store) {
    const { ownGateways, isConfigured } = await import("./gateways/index.server");
    const cfg = ownGateways(store).find((g) => g.id === "easebuzz" && g.mode === "live" && isConfigured(g));
    if (cfg) {
      try { const v = await easebuzz.verify(cfg, txnid); seen.push({ status: v.status, amountPaise: v.amountPaise, ref: v.ref, gateway: "easebuzz" }); }
      catch (e) { error = e; }
    }
  }
  if (!seen.some((v) => v.status === "success") && payu.payuKey && payu.payuSalt) {
    try { const v = await verifyPayment(payu, txnid); seen.push({ status: v.status, amountPaise: v.amountPaise, ref: v.mihpayid, gateway: "payu" }); }
    catch (e) { error = e; }
  }
  const by = (s: PlatformCheck["status"]) => seen.find((v) => v.status === s);
  const hit = by("success") ?? by("pending");
  if (hit) return hit;
  // One account didn't answer: never call it failed on the other one's word alone
  if (error) { if (!seen.length) throw error; return { status: "pending", amountPaise: null, ref: null, gateway: null }; }
  return by("failure") ?? { status: "not_found", amountPaise: null, ref: null, gateway: null };
}

/**
 * A return website as the gateway can post to it. "fusionprime.in" only forwards visitors to www.fusionprime.in and
 * answers a gateway's POST with "Method Not Allowed", so the store's real live address is used.
 */
export async function postableBase(base: string) {
  let host = "";
  try { host = new URL(base).hostname.toLowerCase(); } catch { return base; }
  if (host.startsWith("www.")) return base;
  const [s] = await db.select().from(stores).where(eq(stores.storefrontDomain, `www.${host}`)).limit(1);
  return s && liveSiteHost(s) ? `https://www.${host}` : base;
}

export type { PlatformSettings };
