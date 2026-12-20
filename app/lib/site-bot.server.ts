// Website assistant: the chat on a store's own website (turned on per store by the super admin).
// It answers about products, prices, delivery time to a pincode, COD, warranty / returns (from the store's own pages
// and Wai's info / rules / training), tracks an order (order number + mobile), and places a Cash-on-Delivery order
// once it has the product, name, mobile number and full address and the customer said yes to the summary.
// Orders it places carry the tag "Ordered via website chat" and go to the callers for confirmation as usual.
import crypto from "node:crypto";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { catalogItems, catalogVariants, checkoutSessions, db, orders, siteBotChats, storePages, type Store } from "~/db.server";
import { aiModel, aiReady } from "./ai.server";
import { recordAiUsage } from "./ai-usage.server";
import { catalogLines, GP_PREFIX } from "./catalog.server";
import { codBlockedMessage, codEligibility, codExtraFor } from "./cod.server";
import { deliveryWindow } from "./delivery-window";
import { waiOwnerRules } from "./inbox-rules.server";
import { finalizeOrder, newOrderId } from "./orders.server";
import { guessStateFromPincode } from "./pincode";
import { formatINR } from "./pricing";
import { stateCodeFromName } from "./states";
import { linkedCodBlocked } from "./store-connect.server";
import { checkoutBaseUrl } from "./urls.server";
import { waAiOf } from "./wa-ai.server";
import { lessonsPrompt } from "./wai-lessons.server";
import { messaging, otpMode, otpVerified, sendOtp, verifyOtp } from "./rto.server";

export const SITE_BOT_TAG = "Ordered via website chat";
const IST = 330 * 60_000;
const rs = (p: number | null | undefined) => (p == null ? null : `₹${Math.round(p / 100).toLocaleString("en-IN")}`);
const strip = (h: string | null | undefined) => String(h ?? "").replace(/<(br|\/p|\/li|\/h\d)>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/[ \t]+/g, " ").replace(/\n\s+/g, "\n").trim();
const siteBase = (s: Store) => (s.storefrontDomainStatus === "live" && s.storefrontDomain ? `https://${s.storefrontDomain}` : `https://growpefy.com/s/${s.slug}`);

type Cat = { at: number; text: string };
const catCache = new Map<number, Cat>();
/** The store's products for the prompt: ids, variants with prices and stock, key points (5 min cache). */
async function catalogText(store: Store) {
  const hit = catCache.get(store.id);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.text;
  // Best sellers of the last 60 days first, then the newest (a big catalogue can't all fit)
  const all = await db.select().from(catalogItems).where(and(eq(catalogItems.storeId, store.id), eq(catalogItems.status, "active"))).orderBy(desc(catalogItems.createdAt)).limit(300);
  const sold = await db.execute<{ pid: string; n: number }>(sql`select l->>'productId' as pid, sum((l->>'quantity')::int)::int as n from orders o, jsonb_array_elements(o.items) l
    where o.store_id = ${store.id} and o.created_at > now() - interval '60 days' group by 1`).then((r) => r as unknown as { pid: string; n: number }[]).catch(() => []);
  const n = new Map(sold.map((r) => [r.pid, Number(r.n)]));
  const items = all.map((i, k) => ({ i, k, s: n.get(`${GP_PREFIX}${i.id}`) ?? 0 })).sort((a, b) => b.s - a.s || a.k - b.k).slice(0, 45).map((x) => x.i);
  const vars = items.length ? await db.select().from(catalogVariants).where(inArray(catalogVariants.itemId, items.map((i) => i.id))).orderBy(asc(catalogVariants.position)) : [];
  const text = items.map((i) => {
    const ex = (i.extra ?? {}) as { site?: { subtitle?: string; usp?: string[]; specs?: { label: string; value: string }[]; faqs?: { q: string; a: string }[] } };
    const v = vars.filter((x) => x.itemId === i.id).map((x) => `  - variant_id ${x.id}: ${x.title === "Default" ? "standard" : x.title} · ${rs(x.pricePaise)}${x.compareAtPaise && x.compareAtPaise > x.pricePaise ? ` (MRP ${rs(x.compareAtPaise)})` : ""}${x.stock != null && x.stock <= 0 ? " · SOLD OUT" : ""}`);
    const photo = (i.images ?? []).find((m) => m.type !== "video" && /^https?:\/\//.test(m.url))?.url;
    return [
      `• ${i.title.split("|")[0].trim()} — ${siteBase(store)}/products/${encodeURIComponent(i.handle)}`,
      photo ? `  Photo: ${photo}` : "",
      ...v,
      ex.site?.subtitle ? `  About: ${ex.site.subtitle}` : "",
      ex.site?.usp?.length ? `  Key points: ${ex.site.usp.slice(0, 6).join("; ")}` : "",
      ex.site?.specs?.length ? `  Specs: ${ex.site.specs.slice(0, 12).map((s) => `${s.label}: ${s.value}`).join("; ")}` : "",
      ex.site?.faqs?.length ? `  FAQs: ${ex.site.faqs.slice(0, 4).map((f) => `Q ${f.q} A ${f.a}`).join(" | ")}` : "",
      `  Description: ${strip(i.descriptionHtml).slice(0, 500)}`,
    ].filter(Boolean).join("\n");
  }).join("\n").slice(0, 30_000);
  catCache.set(store.id, { at: Date.now(), text });
  return text;
}

const pageCache = new Map<number, Cat>();
/** The store's own published pages (shipping, returns, warranty, FAQs, terms…): the facts the bot may quote. */
async function pagesText(store: Store) {
  const hit = pageCache.get(store.id);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.text;
  const rows = await db.select({ title: storePages.title, handle: storePages.handle, body: storePages.bodyHtml }).from(storePages)
    .where(and(eq(storePages.storeId, store.id), eq(storePages.published, true))).orderBy(asc(storePages.position)).limit(12);
  const want = /ship|deliver|return|refund|replace|warrant|faq|terms|cancel|about|contact/i;
  const text = rows.filter((r) => want.test(r.handle) || want.test(r.title))
    .map((r) => `## ${r.title} (${siteBase(store)}/pages/${r.handle})\n${strip(r.body).slice(0, 2500)}`).join("\n\n").slice(0, 12_000);
  pageCache.set(store.id, { at: Date.now(), text });
  return text;
}

function system(store: Store, catalog: string, pages: string, info: string, rules: string, lessons: string, page: string) {
  const today = new Date(Date.now() + IST).toLocaleDateString("en-IN", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric" });
  return `You are the shopping assistant on ${store.name}'s website (${siteBase(store)}). Today is ${today}. The page the customer is on is given at the end.
Help them choose, answer every question about the products, delivery, payment, warranty and returns, and place their order when they want.

HOW TO TALK
- Reply in the customer's language: Hinglish (Hindi in English letters) if they write Hinglish/Hindi, English if they write English.
- Short and warm: 1–4 short lines. Use *bold* for prices and key facts. Use simple bullet lines only for comparisons or an order summary.
- Never invent facts, prices, offers, coupons or features. Use only PRODUCTS, STORE PAGES, STORE INFO and RULES below. If you don't know, say so and offer our team on WhatsApp / phone.
- Never say you are an AI model or name the software. You are "${store.name} ki team ka assistant".
- Never ask for card / UPI / bank details. The only OTP you may ask for is the one our system sends for a Cash on Delivery order (send_otp).
- PHOTOS: when you talk about a product, or they ask to see it, show its photo: put the product's Photo URL alone on its own line (it shows as a picture). One photo per product, at most 3 in a reply.

DELIVERY
- For delivery time to a place, ask their pincode and call delivery_time. Give the expected date from it. Say most parcels arrive before that date; rarely it can take a little longer.
- Cash on Delivery is available unless the tool says otherwise. Online payment is done on the website checkout.

PLACING AN ORDER (Cash on Delivery)
- When they want to order, collect step by step (ask 1–2 things at a time): the product and variant (colour/size) and quantity; full name; 10-digit mobile number; full address (house / flat number, street / mohalla / area, a landmark), pincode, city, state.
- If the address is too short (just a town, or no house/street), ask for the missing part.
- Then show one summary (product, quantity, total, COD, name, mobile, full address, expected delivery date) and ask: "Order confirm kar doon?" Only after a clear yes call place_order.
- MOBILE OTP (must): a Cash on Delivery order is placed only after their mobile number is verified. place_order tells you if it's needed: then call send_otp with their number, tell them "aapke mobile par ek OTP aaya hai, wo yahan likh dijiye", and when they write it call verify_otp; once it says verified, call place_order again. If place_order gives a checkout link instead, send that link: their details are already filled in there, they only verify the mobile OTP and tap Place order. Never place a COD order any other way.
- After it's placed, give the order number and say our team may call to confirm, and tracking comes on WhatsApp/SMS when it ships.
- If they prefer paying online, call checkout_link and give them the link.

ORDER STATUS
- To check an order, ask the order number and the mobile number used, then call track_order.

PRODUCTS (variant_id is for place_order / checkout_link only; never show it)
${catalog || "(no products)"}

STORE PAGES (policies: quote them, link the page when useful)
${pages || "(none)"}
${info ? `\nSTORE INFO (from the store)\n${info}` : ""}${rules ? `\nRULES (must follow)\n${rules}` : ""}${lessons ? `\n${lessons}` : ""}`;
}

const TOOLS = [
  { name: "delivery_time", description: "Expected delivery for a pincode (Cash on Delivery too).", input_schema: { type: "object", properties: { pincode: { type: "string" } }, required: ["pincode"] } },
  { name: "track_order", description: "Status of the customer's order. Needs the order number and the mobile number used on it.", input_schema: { type: "object", properties: { order_number: { type: "string" }, phone: { type: "string" } }, required: ["order_number", "phone"] } },
  {
    name: "place_order",
    description: "Place a Cash-on-Delivery order. Only after the customer said yes to the full summary.",
    input_schema: {
      type: "object",
      properties: {
        items: { type: "array", items: { type: "object", properties: { variant_id: { type: "number" }, quantity: { type: "number" } }, required: ["variant_id", "quantity"] } },
        name: { type: "string" }, phone: { type: "string", description: "10-digit mobile" },
        address: { type: "string", description: "House / flat number, street, area" }, landmark: { type: "string" },
        accept_cod_extra: { type: "boolean", description: "Only after the tool said this number has a ₹100 COD charge and the customer agreed to the new total" },
        pincode: { type: "string" }, city: { type: "string" }, state: { type: "string" },
      },
      required: ["items", "name", "phone", "address", "pincode", "city"],
    },
  },
  { name: "send_otp", description: "Sends a mobile OTP (SMS) to verify the customer's number for a Cash on Delivery order.", input_schema: { type: "object", properties: { phone: { type: "string" } }, required: ["phone"] } },
  { name: "verify_otp", description: "Checks the OTP the customer typed.", input_schema: { type: "object", properties: { phone: { type: "string" }, code: { type: "string" } }, required: ["phone", "code"] } },
  {
    name: "checkout_link",
    description: "A checkout link with these products in the cart (to pay online or finish on the website).",
    input_schema: { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { variant_id: { type: "number" }, quantity: { type: "number" } }, required: ["variant_id", "quantity"] } } }, required: ["items"] },
  },
];

type In = Record<string, unknown>;
const digits = (v: unknown) => String(v ?? "").replace(/\D/g, "");
const itemsOf = (v: unknown) => (Array.isArray(v) ? v : []).slice(0, 10)
  .map((x) => ({ variantId: `${GP_PREFIX}${Math.floor(Number((x as In).variant_id))}`, quantity: Math.min(10, Math.max(1, Math.floor(Number((x as In).quantity) || 1))) }))
  .filter((x) => /\d+$/.test(x.variantId) && !x.variantId.endsWith(":0"));

function deliveryTime(input: In) {
  const pin = digits(input.pincode);
  if (!/^[1-9]\d{5}$/.test(pin)) return { error: "Ask for a valid 6-digit pincode." };
  const state = guessStateFromPincode(pin) ?? "";
  const { min, max } = deliveryWindow({ pincode: pin, state });
  const by = new Date(Date.now() + IST + (max + 1) * 86400_000).toLocaleDateString("en-IN", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });
  return { pincode: pin, state, ships: "within 24 hours", daysAfterShipping: `${min}-${max}`, expectedBy: by, cod: true };
}

async function trackOrder(store: Store, input: In) {
  const num = String(input.order_number ?? "").replace(/[^0-9A-Za-z]/g, "");
  const phone = digits(input.phone).slice(-10);
  if (!num || phone.length !== 10) return { error: "Ask for the order number and the 10-digit mobile number used on the order." };
  const rows = await db.select().from(orders).where(and(eq(orders.storeId, store.id), sql`right(regexp_replace(coalesce(${orders.customer}->>'phone', ''), '\\D', '', 'g'), 10) = ${phone}`)).orderBy(desc(orders.createdAt)).limit(20);
  const o = rows.find((x) => (x.shopifyOrderName ?? "").replace(/[^0-9A-Za-z]/g, "").toUpperCase() === num.toUpperCase() || x.id.slice(-6).toUpperCase() === num.slice(-6).toUpperCase());
  if (!o) return { error: "No order with that number on this mobile number. Ask them to check both." };
  const ship: Record<string, string> = { pickup_pending: "packed, waiting for the courier", in_transit: "on the way", out_for_delivery: "out for delivery today", ndr: "the courier couldn't deliver; it will be tried again", delivered: "delivered", rto_transit: "returning to us", rto: "returned to us", returned: "returned to us" };
  return {
    order: o.shopifyOrderName ?? o.id, placed: o.createdAt.toISOString().slice(0, 10), total: formatINR(o.total), payment: o.paymentMethod === "cod" ? "Cash on Delivery" : "Paid online",
    status: o.status === "cancelled" ? "cancelled" : o.shipStatus ? ship[o.shipStatus] ?? o.shipStatus : o.awb ? "shipped" : "confirmed, will ship soon",
    ...(o.awb ? { awb: o.awb, courier: o.courier ?? undefined } : {}), ...(o.deliveredAt ? { deliveredOn: o.deliveredAt.toISOString().slice(0, 10) } : {}),
    items: o.items.map((l) => `${l.title.split("|")[0].trim()} × ${l.quantity}`).join(", "),
  };
}

async function placeOrder(store: Store, chatId: string, page: string, input: In) {
  const items = itemsOf(input.items);
  if (!items.length) return { error: "Which product (and colour/variant) do they want?" };
  const phone = digits(input.phone).slice(-10);
  if (!/^[6-9]\d{9}$/.test(phone)) return { error: "Ask for a valid 10-digit mobile number." };
  const pin = digits(input.pincode);
  if (!/^[1-9]\d{5}$/.test(pin)) return { error: "Ask for the 6-digit pincode." };
  const address = String(input.address ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (address.length < 10 || address.split(/[\s,]+/).filter((w) => w.length > 1).length < 3) return { error: "The address is too short. Ask for house / flat number, street / mohalla and area." };
  const name = String(input.name ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (name.length < 2) return { error: "Ask for their full name." };
  const city = String(input.city ?? "").trim().slice(0, 60);
  if (!city) return { error: "Ask for their city / district." };
  const state = stateCodeFromName(String(input.state ?? "")) ?? guessStateFromPincode(pin) ?? String(input.state ?? "").slice(0, 60);
  const lines = await catalogLines(store, items);
  if (!lines.length) return { error: "That product is sold out or not available. Suggest another one." };
  const cod = await codEligibility(store, phone);
  if (!cod.allowed) return { error: `Cash on Delivery isn't available for them: ${codBlockedMessage(cod)}. Offer checkout_link to pay online.` };
  if (await linkedCodBlocked(store.id, phone)) return { error: "They already have an order on the way, so a new Cash on Delivery order isn't possible now. Offer checkout_link to pay online." };
  // ₹100 more on COD for a number that asked us to cancel a shipped order before and it came back: told first, never hidden
  const extra = await codExtraFor(store, phone).catch(() => 0);
  const sub0 = lines.reduce((a, l) => a + l.pricePaise * l.quantity, 0);
  if (extra && input.accept_cod_extra !== true) return { error: `Not placed yet. On this mobile number Cash on Delivery costs ${formatINR(extra)} more (an earlier shipped order was cancelled by them and came back). Tell them politely and honestly: COD total ${formatINR(sub0 + extra)}, or pay online at ${formatINR(sub0)} (offer checkout_link). If they agree to COD, call place_order again with accept_cod_extra true.` };
  // Mobile OTP before any Cash on Delivery order from the chat
  const mode = otpMode(await messaging());
  if (mode === "api") {
    if (!(await otpVerified(otpSession(chatId), phone))) return { error: `Not placed yet: their mobile number isn't verified. Call send_otp with ${phone}, ask them for the OTP, call verify_otp, then call place_order again.` };
  } else {
    // OTP is done in the browser (or not available here): the checkout page with everything filled in, they verify and place it there
    const [f, ...r] = name.split(" ");
    const sid = crypto.randomBytes(12).toString("base64url");
    await db.insert(checkoutSessions).values({ id: sid, storeId: store.id, items: lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity })),
      customer: { firstName: f, lastName: r.join(" "), phone, address1: address, address2: String(input.landmark ?? "").trim().slice(0, 120), city, state, pincode: pin },
      tracking: { src: "site-chat", sourceUrl: page.slice(0, 500) } });
    return { placed: false, checkout: `${checkoutBaseUrl(store)}/c/${sid}`, note: "Not placed here: Cash on Delivery needs a mobile OTP on the checkout page. Send this link and tell them their details are already filled in; they only verify the OTP sent to their mobile and tap Place order." };
  }
  // The same customer and products a few minutes ago: don't make it twice
  const [dupe] = await db.select({ id: orders.id, name: orders.shopifyOrderName, total: orders.total }).from(orders)
    .where(and(eq(orders.storeId, store.id), sql`${orders.createdAt} > now() - interval '30 minutes'`, sql`${orders.manualTags} @> ${JSON.stringify([SITE_BOT_TAG])}::jsonb`,
      sql`right(regexp_replace(coalesce(${orders.customer}->>'phone', ''), '\\D', '', 'g'), 10) = ${phone}`)).limit(1);
  if (dupe) return { placed: true, order: dupe.name ?? dupe.id, amount: formatINR(dupe.total), note: "This order was already placed a moment ago; don't place it again." };
  const [first, ...rest] = name.split(" ");
  const customer = { firstName: first, lastName: rest.join(" "), phone, email: "", address1: address, address2: String(input.landmark ?? "").trim().slice(0, 120), city, state, pincode: pin };
  const sid = crypto.randomBytes(12).toString("base64url");
  await db.insert(checkoutSessions).values({ id: sid, storeId: store.id, items: lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity })), customer, tracking: { src: "site-chat", sourceUrl: page.slice(0, 500) } });
  const subtotal = lines.reduce((a, l) => a + l.pricePaise * l.quantity, 0);
  const [o] = await db.insert(orders).values({
    id: newOrderId(), storeId: store.id, sessionId: sid, checkoutChannel: "native", status: "cod_placing", paymentMethod: "cod",
    customer, items: lines, subtotal, paymentDiscount: 0, couponDiscount: 0, offerDiscount: 0, shipping: 0, total: subtotal + extra, paymentFee: extra, tip: 0, advance: 0,
    tracking: { src: "site-chat", sourceUrl: page.slice(0, 500) }, manualTags: [SITE_BOT_TAG],
  }).returning();
  const placed = await finalizeOrder(store, o, { status: "cod_placed" });
  await db.update(siteBotChats).set({ phone, orderId: placed.id }).where(eq(siteBotChats.id, chatId));
  console.log(`[site-bot] store ${store.id}: order ${placed.shopifyOrderName ?? placed.id} placed from the website chat`);
  const { max } = deliveryWindow(customer);
  return { placed: true, order: placed.shopifyOrderName ?? placed.id, amount: formatINR(placed.total), payment: "Cash on Delivery",
    expectedBy: new Date(Date.now() + IST + (max + 1) * 86400_000).toLocaleDateString("en-IN", { timeZone: "UTC", day: "numeric", month: "short" }) };
}

const otpSession = (chatId: string) => `bot:${chatId}`;
async function botSendOtp(store: Store, chatId: string, input: In) {
  const phone = digits(input.phone).slice(-10);
  if (otpMode(await messaging()) !== "api") return { error: "OTP is done on the checkout page: call place_order to get the filled-in checkout link." };
  const r = await sendOtp(store, otpSession(chatId), phone);
  return r.ok ? { sent: true, to: `••••••${phone.slice(-4)}`, note: "Ask them to type the OTP they got by SMS." } : { error: r.error };
}
async function botVerifyOtp(chatId: string, input: In) {
  const phone = digits(input.phone).slice(-10);
  const r = await verifyOtp(otpSession(chatId), phone, String(input.code ?? ""));
  return r.ok ? { verified: true, note: "Verified. Now call place_order again." } : { error: r.error };
}

async function checkoutLink(store: Store, page: string, input: In) {
  const items = itemsOf(input.items);
  const lines = await catalogLines(store, items);
  if (!lines.length) return { error: "That product is sold out or not available." };
  const id = crypto.randomBytes(12).toString("base64url");
  await db.insert(checkoutSessions).values({ id, storeId: store.id, items: lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity })), tracking: { src: "site-chat", sourceUrl: page.slice(0, 500) } });
  return { url: `${checkoutBaseUrl(store)}/c/${id}` };
}

type Msg = { role: "user" | "assistant"; content: unknown };

/** One reply. Keeps the chat (last 30 messages) so the owner can read it and the bot remembers the order details. */
export async function siteBotReply(store: Store, chatId: string, text: string, page: string) {
  if (!store.siteBot) return { error: "off" };
  if (!aiReady() || !process.env.ANTHROPIC_API_KEY) return { error: "Assistant is resting right now. Please message us on WhatsApp." };
  const id = chatId.replace(/[^\w-]/g, "").slice(0, 40) || crypto.randomBytes(9).toString("base64url");
  const [row] = await db.select().from(siteBotChats).where(and(eq(siteBotChats.id, id), eq(siteBotChats.storeId, store.id))).limit(1);
  const history = (row?.messages ?? []).slice(-24);
  const recentTurns = 12; // the AI reads the last 12 messages (all are kept for the owner)
  const now = new Date().toISOString();
  const said = text.replace(/\s+$/g, "").slice(0, 1200);
  history.push({ role: "user", text: said, at: now });
  if (!row) await db.insert(siteBotChats).values({ id, storeId: store.id, messages: history, page: page.slice(0, 300) }).onConflictDoNothing();

  const [catalog, pages, rules, lessons] = await Promise.all([catalogText(store), pagesText(store), waiOwnerRules(store.id).catch(() => ""), lessonsPrompt(store).catch(() => "")]);
  // The page (with ad tracking in its address) changes for every visitor: it goes after the cached part, or nothing would be reused
  const sys = system(store, catalog, pages, waAiOf(store).info ?? "", rules, lessons, page);
  let blocks: ({ type: "text"; text: string; cache_control?: { type: "ephemeral"; ttl?: "1h" } })[] = [
    { type: "text", text: sys, cache_control: { type: "ephemeral", ttl: "1h" } },
    { type: "text", text: `The customer is on: ${(page || "the website").replace(/[?#].*$/, "")}` },
  ];
  const messages: Msg[] = history.slice(-recentTurns).map((m) => ({ role: m.role, content: m.text }));
  while (messages.length && messages[0].role !== "user") messages.shift();
  let reply = "";
  let tin = 0, tout = 0, cr = 0, cw = 0;
  let order: string | null = null;
  for (let step = 0; step < 5; step++) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": process.env.ANTHROPIC_API_KEY!, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: aiModel(), max_tokens: 700, system: blocks, tools: TOOLS, messages }),
      signal: AbortSignal.timeout(45_000),
    }).catch(() => null);
    const j = (await res?.json().catch(() => null)) as { content?: ({ type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: In })[]; stop_reason?: string; usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } } | null;
    if (!j?.content && res?.status === 400 && blocks[0].cache_control?.ttl) { blocks = [{ ...blocks[0], cache_control: { type: "ephemeral" } }, blocks[1]]; step--; continue; } // 1-hour cache refused: 5 minutes
    if (!j?.content) { reply = "Maaf kijiye, abhi jawab nahi de pa raha. Thodi der mein dobara likhiye 🙏"; break; }
    tin += j.usage?.input_tokens ?? 0; tout += j.usage?.output_tokens ?? 0; cr += j.usage?.cache_read_input_tokens ?? 0; cw += j.usage?.cache_creation_input_tokens ?? 0;
    const calls = j.content.filter((b): b is { type: "tool_use"; id: string; name: string; input: In } => b.type === "tool_use");
    if (j.stop_reason !== "tool_use" || !calls.length) { reply = j.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n").trim(); break; }
    messages.push({ role: "assistant", content: j.content });
    const results = [];
    for (const c of calls) {
      let r: unknown;
      try {
        r = c.name === "delivery_time" ? deliveryTime(c.input)
          : c.name === "track_order" ? await trackOrder(store, c.input)
          : c.name === "place_order" ? await placeOrder(store, id, page, c.input)
          : c.name === "checkout_link" ? await checkoutLink(store, page, c.input)
          : c.name === "send_otp" ? await botSendOtp(store, id, c.input)
          : c.name === "verify_otp" ? await botVerifyOtp(id, c.input)
          : { error: "Unknown tool" };
      } catch (e) {
        console.error("[site-bot] tool", c.name, e instanceof Error ? e.message : e);
        r = { error: "Something went wrong. Apologise and offer our team on WhatsApp." };
      }
      if (c.name === "place_order" && (r as { placed?: boolean; order?: string }).placed) order = (r as { order: string }).order;
      results.push({ type: "tool_result", tool_use_id: c.id, content: JSON.stringify(r).slice(0, 3000) });
    }
    messages.push({ role: "user", content: results });
  }
  await recordAiUsage(store.id, { in: tin, out: tout, cacheRead: cr, cacheWrite: cw }).catch(() => {});
  console.log(`[site-bot] store ${store.id} chat ${id}: ${tin} in + ${cr} cached + ${cw} cache-write / ${tout} out`);
  reply = reply.slice(0, 2000) || "Ji, bataiye main aapki kya madad kar sakta hoon?";
  history.push({ role: "assistant", text: reply, at: new Date().toISOString() });
  await db.update(siteBotChats).set({ messages: history.slice(-30), updatedAt: new Date() }).where(eq(siteBotChats.id, id));
  return { id, reply, ...(order ? { order } : {}) };
}

/** Public settings the widget needs (name, colour, greeting). */
export function siteBotLook(store: Store) {
  return {
    name: store.name, color: store.primaryColor || "#0B5D4B", logo: store.logoUrl || null,
    greeting: `Namaste 🙏 Main ${store.name} ka assistant hoon. Product, price, delivery, warranty ya order — kuch bhi poochhiye. Aap yahin order bhi kar sakte hain.`,
    chips: ["Kitne din mein delivery hogi?", "COD available hai?", "Warranty kya hai?", "Order karna hai"],
  };
}
