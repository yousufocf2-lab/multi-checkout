// WhatsApp around checkouts that didn't become orders (Growpefy's number):
// - gp_order_permission: an order made in place of a routed one (stand-in) asks the customer to confirm it
//   (Confirm / Cancel: the usual gp:confirm / gp:cancel buttons).
// - gp_cart_recover: abandoned checkout, "Place order" / "Cancel order". Place order makes the order at once when the
//   checkout has name, phone and full address; otherwise Wai asks for what's missing, one thing at a time, then places it.
import { and, eq, sql } from "drizzle-orm";
import { checkoutSessions, db, orders, stores, waConversations, type Order, type OrderCustomer, type OrderLine, type Store } from "~/db.server";
import { codEligibility, codBlockedMessage } from "./cod.server";
import { formatINR } from "./pricing";
import { logOutbound } from "./inbox.server";
import { finalizeOrder, newOrderId } from "./orders.server";
import { guessStateFromPincode } from "./pincode";
import { messaging, sendWhatsappText, waApproved } from "./rto.server";
import { stateCodeFromName } from "./states";
import { linkedCodBlocked } from "./store-connect.server";
import { chargeUsage } from "./wallet.server";
import { GP_LANG, GP_T, gpTemplateApproved } from "./wa-gp-templates.server";
import { waImageUrl } from "./wa-img";
import { addressFromPin } from "./pin-address.server";
import { ownReply, ownTemplate, sendOwnTemplate, withoutStoreName } from "./store-wa.server";

export const RECOVERED_TAG = "Abandoned recovered by WhatsApp";
type Session = typeof checkoutSessions.$inferSelect;

const digits = (v: unknown) => String(v ?? "").replace(/\D/g, "").slice(-10);
const t = (v: unknown, max = 200) => ({ type: "text", text: String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max) || "-" });
const productOf = (lines: { title: string }[]) => {
  const first = (lines[0]?.title ?? "your order").split("|")[0].trim().slice(0, 60);
  return lines.length > 1 ? `${first} + ${lines.length - 1} more` : first;
};

/** What a checkout still needs before it can be an order. */
export function missingFields(c: Partial<OrderCustomer> | null | undefined) {
  const out: ("name" | "address" | "pincode" | "city" | "state")[] = [];
  if (!String(c?.firstName ?? "").trim()) out.push("name");
  if (String(c?.address1 ?? "").trim().length < 6) out.push("address");
  if (!/^[1-9]\d{5}$/.test(String(c?.pincode ?? "").trim())) out.push("pincode");
  if (!String(c?.city ?? "").trim()) out.push("city");
  if (!String(c?.state ?? "").trim()) out.push("state");
  return out;
}

/** Order lines and money of a checkout (its cart as the customer left it). */
export function linesOf(s: Session) {
  const lines: OrderLine[] = (s.cartSnapshot ?? []).map((l, i) => ({
    variantId: s.items[i]?.variantId ?? "", title: l.title, variantTitle: l.variantTitle, image: l.image,
    quantity: Math.max(1, l.quantity || 1), pricePaise: l.pricePaise, comparePaise: null,
  })).filter((l) => l.variantId && l.pricePaise > 0);
  return { lines, subtotal: lines.reduce((a, l) => a + l.pricePaise * l.quantity, 0) };
}

export function customerOf(s: Session): OrderCustomer {
  const c = s.customer ?? {};
  return { firstName: String(c.firstName ?? "").trim(), lastName: String(c.lastName ?? "").trim(), phone: digits(c.phone), email: String(c.email ?? ""), address1: String(c.address1 ?? "").trim(), address2: String(c.address2 ?? "").trim(), city: String(c.city ?? "").trim(), state: String(c.state ?? "").trim(), pincode: String(c.pincode ?? "").trim() };
}

async function send(phone: string, template: unknown) {
  const m = await messaging();
  if (!m.waPhoneNumberId || !m.waToken) return { error: "WhatsApp isn't set up" } as const;
  const res = await fetch(`https://graph.facebook.com/v21.0/${m.waPhoneNumberId}/messages`, {
    method: "POST", headers: { Authorization: `Bearer ${m.waToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to: `91${phone}`, type: "template", template }), signal: AbortSignal.timeout(10_000),
  });
  const j = (await res.json().catch(() => ({}))) as { messages?: { id: string }[]; error?: { message?: string } };
  return res.ok && j.messages?.length ? { id: j.messages[0].id } as const : { error: j.error?.message ?? `Meta error ${res.status}` } as const;
}

// ---------------- stand-in: ask for permission ----------------

/** The order made in place of a routed one asks its customer to confirm. Never throws. */
export async function sendPermissionAsk(store: Store, o: Order) {
  try {
    if (!store.confirmEnabled || !store.confirmWhatsapp) return;
    const own = await ownTemplate(store, "permission");
    if (!own && !waApproved(store)) return;
    if (!own && !(await gpTemplateApproved(GP_T.permission))) { console.log(`[permission] template not approved yet, order ${o.id}`); return; }
    const phone = digits(o.customer.phone);
    if (!/^[6-9]\d{9}$/.test(phone)) return;
    const img = waImageUrl(o.items[0]?.image) ?? `${(process.env.APP_URL ?? "").replace(/\/+$/, "")}/wa/signup-welcome.jpg`;
    const components = [
      { type: "header", parameters: [{ type: "image", image: { link: img } }] },
      { type: "body", parameters: [t(o.customer.firstName || "there"), t(productOf(o.items), 80), t(o.shopifyOrderName ?? o.id.slice(-6).toUpperCase()), t(formatINR(o.total)), t(store.name)] },
      ...(["confirm", "cancel"] as const).map((a, i) => ({ type: "button", sub_type: "quick_reply", index: String(i), parameters: [{ type: "payload", payload: `gp:${a}:${o.id}` }] })),
    ];
    // From the store's own number when its template is approved there (Meta bills the store), else Growpefy's
    const r = own
      ? await sendOwnTemplate(store, phone, own, withoutStoreName(components)).then((x) => (x.id ? { id: x.id } as const : { error: x.error ?? "failed" } as const))
      : await send(phone, { name: GP_T.permission, language: { code: GP_LANG }, components });
    if ("error" in r) { console.error(`[permission] ${o.id}:`, r.error); return; }
    await db.update(orders).set({ waMessageId: r.id, confirmStatus: "sent" }).where(eq(orders.id, o.id));
    const tx = own ? null : await chargeUsage(store.id, "wa_confirm", `order:${o.id}`, `Order confirmation · ${o.shopifyOrderName ?? o.id.slice(0, 10)}`);
    await logOutbound(store.id, phone, { kind: "template", orderId: o.id, waMessageId: r.id, chargedPaise: tx?.chargedPaise ?? 0, ...(own ? { line: "own" as const } : {}), name: `${o.customer.firstName} ${o.customer.lastName}`.trim(),
      body: `Order confirmation · ${o.shopifyOrderName ?? o.id} · ${formatINR(o.total)} · Cash on Delivery\n[✅ Confirm order]  [❌ Cancel order]`, media: { id: "", type: "image", url: img } }).catch(() => {});
  } catch (e) { console.error(`[permission] ${o.id}:`, e instanceof Error ? e.message : e); }
}

// ---------------- abandoned checkout: Place order / Cancel order ----------------

/** Abandoned checkout message with Place order / Cancel order (when its template is approved). null = use the old one. */
export async function sendCartRecover(store: Store, s: Session): Promise<{ id: string; own?: boolean } | { error: string } | null> {
  const own = await ownTemplate(store, "recover");
  if (!own && !(await gpTemplateApproved(GP_T.recover))) return null;
  const { lines, subtotal } = linesOf(s);
  if (!lines.length) return null;
  const c = customerOf(s);
  const img = waImageUrl(lines[0].image) ?? `${(process.env.APP_URL ?? "").replace(/\/+$/, "")}/wa/signup-welcome.jpg`;
  const components = [
    { type: "header", parameters: [{ type: "image", image: { link: img } }] },
    { type: "body", parameters: [t(c.firstName || "there"), t(productOf(lines), 80), t(formatINR(subtotal)), t(store.name)] },
    ...(["place", "cancel"] as const).map((a, i) => ({ type: "button", sub_type: "quick_reply", index: String(i), parameters: [{ type: "payload", payload: `ac:${a}:${s.id}` }] })),
  ];
  if (own) {
    const r = await sendOwnTemplate(store, digits(c.phone), own, withoutStoreName(components));
    return r.id ? { id: r.id, own: true } : { error: r.error ?? "failed" };
  }
  return send(c.phone, { name: GP_T.recover, language: { code: GP_LANG }, components });
}

/** Makes the order from the checkout (all details there). Normal order in every way, tagged as recovered. */
export async function placeFromSession(store: Store, s: Session): Promise<{ order?: Order; error?: string }> {
  const [done] = await db.select().from(orders).where(and(eq(orders.sessionId, s.id), sql`${orders.status} in ('paid','cod_placed')`)).limit(1);
  if (done) return { order: done };
  const c = customerOf(s);
  if (missingFields(c).length) return { error: "missing" };
  const { lines, subtotal } = linesOf(s);
  if (!lines.length) return { error: "This cart is empty now." };
  const cod = await codEligibility(store, c.phone);
  if (!cod.allowed) return { error: codBlockedMessage(cod) };
  if (await linkedCodBlocked(store.id, c.phone)) return { error: "Aapka ek order abhi chal raha hai, isliye naya Cash on Delivery order abhi nahi ho sakta." };
  const [o] = await db.insert(orders).values({
    id: newOrderId(), storeId: store.id, sessionId: s.id, checkoutChannel: "native", status: "cod_placing", paymentMethod: "cod",
    customer: c, items: lines, subtotal, paymentDiscount: 0, couponDiscount: 0, offerDiscount: 0, shipping: 0, total: subtotal, paymentFee: 0, tip: 0, advance: 0,
    tracking: s.tracking ?? {}, manualTags: [RECOVERED_TAG],
    // The customer said "Place order" on WhatsApp: that's their confirmation
    confirmStatus: "confirmed", confirmAt: new Date(),
  }).returning();
  const placed = await finalizeOrder(store, o, { status: "cod_placed" });
  await db.update(checkoutSessions).set({ customer: c, updatedAt: new Date() }).where(eq(checkoutSessions.id, s.id));
  console.log(`[cart-recover] store ${store.id}: order ${placed.id} from checkout ${s.id}`);
  return { order: placed };
}

const ASK: Record<string, string> = {
  name: "Kripya apna poora naam bataiye.",
  address: "Kripya apni *current location* bhej dijiye (📎 → Location → Send your current location), main address khud likh dunga. Ya address type kar dijiye (makaan number, gali, mohalla, landmark).",
  pincode: "Kripya apna pincode bataiye.",
  city: "Kripya apna shahar / district bataiye.",
  state: "Kripya apna state bataiye.",
};

/**
 * This customer's own unfinished checkout on this store (last 7 days, cart still there, never became an order,
 * not marked "not interested"). For Wai: it can place it when the customer agrees.
 */
export async function abandonedFor(store: Store, phone: string) {
  const p = digits(phone);
  if (p.length !== 10) return null;
  const rows = await db.select().from(checkoutSessions).where(and(eq(checkoutSessions.storeId, store.id),
    sql`right(regexp_replace(coalesce(${checkoutSessions.customer}->>'phone', ''), '\\D', '', 'g'), 10) = ${p}`,
    sql`${checkoutSessions.updatedAt} > now() - interval '7 days'`,
    sql`coalesce(${checkoutSessions.callStatus}, '') not in ('not_interested', 'converted')`,
  )).orderBy(sql`${checkoutSessions.updatedAt} desc`).limit(5);
  for (const s of rows) {
    if (!s.cartSnapshot?.length) continue;
    const [o] = await db.select({ id: orders.id }).from(orders).where(and(eq(orders.sessionId, s.id), sql`${orders.status} in ('paid','cod_placed','cod_placing')`)).limit(1);
    if (o) continue;
    const { lines, subtotal } = linesOf(s);
    if (!lines.length) continue;
    return { session: s, product: productOf(lines), amount: formatINR(subtotal), missing: missingFields(customerOf(s)) };
  }
  return null;
}

/** Wai: the customer agreed to place their unfinished checkout. Places it, or starts collecting what's missing. */
export async function placeAbandonedForWai(store: Store, phone: string, convId: number) {
  const a = await abandonedFor(store, phone);
  if (!a) return { error: "This customer has no unfinished checkout to place. If they want to buy, send the product link." };
  if (a.missing.length) {
    await db.update(waConversations).set({ ai: sql`coalesce(${waConversations.ai}, '{}'::jsonb) || ${JSON.stringify({ collect: { sessionId: a.session.id, at: new Date().toISOString() } })}::jsonb` })
      .where(and(eq(waConversations.id, convId), eq(waConversations.storeId, store.id)));
    return { placing: true, product: a.product, amount: a.amount, stillMissing: a.missing, askNext: ASK[a.missing[0]] };
  }
  const r = await placeFromSession(store, a.session);
  if (r.order) return { placed: true, order: r.order.shopifyOrderName ?? r.order.id, amount: formatINR(r.order.total), tell: "Tell the customer the order is placed (number and amount, Cash on Delivery) and that tracking comes when it ships." };
  return { error: r.error ?? "Couldn't place the order." };
}

/** A button on the abandoned-checkout message. Returns true when handled. */
export async function handleCartButton(payload: string, fromRaw: string, ownStore?: Store) {
  const m = /^ac:(place|cancel):(.+)$/.exec(payload);
  if (!m) return false;
  const [s] = await db.select().from(checkoutSessions).where(eq(checkoutSessions.id, m[2])).limit(1);
  if (!s) return true;
  const from = digits(fromRaw);
  if (from !== digits(s.customer?.phone)) return true;
  const [store] = await db.select().from(stores).where(eq(stores.id, s.storeId)).limit(1);
  if (!store) return true;
  if (ownStore && ownStore.id !== store.id) return true;
  const wa = await messaging();
  // The answer goes from the number they tapped on
  const reply = (text: string) => (ownStore ? ownReply(ownStore, from, text) : sendWhatsappText(wa, `91${from}`, text, { storeId: store.id, orderId: "" }));
  if (m[1] === "cancel") {
    await db.update(checkoutSessions).set({ callStatus: "not_interested", callNote: "Said no on WhatsApp", updatedAt: new Date() }).where(eq(checkoutSessions.id, s.id));
    await reply("Theek hai, koi baat nahi. Kabhi bhi zaroorat ho to isi WhatsApp par message kar dijiye. 🙏");
    return true;
  }
  const missing = missingFields(customerOf(s));
  if (missing.length && !(await import("./wa-ai.server").then((x) => x.waAiOf(store).on).catch(() => false))) {
    // No Wai on this store to ask for the details: a caller finishes it
    await reply("Ji zaroor! Hamari team aapko jaldi call karke aapka order place kar degi. 🙏");
    return true;
  }
  if (missing.length) {
    // Wai collects what's missing, one at a time, then places the order
    await db.update(waConversations).set({ ai: sql`coalesce(${waConversations.ai}, '{}'::jsonb) || ${JSON.stringify({ collect: { sessionId: s.id, at: new Date().toISOString() } })}::jsonb` })
      .where(and(eq(waConversations.storeId, store.id), eq(waConversations.phone, from)));
    await reply(`Ji zaroor! Order place karne ke liye bas thodi jaankari chahiye.\n\n${ASK[missing[0]]}`);
    return true;
  }
  const r = await placeFromSession(store, s);
  if (r.order) await reply(`Shukriya! Aapka order ${r.order.shopifyOrderName ?? r.order.id} place ho gaya hai ✅\nAmount: ${formatINR(r.order.total)} (Cash on Delivery)\n\nShip hote hi hum aapko tracking bhej denge.`);
  else await reply(r.error && r.error !== "missing" ? r.error : "Maaf kijiye, abhi order place nahi ho paaya. Team jaldi aapse sampark karegi.");
  return true;
}

/** Wai's tool while collecting: saves what the customer told (clean values) and places the order when complete. */
export async function saveCheckoutDetails(store: Store, phone: string, sessionId: string, input: Record<string, unknown>) {
  const [s] = await db.select().from(checkoutSessions).where(and(eq(checkoutSessions.id, sessionId), eq(checkoutSessions.storeId, store.id))).limit(1);
  if (!s || digits(s.customer?.phone) !== digits(phone)) return { error: "No checkout to complete." };
  const c = { ...customerOf(s) };
  const v = (k: string, max: number) => String(input[k] ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  const name = v("name", 80);
  if (name) { const [f, ...rest] = name.split(" "); c.firstName = f; c.lastName = rest.join(" "); }
  // The customer sent their location: the address is written from the map (with the house number / gali they gave)
  const lat = Number(input.lat), lng = Number(input.lng);
  let fromPin: { full: string; map: string } | null = null;
  if (Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)) {
    const pin = await addressFromPin(lat, lng, v("house", 80).replace(/^-$/, "")).catch(() => null);
    if (!pin) return { error: "Couldn't read an address from this location. Ask them to type the address (house number, street, area, landmark, pincode)." };
    if (pin.address.length >= 6) c.address1 = pin.address;
    if (pin.landmark && !v("landmark", 120)) c.address2 = pin.landmark;
    if (pin.city) c.city = pin.city;
    if (pin.state) c.state = pin.state;
    if (pin.pincode) c.pincode = pin.pincode;
    fromPin = { full: pin.full, map: pin.map };
  } else if (v("house", 80) && v("house", 80) !== "-" && c.address1 && !c.address1.toLowerCase().includes(v("house", 80).toLowerCase())) {
    c.address1 = `${v("house", 80)}, ${c.address1}`.slice(0, 200);
  }
  if (v("address", 200)) c.address1 = v("address", 200);
  if (v("landmark", 120)) c.address2 = v("landmark", 120);
  const pin = v("pincode", 10).replace(/\D/g, "");
  if (/^[1-9]\d{5}$/.test(pin)) c.pincode = pin;
  if (v("city", 60)) c.city = v("city", 60);
  if (v("state", 60)) c.state = stateCodeFromName(v("state", 60)) ?? v("state", 60);
  if (c.pincode && !c.state) c.state = guessStateFromPincode(c.pincode) ?? "";
  await db.update(checkoutSessions).set({ customer: c, updatedAt: new Date() }).where(eq(checkoutSessions.id, s.id));
  const missing = missingFields(c);
  if (missing.length) return { saved: true, ...(fromPin ? { addressFromLocation: fromPin.full } : {}), stillMissing: missing, askNext: ASK[missing[0]] };
  // Address from the map without a house number: ask once for it (and a landmark) before placing
  if (fromPin && !v("house", 80) && !/\b(house|h\.?\s?no|flat|plot|shop|makaan|ghar|#)\b|^\s*\d/i.test(c.address1)) {
    return { saved: true, addressFromLocation: fromPin.full, askNext: "Show them this address and ask for their house / flat number and gali (and a landmark if they like). Then call save_checkout_details with house (and landmark). If they don't have a number, call it with house: \"-\"." };
  }
  const r = await placeFromSession(store, { ...s, customer: c });
  await db.update(waConversations).set({ ai: sql`coalesce(${waConversations.ai}, '{}'::jsonb) - 'collect'` }).where(and(eq(waConversations.storeId, store.id), eq(waConversations.phone, digits(phone))));
  if (r.order) return { placed: true, order: r.order.shopifyOrderName ?? r.order.id, amount: formatINR(r.order.total), tell: "Tell the customer the order is placed (number and amount, Cash on Delivery) and that tracking comes when it ships." };
  return { error: r.error ?? "Couldn't place the order." };
}
