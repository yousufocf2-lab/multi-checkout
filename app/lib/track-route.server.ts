// Loader shared by /track (store's own domain) and /track/<store code> (stores without a website on Growpefy).
import { json } from "@remix-run/node";
import type { Store } from "~/db.server";
import { storeInfo } from "./account-pages.server";
import { clientIp } from "./orders.server";
import type { ShopContext } from "./storefront.server";
import { lookupAllowed, trackByAwb, trackByPhone } from "./track-page.server";

export async function trackLoader(ctx: ShopContext | { store: Store; root: string; preview: false }, request: Request) {
  const q = (new URL(request.url).searchParams.get("q") ?? "").trim().slice(0, 40);
  const info = storeInfo(ctx as ShopContext);
  // No website on Growpefy: "Continue shopping" goes to the store's own shop
  if (!ctx.store.storefrontDomain && ctx.store.shopDomain) info.home = `https://${ctx.store.shopDomain}`;
  const base = { store: info, q, parcels: [] as Awaited<ReturnType<typeof trackByPhone>>, error: null as string | null, searched: Boolean(q) };
  if (!q) return json(base, { headers: { "Cache-Control": "no-store" } });
  const digits = q.replace(/\D/g, "");
  const phone = /^(\+?91)?[6-9]\d{9}$/.test(q.replace(/[\s-]/g, "")) ? digits.slice(-10) : null;
  if (phone && !lookupAllowed(clientIp(request) || "?")) return json({ ...base, error: "Too many searches. Please try again in a few minutes." }, { status: 429 });
  const parcels = phone ? await trackByPhone(ctx.store, phone) : [await trackByAwb(ctx.store, q)].filter((p): p is NonNullable<typeof p> => Boolean(p));
  return json({ ...base, parcels }, { headers: { "Cache-Control": "no-store" } });
}
