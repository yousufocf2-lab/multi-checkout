import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs, MetaFunction } from "@remix-run/node";
import { json, redirect, redirectDocument } from "@remix-run/node";
import { Form, isRouteErrorResponse, useActionData, type ClientActionFunctionArgs, useFetcher, useLoaderData, useNavigation, useRouteError, type ShouldRevalidateFunction } from "@remix-run/react";
import { isNetworkError, reportCrash } from "~/lib/crash-report";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { canOpenUpi, isAndroid, isPayMode, isUpiApp, upiAppLink, upiAppsFor, type PayMode, type UpiApp } from "~/lib/upi-apps";
import { MetaPixel } from "~/components/MetaPixel";
import { Spinner } from "~/components/ui";
import { BrandLoader } from "~/components/Brand";
import { bankOffers, checkoutSessions, db, discountRules, orders, shippingRates, stores, type OrderCustomer } from "~/db.server";
import { guessStateFromPincode } from "~/lib/pincode";
import { quoteShipping, withShipping, type ShipRule } from "~/lib/shipping";
import { codBlockedMessage, codEligibility, codExtraFor, normalizePhone, type CodStatus } from "~/lib/cod.server";
import { acceptAlreadyVerified, BLOCK_MESSAGE, blockFor, messaging, OTP_LIMIT_MSG, otpReady, otpRequired, otpSendsLeft, otpVerified, otpWasSkipped, OTP_SKIPPED_TAG, recordWidgetSend, relaySendOtp, relayVerifyOtp, sendOtp, verifyOtp, verifyWidgetOtp, widgetPublic } from "~/lib/rto.server";
import { codeLength, widgetRetry, widgetSend, widgetVerify, type WidgetConfig } from "~/components/msg91-widget";
import { shieldFor } from "~/lib/rto-shield.server";
import { SHIELD_MESSAGE } from "~/lib/rto-shield";
import { lookupAddresses, revealAddress } from "~/lib/addresses.server";
import type { SavedAddressPreview } from "~/lib/addresses";
import { findCoupon, listVisibleCoupons } from "~/lib/coupons.server";
import { freeGiftsFor, type FreeLine, type OfferHint } from "~/lib/offers.server";
import { clientIp, finalizeOrder, newOrderId } from "~/lib/orders.server";
import { geoFromHeaders } from "~/lib/geo.server";
import { withSource } from "~/lib/order-source.server";
import { fromMetaAd, matchesProducts, OUTSOURCE_TAG, routeTarget, takeSourceStock } from "~/lib/order-route.server";
import { moveRoutedOtps } from "~/lib/otp-move.server";
import { dropshipBlock } from "~/lib/dropship.server";
import {
  bankOfferEstimate, computePricing, formatINR, lineOff, mixBlocksPayment, mixTitle,
  type BankOfferRule, type CouponRule, type PaymentMethod, type PricedLine, type StoreRule,
} from "~/lib/pricing";
import { fetchLines, fetchUpsellProducts } from "~/lib/platform.server";
import { INDIAN_STATES, stateCodeFromName } from "~/lib/states";
import { FONTS, FONT_SCALE, buttonText, resolveTheme, themeVars, type CheckoutTheme } from "~/lib/theme";
import { checkoutBaseUrl, ensureStoreHost, frameAncestors } from "~/lib/urls.server";
import { checkoutDetails } from "~/lib/live.server";
import { onlineReady, payUrlFor, primaryGatewayName, startUpi, upiButtonsReady } from "~/lib/gateways/index.server";
import { env } from "~/lib/env.server";
import { PROXY_PATH, cleanProxyOrigin, isProxied } from "~/lib/proxy-checkout.server";
import { legacyMethod, methodShows, paymentLimitReason, partialAdvance, resolvePaymentMethods, type PaymentMethodsSettings } from "~/lib/payment-methods";
import { smartView } from "~/lib/smart.server";
import { shippingRulesFor, storeRuleFor } from "~/lib/checkout-rules.server";
import { maxTipPaise, resolveRules, resolveTipping } from "~/lib/smart-checkout";
import { FULFILMENT_LABEL, openNow, restShipRules, resolveRestaurant } from "~/lib/restaurant";

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_QTY = 9999;

async function loadSession(sessionId: string) {
  const [row] = await db
    .select({ session: checkoutSessions, store: stores })
    .from(checkoutSessions)
    .innerJoin(stores, eq(checkoutSessions.storeId, stores.id))
    .where(eq(checkoutSessions.id, sessionId))
    .limit(1);
  if (!row || !row.store.active) throw new Response("This checkout link isn't valid. Go back to the store and check out again.", { status: 404 });
  if (Date.now() - row.session.createdAt.getTime() > SESSION_TTL_MS) {
    throw new Response("This checkout link has expired. Go back to the store and check out again.", { status: 410 });
  }
  // Without Smart Checkout the store gets the standard checkout (no OTP, method discounts/fees or Partial COD)
  return { session: row.session, store: smartView(row.store) };
}

/** Small background requests (draft save, COD check, coupon) don't need to reload the cart. */
export const shouldRevalidate: ShouldRevalidateFunction = ({ formData, actionResult, defaultShouldRevalidate }) => {
  const intent = formData?.get("intent");
  // Order placed: the page is about to leave for the payment / thank-you page. Reloading the checkout's data now
  // would be cut off by that navigation ("Load failed") and used to crash the page.
  if (actionResult && typeof actionResult === "object" && "top" in actionResult && (actionResult as { top?: unknown }).top) return false;
  if (intent === "draft" || intent === "eligibility" || intent === "coupon" || intent === "otp_send" || intent === "otp_verify" || intent === "otp_widget" || intent === "otp_widget_already" || intent === "otp_widget_sent" || intent === "otp_relay_send" || intent === "otp_relay_verify" || intent === "addr_lookup" || intent === "addr_reveal") return false;
  return defaultShouldRevalidate;
};

export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: data ? `Checkout | ${data.store.name}` : "Checkout" },
  { name: "robots", content: "noindex" },
];

// The checkout can open as a popup on the store's own website only
export const headers: HeadersFunction = ({ loaderHeaders }) => {
  const h = new Headers();
  const csp = loaderHeaders.get("Content-Security-Policy");
  if (csp) h.set("Content-Security-Policy", csp);
  return h;
};

/** Digital-only carts: nothing ships, so no delivery charge */
const DIGITAL_SHIP = { pricePaise: 0, name: "Digital delivery", ruleId: null, freeAbove: null };

export async function loader({ request, params }: LoaderFunctionArgs) {
  const { session, store } = await loadSession(params.sessionId!);
  // On the store's domain (Shopify App Proxy) the page stays there; otherwise it moves to the store's Growpefy address
  const proxied = isProxied(request);
  if (!proxied) ensureStoreHost(request, store);
  const [lines, coupons, offers, rule] = await Promise.all([
    fetchLines(store, session.items),
    listVisibleCoupons(store.id),
    db.select().from(bankOffers).where(and(eq(bankOffers.storeId, store.id), eq(bankOffers.active, true))).orderBy(asc(bankOffers.sort)),
    storeRuleFor(store),
  ]);
  const [storeShipping, gifts, otpPrepaid, otpCod] = await Promise.all([shippingRulesFor(store.id, store.smartCheckout), freeGiftsFor(store, lines), otpRequired(store, "prepaid"), otpRequired(store, "cod")]);
  // Restaurants: the delivery charge was worked out from the distance when checkout started
  const restInfo = store.businessType === "restaurant" ? session.tracking?.rest ?? null : null;
  const shipping = restInfo ? restShipRules(restInfo) : storeShipping;
  const rest = restInfo ? { ...restInfo, label: FULFILMENT_LABEL[restInfo.mode], kitchen: resolveRestaurant(store.restaurant).location.address } : null;
  const pm = resolvePaymentMethods(store.paymentMethods, store);
  const payuReady = onlineReady(store);
  const slim = (m: PaymentMethodsSettings["prepaid"]) => ({ on: m.on, rules: m.rules.map((r) => ({ ...r, products: r.products.map((x) => ({ id: x.id, title: x.title })) })) });
  // Snapshot for abandoned-checkout reports
  await db.update(checkoutSessions).set({
    cartSnapshot: lines.map((l) => ({ title: l.title, variantTitle: l.variantTitle, image: l.image, quantity: l.quantity, pricePaise: l.pricePaise })),
    cartValue: lines.reduce((n, l) => n + l.pricePaise * l.quantity, 0),
    updatedAt: new Date(),
  }).where(eq(checkoutSessions.id, session.id));

  let upsell: { productId: string; title: string; image: string | null; variants: { id: string; title: string; pricePaise: number; comparePaise: number | null }[] }[] = [];
  const ownStore = session.items.some((i) => i.variantId.startsWith("gp:")); // Growpefy Store cart: upsell comes from Shopify, so skip it
  if (!ownStore && store.upsellEnabled && (store.platform === "woocommerce" ? store.wooSecret : store.adminToken)) {
    const inCart = new Set(lines.map((l) => l.productId));
    try {
      const products = await fetchUpsellProducts(store, store.upsellProducts.map((p) => p.id));
      upsell = products
        .filter((p) => !inCart.has(p.id))
        .slice(0, 6)
        .map((p) => ({ productId: p.id, title: p.title, image: p.image, variants: p.variants.filter((v) => v.available).map(({ available: _a, ...v }) => v) }));
    } catch (e) {
      console.error("[upsell]", e instanceof Error ? e.message : e);
    }
  }

  return json({
    // Checkout diagnostics: where events from this page go, and which checkout they belong to
    // PhonePe / Paytm buttons that open the app straight from this page (Easebuzz as the first gateway)
    upiButtons: !proxied && upiButtonsReady(store),
    cx: { url: `${env.appUrl.replace(/\/+$/, "")}/api/cx-event`, s: session.id },
    store: {
      name: store.name, logoUrl: store.logoUrl, primaryColor: store.primaryColor, storefrontUrl: store.storefrontUrl,
      supportPhone: store.supportPhone, codEnabled: store.codEnabled, payuReady,
      pixelId: store.metaPixelId,
    },
    fields: resolveRules(store.checkoutRules, resolveTheme(store.theme).showEmail),
    tipping: resolveTipping(store.tipping),
    theme: (() => {
      const t = resolveTheme(store.theme);
      const by = primaryGatewayName(store);
      return { ...t, trustText: by && by !== "PayU" ? t.trustText.replace(/\bPayU\b/g, by) : !by ? t.trustText.replace(/ (?:and processed )?by PayU\b/, "") : t.trustText };
    })(),
    otp: { prepaid: otpPrepaid, cod: otpCod, partial: otpCod, start: store.otpTiming === "start" && otpPrepaid && otpCod },
    // Which methods can show (rules are checked in the browser as the cart changes, and again on the server)
    pay: {
      prepaid: { ...slim(pm.prepaid), on: pm.prepaid.on && payuReady },
      cod: slim(pm.cod),
      codUnavailable: pm.codUnavailable,
      partial: { ...slim(pm.partial), on: pm.partial.on && payuReady, advanceType: pm.partial.advanceType, advanceValue: pm.partial.advanceValue },
      quantityLimits: pm.quantityLimits,
      cartValueLimits: pm.cartValueLimits,
    },
    // "/apps/growpefy" on the store's domain: the page's own requests (pincode lookup) go through the App Proxy too
    base: proxied ? PROXY_PATH : "",
    otpWidget: widgetPublic(await messaging()),
    rule,
    shipping,
    rest,
    gifts,
    draft: session.customer ?? null,
    lines,
    coupons,
    upsell,
    bankOffers: offers.map((o): BankOfferRule => ({
      id: o.id, bankName: o.bankName, title: o.title, type: o.type === "flat" ? "flat" : "percent",
      value: o.value, maxDiscountRupees: o.maxDiscountRupees, minCartRupees: o.minCartRupees,
    })),
  }, { headers: { "Content-Security-Policy": frameAncestors(store) } });
}

type FieldErrors = Partial<Record<keyof OrderCustomer | "form", string>>;

export async function action({ request, params }: ActionFunctionArgs) {
  const { session, store } = await loadSession(params.sessionId!);
  const fd = await request.formData();
  const intent = fd.get("intent");

  if (intent === "coupon") return json(await findCoupon(store.id, String(fd.get("code") ?? "")));

  if (intent === "draft") {
    const keep = (k: keyof OrderCustomer, max = 200) => String(fd.get(k) ?? "").trim().slice(0, max);
    const draft: Partial<OrderCustomer> = {
      phone: normalizePhone(keep("phone", 20)), firstName: keep("firstName"), lastName: keep("lastName"), email: keep("email"),
      pincode: keep("pincode", 6), city: keep("city"), state: keep("state", 4), address1: keep("address1", 300), address2: keep("address2", 300),
    };
    await db.update(checkoutSessions).set({ customer: draft, updatedAt: new Date() }).where(eq(checkoutSessions.id, session.id));
    checkoutDetails(store.id, session.id, draft); // Live view: name and a short address as soon as they're typed
    return json({ saved: true });
  }

  if (intent === "eligibility") {
    const g = (k: string) => String(fd.get(k) ?? "");
    const [cod, block, shield, partialCod] = await Promise.all([
      codEligibility(store, g("phone")),
      blockFor(store, { phone: g("phone"), email: g("email"), pincode: g("pincode"), city: g("city"), state: g("state"), country: "IN" }),
      shieldFor(store, normalizePhone(g("phone"))),
      codEligibility(store, g("phone"), { partial: true }),
    ]);
    const codExtra = await codExtraFor(store, g("phone")).catch(() => 0);
    const scope = block?.scope === "all" || shield?.scope === "all" ? "all" : block || shield ? "cod" : null;
    const codOk = cod.allowed && !scope;
    return json({
      cod: { ...cod, allowed: codOk }, block: scope, codExtra,
      partial: { allowed: partialCod.allowed && !scope, message: block ? BLOCK_MESSAGE[block.scope] : shield ? SHIELD_MESSAGE[shield.scope] : partialCod.allowed ? null : codBlockedMessage(partialCod) },
      message: block ? BLOCK_MESSAGE[block.scope] : shield ? SHIELD_MESSAGE[shield.scope] : cod.allowed ? null : codBlockedMessage(cod),
    });
  }

  // Saved addresses (shared across stores): returned with their full address details.
  if (intent === "addr_lookup") {
    const phone = normalizePhone(String(fd.get("phone") ?? ""));
    if (!/^[6-9]\d{9}$/.test(phone) || session.addrLookups >= 12 || !otpReady(await messaging())) return json({ phone, addresses: [] as SavedAddressPreview[] });
    await db.update(checkoutSessions).set({ addrLookups: sql`${checkoutSessions.addrLookups} + 1` }).where(eq(checkoutSessions.id, session.id));
    return json({ phone, addresses: await lookupAddresses(phone) });
  }
  if (intent === "addr_reveal") {
    const phone = normalizePhone(String(fd.get("phone") ?? ""));
    const requestedMethod = String(fd.get("method") ?? "prepaid");
    const method = requestedMethod === "cod" || requestedMethod === "partial" ? requestedMethod : "prepaid";
    if ((await otpRequired(store, method)) && !(await otpVerified(session.id, phone))) return json({ address: null, error: "Verify your mobile number first" });
    const a = await revealAddress(Number(fd.get("id")), phone);
    return json({ address: a ? { firstName: a.firstName, lastName: a.lastName, email: a.email, address1: a.address1, address2: a.address2, city: a.city, state: a.state, pincode: a.pincode } : null, error: a ? null : "Address not found" });
  }

  if (intent === "otp_send") {
    const r = await sendOtp(store, session.id, normalizePhone(String(fd.get("phone") ?? "")));
    return json({ otp: "sent" as const, ...r });
  }
  if (intent === "otp_widget_sent") return json(await recordWidgetSend(store, session.id, normalizePhone(String(fd.get("phone") ?? ""))));
  // Widget mode: ask before the browser sends (1 OTP + 2 resends per number)
  if (intent === "otp_widget_allow") {
    const left = await otpSendsLeft(store, normalizePhone(String(fd.get("phone") ?? "")));
    return json({ ok: left > 0, left, error: left > 0 ? null : OTP_LIMIT_MSG });
  }
  if (intent === "otp_widget_already") {
    const r = await acceptAlreadyVerified(store, session.id, normalizePhone(String(fd.get("phone") ?? "")));
    return json({ otp: "verify" as const, ...r });
  }
  if (intent === "otp_widget") {
    const r = await verifyWidgetOtp(store, session.id, normalizePhone(String(fd.get("phone") ?? "")), String(fd.get("token") ?? ""));
    return json({ otp: "verify" as const, ...r });
  }
  // MSG91 refused the widget OTP for the customer's network: our server sends / checks it instead
  if (intent === "otp_relay_send") {
    const reqId = String(fd.get("reqId") ?? "") || null;
    return json(await relaySendOtp(store, session.id, normalizePhone(String(fd.get("phone") ?? "")), reqId));
  }
  if (intent === "otp_relay_verify") {
    return json(await relayVerifyOtp(store, session.id, normalizePhone(String(fd.get("phone") ?? "")), String(fd.get("reqId") ?? ""), String(fd.get("code") ?? "").replace(/\D/g, "")));
  }
  if (intent === "otp_verify") {
    const r = await verifyOtp(session.id, normalizePhone(String(fd.get("phone") ?? "")), String(fd.get("code") ?? ""));
    return json({ otp: "verify" as const, ...r });
  }

  if (intent === "cart") {
    const rawId = String(fd.get("variantId") ?? "");
    const variantId = /^gp:\d+$/.test(rawId) ? rawId : rawId.replace(/\D/g, ""); // gp: = Growpefy Store item
    const op = String(fd.get("op") ?? "");
    if (!variantId) return json({ cart: false });
    const items = [...session.items];
    const i = items.findIndex((x) => x.variantId === variantId);
    if (op === "add") {
      if (i >= 0) items[i] = { ...items[i], quantity: Math.min(MAX_QTY, items[i].quantity + 1) };
      else items.push({ variantId, quantity: 1 });
    } else if (op === "set" && i >= 0) {
      const q = Math.floor(Number(fd.get("quantity")));
      if (!Number.isFinite(q) || q <= 0) items.splice(i, 1);
      else items[i] = { ...items[i], quantity: Math.min(MAX_QTY, q) };
    }
    await db.update(checkoutSessions).set({ items: items.slice(0, 100) }).where(eq(checkoutSessions.id, session.id));
    return json({ cart: true });
  }

  // ----- place order -----
  const str = (k: string) => String(fd.get(k) ?? "").trim();
  const customer: OrderCustomer = {
    firstName: str("firstName"), lastName: str("lastName"), phone: normalizePhone(str("phone")), email: str("email"),
    address1: str("address1"), address2: str("address2"), city: str("city"), state: str("state"), pincode: str("pincode").replace(/\D/g, ""),
    label: str("label") === "work" ? "work" : "home",
  };
  // One "Full name" box: first word is the first name, the rest the last name
  if (!customer.lastName && /\s/.test(customer.firstName)) {
    const [first, ...rest] = customer.firstName.split(/\s+/);
    customer.firstName = first; customer.lastName = rest.join(" ");
  }
  const method: PaymentMethod = str("method") === "cod" ? "cod" : str("method") === "partial" ? "partial" : "prepaid";
  const pm = resolvePaymentMethods(store.paymentMethods, store);

  // Verify saved-address orders only when the selected payment method requires OTP.
  const savedId = Number(str("savedAddressId")) || 0;
  if (savedId) {
    const a = await revealAddress(savedId, customer.phone);
    if (!a) return json({ errors: { form: "That saved address isn't available. Enter your address." } as FieldErrors }, { status: 400 });
    Object.assign(customer, { firstName: a.firstName, lastName: a.lastName, email: customer.email || a.email, address1: a.address1, address2: a.address2, city: a.city, state: a.state, pincode: a.pincode });
  }

  // Restaurants: takeaway and dine-in need no address; delivery uses the area checked when checkout started
  const restInfo = store.businessType === "restaurant" ? session.tracking?.rest ?? null : null;
  const lines = await fetchLines(store, session.items);
  // Only digital products in the cart: nothing to ship, so no address
  const digitalOnly = lines.length > 0 && lines.every((l) => l.digital);
  const noAddress = Boolean(restInfo && restInfo.mode !== "delivery") || digitalOnly;
  if (digitalOnly && !restInfo) {
    Object.assign(customer, { address1: "Digital delivery (download)", address2: "", city: customer.city || "", state: customer.state || "", pincode: customer.pincode || "" });
  }
  if (restInfo && noAddress) {
    Object.assign(customer, {
      address1: restInfo.mode === "dine_in" ? `Dine-in, table ${restInfo.table ?? ""}`.trim() : "Takeaway (pickup)",
      address2: resolveRestaurant(store.restaurant).location.address.slice(0, 200), city: customer.city || "", state: customer.state || "", pincode: customer.pincode || "",
    });
  }

  const errors: FieldErrors = {};
  if (restInfo && !openNow(resolveRestaurant(store.restaurant)).open) errors.form = "We've just stopped taking orders. Please try again during our opening hours.";
  if (!customer.firstName) errors.firstName = "Enter your full name";
  if (!/^[6-9]\d{9}$/.test(customer.phone)) errors.phone = "Enter a valid 10-digit mobile number";
  if (customer.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) errors.email = "Enter a valid email address";
  const fieldRules = resolveRules(store.checkoutRules, resolveTheme(store.theme).showEmail);
  if (fieldRules.email === "required" && !customer.email) errors.email = "Enter your email";
  if (fieldRules.landmark === "required" && !customer.address2) errors.address2 = "Enter the area or a landmark";
  if (!noAddress) {
    if (customer.address1.length < 5) errors.address1 = "Enter your house number and street";
    if (!customer.city) errors.city = "Enter your city";
    if (!INDIAN_STATES.some((s) => s.code === customer.state)) errors.state = "Select your state";
    if (!/^\d{6}$/.test(customer.pincode)) errors.pincode = "Enter a 6-digit pincode";
  }
  if (method !== "cod" && !onlineReady(store)) errors.form = "Online payment isn't available right now. Choose Cash on Delivery.";
  if (!pm[method].on) errors.form = "This payment method isn't available. Choose another one.";
  if (method !== "prepaid" && !errors.phone && !errors.form) {
    const cod = await codEligibility(store, customer.phone, { partial: method === "partial" });
    if (!cod.allowed) errors.form = codBlockedMessage(cod);
  }
  if (!Object.keys(errors).length) {
    const block = await blockFor(store, { phone: customer.phone, email: customer.email, pincode: customer.pincode, city: customer.city, state: customer.state, country: "IN" });
    if (block && (block.scope === "all" || method !== "prepaid")) errors.form = BLOCK_MESSAGE[block.scope];
  }
  if (!Object.keys(errors).length) {
    const shield = await shieldFor(store, customer.phone);
    if (shield && (shield.scope === "all" || method !== "prepaid")) errors.form = SHIELD_MESSAGE[shield.scope];
  }
  if (Object.keys(errors).length) return json({ errors }, { status: 400 });
  if ((await otpRequired(store, method)) && !(await otpVerified(session.id, customer.phone))) {
    return json({ errors: { form: "Verify your mobile number with the OTP to continue." } as FieldErrors, needOtp: true }, { status: 400 });
  }

  const otpSkipped = method !== "prepaid" && (await otpWasSkipped(session.id, customer.phone));
  const [baseRule, storeShipRules, codExtra] = await Promise.all([storeRuleFor(store), shippingRulesFor(store.id, store.smartCheckout), method === "cod" ? codExtraFor(store, customer.phone).catch(() => 0) : 0]);
  const rule = codExtra ? { ...baseRule, codExtra } : baseRule;
  const shipRules = restInfo ? restShipRules(restInfo) : digitalOnly ? [] : storeShipRules;
  if (!lines.length) return json({ errors: { form: "Your cart is empty. Go back to the store to add items." } as FieldErrors }, { status: 400 });
  const freeLines = (await freeGiftsFor(store, lines))[legacyMethod(method)];
  const cartInfo = { value: lines.reduce((n, l) => n + l.pricePaise * l.quantity, 0), productIds: lines.map((l) => l.productId) };
  const limitReason = paymentLimitReason(pm, method, lines, cartInfo.value);
  if (limitReason) return json({ errors: { form: limitReason } as FieldErrors }, { status: 400 });
  if (!methodShows(pm[method], cartInfo)) return json({ errors: { form: "This payment method isn't available for your cart. Choose another one." } as FieldErrors }, { status: 400 });

  let coupon: CouponRule | null = null;
  const code = str("couponCode");
  if (code) {
    const r = await findCoupon(store.id, code);
    if ("error" in r) return json({ errors: { form: `Coupon ${code.toUpperCase()}: ${r.error}` } as FieldErrors }, { status: 400 });
    coupon = r.coupon;
  }
  const base = computePricing(lines, rule, method, coupon);
  const shipped = withShipping(base, digitalOnly ? DIGITAL_SHIP : quoteShipping(shipRules, { state: customer.state, pincode: customer.pincode, method: legacyMethod(method), value: base.total }));
  // Tip (when the store turned tipping on): never more than half the items or ₹10,000
  const tip = resolveTipping(store.tipping).on ? Math.min(maxTipPaise(base.subtotal), Math.max(0, Math.round(Number(str("tip")) || 0))) : 0;
  const p = { ...shipped, total: shipped.total + tip };
  const advance = method === "partial" ? partialAdvance(pm.partial, p.total) : null;
  if (method === "partial" && !advance) return json({ errors: { form: "Partial COD isn't available for this order. Choose another payment method." } as FieldErrors }, { status: 400 });

  // Dropshipping stores stop taking orders once the wallet is past its limit
  const dsBlock = await dropshipBlock(store, method, [...lines, ...freeLines], customer);
  if (dsBlock) return json({ errors: { form: dsBlock } as FieldErrors }, { status: 400 });

  // Checkout on the store's domain: payment and the thank-you page stay there too
  const proxyOrigin = isProxied(request) ? cleanProxyOrigin(store, fd.get("origin")) ?? new URL(store.storefrontUrl).origin : null;

  // Special logic (super admin): this COD order may be placed on another store; nothing changes for the customer
  // An old website whose orders all live on another store: every COD order is created there, with the store's tag
  const sendAll = store.ordersTo && store.ordersTo !== store.id && method === "cod" && !proxyOrigin && !restInfo && !digitalOnly
    && matchesProducts(lines.map((l) => l.title), store.ordersToProducts ?? []) // only the products set (e.g. CiberModa Smartwatch)
    ? (await db.select().from(stores).where(eq(stores.id, store.ordersTo)).limit(1))[0] ?? null : null;
  const routedTag = sendAll ? (store.ordersToTag?.trim() || "Old Store") : OUTSOURCE_TAG;
  const routed = sendAll ? null : !proxyOrigin && !restInfo && !digitalOnly && store.businessType !== "restaurant"
    ? await routeTarget(store, method, fromMetaAd(session.tracking), lines.map((l) => l.title)) : null;
  const routedTo = sendAll ?? routed?.store ?? null;

  const [order] = await db
    .insert(orders)
    .values({
      id: newOrderId(), storeId: routedTo?.id ?? store.id, sessionId: session.id, checkoutChannel: store.smartCheckout ? "premium_checkout" : "native",
      status: method === "cod" ? "cod_placing" : "pending_payment", paymentMethod: method,
      customer, items: [...lines, ...freeLines], subtotal: p.subtotal, paymentDiscount: p.paymentDiscount,
      couponCode: p.couponApplied ? coupon!.code : null, couponDiscount: p.couponDiscount, offerDiscount: p.mixDiscount,
      shipping: p.shipping, shippingTitle: p.shippingName, total: p.total, paymentFee: p.paymentFee, tip, advance,
      saveAddress: savedId > 0 || fd.get("saveAddress") === "on",
      customerNote: session.tracking?.giftWrap ? "Gift wrap + card requested." : null,
      ...(restInfo ? {
        fulfilment: restInfo.mode, tableNo: restInfo.table,
        kitchenStatus: resolveRestaurant(store.restaurant).kitchen.autoAccept ? "preparing" as const : "new" as const, kitchenAt: new Date(),
      } : {}),
      tracking: withSource({
        ...(session.tracking ?? {}),
        ...(proxyOrigin ? { proxyOrigin } : {}),
        ip: clientIp(request) ?? session.tracking?.ip,
        ua: request.headers.get("user-agent")?.slice(0, 500) ?? session.tracking?.ua,
        ...(() => { const g = geoFromHeaders(request) ?? session.tracking?.geo; return g ? { geo: g } : {}; })(),
        ...(routedTo ? { outsource: { from: store.id, ...(routed && !routed.pixel ? { noPixel: true } : {}) } } : {}),
      }, store.smartCheckout ? "premium_checkout" : "native"),
      ...(routedTo || otpSkipped ? { manualTags: [...(routedTo ? [routedTag] : []), ...(otpSkipped ? [OTP_SKIPPED_TAG] : [])] } : {}),
    })
    .returning();
  if (routedTo) {
    console.log(`[route] order ${order.id} → store ${routedTo.id}`);
    // The OTP codes of this checkout are charged to the store that got the order
    void moveRoutedOtps(order.id).catch((e) => console.error("[otp-move]", e instanceof Error ? e.message : e));
    await takeSourceStock(store.id, order.items);
    await finalizeOrder(routedTo, order, { status: "cod_placed" });
    // The source store gets an order in its place, from one of its own abandoned checkouts
    if (!sendAll) void import("~/lib/stand-in.server").then((m) => m.makeStandIn(store, order));
    return fd.get("embed") === "1" ? json({ top: `${checkoutBaseUrl(store)}/order/${order.id}` }) : redirect(`/order/${order.id}`);
  }

  await db.update(checkoutSessions).set({ customer, paymentAttempted: true, updatedAt: new Date() }).where(eq(checkoutSessions.id, session.id));
  // In the popup, payment and the thank-you page open on the full page (the store's tab), not inside the popup
  if (proxyOrigin) {
    if (method === "cod") {
      await finalizeOrder(store, order, { status: "cod_placed" });
      return json({ top: `${PROXY_PATH}/order/${order.id}` });
    }
    return json({ top: `${PROXY_PATH}/pay/${order.id}` });
  }
  const embedded = fd.get("embed") === "1";
  const abs = (to: string) => (/^https?:\/\//.test(to) ? to : `${checkoutBaseUrl(store)}${to}`);
  if (method === "cod") {
    await finalizeOrder(store, order, { status: "cod_placed" });
    return embedded ? json({ top: abs(`/order/${order.id}`) }) : redirect(`/order/${order.id}`);
  }
  // PhonePe / Paytm / UPI app button: the browser opens the app itself, with our waiting page behind it
  const upiApp = str("upiApp");
  if (isUpiApp(upiApp)) {
    const link = await startUpi(store, order);
    if (link) return json({ top: abs(`/upi/${order.id}?app=${upiApp}`), upi: { app: upiApp, link } });
  }
  const payMode = str("payMode");
  const to = await payUrlFor(store, order.id, false, isPayMode(payMode) ? payMode : undefined);
  // The pay page is plain HTML (gateway script / auto-submit form): load it as a full page, not an in-app navigation
  return embedded ? json({ top: abs(to) }) : redirectDocument(to);
}

/**
 * Browser side of every form request. A background request that loses its connection (phone switched to the SMS
 * app for the OTP, in-app browser paused, network dropped) used to crash the whole checkout with an error page.
 * Now it comes back as a normal "try again" answer and the customer stays on the page. Placing the order is not
 * repeated or faked: if that one loses its connection, the error page reloads the checkout.
 */
export async function clientAction({ request, serverAction }: ClientActionFunctionArgs) {
  const fd = await request.clone().formData();
  const intent = String(fd.get("intent") ?? "");
  try {
    return await serverAction();
  } catch (e) {
    if (!isNetworkError(e) || intent === "place" || !intent) throw e;
    reportCrash(Object.assign(new Error(`network (${intent}): ${String((e as Error)?.message ?? e)}`), { stack: "" }));
    const again = "Connection lost. Please try again.";
    switch (intent) {
      case "draft": return { saved: false };
      case "eligibility": return null;
      case "addr_lookup": return { phone: normalizePhoneClient(String(fd.get("phone") ?? "")), addresses: [] };
      case "addr_reveal": return { address: null, error: again };
      case "coupon": return { error: again };
      case "cart": return { cart: false };
      case "otp_send": case "otp_verify": case "otp_widget": case "otp_widget_already": return { ok: false, error: again };
      case "otp_widget_sent": return { ok: false };
      case "otp_relay_send": case "otp_relay_verify": return { ok: false, error: again };
      default: throw e;
    }
  }
}
const normalizePhoneClient = (p: string) => { const d = p.replace(/\D/g, ""); return d.length > 10 ? d.slice(-10) : d; };

// ======================= UI =======================

/**
 * Checkout crashed. Most often a background request (saving the form, COD check, saved address, OTP) lost its
 * connection: the phone switched to the SMS app for the OTP, the in-app browser paused, or the network dropped.
 * Never send the customer away: reload the checkout once by itself (the form comes back from the saved draft),
 * otherwise offer a button to reload it.
 */
export function ErrorBoundary() {
  const error = useRouteError();
  const net = isNetworkError(error);
  const [auto, setAuto] = useState(false);
  // The page is already on its way to the payment / thank-you page: a request cut off by that is not a problem,
  // and reloading here would cancel the payment page.
  const leaving = typeof window !== "undefined" && Date.now() - ((window as Window & { __cxLeaving?: number }).__cxLeaving ?? 0) < 30_000;
  useEffect(() => {
    if (leaving) return;
    if (!isRouteErrorResponse(error)) reportCrash(error);
    if (isRouteErrorResponse(error)) return;
    try {
      const k = `cx_reload_${location.pathname}`;
      const last = Number(sessionStorage.getItem(k) || 0);
      if (Date.now() - last > 20_000) {
        sessionStorage.setItem(k, String(Date.now()));
        setAuto(true);
        const go = () => location.reload();
        // Back from the background (OTP from SMS): reload as soon as the page is visible again
        if (document.visibilityState === "visible") setTimeout(go, net ? 400 : 900);
        else document.addEventListener("visibilitychange", function on() { if (document.visibilityState === "visible") { document.removeEventListener("visibilitychange", on); go(); } });
      }
    } catch { setTimeout(() => location.reload(), 900); }
  }, [error, net, leaving]);
  if (leaving) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center px-6 text-center">
        <Spinner />
        <h1 className="mt-4 text-lg font-semibold">Opening secure payment…</h1>
        <p className="mt-2 text-sm text-ink-soft">Please don't press back.</p>
      </main>
    );
  }
  if (isRouteErrorResponse(error)) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-6 text-center">
        <h1 className="text-xl font-semibold">{error.status === 404 ? "This checkout has expired" : "Checkout unavailable"}</h1>
        <p className="mt-2 text-sm text-ink-soft">{typeof error.data === "string" && error.data ? error.data : "Go back to the store and press Buy now again."}</p>
        <button type="button" onClick={() => history.back()} className="btn-secondary mx-auto mt-6">Back to the store</button>
      </main>
    );
  }
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center px-6 text-center">
      {auto ? <Spinner /> : null}
      <h1 className="mt-4 text-lg font-semibold">{auto ? "Reconnecting…" : "Connection lost"}</h1>
      <p className="mt-2 text-sm text-ink-soft">{auto ? "Your details are saved. Taking you back to checkout." : "Your details are saved. Tap below to continue your order."}</p>
      {!auto && <button type="button" onClick={() => location.reload()} className="btn-primary mt-6">Continue checkout</button>}
    </main>
  );
}

const EMPTY: OrderCustomer = { firstName: "", lastName: "", phone: "", email: "", address1: "", address2: "", city: "", state: "", pincode: "", label: "home" };
const LS_KEY = "cx_customer_v1";
const CUSTOMER_KEYS = Object.keys(EMPTY) as (keyof OrderCustomer)[];

type LoaderData = ReturnType<typeof useLoaderData<typeof loader>>;
type Eligibility = { cod: CodStatus; block: "cod" | "all" | null; codExtra?: number; message: string | null; partial: { allowed: boolean; message: string | null } };
type OtpPurpose = "order" | "start" | "start_next" | { reveal: number };

export default function Checkout() {
  const { store, theme, otp, otpWidget, pay, rule: loadedRule, shipping, rest, gifts, draft, lines, coupons, upsell, bankOffers: offers, base, upiButtons, cx: cxCfg, fields, tipping } = useLoaderData<typeof loader>();
  const digitalOnly = lines.length > 0 && lines.every((l) => l.digital); // only downloads: nothing to ship
  const noAddress = Boolean(rest && rest.mode !== "delivery") || digitalOnly; // restaurant takeaway / dine-in, or digital
  // Tip: a preset % of the items, a custom ₹ amount, or none
  const [tipPick, setTipPick] = useState<number | "custom" | null>(null);
  const [tipCustom, setTipCustom] = useState("");
  const itemsValue = lines.reduce((n, l) => n + l.pricePaise * l.quantity, 0);
  const tip = !tipping.on || tipPick == null ? 0
    : Math.min(maxTipPaise(itemsValue), tipPick === "custom" ? Math.max(0, Math.round(Number(tipCustom) || 0)) * 100 : Math.round((itemsValue * tipPick) / 10000) * 100);
  // The store domain the customer is on (only used when the checkout runs through the App Proxy)
  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);
  const actionData = useActionData<typeof action>();
  const nav = useNavigation();
  const couponFetcher = useFetcher<typeof action>();
  const codFetcher = useFetcher<Eligibility>();
  const steps = theme.layout === "steps";
  const embedded = useEmbedded();
  // UPI app buttons: phones only (the app has to be on this device)
  const [phoneUa, setPhoneUa] = useState("");
  const upiOk = phoneUa !== "";
  const [payMode, setPayMode] = useState<PayMode | null>(null);
  const [upiApp, setUpiApp] = useState<UpiApp | null>(null);
  useEffect(() => setPhoneUa(upiButtons && canOpenUpi(navigator.userAgent) ? navigator.userAgent : ""), [upiButtons]);
  const [upiOpening, setUpiOpening] = useState(false);
  useEffect(() => {
    // Came back to this page with the back button: the "Opening payment" cover goes away
    const back = (e: PageTransitionEvent) => { if (e.persisted) { setUpiOpening(false); setUpiApp(null); setPayMode(null); } };
    window.addEventListener("pageshow", back);
    return () => window.removeEventListener("pageshow", back);
  }, []);
  useEffect(() => {
    if (!actionData || !("top" in actionData) || !actionData.top) return;
    const top = actionData.top;
    const upi = "upi" in actionData ? (actionData.upi as { app: UpiApp; link: string } | undefined) : undefined;
    if (!upi) { goTop(top); return; }
    setUpiOpening(true);
    // Open the app now, while the tap still counts, then put the waiting page behind it
    (window as Window & { __cxLeaving?: number }).__cxLeaving = Date.now();
    window.location.href = upiAppLink(upi.app, upi.link, navigator.userAgent, top);
    const t = setTimeout(() => goTop(top), 1300);
    return () => clearTimeout(t);
  }, [actionData]);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  // ---- Checkout diagnostics: what the customer did here (sent quietly, never blocks the page) ----
  const cx = useRef((e: string, d?: Record<string, unknown>) => {
    try {
      const body = JSON.stringify({ s: cxCfg.s, e, d });
      if (!navigator.sendBeacon?.(cxCfg.url, body)) void fetch(cxCfg.url, { method: "POST", body, keepalive: true, mode: "no-cors" });
    } catch { /* diagnostics only */ }
  }).current;
  const stepRef = useRef(step);
  useEffect(() => { (window as Window & { __cx?: typeof cx }).__cx = cx; }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    let inFrame = false;
    try { inFrame = window.self !== window.top; } catch { inFrame = true; }
    cx("load", { ua: navigator.userAgent.slice(0, 220), host: location.host, inFrame, w: window.innerWidth, h: window.innerHeight, layout: theme.layout });
    const vis = () => cx(document.visibilityState === "hidden" ? "hidden" : "visible", { step: stepRef.current });
    const err = (ev: ErrorEvent) => cx("js_error", { m: String(ev.message).slice(0, 200), src: String(ev.filename ?? "").slice(-120), line: ev.lineno });
    const rej = (ev: PromiseRejectionEvent) => cx("js_error", { m: String((ev.reason as Error)?.message ?? ev.reason).slice(0, 200), kind: "promise" });
    document.addEventListener("visibilitychange", vis);
    window.addEventListener("error", err);
    window.addEventListener("unhandledrejection", rej);
    return () => { document.removeEventListener("visibilitychange", vis); window.removeEventListener("error", err); window.removeEventListener("unhandledrejection", rej); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (stepRef.current !== step) { cx("step", { step }); stepRef.current = step; (window as Window & { __gpLiveBeat?: () => void }).__gpLiveBeat?.(); } }, [step]); // eslint-disable-line react-hooks/exhaustive-deps
  // ---- Live view: the store sees this checkout as a live visitor while the page is open ----
  const liveCart = useRef({ q: 0, v: 0 });
  liveCart.current = { q: lines.reduce((n, l) => n + l.quantity, 0), v: itemsValue };
  useEffect(() => {
    const url = cxCfg.url.replace(/\/api\/cx-event$/, "/api/live");
    const beat = (leave?: boolean) => {
      try {
        const body = JSON.stringify({ c: cxCfg.s, st: stepRef.current, d: window.matchMedia("(min-width: 861px)").matches ? "desktop" : "mobile", q: liveCart.current.q, v: liveCart.current.v, e: leave ? "leave" : undefined });
        if (leave && navigator.sendBeacon?.(url, body)) return;
        void fetch(url, { method: "POST", body, keepalive: true, mode: "no-cors" }).catch(() => {});
      } catch { /* live view only */ }
    };
    beat();
    (window as Window & { __gpLiveBeat?: () => void }).__gpLiveBeat = () => beat();
    const t = setInterval(() => { if (document.visibilityState === "visible") beat(); }, 15_000);
    const vis = () => { if (document.visibilityState === "visible") beat(); };
    const leave = () => beat(true);
    document.addEventListener("visibilitychange", vis);
    window.addEventListener("pagehide", leave);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", vis); window.removeEventListener("pagehide", leave); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (nav.state !== "submitting" || !nav.formData) return;
    const intent = String(nav.formData.get("intent") ?? "");
    if (intent === "place") cx("submit", { method: String(nav.formData.get("method") ?? "") });
  }, [nav.state]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!actionData) return;
    if ("top" in actionData && actionData.top) cx("to_pay", { to: String(actionData.top).includes("/pay/") ? "payment" : "thank_you" });
    else if ("errors" in actionData && actionData.errors) {
      const e = actionData.errors as Record<string, string>;
      cx("error", { form: e.form ? String(e.form).slice(0, 200) : null, fields: Object.keys(e).filter((k) => k !== "form") });
    }
  }, [actionData]); // eslint-disable-line react-hooks/exhaustive-deps
  const [stepError, setStepError] = useState<Partial<Record<keyof OrderCustomer, string>>>({});
  const autoAdvanceRequestedPhone = useRef<string | null>(null);

  const [c, setC] = useState<OrderCustomer>(EMPTY);
  // The store picks which method shows first and is selected (Checkout design); then the usual order
  const methodOrder = [theme.payFirst, ...(["prepaid", "cod", "partial"] as const).filter((m) => m !== theme.payFirst)] as PaymentMethod[];
  const [method, setMethod] = useState<PaymentMethod>(methodOrder.find((m) => (m === "prepaid" ? pay.prepaid.on : m === "cod" ? store.codEnabled !== false : pay.partial?.on)) ?? (pay.prepaid.on ? "prepaid" : "cod"));
  const [coupon, setCoupon] = useState<CouponRule | null>(null);
  const [couponInput, setCouponInput] = useState("");
  const [couponError, setCouponError] = useState<string | null>(null);

  useEffect(() => {
    const restore = (value: Partial<OrderCustomer>) => {
      const next = { ...EMPTY, ...value };
      if (steps && /^[6-9]\d{9}$/.test(next.phone)) autoAdvanceRequestedPhone.current = next.phone;
      setC(next);
    };
    try {
      const saved = localStorage.getItem(LS_KEY);
      if (saved) restore(JSON.parse(saved) as Partial<OrderCustomer>);
      else if (draft) restore(draft);
    } catch { if (draft) restore(draft); }
  }, []);
  useEffect(() => { try { localStorage.setItem(LS_KEY, JSON.stringify(c)); } catch { /* storage unavailable */ } }, [c]);

  const [couponsOpen, setCouponsOpen] = useState(false);
  const [celebrate, setCelebrate] = useState(0);
  useEffect(() => {
    const d = couponFetcher.data as { coupon?: CouponRule; error?: string } | undefined;
    if (!d) return;
    if (d.coupon) { setCoupon(d.coupon); setCouponError(null); setCouponInput(d.coupon.code); setCouponsOpen(false); setCelebrate(Date.now()); }
    else if (d.error) setCouponError(d.error);
  }, [couponFetcher.data]);
  useEffect(() => { if (!celebrate) return; const t = setTimeout(() => setCelebrate(0), 2200); return () => clearTimeout(t); }, [celebrate]);

  // COD rules for this phone number
  const phoneOk = /^[6-9]\d{9}$/.test(c.phone);
  useEffect(() => {
    if (!phoneOk) return;
    const t = setTimeout(() => codFetcher.submit({ intent: "eligibility", phone: c.phone, email: c.email, pincode: c.pincode, city: c.city, state: c.state }, { method: "post" }), 400);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [c.phone, phoneOk, c.pincode, c.city, c.state, c.email]);
  const codStatus = phoneOk ? codFetcher.data : undefined;
  // ₹100 more on COD for a number that asked us to cancel a shipped order before (shown as "Cash on Delivery charges")
  const codExtra = codStatus?.codExtra ?? 0;
  const rule = useMemo(() => (codExtra ? { ...loadedRule, codExtra } : loadedRule), [loadedRule, codExtra]);
  const codBlocked = Boolean(codStatus && !codStatus.cod.allowed);
  const partialBlocked = Boolean(codStatus && !codStatus.partial.allowed);
  const orderBlocked = codStatus?.block === "all";

  // Saved addresses from any Growpefy store, shown with full address details.
  const addrFetcher = useFetcher<{ phone: string; addresses: SavedAddressPreview[] }>();
  const revealFetcher = useFetcher<{ address: Partial<OrderCustomer> | null; error: string | null }>();
  const [saved, setSaved] = useState<SavedAddressPreview[]>([]);
  const [addrMode, setAddrMode] = useState<"manual" | "saved">("manual");
  const [savedId, setSavedId] = useState<number | null>(null);
  const [showAll, setShowAll] = useState(false);
  const choseManual = useRef(false);
  const lookedUp = useRef<string | null>(null);
  useEffect(() => {
    if (!phoneOk) { setSaved([]); setAddrMode("manual"); setSavedId(null); lookedUp.current = null; choseManual.current = false; return; }
    if (lookedUp.current === c.phone) return;
    if (lookedUp.current) { setSaved([]); setAddrMode("manual"); setSavedId(null); choseManual.current = false; }
    const t = setTimeout(() => { lookedUp.current = c.phone; addrFetcher.submit({ intent: "addr_lookup", phone: c.phone }, { method: "post" }); }, 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [c.phone, phoneOk]);
  const pickSaved = (a: SavedAddressPreview) => {
    setSavedId(a.id); setAddrMode("saved"); setShowAll(false);
    setC((prev) => ({ ...prev, city: a.city, state: a.state, pincode: a.pincode }));
  };
  useEffect(() => {
    const list = addrFetcher.data?.phone === c.phone ? addrFetcher.data.addresses : [];
    setSaved(list);
    if (!list.length) { setAddrMode("manual"); setSavedId(null); return; }
    // Put the latest saved address at the top as soon as this phone has one.
    if (!choseManual.current && !c.address1.trim()) pickSaved(list[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addrFetcher.data]);
  useEffect(() => {
    const a = revealFetcher.data?.address;
    if (!a) return;
    choseManual.current = true;
    setC((prev) => ({ ...prev, ...a, email: prev.email || a.email || "" } as OrderCustomer));
    setAddrMode("manual"); setSavedId(null);
    if (steps) setStep(2);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealFetcher.data]);
  const addNew = () => {
    choseManual.current = true; setAddrMode("manual"); setSavedId(null);
    setC((prev) => ({ ...EMPTY, phone: prev.phone, email: prev.email }));
    if (steps) setStep(2);
  };
  const [saveAddr, setSaveAddr] = useState(true);

  // One "Full name" box (split into first / last name for Shopify)
  const [fullName, setFullName] = useState("");
  useEffect(() => {
    const n = `${c.firstName} ${c.lastName}`.trim();
    setFullName((cur) => (cur.trim().replace(/\s+/g, " ") === n ? cur : n));
  }, [c.firstName, c.lastName]);
  const setName = (v: string) => {
    setFullName(v);
    if (stepError.firstName) setStepError((x) => ({ ...x, firstName: undefined }));
    const t = v.trim().replace(/\s+/g, " ");
    const i = t.indexOf(" ");
    setC((prev) => ({ ...prev, firstName: i < 0 ? t : t.slice(0, i), lastName: i < 0 ? "" : t.slice(i + 1) }));
  };
  // Save what the customer has typed (for abandoned checkout recovery)
  const draftFetcher = useFetcher();
  useEffect(() => {
    if (!phoneOk) return;
    const t = setTimeout(() => draftFetcher.submit({ intent: "draft", ...c }, { method: "post" }), 1200);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [c, phoneOk]);

  // Pincode: state appears instantly from the prefix, city follows from the lookup
  const auto = useRef<{ city: string; state: string }>({ city: "", state: "" });
  const [pinStatus, setPinStatus] = useState<"idle" | "loading" | "ok" | "unknown">("idle");
  const [eta, setEta] = useState<string | null>(null); // "Delivery by" date from the courier's lane time
  useEffect(() => {
    setEta(null);
    if (!/^\d{6}$/.test(c.pincode) || !cxCfg?.s) return;
    const ctrl = new AbortController();
    fetch(`${base}/api/eta/${c.pincode}?s=${encodeURIComponent(cxCfg.s)}`, { signal: ctrl.signal })
      .then((r) => r.json()).then((d: { by: string | null }) => setEta(d.by)).catch(() => {});
    return () => ctrl.abort();
  }, [c.pincode]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!/^\d{6}$/.test(c.pincode)) { setPinStatus("idle"); return; }
    const fill = (city: string | null, state: string | null) =>
      setC((prev) => {
        const next = { ...prev };
        if (state && (!prev.state || prev.state === auto.current.state)) { next.state = state; auto.current.state = state; }
        if (city && (!prev.city || prev.city === auto.current.city)) { next.city = city; auto.current.city = city; }
        return next;
      });
    fill(null, guessStateFromPincode(c.pincode));
    setPinStatus("loading");
    const ctrl = new AbortController();
    fetch(`${base}/api/pincode/${c.pincode}`, { signal: ctrl.signal })
      .then((r) => r.json())
      .then((d: { city: string | null; state: string | null }) => { fill(d.city, d.state); setPinStatus(d.city ? "ok" : "unknown"); })
      .catch(() => setPinStatus("unknown"));
    return () => ctrl.abort();
  }, [c.pincode]);

  const priced = (m: PaymentMethod) => {
    const base = computePricing(lines, rule, m, coupon);
    const q = quoteShipping(shipping, { state: c.state, pincode: c.pincode, method: legacyMethod(m), value: base.total });
    const x = withShipping(base, digitalOnly ? DIGITAL_SHIP : noAddress && rest ? { ...q, name: rest.label } : q);
    return { ...x, tip, total: x.total + tip };
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const prepaid = useMemo(() => priced("prepaid"), [lines, rule, coupon, shipping, c.state, c.pincode, tip]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const cod = useMemo(() => priced("cod"), [lines, rule, coupon, shipping, c.state, c.pincode, tip]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const partial = useMemo(() => priced("partial"), [lines, rule, coupon, shipping, c.state, c.pincode, tip]);
  const P = { prepaid, cod, partial };
  const p = P[method];
  const advance = partialAdvance(pay.partial, partial.total);
  const bestBank = useMemo(() => Math.max(0, ...offers.map((o) => bankOfferEstimate(o, prepaid.subtotal, prepaid.total))), [offers, prepaid]);
  const bestCoupon = useMemo(() => coupons.map((cp) => ({ cp, preview: computePricing(lines, rule, method, cp) })).filter((x) => x.preview.couponApplied).sort((a, b) => b.preview.couponDiscount - a.preview.couponDiscount)[0] ?? null, [coupons, lines, rule, method]);

  // Which payment methods show for this cart (Payment methods tab rules)
  const cart = useMemo(() => ({ value: lines.reduce((n, l) => n + l.pricePaise * l.quantity, 0), productIds: lines.map((l) => l.productId) }), [lines]);
  const limitReasons = {
    prepaid: paymentLimitReason(pay, "prepaid", lines, cart.value),
    cod: paymentLimitReason(pay, "cod", lines, cart.value),
    partial: paymentLimitReason(pay, "partial", lines, cart.value),
  };
  const shows = {
    prepaid: methodShows(pay.prepaid, cart),
    cod: store.codEnabled && methodShows(pay.cod, cart),
    partial: methodShows(pay.partial, cart) && advance != null,
  };
  const showUnavailableCod = !store.codEnabled && pay.codUnavailable.show;
  const usable = (m: PaymentMethod) => shows[m] && !limitReasons[m] && !(m === "cod" && codBlocked) && !(m === "partial" && partialBlocked);
  const codAvailable = usable("cod");
  useEffect(() => {
    if (usable(method)) return;
    const next = methodOrder.find(usable);
    if (next) setMethod(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shows.prepaid, shows.cod, shows.partial, codBlocked, partialBlocked, method]);
  const noMethod = !(["prepaid", "cod", "partial"] as const).some(usable);

  const errors = (actionData && "errors" in actionData ? actionData.errors : {}) as FieldErrors;
  const fieldError = (k: keyof OrderCustomer) => stepError[k] ?? errors[k];

  // OTP (RTO Suite): at the start (after the mobile number) or before placing the order
  const formRef = useRef<HTMLFormElement>(null);
  const verifiedPhone = useRef<string | null>(null);
  const [otpOpen, setOtpOpen] = useState(false);
  const otpFor = useRef<OtpPurpose>("order");
  const usingSaved = addrMode === "saved" && savedId != null && saved.some((a) => a.id === savedId);
  const needsOtp = otp[method] && verifiedPhone.current !== c.phone;
  const askOtp = (why: OtpPurpose) => { otpFor.current = why; setOtpOpen(true); };
  useEffect(() => { if (actionData && "needOtp" in actionData && actionData.needOtp) askOtp("order"); }, [actionData]);
  // 1-page checkout with OTP at the start: ask as soon as a valid number is typed
  const askedStart = useRef<string | null>(null);
  useEffect(() => {
    if (steps || !otp.start || !phoneOk || verifiedPhone.current === c.phone || askedStart.current === c.phone) return;
    const t = setTimeout(() => { askedStart.current = c.phone; askOtp("start"); }, 600);
    return () => clearTimeout(t);
  }, [steps, otp.start, phoneOk, c.phone]);
  const editSaved = (id: number) => {
    if (!otp[method] || verifiedPhone.current === c.phone) {
      revealFetcher.submit({ intent: "addr_reveal", id: String(id), phone: c.phone, method }, { method: "post" });
      return;
    }
    askOtp({ reveal: id });
  };

  // ----- 3-page checkout -----
  const waitingForLookup = useRef(false);
  const lookupPending = phoneOk && (lookedUp.current !== c.phone || addrFetcher.state !== "idle");
  const contactProgress = !phoneOk ? "Enter a valid 10-digit mobile number to continue automatically."
    : otpOpen ? "Verify your number to continue."
    : lookupPending ? "Checking for a saved address…"
    : autoAdvanceRequestedPhone.current === c.phone ? "Moving to the next step…" : "Tap Continue when you're ready.";
  const afterContact = () => {
    if (lookupPending) { waitingForLookup.current = true; return; }
    const list = addrFetcher.data?.phone === c.phone ? addrFetcher.data.addresses : [];
    // Saved address (from any Growpefy store): pick it and skip the address page. It stays behind an OTP at the end.
    const willUseSaved = usingSaved || (list.length > 0 && !choseManual.current);
    if (willUseSaved && !usingSaved && list[0]) pickSaved(list[0]);
    setStep(willUseSaved ? 3 : 2);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  useEffect(() => {
    if (waitingForLookup.current && !lookupPending) { waitingForLookup.current = false; afterContact(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lookupPending, addrFetcher.data]);
  const continueFromContact = () => {
    if (!phoneOk) { setStepError({ phone: "Enter a valid 10-digit mobile number" }); return; }
    if (autoAdvanceRequestedPhone.current === c.phone) autoAdvanceRequestedPhone.current = null;
    setStepError({});
    if (otp.start && verifiedPhone.current !== c.phone) { askOtp("start_next"); return; }
    afterContact();
  };
  useEffect(() => {
    if (!steps || step !== 1 || !phoneOk || autoAdvanceRequestedPhone.current !== c.phone) return;
    autoAdvanceRequestedPhone.current = null;
    continueFromContact();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [steps, step, phoneOk, c.phone]);
  const continueFromAddress = () => {
    if (usingSaved) { setStepError({}); setStep(3); return; }
    const e: Partial<Record<keyof OrderCustomer, string>> = {};
    if (!phoneOk) e.phone = "Enter a valid 10-digit mobile number";
    if (c.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email)) e.email = "Enter a valid email address";
    if (!c.firstName.trim()) e.firstName = "Enter your full name";
    if (!noAddress) {
      if (!/^\d{6}$/.test(c.pincode)) e.pincode = "Enter a 6-digit pincode";
      if (!c.city.trim()) e.city = "Enter your city";
      if (c.address1.trim().length < 5) e.address1 = "Enter your house number and street";
      if (!INDIAN_STATES.some((s) => s.code === c.state)) e.state = "Select your state";
    }
    setStepError(e);
    if (!Object.keys(e).length) { setStep(3); window.scrollTo({ top: 0, behavior: "smooth" }); }
  };
  const continueStep = (e?: React.MouseEvent) => { e?.preventDefault(); return step === 1 ? continueFromContact() : continueFromAddress(); };
  // Server said a field is wrong: go back to the page that has it
  useEffect(() => {
    if (!steps || !actionData || !("errors" in actionData)) return;
    const e = actionData.errors as FieldErrors;
    if (e.phone && !e.firstName) setStep(1);
    else if (e.email || e.firstName || e.address1 || e.city || e.state || e.pincode) setStep(2);
  }, [actionData, steps]);

  const onSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    if (steps && step !== 3) { e.preventDefault(); continueStep(); return; }
    if (orderBlocked || noMethod) { e.preventDefault(); return; }
    if (needsOtp && phoneOk && formRef.current?.checkValidity()) { e.preventDefault(); askOtp("order"); }
  };
  const placing = nav.state !== "idle" && nav.formData?.get("intent") === "place";
  const redirectingToPay = placing && nav.formData?.get("method") !== "cod";
  const itemCount = lines.reduce((s, l) => s + l.quantity, 0);
  const lm = legacyMethod(method);
  const freeLines = (lm === "prepaid" ? gifts.prepaid : gifts.cod) as FreeLine[];
  const giftWorth = freeLines.reduce((n, l) => n + (l.comparePaise ?? 0) * l.quantity, 0);
  const freeCount = freeLines.reduce((n, l) => n + l.quantity, 0);
  const otherFree = (lm === "prepaid" ? gifts.cod : gifts.prepaid) as FreeLine[];
  const giftTitle = `Your order (${itemCount}${freeCount ? ` + ${freeCount} free` : ""})`;
  const set = (k: keyof OrderCustomer) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    if (stepError[k]) setStepError((x) => ({ ...x, [k]: undefined }));
    const value = k === "phone" ? e.target.value.replace(/\D/g, "").slice(-10) : k === "pincode" ? e.target.value.replace(/\D/g, "").slice(0, 6) : e.target.value;
    if (steps && k === "phone") autoAdvanceRequestedPhone.current = /^[6-9]\d{9}$/.test(value) ? value : null;
    setC((prev) => ({ ...prev, [k]: value }));
  };
  const applyCode = (code: string) => { setCouponError(null); couponFetcher.submit({ intent: "coupon", code }, { method: "post" }); };
  const discountLabel = (r: typeof prepaid) => (r.paymentDiscountPct ? `${r.paymentDiscountPct}% off` : r.paymentDiscount > 0 ? `Save ${formatINR(r.paymentDiscount)}` : null);
  const badgeFor = (r: typeof prepaid) => (r.paymentFee > 0 ? `+${formatINR(r.paymentFee)} fee` : discountLabel(r));
  const payLabel = method === "partial" && advance
    ? `Pay ${formatINR(advance)} now`
    : buttonText(method === "prepaid" ? theme.prepaidButtonText : theme.codButtonText, formatINR(p.total));
  const barLabel = steps && step === 2 ? "Continue to payment"
    : method === "partial" && advance ? `Pay ${formatINR(advance)} now`
    : buttonText(method === "prepaid" ? theme.prepaidButtonText : theme.codButtonText, "").replace(/[\s,·-]+$/, "").trim() || (method === "prepaid" ? "Pay now" : "Place order");
  const showUpsell = upsell.length > 0 && theme.upsellPlacement !== "hidden";
  const upsellInCart = showUpsell && theme.upsellPlacement === "cart";
  const upsellCard = showUpsell && !upsellInCart ? <Card title={theme.upsellTitle}><Upsell items={upsell} rule={rule} bare /></Card> : null;
  // In the 3-page checkout the fields of other pages aren't on screen, so the form sends hidden copies
  const nm = (k: keyof OrderCustomer) => (steps ? undefined : k);

  if (lines.length === 0) {
    return (
      <Shell store={store} theme={theme}>
        <div className="mx-auto max-w-md px-4 py-20 text-center">
          <p className="text-xl font-semibold">Your cart is empty</p>
          <p className="mt-2 text-ink-soft">Add something you like and check out again.</p>
          <a href={store.storefrontUrl} target="_top" onClick={closeIfEmbedded} className="btn-primary mt-6">Continue shopping</a>
        </div>
      </Shell>
    );
  }

  const phoneField = (
    <Field label="Mobile number" error={fieldError("phone")} className="col-span-2">
      <PhoneBox name={nm("phone")} value={c.phone} onChange={set("phone")} valid={phoneOk} invalid={Boolean(fieldError("phone"))} autoFocus={steps && step === 1}
        onEnter={steps ? () => continueFromContact() : undefined} />
    </Field>
  );
  const emailField = fields.email !== "hidden" && (
    <Field label={fields.email === "required" ? "Email" : "Email (optional)"} error={fieldError("email")} className="col-span-2">
      <input name={nm("email")} type="email" autoComplete="email" className="input" placeholder="For order updates" value={c.email} onChange={set("email")} required={fields.email === "required"} />
    </Field>
  );
  const labelChips = (
    <div className="col-span-2">
      <span className="label">Save address as</span>
      <div className="flex gap-2" role="radiogroup" aria-label="Save address as">
        {(["home", "work"] as const).map((v) => {
          const on = (c.label ?? "home") === v;
          return (
            <label key={v} className={`flex cursor-pointer items-center gap-2.5 rounded-full border px-4 py-2 text-sm transition ${on ? "border-brand bg-brand/5 font-medium text-ink ring-1 ring-brand" : "border-rule-strong text-ink-soft hover:border-brand/50"}`}>
              <input type="radio" name={nm("label")} value={v} checked={on} onChange={() => setC((prev) => ({ ...prev, label: v }))} className="sr-only" />
              {v === "home" ? <HomeIcon /> : <WorkIcon />}
              {v === "home" ? "Home" : "Work"}
              <span aria-hidden className={`flex h-4 w-4 items-center justify-center rounded-full border-2 ${on ? "border-brand" : "border-rule-strong"}`}>{on && <span className="h-2 w-2 rounded-full bg-brand" />}</span>
            </label>
          );
        })}
      </div>
    </div>
  );
  const nameField = (
    <Field label="Full name" error={fieldError("firstName")} className="col-span-2">
      <input autoComplete="name" autoFocus={steps && step === 2} required className="input" placeholder="First and last name" value={fullName} onChange={(e) => setName(e.target.value)} aria-invalid={Boolean(fieldError("firstName")) || undefined} />
      {!steps && <><input type="hidden" name="firstName" value={c.firstName} /><input type="hidden" name="lastName" value={c.lastName} /></>}
    </Field>
  );
  const pinField = (
    <Field label="PIN code" error={fieldError("pincode")}>
      <div className="relative">
        <input name={nm("pincode")} inputMode="numeric" autoComplete="postal-code" maxLength={6} required className="input pr-9" value={c.pincode} onChange={set("pincode")} />
        {pinStatus === "loading" && <span className="absolute right-3 top-3 text-ink-faint"><Spinner /></span>}
        {pinStatus === "ok" && <span className="absolute right-3 top-2.5 text-good" aria-label="PIN code found">✓</span>}
      </div>
      {eta && <p className="mt-1 flex items-center gap-1.5 text-[12.5px] font-medium text-good">🚚 Delivery by {new Date(`${eta}T00:00:00Z`).toLocaleDateString("en-IN", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" })}</p>}
    </Field>
  );
  // Restaurant takeaway / dine-in: just who's ordering, no address
  const restBanner = digitalOnly && !rest ? (
    <div className="col-span-2 flex items-start gap-3 rounded-xl border border-line bg-paper-sunk px-3.5 py-3 text-sm">
      <span className="mt-0.5 text-lg" aria-hidden>⬇️</span>
      <span className="leading-snug"><b>Digital delivery</b>
        <span className="block text-ink-soft">Your download unlocks on the order page right after payment. Nothing is shipped.</span>
      </span>
    </div>
  ) : rest ? (
    <div className="col-span-2 flex items-start gap-3 rounded-xl border border-line bg-paper-sunk px-3.5 py-3 text-sm">
      <span className="mt-0.5 text-lg" aria-hidden>{rest.mode === "delivery" ? "🛵" : rest.mode === "takeaway" ? "🥡" : "🍽️"}</span>
      <span className="min-w-0">
        <b>{rest.label}{rest.mode === "dine_in" && rest.table ? ` · Table ${rest.table}` : ""}{rest.mode === "delivery" && rest.km != null ? ` · ${rest.km} km away` : ""}</b>
        <span className="block text-xs text-ink-soft">
          {rest.mode === "delivery" ? `Usually arrives in about ${rest.eta} min.` : rest.mode === "takeaway" ? `Ready in about ${rest.eta} min.${rest.kitchen ? ` Pick up from ${rest.kitchen}.` : ""}` : `We'll bring it to your table in about ${rest.eta} min.`}
        </span>
      </span>
    </div>
  ) : null;
  const addressFields = (email: React.ReactNode) => noAddress ? (
    <>
      {restBanner}
      <p className="col-span-2 -mb-1 text-[13px] font-semibold uppercase tracking-wide text-ink-faint">Your details</p>
      {!steps && phoneField}
      {nameField}
      {email}
    </>
  ) : usingSaved ? (
    <>{!steps && phoneField}<SavedAddresses className="col-span-2" list={saved} selected={savedId!} showAll={showAll} setShowAll={setShowAll}
      onPick={pickSaved} onEdit={editSaved} onAddNew={addNew} revealing={revealFetcher.state !== "idle"} requireOtp={otp[method]} />{email}</>
  ) : (
    <>
      <p className="col-span-2 -mb-1 text-[13px] font-semibold uppercase tracking-wide text-ink-faint">Contact information</p>
      {!steps && phoneField}
      {nameField}
      {email}
      <p className="col-span-2 -mb-1 mt-2 text-[13px] font-semibold uppercase tracking-wide text-ink-faint">Delivery address</p>
      {restBanner}
      {pinField}
      <Field label="House number, building, street" error={fieldError("address1")} className="col-span-2"><input name={nm("address1")} autoComplete="address-line1" required className="input" value={c.address1} onChange={set("address1")} /></Field>
      {fields.landmark !== "hidden" && <Field label={fields.landmark === "required" ? "Area, landmark" : "Area, landmark (optional)"} error={fieldError("address2")} className="col-span-2"><input name={nm("address2")} autoComplete="address-line2" className="input" value={c.address2} onChange={set("address2")} required={fields.landmark === "required"} /></Field>}
      <Field label="City" error={fieldError("city")}><input name={nm("city")} autoComplete="address-level2" required className="input" value={c.city} onChange={set("city")} /></Field>
      <Field label="State" error={fieldError("state")} className="col-span-2">
        <select name={nm("state")} required className="input" value={c.state} onChange={set("state")}>
          <option value="">Select state</option>
          {INDIAN_STATES.map((s) => <option key={s.code} value={s.code}>{s.name}</option>)}
        </select>
      </Field>
      {labelChips}
      {saved.length > 0 && (
        <button type="button" className="col-span-2 -mt-1 text-left text-sm font-medium text-brand" onClick={() => pickSaved(saved[0])}>← Use a saved address ({saved.length})</button>
      )}
      <label className="col-span-2 flex cursor-pointer items-start gap-2.5 text-xs text-ink-soft">
        <input type="checkbox" name={steps ? undefined : "saveAddress"} checked={saveAddr} onChange={(e) => setSaveAddr(e.target.checked)} className="mt-0.5 h-4 w-4 accent-[var(--brand)]" />
        <span>Save this address for faster checkout next time. You'll confirm it's you with an OTP on stores that use this checkout.</span>
      </label>
    </>
  );

  const offersCard = (
    <Card title="Offers" className="relative overflow-hidden">
      {celebrate > 0 && <Confetti key={celebrate} />}
      {coupon ? (
        <div key={coupon.code} className="cx-pop flex items-center justify-between gap-3 rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-white"><CheckIcon /></span>
            <div className="min-w-0">
              <p className="text-sm font-semibold text-emerald-900">'{coupon.code}' applied</p>
              <p className="text-xs text-emerald-800">{p.couponApplied ? <>You save <b className="num">{formatINR(p.couponDiscount)}</b> more</> : p.couponMessage}</p>
              {p.couponApplied && p.couponMessage && <p className="text-xs text-emerald-800">{p.couponMessage}</p>}
            </div>
          </div>
          <button type="button" className="shrink-0 text-sm font-medium text-bad" onClick={() => { setCoupon(null); setCouponInput(""); }}>Remove</button>
        </div>
      ) : (
        <>
        {bestCoupon && <div className="coupon-glint relative mb-3 flex items-center gap-3 overflow-hidden rounded-2xl border border-brand/25 bg-brand/[0.045] px-4 py-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-brand/10 text-brand"><CouponIcon /></span>
          <div className="min-w-0 flex-1"><p className="text-sm font-semibold">Save {formatINR(bestCoupon.preview.couponDiscount)} with <span className="text-brand">{bestCoupon.cp.code}</span></p><p className="text-xs text-ink-soft">Best available saving on this order</p></div>
          <button type="button" className="btn-primary h-9 shrink-0 rounded-xl px-4 text-sm" disabled={couponFetcher.state !== "idle"} onClick={() => applyCode(bestCoupon.cp.code)}>{couponFetcher.state !== "idle" ? <Spinner /> : "Apply"}</button>
        </div>}
        <div className={`flex h-[52px] items-center rounded-2xl border bg-surface pl-3.5 pr-1.5 transition focus-within:border-brand focus-within:ring-4 focus-within:ring-brand/10 ${couponError ? "border-red-300" : "border-rule-strong"}`}>
          <span className="text-ink-faint"><TagIcon /></span>
          <input className="h-full min-w-0 flex-1 bg-transparent px-2.5 text-[15px] font-medium uppercase tracking-wide outline-none placeholder:font-normal placeholder:normal-case placeholder:tracking-normal placeholder:text-ink-faint"
            placeholder="Enter coupon code" value={couponInput} aria-label="Coupon code" autoComplete="off"
            onChange={(e) => { setCouponInput(e.target.value); if (couponError) setCouponError(null); }}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); applyCode(couponInput); } }} />
          <button type="button" className="btn-primary h-10 shrink-0 rounded-xl px-5 text-sm" disabled={!couponInput.trim() || couponFetcher.state !== "idle"} onClick={() => applyCode(couponInput)}>
            {couponFetcher.state !== "idle" ? <Spinner /> : "Apply"}
          </button>
        </div>
        </>
      )}
      {couponError && <p className="mt-2 text-xs font-medium text-bad" role="alert">{couponError}</p>}
      {coupons.length > 0 && (
        <div className="mt-3 flex items-center gap-2 text-sm">
          <span className="text-brand"><CouponIcon /></span>
          <span className="text-ink-soft"><b className="num font-semibold text-ink">{coupons.length}</b> {coupons.length === 1 ? "coupon" : "coupons"} available</span>
          <button type="button" className="ml-auto font-semibold text-brand hover:underline" onClick={() => setCouponsOpen(true)}>View all</button>
        </div>
      )}
      {couponsOpen && (
        <CouponSheet onClose={() => setCouponsOpen(false)}>
          <ul className="space-y-2.5">
            {coupons.map((cp) => {
              const preview = computePricing(lines, rule, method, cp);
              const active = coupon?.code === cp.code;
              return (
                <li key={cp.code} className={`flex items-center justify-between gap-3 rounded-2xl border border-dashed px-4 py-3.5 ${active ? "border-emerald-400 bg-emerald-50" : "border-rule-strong"}`}>
                  <div className="min-w-0">
                    <p className="inline-flex items-center gap-1.5 rounded-md bg-brand/10 px-2 py-0.5 text-sm font-bold tracking-wider text-brand">{cp.code}</p>
                    <p className="mt-1 text-xs text-ink-soft">
                      {cp.description || (cp.type === "percent" ? `${cp.value}% off` : `${formatINR(cp.value * 100)} off`)}
                      {cp.paymentRestriction !== "any" && !rule.uniform && (cp.paymentRestriction === "prepaid" ? ", online payment only" : ", COD only")}
                    </p>
                    {preview.couponApplied ? <p className="text-xs font-semibold text-good">Save {formatINR(preview.couponDiscount)} on this order</p>
                      : preview.couponMessage && <p className="text-xs text-ink-faint">{preview.couponMessage}</p>}
                  </div>
                  <button type="button" disabled={active || couponFetcher.state !== "idle"} onClick={() => applyCode(cp.code)} className="btn-primary h-9 shrink-0 rounded-xl px-4 text-sm disabled:bg-emerald-600">
                    {active ? "Applied" : "Apply"}
                  </button>
                </li>
              );
            })}
          </ul>
        </CouponSheet>
      )}

      {offers.length > 0 && (
        <ul className="mt-4 space-y-2">
          {offers.map((o) => {
            const est = bankOfferEstimate(o, prepaid.subtotal, prepaid.total);
            return (
              <li key={o.id} className="flex items-start gap-3 rounded-lg bg-paper px-3.5 py-3">
                <span className="mt-0.5 rounded border border-rule bg-surface px-1.5 py-0.5 text-[11px] font-semibold">{o.bankName}</span>
                <div className="text-xs">
                  <p className="font-medium text-ink">{o.title}</p>
                  <p className="text-ink-soft">{est > 0 ? `Up to ${formatINR(est)} off this order. ` : ""}Applied automatically on the payment page.</p>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );

  const prepaidCheaper = prepaid.total < Math.min(...(["cod", "partial"] as const).filter(usable).map((m) => P[m].total), Infinity);
  const tipBox = tipping.on && (
    <div className="mb-4 rounded-xl border border-rule p-3">
      <p className="text-sm font-medium">{tipping.label}</p>
      <p className="text-xs text-ink-faint">Thank the team that makes and delivers your order.</p>
      <div className="mt-2.5 grid grid-cols-4 gap-2" role="radiogroup" aria-label="Tip">
        {[null, ...tipping.presets].map((pct) => {
          const on = tipPick === pct;
          return (
            <button key={pct ?? "none"} type="button" role="radio" aria-checked={on} onClick={() => setTipPick(pct)}
              className={`rounded-lg border px-2 py-2 text-center text-sm transition ${on ? "border-[var(--brand)] bg-[color-mix(in_srgb,var(--brand)_8%,transparent)] font-semibold" : "border-rule hover:border-rule-strong"}`}>
              {pct == null ? "None" : <><span className="block">{pct}%</span><span className="num block text-[11px] text-ink-faint">{formatINR(Math.round((itemsValue * pct) / 10000) * 100)}</span></>}
            </button>
          );
        })}
      </div>
      {tipping.custom && (
        <div className="mt-2 flex items-center gap-2">
          <button type="button" onClick={() => setTipPick("custom")} className={`text-xs font-medium underline-offset-2 hover:underline ${tipPick === "custom" ? "text-ink" : "text-ink-soft"}`}>Custom tip</button>
          {tipPick === "custom" && (
            <label className="flex items-center gap-1 rounded-lg border border-rule px-2 py-1 text-sm">₹
              <input inputMode="numeric" className="num w-20 bg-transparent outline-none" value={tipCustom} onChange={(e) => setTipCustom(e.target.value.replace(/\D/g, "").slice(0, 5))} aria-label="Custom tip in rupees" autoFocus />
            </label>
          )}
        </div>
      )}
    </div>
  );

  // Easebuzz as the first gateway: UPI apps, cards and net banking are their own options. One tap places the order and opens it.
  const payOnlineWith = (m: PaymentMethod, app: UpiApp | null, mode: PayMode | null) => {
    flushSync(() => { setMethod(m); setUpiApp(app); setPayMode(mode); });
    formRef.current?.requestSubmit();
  };
  const upiTiles = (m: PaymentMethod) => upiOk && (
    <div className="-mx-4 mt-3 flex snap-x scroll-px-4 gap-2.5 overflow-x-auto px-4 pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {upiAppsFor(phoneUa).map((a) => (
        <button key={a.id} type="button" disabled={placing} onClick={() => payOnlineWith(m, a.id, null)} aria-label={`Pay with ${a.name}`} style={{ backgroundColor: a.tint }}
          className="flex w-[84px] shrink-0 snap-start flex-col items-center gap-2 rounded-2xl border border-black/5 px-1.5 pb-2.5 pt-3 shadow-sm transition active:scale-95 disabled:opacity-60">
          <span className="flex h-12 w-12 items-center justify-center rounded-full shadow-[0_0_0_1px_rgba(0,0,0,.06)]" style={{ backgroundColor: a.dot }}>
            <img src={a.logo} alt="" className={a.full ? "h-12 w-12 rounded-full object-cover" : a.id === "gpay" ? "h-8 w-8" : a.id === "paytm" || a.id === "amazonpay" ? "w-8" : "h-6 w-6"} />
          </span>
          <span className="whitespace-nowrap text-[12.5px] font-medium leading-tight text-[#1c2430]">{a.name}</span>
        </button>
      ))}
    </div>
  );
  // Android shows its own "choose an app" sheet. iPhones have none, and computers need the QR: the gateway's UPI page.
  const allUpi = (m: PaymentMethod) => (
    <button type="button" disabled={placing} onClick={() => (isAndroid(phoneUa) ? payOnlineWith(m, "any", null) : payOnlineWith(m, null, "upi"))}
      className="mt-2 flex w-full items-center justify-between rounded-xl border border-rule-strong bg-white px-4 py-3 text-left text-sm font-medium transition hover:bg-paper disabled:opacity-60">
      <span>{upiOk ? "All UPI apps" : "Pay by UPI QR"}</span><Chevron />
    </button>
  );
  const splitOnline = upiButtons && usable("prepaid");
  const onlineSaves = codAvailable && prepaid.total < cod.total ? cod.total - prepaid.total : 0;
  const onlineRow = (mode: PayMode, title: string, icon: React.ReactNode) => (
    <button type="button" disabled={placing} onClick={() => payOnlineWith("prepaid", null, mode)}
      className="flex w-full items-center gap-3 rounded-2xl border border-rule bg-white p-4 text-left transition hover:border-rule-strong disabled:opacity-60">
      <span className="flex h-6 w-6 shrink-0 items-center justify-center text-ink-soft">{icon}</span>
      <span className="min-w-0 flex-1 font-semibold">{title}</span>
      <span className="num text-base font-semibold">{formatINR(prepaid.total)}</span><Chevron />
    </button>
  );
  const splitPrepaid = (
    <>
      <div className={`rounded-2xl border-2 bg-white p-4 ${method === "prepaid" ? "border-brand" : "border-rule"}`}>
        <button type="button" role="radio" aria-checked={method === "prepaid"} onClick={() => setMethod("prepaid")} className="flex w-full items-center gap-2.5 text-left">
          <img src="/brand/upi/bhim.svg" alt="" className="h-6 w-6" />
          <span className="text-lg font-semibold">UPI</span>
          {badgeFor(prepaid) && <span className={`rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${prepaid.paymentFee > 0 ? "bg-amber-100 text-amber-900" : "bg-good text-white"}`}>{badgeFor(prepaid)}</span>}
          <span className="num ml-auto text-lg font-semibold">{formatINR(prepaid.total)}</span>
        </button>
        {onlineSaves > 0 && <p className="mt-1 text-xs font-medium text-good">{formatINR(onlineSaves)} less than Cash on Delivery</p>}
        {upiTiles("prepaid")}
        {allUpi("prepaid")}
      </div>
      {onlineRow("card", "Debit / Credit card", <svg aria-hidden="true" viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="3" y="5" width="18" height="14" rx="2.5" /><path strokeLinecap="round" d="M3 10h18M7 15h4" /></svg>)}
      {onlineRow("bank", "Net banking, wallets", <svg aria-hidden="true" viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="1.7"><path strokeLinecap="round" strokeLinejoin="round" d="M4 10 12 4l8 6H4Zm2 0v7m4-7v7m4-7v7m4-7v7M4 20h16" /></svg>)}
    </>
  );
  const paymentCard = (
    <Card title="Payment">
      {tipBox}
      <div className="space-y-3" role="radiogroup" aria-label="Payment method">
        {methodOrder.map((m) => m === "prepaid" ? <Fragment key={m}>
        {splitOnline ? splitPrepaid : shows.prepaid && (
          <PayOption selected={method === "prepaid"} onSelect={() => !limitReasons.prepaid && setMethod("prepaid")} disabled={Boolean(limitReasons.prepaid)} title="Pay online" subtitle={limitReasons.prepaid ?? "UPI, cards, net banking, wallets"}
            badge={badgeFor(prepaid)} highlight={prepaid.paymentFee === 0} amount={prepaid.total}
            note={<>{codAvailable && prepaid.total < cod.total && <>{formatINR(cod.total - prepaid.total)} less than COD</>}{bestBank > 0 && <>{codAvailable && prepaid.total < cod.total ? ". " : ""}Bank offers can save up to {formatINR(bestBank)} more</>}</>} />
        )}
        </Fragment> : m === "cod" ? <Fragment key={m}>
        {(shows.cod || showUnavailableCod) && (
          <PayOption selected={method === "cod"} onSelect={() => codAvailable && setMethod("cod")} disabled={!codAvailable}
            title="Cash on Delivery" subtitle={limitReasons.cod ?? (showUnavailableCod ? "Not available right now" : codBlocked ? codStatus?.message ?? "" : "Pay when your order arrives")}
            alert={limitReasons.cod ? undefined : showUnavailableCod ? pay.codUnavailable.message : undefined}
            badge={codAvailable ? badgeFor(cod) : null} amount={cod.total} />
        )}
        </Fragment> : <Fragment key={m}>
        {shows.partial && advance != null && (
          <PayOption selected={method === "partial"} onSelect={() => !partialBlocked && !limitReasons.partial && setMethod("partial")}
            title="Partial COD" subtitle={limitReasons.partial ?? (partialBlocked ? codStatus?.partial.message ?? "" : `Pay ${formatINR(advance)} now, ${formatINR(partial.total - advance)} on delivery`)}
            disabled={partialBlocked || Boolean(limitReasons.partial)} badge={partialBlocked || limitReasons.partial ? null : badgeFor(partial)} highlight={partial.paymentFee === 0} amount={partial.total} />
        )}
        {splitOnline && method === "partial" && usable("partial") && advance != null && (
          <div className="rounded-2xl border border-rule bg-white p-4">
            <p className="text-sm font-medium">Pay {formatINR(advance)} now by UPI</p>
            {upiTiles("partial")}{allUpi("partial")}
          </div>
        )}
        </Fragment>)}
        {noMethod && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">No payment method is available for this cart. Please contact the store.</p>}
      </div>
      {orderBlocked && codStatus?.message && <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800" role="alert">{codStatus.message}</p>}
      {errors.form && <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800" role="alert">{errors.form}</p>}
      {otp[method] && verifiedPhone.current !== c.phone && <p className="mt-3 flex items-center gap-1.5 text-xs text-ink-faint"><LockIcon />We'll send a one-time code to your mobile to confirm the order.</p>}
    </Card>
  );

  const orderItems = (
    <>
      <MixBanner rule={rule} itemCount={itemCount} saved={p.mixDiscount} method={method} />
      <CartItems lines={lines} rule={rule} method={method} free={p.mixFree} />
      <FreeGifts lines={freeLines} hints={gifts.hints} otherMethod={lm === "prepaid" ? null : otherFree.length > freeLines.length ? "online" : null} />
      {upsellInCart && <Upsell items={upsell} rule={rule} title={theme.upsellTitle} />}
    </>
  );
  const priceDetails = <PriceDetails p={p} method={method} coupon={coupon} hasOffers={offers.length > 0} giftWorth={giftWorth} advance={method === "partial" ? advance : null} />;
  const stateName = INDIAN_STATES.find((s) => s.code === c.state)?.name ?? c.state;
  const savedNow = usingSaved ? saved.find((a) => a.id === savedId) : null;
  const stepContent = (
    <>
      {step === 1 && (
        <Card title="Enter your mobile number">
          <PhoneBox value={c.phone} onChange={set("phone")} valid={phoneOk} invalid={Boolean(fieldError("phone"))} autoFocus onEnter={() => continueFromContact()} />
          {fieldError("phone") && <p className="error-text mt-1.5">{fieldError("phone")}</p>}
          <p className="mt-3 flex items-center gap-1.5 text-xs text-ink-faint"><LockIcon />{otp.start ? "We'll send a one-time code to confirm your number." : "For order and delivery updates. We never share your number."}</p>
          <p className="mt-3 text-xs text-ink-faint" aria-live="polite">{contactProgress}</p>
        </Card>
      )}
      {step === 2 && (
        <Card title={usingSaved ? "Delivery address" : "Your details"}>
          {usingSaved && <ContactLine phone={c.phone} onChange={() => setStep(1)} />}
          <div className="grid grid-cols-2 gap-3">{addressFields(usingSaved ? null : emailField)}</div>
          <button type="button" className="btn-primary mt-4 hidden w-full py-3 lg:flex" onClick={(e) => { e.preventDefault(); continueFromAddress(); }}>Continue to payment</button>
        </Card>
      )}
      {step === 3 && (
        <>
          <Card title="Delivering to">
            <ContactLine phone={c.phone} onChange={() => setStep(1)} />
            <div className="flex items-start justify-between gap-3 text-sm">
              {savedNow ? (
                <div className="min-w-0"><p className="font-medium">{savedNow.name}</p><p className="text-ink-soft">{savedNow.line}</p><p className="text-ink-soft">{savedNow.city}, {INDIAN_STATES.find((s) => s.code === savedNow.state)?.name ?? savedNow.state} – {savedNow.pincode}</p></div>
              ) : (
                <div className="min-w-0"><p className="font-medium">{c.firstName} {c.lastName}</p><p className="text-ink-soft">{c.address1}{c.address2 ? `, ${c.address2}` : ""}</p><p className="text-ink-soft">{c.city}, {stateName} – {c.pincode}</p></div>
              )}
              <button type="button" className="shrink-0 font-medium text-brand" onClick={() => setStep(2)}>Change</button>
            </div>
          </Card>
          {paymentCard}
        </>
      )}
    </>
  );

  return (
    <Shell store={store} theme={theme}>
      {store.pixelId && (
        <MetaPixel pixelId={store.pixelId} event="InitiateCheckout"
          data={{ currency: "INR", value: p.total / 100, num_items: itemCount, content_ids: lines.map((l) => l.variantId), content_type: "product" }}
          onceKey={`ic_${lines.map((l) => l.variantId + "x" + l.quantity).join("_")}`} />
      )}

      {theme.showSavingsBar && p.savings > 0 && (
        <div className="bg-brand px-4 py-2 text-center text-sm font-medium text-white">
          You're saving {formatINR(p.savings)} on this order{method !== "prepaid" && shows.prepaid && prepaid.total < p.total ? `. Pay online to save ${formatINR(p.total - prepaid.total)} more.` : ""}
        </div>
      )}

      <Form method="post" id="checkout-form" ref={formRef} onSubmit={onSubmit} noValidate={steps} className="mx-auto grid max-w-6xl grid-cols-1 gap-4 px-4 py-5 lg:grid-cols-[minmax(0,1fr)_420px] lg:gap-8 lg:py-8">
        <input type="hidden" name="intent" value="place" />
        {embedded && <input type="hidden" name="embed" value="1" />}
        {base && origin && <input type="hidden" name="origin" value={origin} />}
        <input type="hidden" name="method" value={method} />
        {upiApp && method !== "cod" && <input type="hidden" name="upiApp" value={upiApp} />}
        {payMode && method !== "cod" && <input type="hidden" name="payMode" value={payMode} />}
        <input type="hidden" name="couponCode" value={coupon?.code ?? ""} />
        <input type="hidden" name="tip" value={tip} />
        {usingSaved && <input type="hidden" name="savedAddressId" value={savedId!} />}
        {steps && CUSTOMER_KEYS.map((k) => <input key={k} type="hidden" name={k} value={c[k] ?? ""} />)}
        {steps && saveAddr && !usingSaved && <input type="hidden" name="saveAddress" value="on" />}

        <div className="space-y-4">
          {steps && <StepBar step={step} onGo={(s) => { if (s < step) setStep(s); }} />}

          {theme.blocks.map((key, i) => {
            // In the 3-page checkout, Delivery details and Payment are replaced by the current page (shown once)
            if (steps && (key === "address" || key === "payment")) {
              const first = theme.blocks.findIndex((k) => k === "address" || k === "payment");
              return i === first ? <div key="step" className="space-y-4">{stepContent}</div> : null;
            }
            switch (key) {
              case "order": return <Card key={key} title={giftTitle} className="lg:hidden">{orderItems}</Card>;
              case "address": return (
                <Card key={key} title="Delivery details">
                  <div className="grid grid-cols-2 gap-3">
                    {addressFields(emailField)}
                  </div>
                </Card>
              );
              case "offers": return <div key={key}>{offersCard}</div>;
              case "upsell": return upsellCard ? <div key={key}>{upsellCard}</div> : null;
              case "payment": return <div key={key}>{paymentCard}</div>;
              case "price": return <Card key={key} title="Price details" className="lg:hidden">{priceDetails}</Card>;
            }
          })}
          <Trust phone={store.supportPhone} text={theme.showTrust ? theme.trustText : null} className="lg:hidden" />
        </div>

        <aside className="hidden lg:block">
          <div className="sticky top-20 space-y-4">
            <Card title={giftTitle}>
              {orderItems}
              <div className="mt-4 border-t border-rule pt-4">{priceDetails}</div>
              {steps && step === 1 ? (
                <>
                  <p className="mt-5 text-center text-xs text-ink-faint" aria-live="polite">{contactProgress}</p>
                  <button type="button" className="btn-primary mt-3 w-full py-3.5 text-base" onClick={continueFromContact} disabled={!phoneOk || otpOpen || lookupPending}>Continue</button>
                </>
              ) : steps && step === 2 ? (
                <button key="aside-continue" type="button" className="btn-primary mt-5 w-full py-3.5 text-base" onClick={continueStep}>{barLabel}</button>
              ) : (
                <button key="aside-submit" type="submit" onClick={() => flushSync(() => { setUpiApp(null); setPayMode(null); })} className="btn-primary mt-5 w-full py-3.5 text-base" disabled={placing || noMethod}>
                  {placing ? <><Spinner /> {redirectingToPay ? "Opening secure payment" : "Placing your order"}</> : payLabel}
                </button>
              )}
              <Trust phone={store.supportPhone} text={theme.showTrust ? theme.trustText : null} className="mt-4" />
            </Card>
          </div>
        </aside>
      </Form>

      {/* Mobile pay bar */}
      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-rule bg-surface px-4 pt-3 lg:hidden" style={{ paddingBottom: "max(12px, env(safe-area-inset-bottom))" }}>
        <div className="flex items-center gap-3">
          <div className="min-w-0">
            <p className="num text-lg font-semibold leading-tight">{formatINR(p.total)}</p>
            {method === "partial" && advance ? <p className="text-xs font-medium text-ink-soft">{formatINR(advance)} now</p>
              : p.savings > 0 && <p className="text-xs font-medium text-good">{formatINR(p.savings)} saved</p>}
          </div>
          {steps && step === 1 ? (
            <div className="flex-1 text-right">
              <p className="mb-1 text-xs text-ink-faint" aria-live="polite">{contactProgress}</p>
              <button type="button" className="btn-primary w-full py-3.5 text-base" onClick={continueFromContact} disabled={!phoneOk || otpOpen || lookupPending}>Continue</button>
            </div>
          ) : steps && step === 2 ? (
            <button key="bar-continue" type="button" className="btn-primary flex-1 py-3.5 text-base" onClick={continueStep}>{barLabel}</button>
          ) : (
            <button key="bar-submit" type="submit" onClick={() => flushSync(() => { setUpiApp(null); setPayMode(null); })} form="checkout-form" className="btn-primary flex-1 py-3.5 text-base" disabled={placing || noMethod}>
              {placing ? <><Spinner /> {redirectingToPay ? "Opening payment" : "Placing order"}</> : barLabel}
            </button>
          )}
        </div>
      </div>

      {(redirectingToPay || upiOpening) && <PaymentOverlay name={store.name} logo={store.logoUrl} />}
      {otpOpen && (
        <OtpDialog phone={c.phone} widget={otpWidget} onClose={() => setOtpOpen(false)}
          onVerified={() => {
            verifiedPhone.current = c.phone; setOtpOpen(false);
            const f = otpFor.current;
            if (f === "start") return;
            if (f === "start_next") { afterContact(); return; }
            if (f !== "order") revealFetcher.submit({ intent: "addr_reveal", id: String(f.reveal), phone: c.phone, method }, { method: "post" });
            else setTimeout(() => formRef.current?.requestSubmit(), 0);
          }} />
      )}
    </Shell>
  );
}

function StepBar({ step, onGo }: { step: 1 | 2 | 3; onGo: (s: 1 | 2 | 3) => void }) {
  const items = [[1, "Mobile"], [2, "Address"], [3, "Payment"]] as const;
  return (
    <ol className="flex items-center gap-2 text-sm" aria-label="Checkout steps">
      {items.map(([n, label], i) => (
        <li key={n} className="flex flex-1 items-center gap-2">
          <button type="button" onClick={() => onGo(n)} disabled={n >= step} aria-current={n === step ? "step" : undefined}
            className={`flex items-center gap-2 font-medium ${n === step ? "text-ink" : n < step ? "text-brand" : "text-ink-faint"}`}>
            <span className={`num flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${n < step ? "bg-brand text-white" : n === step ? "border-2 border-brand text-brand" : "border border-rule-strong"}`}>{n < step ? "✓" : n}</span>
            {label}
          </button>
          {i < items.length - 1 && <span className={`h-px flex-1 ${n < step ? "bg-brand" : "bg-rule-strong"}`} aria-hidden />}
        </li>
      ))}
    </ol>
  );
}

function ContactLine({ phone, onChange }: { phone: string; onChange: () => void }) {
  return (
    <div className="mb-4 flex items-center justify-between gap-3 rounded-lg bg-paper px-3 py-2 text-sm">
      <span className="text-ink-soft">Mobile <b className="num text-ink">+91 {phone}</b></span>
      <button type="button" className="font-medium text-brand" onClick={onChange}>Change</button>
    </div>
  );
}

// ---------- pieces ----------

// ---------- popup (iframe) on the store's website ----------

/** True when this checkout is open as a popup inside the store's page. */
function useEmbedded() {
  const [embedded, setEmbedded] = useState(false);
  useEffect(() => {
    let inFrame = false;
    try { inFrame = window.self !== window.top; } catch { inFrame = true; }
    setEmbedded(inFrame);
  }, []);
  return embedded;
}

const tellParent = (msg: Record<string, unknown>) => {
  try { window.parent.postMessage({ source: "growpefy", ...msg }, "*"); } catch { /* not in a popup */ }
};

/** Leaves the popup: the store's page opens the URL in its own tab (payment, thank-you page). */
function goTop(url: string) {
  (window as Window & { __cxLeaving?: number }).__cxLeaving = Date.now();
  let inFrame = false;
  try { inFrame = window.self !== window.top; } catch { inFrame = true; }
  if (!inFrame) { window.location.href = url; return; }
  tellParent({ type: "navigate", url });
  // older store script that doesn't answer: try the top window, else open it here
  setTimeout(() => { try { window.top!.location.href = url; } catch { window.location.href = url; } }, 1500);
}

function closeIfEmbedded(e: React.MouseEvent) {
  let inFrame = false;
  try { inFrame = window.self !== window.top; } catch { inFrame = true; }
  if (!inFrame) return;
  e.preventDefault();
  tellParent({ type: "close" });
}

function Shell({ store, theme, children }: { store: LoaderData["store"]; theme: CheckoutTheme; children: React.ReactNode }) {
  const font = FONTS[theme.font];
  const embedded = useEmbedded();
  useEffect(() => { if (embedded) tellParent({ type: "ready" }); }, [embedded]);
  return (
    <div style={themeVars(theme, store.primaryColor) as React.CSSProperties} className="cx min-h-screen bg-paper pb-28 text-ink lg:pb-12">
      {font.google && <link rel="stylesheet" href={`https://fonts.googleapis.com/css2?family=${font.google}&display=swap`} />}
      <style>{`html{font-size:${FONT_SCALE[theme.fontScale]}px;background:${theme.bgColor}}${CX_MOTION}`}</style>
      {theme.announcement && (
        <div className="px-4 py-2 text-center text-[13px] font-medium" style={{ background: theme.announcementBg, color: theme.announcementText }}>{theme.announcement}</div>
      )}
      <header className="sticky top-0 z-20 border-b border-rule backdrop-blur" style={{ background: theme.headerBg, color: theme.headerText }}>
        <div className={`mx-auto flex max-w-6xl items-center px-4 py-3 ${theme.logoAlign === "center" ? "relative justify-center" : "justify-between"}`}>
          <a href={store.storefrontUrl} target="_top" onClick={closeIfEmbedded} className="flex min-w-0 items-center gap-2">
            {store.logoUrl
              ? <img src={store.logoUrl} alt={store.name} style={{ height: theme.logoHeight }} className="w-auto max-w-[200px] object-contain" />
              : <span className="truncate font-semibold" style={{ fontSize: Math.max(16, theme.logoHeight * 0.55) }}>{store.name}</span>}
          </a>
          {embedded ? (
            <span className={`flex items-center gap-3 ${theme.logoAlign === "center" ? "absolute right-3" : ""}`}>
              <span className="hidden items-center gap-1.5 text-xs font-medium opacity-75 sm:flex"><LockIcon /> Secure checkout</span>
              <button type="button" onClick={() => tellParent({ type: "close" })} aria-label="Close checkout"
                className="-mr-1.5 flex h-9 w-9 items-center justify-center rounded-full opacity-80 transition hover:bg-black/5 hover:opacity-100">
                <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden><path d="M6 6l12 12M18 6 6 18" /></svg>
              </button>
            </span>
          ) : (
            <span className={`flex items-center gap-1.5 text-xs font-medium opacity-75 ${theme.logoAlign === "center" ? "absolute right-4 hidden sm:flex" : ""}`}><LockIcon /> Secure checkout</span>
          )}
        </div>
      </header>
      {children}
    </div>
  );
}

function Card({ title, className = "", children }: { title: string; className?: string; children: React.ReactNode }) {
  return (
    <section className={`rounded-xl border border-rule bg-surface p-4 sm:p-5 ${className}`}>
      <h2 className="mb-4 text-[15px] font-semibold">{title}</h2>
      {children}
    </section>
  );
}

function FreeGifts({ lines, hints, otherMethod }: { lines: FreeLine[]; hints: OfferHint[]; otherMethod: string | null }) {
  if (!lines.length && !hints.length && !otherMethod) return null;
  return (
    <div className="mt-4 space-y-3">
      {lines.length > 0 && (
        <ul className="space-y-3 rounded-xl border border-dashed border-good/50 bg-good/10 p-3">
          {lines.map((l) => (
            <li key={`free-${l.variantId}`} className="flex items-center gap-3">
              <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded-lg border border-good/30 bg-surface">
                {l.image && <img src={l.image} alt="" className="h-full w-full object-cover" loading="lazy" />}
                <span className="absolute -left-1 -top-1 rounded-md bg-emerald-600 px-1 text-[10px] font-bold text-white" aria-hidden>🎁</span>
              </div>
              <div className="min-w-0 flex-1">
                <p className="line-clamp-2 text-sm font-medium text-ink">{l.title}</p>
                <p className="text-xs font-medium text-good">{l.variantTitle ? `${l.variantTitle} · ` : ""}{l.offer}{l.quantity > 1 ? ` · ×${l.quantity}` : ""}</p>
              </div>
              <div className="text-right">
                <p className="text-sm font-bold text-good">FREE</p>
                {l.comparePaise ? <s className="num text-xs text-ink-faint">{formatINR(l.comparePaise * l.quantity)}</s> : null}
              </div>
            </li>
          ))}
        </ul>
      )}
      {otherMethod && <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs font-medium text-amber-900">🎁 Pay {otherMethod} to get free gifts with this order.</p>}
      {hints.map((h) => (
        <p key={h.offer} className="rounded-lg bg-paper px-3 py-2 text-xs text-ink-soft">
          🎁 Add <b className="text-ink">{h.need} more</b> item{h.need === 1 ? "" : "s"} to get <b className="text-ink">{h.gifts}</b> free
        </p>
      ))}
    </div>
  );
}

function CartItems({ lines, rule, method, free = [] }: { lines: PricedLine[]; rule: StoreRule; method: PaymentMethod; free?: number[] }) {
  return (
    <ul className="space-y-4">
      {lines.map((l, i) => <CartLine key={l.variantId} line={l} off={lineOff(l, rule, method).label} freeUnits={free[i] ?? 0} />)}
    </ul>
  );
}

/** Mix & Match progress: "Add 1 more item to get 2 FREE" → "2 items are FREE". Deals can differ by payment method. */
function MixBanner({ rule, itemCount, saved, method }: { rule: StoreRule; itemCount: number; saved: number; method: PaymentMethod }) {
  const lm = legacyMethod(method);
  const here = rule.mix?.[lm] ?? null;
  const other = rule.mix?.[lm === "prepaid" ? "cod" : "prepaid"] ?? null;
  const otherName = lm === "prepaid" ? "Cash on Delivery" : "online";
  const m = here ?? other;
  if (!m) return null;

  // Deal only on the other payment method
  if (!here) {
    return (
      <div className="mb-4 flex items-start gap-3 rounded-xl border border-amber-300/60 bg-amber-50 px-3.5 py-3 text-amber-900">
        <span className="text-lg leading-none" aria-hidden>🛍️</span>
        <p className="text-sm"><b>{m.title}</b> is available when you pay {otherName === "online" ? "online" : "with Cash on Delivery"}. Add any {m.buyQty} items and get {m.freeQty} FREE.</p>
      </div>
    );
  }

  const need = Math.max(0, m.buyQty - itemCount);
  const pct = Math.min(100, Math.round((itemCount / m.buyQty) * 100));
  const which = m.which === "low" ? "lowest-priced" : "highest-priced";
  const better = other && other.freeQty > here.freeQty ? other : null;
  return (
    <div className={`mb-4 overflow-hidden rounded-xl border ${need ? "border-brand/30 bg-brand/[0.06]" : "border-good/40 bg-good/10"}`}>
      <div className="flex items-start gap-3 px-3.5 pt-3">
        <span className="mt-0.5 text-lg leading-none" aria-hidden>{need ? "🛍️" : "🎉"}</span>
        <div className="min-w-0 flex-1">
          <p className="text-[11px] font-bold uppercase tracking-wider text-brand">{m.title}</p>
          {need ? (
            <p className="text-sm font-medium text-ink">Add <b>{need} more item{need === 1 ? "" : "s"}</b> and get <b>{m.freeQty} item{m.freeQty === 1 ? "" : "s"} FREE</b></p>
          ) : (
            <p className="text-sm font-medium text-ink">Unlocked! Your {m.freeQty} {which} item{m.freeQty === 1 ? " is" : "s are"} <b className="text-good">FREE</b>{saved > 0 && <> · you save <b className="num text-good">{formatINR(saved)}</b></>}</p>
          )}
          <p className="mt-0.5 text-xs text-ink-faint">Mix any {m.buyQty} items. The {m.freeQty} {which} {m.freeQty === 1 ? "one is" : "ones are"} free.</p>
          {better && <p className="mt-1 text-xs font-semibold text-brand">Pay {otherName === "online" ? "online" : "with Cash on Delivery"} and get {better.freeQty} items FREE instead.</p>}
          {!need && mixBlocksPayment(m) && <p className="mt-1 text-xs font-medium text-amber-700">The {method === "prepaid" ? "online payment" : "COD"} discount doesn't apply with this deal.</p>}
          {need > 0 && here.keep === false && <p className="mt-1 text-xs text-ink-faint">The {method === "prepaid" ? "online payment" : "COD"} discount is replaced by this deal once it applies.</p>}
        </div>
      </div>
      <div className="mx-3.5 mb-3 mt-2.5 flex items-center gap-2">
        <div className="h-2 flex-1 overflow-hidden rounded-full bg-rule" role="progressbar" aria-valuemin={0} aria-valuemax={m.buyQty} aria-valuenow={Math.min(itemCount, m.buyQty)} aria-label="Items towards the deal">
          <div className={`h-full rounded-full transition-all ${need ? "bg-brand" : "bg-good"}`} style={{ width: `${pct}%` }} />
        </div>
        <span className="num text-xs font-semibold text-ink-soft">{Math.min(itemCount, m.buyQty)}/{m.buyQty}</span>
      </div>
    </div>
  );
}

function CartLine({ line, off, freeUnits = 0 }: { line: PricedLine; off: string | null; freeUnits?: number }) {
  const f = useFetcher();
  const busy = f.state !== "idle";
  const pending = f.formData?.get("quantity");
  const qty = pending != null ? Number(pending) : line.quantity;
  const setQty = (q: number) => f.submit({ intent: "cart", op: "set", variantId: line.variantId, quantity: String(q) }, { method: "post" });
  return (
    <li className={`flex gap-3 transition-opacity ${busy ? "opacity-60" : ""}`}>
      <div className="h-16 w-16 shrink-0 overflow-hidden rounded-lg border border-rule bg-paper">
        {line.image && <img src={line.image} alt="" className="h-full w-full object-cover" loading="lazy" />}
      </div>
      <div className="min-w-0 flex-1">
        <p className="line-clamp-2 text-sm font-medium">{line.title}</p>
        {line.variantTitle && <p className="text-xs text-ink-faint">{line.variantTitle}</p>}
        <div className="mt-2 flex items-center gap-3">
          <div className="inline-flex items-center rounded-lg border border-rule-strong">
            <button type="button" className="h-8 w-8 text-lg leading-none text-ink-soft hover:text-ink disabled:opacity-40" onClick={() => setQty(qty - 1)} disabled={busy} aria-label={qty <= 1 ? `Remove ${line.title}` : "Decrease quantity"}>−</button>
            <span className="num w-8 text-center text-sm font-medium" aria-live="polite">{qty}</span>
            <button type="button" className="h-8 w-8 text-lg leading-none text-ink-soft hover:text-ink disabled:opacity-40" onClick={() => setQty(qty + 1)} disabled={busy || qty >= MAX_QTY} aria-label="Increase quantity">+</button>
          </div>
          <button type="button" className="text-xs text-ink-faint underline-offset-2 hover:text-bad hover:underline" onClick={() => setQty(0)} disabled={busy}>Remove</button>
        </div>
      </div>
      <div className="text-right">
        <p className="num text-sm font-semibold">{formatINR(line.pricePaise * line.quantity)}</p>
        {line.comparePaise && <s className="num text-xs text-ink-faint">{formatINR(line.comparePaise * line.quantity)}</s>}
        {freeUnits > 0
          ? <p className="ml-auto mt-0.5 block w-fit rounded bg-good px-1.5 py-px text-[10px] font-bold text-white">{freeUnits === line.quantity ? "FREE" : `${freeUnits} FREE`}</p>
          : off && <p className="text-[11px] font-medium text-good">{off}</p>}
      </div>
    </li>
  );
}

function Upsell({ items, rule, title, bare }: { items: LoaderData["upsell"]; rule: StoreRule; title?: string; bare?: boolean }) {
  return (
    <div className={bare ? "" : "mt-5 border-t border-rule pt-4"}>
      {!bare && <h3 className="mb-3 text-sm font-semibold">{title}</h3>}
      <ul className="-mx-4 flex snap-x scroll-px-4 gap-3 overflow-x-auto px-4 pb-1 sm:-mx-5 sm:scroll-px-5 sm:px-5">
        {items.map((u) => <UpsellCard key={u.productId} item={u} rule={rule} />)}
      </ul>
    </div>
  );
}

function UpsellCard({ item, rule }: { item: LoaderData["upsell"][number]; rule: StoreRule }) {
  const f = useFetcher();
  const [variantId, setVariantId] = useState(item.variants[0]?.id ?? "");
  const v = item.variants.find((x) => x.id === variantId) ?? item.variants[0];
  if (!v) return null;
  const pct = lineOff({ productId: item.productId, pricePaise: v.pricePaise }, rule, "prepaid").unit;
  const online = v.pricePaise - pct;
  const busy = f.state !== "idle";
  return (
    <li className="w-[118px] shrink-0 snap-start">
      <div className="aspect-square overflow-hidden rounded-lg border border-rule bg-paper">
        {item.image && <img src={item.image} alt="" className="h-full w-full object-cover" loading="lazy" />}
      </div>
      <p className="mt-1.5 line-clamp-2 min-h-[2rem] text-[11px] font-medium">{item.title}</p>
      {item.variants.length > 1 && (
        <select className="input mt-1 px-2 py-1 text-xs" value={variantId} onChange={(e) => setVariantId(e.target.value)} aria-label={`Option for ${item.title}`}>
          {item.variants.map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}
        </select>
      )}
      <p className="mt-1 text-xs">
        <span className="num font-semibold">{formatINR(pct > 0 ? online : v.pricePaise)}</span>{" "}
        {pct > 0 ? <s className="num text-ink-faint">{formatINR(v.pricePaise)}</s> : v.comparePaise && <s className="num text-ink-faint">{formatINR(v.comparePaise)}</s>}
      </p>
      {pct > 0 && <p className="text-[11px] text-good">when you pay online</p>}
      <button type="button" className="btn-secondary mt-1.5 w-full py-1 text-[11px]" disabled={busy}
        onClick={() => f.submit({ intent: "cart", op: "add", variantId: v.id }, { method: "post" })}>
        {busy ? <Spinner className="h-3.5 w-3.5" /> : "Add"}
      </button>
    </li>
  );
}

type P = ReturnType<typeof computePricing> & { itemsTotal: number; shipping: number; shippingName: string; freeAbove: number | null; tip?: number };

function PriceDetails({ p, method, coupon, hasOffers, giftWorth = 0, advance }: { p: P; method: PaymentMethod; coupon: CouponRule | null; hasOffers: boolean; giftWorth?: number; advance?: number | null }) {
  const methodName = method === "prepaid" ? "Online payment" : method === "partial" ? "Partial COD" : "COD";
  return (
    <dl className="space-y-2 text-sm">
      <Row label="Item total" value={formatINR(p.subtotal)} />
      {p.mixDiscount > 0 && <Row label="Mix & Match free items" value={`−${formatINR(p.mixDiscount)}`} green />}
      {giftWorth > 0 && <Row label={`Free gifts (worth ${formatINR(giftWorth)})`} value="FREE" green />}
      {p.mrpTotal > p.subtotal && <Row label="You already save on MRP" value={formatINR(p.mrpTotal - p.subtotal)} muted />}
      {p.paymentDiscount > 0 && <Row label={`${methodName} discount${p.paymentDiscountPct ? ` (${p.paymentDiscountPct}%)` : ""}`} value={`−${formatINR(p.paymentDiscount)}`} green />}
      {p.couponApplied && coupon && <Row label={`Coupon ${coupon.code}`} value={`−${formatINR(p.couponDiscount)}`} green />}
      {p.paymentFee > 0 && <Row label={`${methodName} charges`} value={formatINR(p.paymentFee)} />}
      {(p.tip ?? 0) > 0 && <Row label="Tip" value={formatINR(p.tip ?? 0)} />}
      {p.shippingName === "Takeaway" || p.shippingName === "Dine-in" || p.shippingName === DIGITAL_SHIP.name
        ? <Row label={p.shippingName} value="No delivery charge" />
        : <Row label={p.shipping > 0 ? p.shippingName : "Delivery"} value={p.shipping > 0 ? formatINR(p.shipping) : "Free"} green={p.shipping === 0} />}
      {p.shipping > 0 && p.freeAbove && <p className="text-xs font-medium text-good">Free delivery on orders above {formatINR(p.freeAbove)}</p>}
      <div className="flex items-baseline justify-between border-t border-rule pt-3">
        <dt className="font-semibold">To pay</dt>
        <dd className="text-right">
          {p.mrpTotal > p.total && <s className="num mr-2 text-xs text-ink-faint">{formatINR(p.mrpTotal)}</s>}
          <span className="num text-xl font-semibold">{formatINR(p.total)}</span>
        </dd>
      </div>
      {method === "partial" && advance != null && (
        <div className="space-y-1 rounded-lg bg-paper px-3 py-2">
          <Row label="Pay now (online)" value={formatINR(advance)} />
          <Row label="Pay on delivery (cash)" value={formatINR(p.total - advance)} />
        </div>
      )}
      {method !== "cod" && hasOffers && <p className="text-xs text-ink-faint">Eligible bank offers are applied on the payment page.</p>}
    </dl>
  );
}

function Row({ label, value, green, muted }: { label: string; value: string; green?: boolean; muted?: boolean }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className={muted ? "text-ink-faint" : "text-ink-soft"}>{label}</dt>
      <dd className={`num ${green ? "font-medium text-good" : muted ? "text-ink-faint" : "font-medium"}`}>{value}</dd>
    </div>
  );
}

const Chevron = () => <svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4 shrink-0 text-ink-soft" fill="none" stroke="currentColor" strokeWidth="2"><path strokeLinecap="round" strokeLinejoin="round" d="m7.5 4.5 5.5 5.5-5.5 5.5" /></svg>;

function PayOption({ selected, onSelect, title, subtitle, badge, amount, note, highlight, disabled, alert }: {
  selected: boolean; onSelect: () => void; title: string; subtitle: string; badge: string | null; amount: number; note?: React.ReactNode; highlight?: boolean; disabled?: boolean; alert?: string;
}) {
  return (
    <button type="button" role="radio" aria-checked={selected} aria-disabled={disabled || undefined} onClick={onSelect}
      className={`flex w-full items-start gap-3 rounded-xl border-2 p-4 text-left transition ${disabled ? "cursor-not-allowed border-rule bg-paper opacity-80" : selected ? "border-brand bg-brand/[0.04]" : "border-rule hover:border-rule-strong"}`}>
      <span className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 ${selected && !disabled ? "border-brand" : "border-rule-strong"}`}>
        {selected && !disabled && <span className="h-2.5 w-2.5 rounded-full bg-brand" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-semibold">{title}</span>
          {badge && <span className={`rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${highlight ? "bg-good text-white" : "bg-amber-100 text-amber-900"}`}>{badge}</span>}
        </span>
        <span className={`mt-0.5 block text-xs ${disabled ? "text-warn" : "text-ink-soft"}`}>{subtitle}</span>
        {alert && <span className="mt-1 block max-w-full truncate text-xs text-red-700" title={alert}>{alert}</span>}
        {note && <span className="mt-1 block text-xs font-medium text-good">{note}</span>}
      </span>
      {!disabled && <span className="num shrink-0 text-right text-base font-semibold">{formatINR(amount)}</span>}
    </button>
  );
}

function Field({ label, error, className = "", children }: { label: string; error?: string; className?: string; children: React.ReactNode }) {
  return (
    <label className={`block ${className}`}>
      <span className="label">{label}</span>
      {children}
      {error && <span className="error-text">{error}</span>}
    </label>
  );
}

function Trust({ phone, text, className = "" }: { phone: string | null; text: string | null; className?: string }) {
  return (
    <div className={`space-y-1 text-center text-xs text-ink-faint ${className}`}>
      <div className="flex items-center justify-center gap-5 text-black" aria-label="Checkout trust information">
        <span className="inline-flex items-center gap-1"><LockIcon /><span>Secure checkout</span></span>
        {phone && <span className="inline-flex items-center gap-1"><svg aria-hidden="true" viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.8"><path strokeLinecap="round" strokeLinejoin="round" d="M4 5a2 2 0 0 1 2-2h2l2 5-2 1.5a14 14 0 0 0 6.5 6.5L16 14l5 2v2a2 2 0 0 1-2 2A17 17 0 0 1 4 5Z" /></svg><span>Order support</span></span>}
      </div>
      {text && <p className="flex items-center justify-center gap-1.5"><LockIcon /> {text}</p>}
      {phone && <p>Need help? Call <a className="underline" href={`tel:${phone}`}>{phone}</a></p>}
    </div>
  );
}

function OtpDialog({ phone, widget, onClose, onVerified }: { phone: string; widget: WidgetConfig | null; onClose: () => void; onVerified: () => void }) {
  const send = useFetcher<{ ok: boolean; error?: string; resendIn?: number; left?: number }>();
  const verify = useFetcher<{ ok: boolean; error?: string }>();
  const sent = useFetcher<{ ok: boolean; left?: number }>();
  const [left, setLeft] = useState<number | null>(null); // OTPs this number can still get (1 + 2 resends)
  const [code, setCode] = useState("");
  const [wait, setWait] = useState(0);
  // MSG91 widget mode: the browser sends and checks the OTP, our server confirms the token
  const [w, setW] = useState<{ reqId: string | null; busy: "send" | "verify" | null; error: string | null }>({ reqId: null, busy: null, error: null });
  const input = useRef<HTMLInputElement>(null);
  const len = codeLength(widget);
  const track = (e: string, d?: Record<string, unknown>) => { try { (window as Window & { __cx?: (e: string, d?: Record<string, unknown>) => void }).__cx?.(e, d); } catch { /* diagnostics only */ } };
  const opened = useRef(Date.now());
  const token = useRef<string | null>(null); // MSG91 token from a code that was already accepted
  const relay = useRef(false); // MSG91 blocked the widget for this network: our server sends and checks the OTP
  const post = <T,>(body: Record<string, string>) => {
    const f = new FormData(); for (const [k, v] of Object.entries(body)) f.set(k, v);
    return fetch(`${location.pathname}?_data=${encodeURIComponent("routes/c.$sessionId")}`, { method: "POST", body: f }).then((r) => r.json() as Promise<T>);
  };
  useEffect(() => { track("otp_open", { widget: Boolean(widget) }); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const sendOtp = () => {
    if (!widget) { send.submit({ intent: "otp_send", phone }, { method: "post" }); return; }
    setW((x) => ({ ...x, busy: "send", error: null }));
    post<{ ok: boolean; left: number; error: string | null }>({ intent: "otp_widget_allow", phone })
      .catch(() => ({ ok: true, left: 1, error: null })) // never block the customer on a network hiccup
      .then((a) => {
        if (!a.ok) { setLeft(0); setW((x) => ({ ...x, busy: null, error: a.error ?? "OTP limit reached." })); return Promise.reject(null); }
        if (relay.current) return relaySend(w.reqId).then((id) => ({ id, viaRelay: true }));
        const viaWidget = w.reqId ? widgetRetry(widget, w.reqId).then(() => w.reqId!, () => widgetSend(widget, phone)) : widgetSend(widget, phone);
        return viaWidget.then((id) => ({ id, viaRelay: false }), (e: Error) => {
          // The widget couldn't send (blocked network, script didn't load, MSG91 error): our server sends instead,
          // and if MSG91 can't send at all the customer goes on without OTP (order tagged)
          track("otp_error", { stage: "send", m: e.message.slice(0, 120) });
          relay.current = true;
          return relaySend(null).then((id) => ({ id, viaRelay: true }));
        });
      })
      .then(({ id, viaRelay }) => {
        token.current = null; setW({ reqId: id, busy: null, error: null }); setWait(30); track("otp_sent", { widget: true, relay: viaRelay });
        if (!viaRelay) sent.submit({ intent: "otp_widget_sent", phone }, { method: "post" }); // the server already counted a relayed send
      })
      .catch((e: Error | null) => { if (!e) return; track("otp_error", { stage: "send", m: e.message.slice(0, 120) }); setW((x) => ({ ...x, busy: null, error: e.message })); });
  };
  /** Server relay send: resolves with MSG91's request id; if MSG91 can't reach the number at all, the checkout goes on without OTP. */
  const relaySend = (reqId: string | null) =>
    post<{ ok: boolean; reqId?: string; skipped?: boolean; left?: number; error?: string }>({ intent: "otp_relay_send", phone, reqId: reqId ?? "" }).then((r) => {
      if (typeof r.left === "number") setLeft(r.left);
      if (r.ok && r.skipped) { track("otp_skipped"); setW((x) => ({ ...x, busy: null })); onVerified(); return Promise.reject(null); }
      if (!r.ok || !r.reqId) return Promise.reject(new Error(r.error ?? "Couldn't send the OTP. Please try again."));
      return r.reqId;
    }, () => Promise.reject(new Error("Connection lost. Please try again.")));
  const relayVerify = (v: string) => {
    setW((x) => ({ ...x, busy: "verify", error: null }));
    post<{ ok: boolean; error?: string }>({ intent: "otp_relay_verify", phone, reqId: w.reqId ?? "", code: v })
      .then((r) => {
        setW((x) => ({ ...x, busy: null, error: r.ok ? null : (r.error ?? "Couldn't confirm the OTP. Please try again.") }));
        if (r.ok) { track("otp_verified", { secs: Math.round((Date.now() - opened.current) / 1000), relay: true }); onVerified(); }
        else track("otp_error", { stage: "verify", m: String(r.error ?? "").slice(0, 120) });
      }, () => setW((x) => ({ ...x, busy: null, error: "Connection lost. Please try again." })));
  };
  useEffect(() => { if (typeof sent.data?.left === "number") setLeft(sent.data.left); }, [sent.data]);
  useEffect(() => { if (send.data && typeof send.data.left === "number") setLeft(send.data.left); }, [send.data]);
  useEffect(() => { sendOtp(); input.current?.focus(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
  useEffect(() => { if (send.data?.resendIn) setWait(send.data.resendIn); }, [send.data]);
  useEffect(() => { if (wait <= 0) return; const t = setTimeout(() => setWait((x) => x - 1), 1000); return () => clearTimeout(t); }, [wait]);
  useEffect(() => {
    if (verify.data?.ok) { track("otp_verified", { secs: Math.round((Date.now() - opened.current) / 1000) }); onVerified(); }
    else if (verify.data && !verify.data.ok) { if (/different number|resend/i.test(String(verify.data.error ?? ""))) token.current = null; track("otp_error", { stage: "verify", m: String(verify.data.error ?? "").slice(0, 120) }); }
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [verify.data]);
  useEffect(() => { if (send.data) track(send.data.ok ? "otp_sent" : "otp_error", send.data.ok ? { widget: false } : { stage: "send", m: String(send.data.error ?? "").slice(0, 120) }); }, [send.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const submit = (v = code) => {
    if (v.length !== len) return;
    if (verify.state !== "idle" || w.busy) return; // no double taps (auto-submit + button)
    if (!widget) { verify.submit({ intent: "otp_verify", phone, code: v }, { method: "post" }); return; }
    if (!w.reqId) return;
    if (relay.current) { relayVerify(v); return; }
    // MSG91 already accepted this number's code: send that token again instead of verifying twice ("otp already verified")
    if (token.current) { verify.submit({ intent: "otp_widget", phone, token: token.current }, { method: "post" }); return; }
    setW((x) => ({ ...x, busy: "verify", error: null }));
    widgetVerify(widget, v, w.reqId, phone)
      .then((t) => { token.current = t; setW((x) => ({ ...x, busy: null })); verify.submit({ intent: "otp_widget", phone, token: t }, { method: "post" }); })
      .catch((e: Error) => {
        track("otp_error", { stage: "verify", m: e.message.slice(0, 120) });
        // Verified already in an earlier try (or by the phone's auto-fill): a fresh code gets the customer through
        if (/already verif/i.test(e.message)) {
          // MSG91 accepted this code before (auto-fill, double tap or a lost reply): don't make the customer start over
          setW((x) => ({ ...x, busy: "verify" }));
          post<{ ok: boolean; error?: string }>({ intent: "otp_widget_already", phone })
            .then((r) => {
              if (r.ok) { setW((x) => ({ ...x, busy: null, error: null })); track("otp_verified", { secs: Math.round((Date.now() - opened.current) / 1000), already: true }); onVerified(); }
              else { setW((x) => ({ ...x, busy: null, error: r.error ?? "Please tap Resend OTP and enter the new code." })); setWait(0); }
            }, () => { setW((x) => ({ ...x, busy: null, error: "Connection lost. Please try again." })); });
          return;
        }
        // A wrong code or too many tries: the customer fixes it
        if (/isn't right|invalid|incorrect|wrong|mismatch|expire|limit|exceed|attempt/i.test(e.message)) {
          setW((x) => ({ ...x, busy: null, error: /expire|limit|exceed|attempt/i.test(e.message) ? "This OTP can't be used any more. Tap Resend OTP and enter the new code." : "That OTP isn't right. Check and try again." }));
          if (/expire|limit|exceed|attempt/i.test(e.message)) setWait(0);
          return;
        }
        // Anything else is on MSG91's side (blocked network, script didn't load, timeout): our server checks the same code
        relay.current = true; setW((x) => ({ ...x, busy: null })); relayVerify(v);
      });
  };
  const error = w.error ?? (verify.data && !verify.data.ok ? verify.data.error : send.data && !send.data.ok && !send.data.resendIn ? send.data.error : null);
  const sending = send.state !== "idle" || w.busy === "send";
  const verifying = verify.state !== "idle" || w.busy === "verify";
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-labelledby="otp-title">
      <div className="w-full max-w-sm animate-fadein rounded-t-2xl bg-surface p-6 shadow-lift sm:rounded-2xl">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id="otp-title" className="text-lg font-semibold">Verify your mobile number</h2>
            <p className="mt-1 text-sm text-ink-soft">{sending ? `Sending a ${len}-digit code to` : `Enter the ${len}-digit code sent to`} <b className="num text-ink">+91 {phone}</b></p>
          </div>
          <button type="button" onClick={() => { track("otp_close", { secs: Math.round((Date.now() - opened.current) / 1000) }); onClose(); }} className="rounded-lg p-1 text-ink-faint hover:text-ink" aria-label="Close">✕</button>
        </div>
        <input ref={input} value={code} inputMode="numeric" autoComplete="one-time-code" maxLength={len} aria-label="OTP"
          onChange={(e) => { const v = e.target.value.replace(/\D/g, "").slice(0, len); setCode(v); if (v.length === len) submit(v); }}
          className="input num mt-5 text-center text-2xl font-semibold tracking-[0.5em]" placeholder={"•".repeat(len)} />
        {error && <p className="mt-2 text-sm font-medium text-bad" role="alert">{error}</p>}
        <button type="button" onClick={() => submit()} disabled={code.length !== len || verifying} className="btn-primary mt-4 w-full py-3">
          {verifying ? <><Spinner /> Verifying</> : "Verify and continue"}
        </button>
        <div className="mt-4 flex items-center justify-between text-sm">
          <button type="button" onClick={onClose} className="text-ink-soft hover:text-ink">Change number</button>
          {left === 0 ? (
            <span className="text-[13px] text-ink-faint">No more resends</span>
          ) : (
            <button type="button" disabled={wait > 0 || sending} onClick={() => { setCode(""); sendOtp(); }} className="font-medium text-brand disabled:text-ink-faint">
              {wait > 0 ? `Resend in ${wait}s` : `Resend OTP${left != null ? ` (${left} left)` : ""}`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function SavedAddresses({ list, selected, showAll, setShowAll, onPick, onEdit, onAddNew, revealing, requireOtp, className = "" }: {
  list: SavedAddressPreview[]; selected: number; showAll: boolean; setShowAll: (v: boolean) => void;
  onPick: (a: SavedAddressPreview) => void; onEdit: (id: number) => void; onAddNew: () => void; revealing: boolean; requireOtp: boolean; className?: string;
}) {
  const current = list.find((a) => a.id === selected) ?? list[0];
  const stateName = (code: string) => INDIAN_STATES.find((s) => s.code === code)?.name ?? code;
  const Box = ({ a, active, onClick, action }: { a: SavedAddressPreview; active: boolean; onClick?: () => void; action?: React.ReactNode }) => (
    <div className={`rounded-xl border px-4 py-3 text-sm transition ${active ? "border-brand bg-brand/5 ring-1 ring-brand" : "border-rule-strong"}`}>
      <div className="flex items-start gap-3">
        <button type="button" role={onClick ? "radio" : undefined} aria-checked={onClick ? active : undefined} onClick={onClick}
          className={`flex min-w-0 flex-1 items-start gap-3 text-left ${onClick ? "cursor-pointer" : "cursor-default"}`}>
          <span aria-hidden className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-2 ${active ? "border-brand" : "border-rule-strong"}`}>{active && <span className="h-2 w-2 rounded-full bg-brand" />}</span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2 font-semibold">{a.name}<span className="rounded-full bg-paper-sunk px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-ink-soft">{a.label === "work" ? "Work" : "Home"}</span></span>
            <span className="mt-0.5 block break-words text-ink-soft">{a.line}</span>
            <span className="block text-ink-soft">{a.city}, {stateName(a.state)} – <span className="num">{a.pincode}</span></span>
          </span>
        </button>
        {action}
      </div>
    </div>
  );
  return (
    <div className={className}>
      {showAll ? (
        <div>
          <p className="mb-2 text-sm font-semibold">Choose a saved address</p>
          <div className="space-y-2" role="radiogroup" aria-label="Saved addresses">
            {list.map((a) => <Box key={a.id} a={a} active={a.id === current.id} onClick={() => onPick(a)} action={
              <button type="button" className="shrink-0 text-sm font-semibold text-brand disabled:text-ink-faint" disabled={revealing} onClick={() => onEdit(a.id)}>{revealing ? "Opening…" : "Edit"}</button>
            } />)}
          </div>
          <button type="button" className="mt-3 text-sm font-semibold text-brand" onClick={onAddNew}>+ Add new address</button>
        </div>
      ) : (
        <>
          <p className="mb-2 text-sm font-semibold">Deliver to this saved address</p>
          <Box a={current} active action={<button type="button" className="shrink-0 text-sm font-semibold text-brand" onClick={() => setShowAll(true)}>{list.length > 1 ? `Change (${list.length})` : "Change"}</button>} />
          <div className="mt-2 flex items-center gap-4">
            <button type="button" className="text-sm font-medium text-brand disabled:text-ink-faint" disabled={revealing} onClick={() => onEdit(current.id)}>{revealing ? "Opening…" : "Edit address"}</button>
            <button type="button" className="text-sm font-medium text-brand" onClick={onAddNew}>+ Add new address</button>
          </div>
        </>
      )}
      {requireOtp && <p className="mt-2 text-xs text-ink-faint">We’ll verify your number before placing this COD order.</p>}
    </div>
  );
}

function PaymentOverlay({ name, logo }: { name: string; logo: string | null }) {
  return (
    <div className="fixed inset-0 z-50 flex animate-fadein flex-col items-center justify-center bg-surface/95 px-6 text-center" role="status" aria-live="polite">
      {logo ? <img src={logo} alt={name} className="mb-6 h-9 w-auto max-w-[160px] object-contain" /> : <p className="mb-6 text-lg font-semibold">{name}</p>}
      <BrandLoader className="h-16 w-16" label="Opening payment" />
      <p className="mt-4 font-medium">Opening secure payment</p>
      <p className="mt-1 text-sm text-ink-soft">Don't close this page or press back.</p>
    </div>
  );
}

// ---------- checkout motion (respects reduced-motion via the global rule) ----------
const CX_MOTION = `
@keyframes cxpop{0%{transform:scale(.9);opacity:0}60%{transform:scale(1.03);opacity:1}100%{transform:scale(1)}}
.cx-pop{animation:cxpop .45s cubic-bezier(.2,.8,.2,1) both}
@keyframes cxtick{0%{transform:scale(0)}70%{transform:scale(1.25)}100%{transform:scale(1)}}
.cx-tick{animation:cxtick .35s ease-out both}
@keyframes cxconf{0%{transform:translate(0,0) rotate(0);opacity:1}100%{transform:translate(var(--x),var(--y)) rotate(var(--r));opacity:0}}
.cx-conf i{position:absolute;left:50%;top:34px;width:7px;height:11px;border-radius:2px;animation:cxconf 1.1s cubic-bezier(.15,.7,.3,1) forwards}
@keyframes cxsheet{from{transform:translateY(24px);opacity:0}to{transform:none;opacity:1}}
.cx-sheet{animation:cxsheet .25s ease-out both}
`;

/** Little burst of confetti when a coupon is applied. */
function Confetti() {
  const colors = ["#10b981", "#f59e0b", "#3b82f6", "#ef4444", "#8b5cf6", "#ec4899"];
  const bits = Array.from({ length: 22 }, (_, i) => {
    const a = (i / 22) * Math.PI * 2;
    const d = 70 + (i % 5) * 18;
    return { x: Math.cos(a) * d * 1.6, y: Math.sin(a) * d - 30, r: (i * 47) % 360, c: colors[i % colors.length], delay: (i % 4) * 25 };
  });
  return (
    <div className="cx-conf pointer-events-none absolute inset-0" aria-hidden>
      {bits.map((b, i) => <i key={i} style={{ background: b.c, animationDelay: `${b.delay}ms`, ["--x" as string]: `${b.x}px`, ["--y" as string]: `${b.y}px`, ["--r" as string]: `${b.r}deg` }} />)}
    </div>
  );
}

/** Bottom sheet on phones, centred dialog on desktop. */
function CouponSheet({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", k);
    const o = document.body.style.overflow; document.body.style.overflow = "hidden";
    return () => { document.removeEventListener("keydown", k); document.body.style.overflow = o; };
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center sm:p-4" onClick={onClose} role="dialog" aria-modal="true" aria-label="Available coupons">
      <div className="cx-sheet max-h-[80vh] w-full overflow-y-auto rounded-t-3xl bg-surface p-5 pb-8 shadow-2xl sm:max-w-md sm:rounded-3xl sm:pb-5" onClick={(e) => e.stopPropagation()}>
        <div className="mx-auto mb-3 h-1.5 w-10 rounded-full bg-rule-strong sm:hidden" aria-hidden />
        <div className="mb-4 flex items-center justify-between">
          <p className="text-base font-semibold">Available coupons</p>
          <button type="button" onClick={onClose} aria-label="Close" className="flex h-8 w-8 items-center justify-center rounded-full hover:bg-paper-sunk">
            <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M6 6l12 12M18 6 6 18" /></svg>
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

/** Big mobile-number box: +91 with a flag, large digits, a tick when the number is valid. */
function PhoneBox({ name, value, onChange, valid, invalid, autoFocus, onEnter }: {
  name?: string; value: string; onChange: (e: React.ChangeEvent<HTMLInputElement>) => void; valid: boolean; invalid?: boolean; autoFocus?: boolean; onEnter?: () => void;
}) {
  return (
    <div className={`flex h-14 items-center rounded-2xl border-2 bg-surface transition focus-within:border-brand focus-within:ring-4 focus-within:ring-brand/10 ${invalid ? "border-red-300" : valid ? "border-emerald-400" : "border-rule-strong"}`}>
      <span className="flex items-center gap-2 pl-4 pr-3 text-[16px] font-semibold">
        <svg viewBox="0 0 30 20" className="h-[14px] w-[21px] overflow-hidden rounded-[3px] shadow-sm" aria-hidden>
          <rect width="30" height="20" fill="#fff" /><rect width="30" height="6.67" fill="#FF9933" /><rect y="13.33" width="30" height="6.67" fill="#138808" />
          <circle cx="15" cy="10" r="2.6" fill="none" stroke="#000080" strokeWidth=".8" />
        </svg>
        +91
      </span>
      <span className="h-6 w-px bg-rule-strong" aria-hidden />
      <input name={name} type="tel" inputMode="numeric" autoComplete="tel-national" maxLength={10} required autoFocus={autoFocus}
        className="num h-full min-w-0 flex-1 bg-transparent px-3 text-[18px] font-semibold tracking-[0.12em] outline-none placeholder:text-[15px] placeholder:font-normal placeholder:tracking-normal placeholder:text-ink-faint"
        placeholder="Mobile number" value={value} onChange={onChange} aria-label="Mobile number" aria-invalid={invalid || undefined}
        onKeyDown={(e) => { if (onEnter && e.key === "Enter") { e.preventDefault(); onEnter(); } }} />
      {valid && <span className="cx-tick mr-4 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-white"><CheckIcon small /></span>}
    </div>
  );
}

const ico = (d: React.ReactNode, size = 18) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{d}</svg>
);
function CheckIcon({ small }: { small?: boolean }) { return ico(<path d="m5 12.5 4.5 4.5L19 7.5" />, small ? 14 : 18); }
function HomeIcon() { return ico(<><path d="M3 11 12 4l9 7" /><path d="M5 10v10h14V10" /></>, 16); }
function WorkIcon() { return ico(<><rect x="3" y="7" width="18" height="13" rx="2" /><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></>, 16); }
function TagIcon() { return ico(<><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z" /><circle cx="7.5" cy="7.5" r="1.5" /></>); }
function CouponIcon() { return ico(<><path d="M3 8a2 2 0 0 0 0 4 2 2 0 0 1 0 4v2h18v-2a2 2 0 0 1 0-4 2 2 0 0 0 0-4V6H3z" /><path d="M14 6v12" strokeDasharray="2 2" /></>, 16); }

function LockIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden>
      <rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  );
}
