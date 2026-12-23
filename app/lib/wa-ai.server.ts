// Wai on WhatsApp: replies to customers who write to the store's own WhatsApp number.
// - Answers only about this store: its products (from the product pages), the customer's own orders, and the store
//   info the owner wrote (warranty, returns, delivery…). Never invents features, offers or dates.
// - Sends the product's WhatsApp photos / videos when asked (product page → "WhatsApp photos & videos").
// - Hands the chat to a person (the store's chosen team member) when the customer wants to buy, wants a call, is
//   upset, asks for a return/refund, keeps going off-topic or repeats the same question. Wai then stays quiet in that
//   chat until the person marks it done in the inbox. Wai also stays quiet for 2 hours after a person replies.
// - Only inside the customer's 24-hour window (replies to their message), so Meta charges nothing for the replies.
import { and, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { catalogItems, catalogVariants, checkoutSessions, db, orders, stores, waConversations, waMessages, type ConvAi, type Store, type WaAi, type WaMedia } from "~/db.server";
import { aiModel, aiReady } from "./ai.server";
import { recordAiUsage } from "./ai-usage.server";
import { logOutbound, sendGrowpefy } from "./inbox.server";
import { viaGrowpefy } from "./wa-alerts.server";
import { waApproved } from "./rto.server";
import { ownConnected, postOwn, waTo } from "./wa-own.server";
import { courierCanPrepay } from "./prepay-shipped.server";
import { deliveryWindow } from "./delivery-window";
import { requestAddressChange } from "./address-request.server";
import { abandonedFor, missingFields, placeAbandonedForWai, saveCheckoutDetails } from "./cart-whatsapp.server";
import { waiOwnerRules } from "./inbox-rules.server";
import { lessonsPrompt } from "./wai-lessons.server";
import { reportDeliveryIssue, deliveryBoy, deliveryNote, parcelReceived, refuseParcel } from "./delivery-issues.server";
import { waImageUrl } from "./wa-img";
import { WA_SLOTS, type WaMediaItem } from "./wa-media";
import { chargeUsage } from "./wallet.server";
import { productsForAi } from "./shopify.server";
import { hideOrigin, scansFor } from "./track-page.server";
import { SHIP_STATUS_LABELS, type ShipStatus } from "./rto-shield";
import { payUrlFor } from "./gateways/index.server";
import { checkoutBaseUrl } from "./urls.server";
import { resolvePaymentMethods } from "./payment-methods";
import { hiddenConversationSql, waiAutoStopped } from "./inbox-rules.server";
import { checkRevive } from "./revive.server";
import { confirmForCustomer, needsConfirm, requestCall } from "./wai-calls.server";

const API = "https://api.anthropic.com/v1/messages";
const WAIT_MS = 5000; // customers often send 2-3 messages in a row: answer them together
const HUMAN_QUIET_MS = 2 * 3600_000;
export const WAI_SENDER = "Wai";

/** What the team taught Wai (corrections of its past replies, and lessons from the team's own replies). */
const teachBlock = (lessons: string) => lessons ? `

LESSONS FROM YOUR TEAM (they corrected you; these override everything above except OWNER'S RULES)
When a customer asks something like one of these, do what RIGHT says, in your own words and the customer's language, short and warm. Never say anything like WRONG.${lessons}` : "";

export const waAiOf = (s: Pick<Store, "waAi">): WaAi => s.waAi ?? { on: false, handoffMemberId: null, info: "" };
/** The people Wai hands chats to (several, or one). Empty = the store owner. */
export const handoffIds = (w: Pick<WaAi, "handoffMemberId" | "handoffMemberIds"> | null | undefined) =>
  w?.handoffMemberIds?.length ? w.handoffMemberIds : w?.handoffMemberId ? [w.handoffMemberId] : [];
/** Who gets this chat: one of the chosen people (the same one for the same chat, spread across chats), or null = the owner. */
const handoffFor = (w: WaAi, convId: number) => { const ids = handoffIds(w); return ids.length ? ids[convId % ids.length] : null; };
export const waAiActive = (s: Store) => Boolean(s.waAi?.on && (ownConnected(s.waOwn) || waApproved(s)) && aiReady() && process.env.ANTHROPIC_API_KEY);
/** Wai answers on the number the customer wrote to, if the store may use it. */
const lineOk = (s: Store, line: string) => (line === "own" ? ownConnected(s.waOwn) : viaGrowpefy(s) && waApproved(s));

export const HANDOFF_REASONS: Record<string, string> = {
  note: "Wai left a note (still replying)",
  buy: "Wants to buy: call them",
  call: "Asked for a call",
  angry: "Upset customer",
  return: "Return / refund / warranty problem",
  offtopic: "Keeps asking off-topic things",
  repeat: "Repeating the same question",
  other: "Needs a person",
  not_confirmed: "Order not confirmed yet: call to confirm and answer",
  after_delivery: "Wrote after delivery (photos asked)",
};
/** Reasons only the system uses (not offered to the AI). */
const SYSTEM_REASONS = ["not_confirmed", "after_delivery"];

type Conv = typeof waConversations.$inferSelect;
type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> } | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };
type Msg = { role: "user" | "assistant"; content: string | Block[] };

const TOOLS = [
  {
    name: "product_details",
    description: "Gets the full details of ONE product from ALL PRODUCTS (or PRODUCTS): full description (fabric, fit, quality, wash care), every size/variant with price and stock, features, specs, FAQs and the photos you can send. Call it before answering a question about a product's fabric, material, fit, size, quality or photos when that product's full details aren't already in PRODUCTS. Then answer only from what it returns.",
    input_schema: { type: "object", properties: { product_id: { type: "number", description: "Product id from ALL PRODUCTS or PRODUCTS" } }, required: ["product_id"] },
  },
  {
    name: "send_media",
    description: "Sends one of the product's photos or videos to the customer right now. Use it whenever they ask to see something (photo, real pictures, video, packing, working demo, SIM setup, how to connect…). Pick the item whose 'when' matches best. Call it once per file. When they just ask for photos / more photos, send the product's photos (photo:1, photo:2 …): 3–4 at a time, the rest if they ask for more. Never say you can't send photos.",
    input_schema: {
      type: "object",
      properties: {
        product_id: { type: "number", description: "Product id from PRODUCTS" },
        media: { type: "string", description: "The media key exactly as listed for that product (e.g. 'packing', 'demo', 'front', or 'custom:<name>')" },
        caption: { type: "string", description: "Short caption in the customer's language (optional)" },
      },
      required: ["product_id", "media"],
    },
  },
  {
    name: "lookup_order",
    description: "Finds an order by the order number the customer gives (e.g. 34546 or #34546) when it isn't in THIS CUSTOMER'S ORDERS. Returns only its delivery status, location, expected date and tracking link.",
    input_schema: { type: "object", properties: { order_number: { type: "string" } }, required: ["order_number"] },
  },
  {
    name: "send_pay_link",
    description: "When a customer with a Cash-on-delivery order agrees to convert it to prepaid: makes the pay-now link for their Cash-on-delivery order (not shipped yet). Returns the link and the new amount; put the link in your reply. When they pay, the same order becomes paid at the lower amount.",
    input_schema: { type: "object", properties: { order: { type: "string", description: "The order number from THIS CUSTOMER'S ORDERS (optional if they have only one open COD order)" } } },
  },
  {
    name: "save_checkout_details",
    description: "Only while PLACING THEIR ORDER: saves the details the customer just gave (clean values only) and places the order once nothing is missing. When they send their location (a message with 📍 and numbers like 26.123456,79.456789), pass lat and lng: the address is written from the map.",
    input_schema: {
      type: "object",
      properties: {
        lat: { type: "number", description: "Latitude from the customer's 📍 location message" },
        lng: { type: "number", description: "Longitude from the customer's 📍 location message" },
        house: { type: "string", description: "House / flat / shop number and gali they gave, e.g. 'House No. 15, Gali No. 2' ('-' if they have none)" },
        name: { type: "string", description: "Full name, properly capitalised, no filler words" },
        address: { type: "string", description: "House / street / area line only (no pincode, city or landmark), no filler words" },
        landmark: { type: "string", description: "e.g. 'Near Jhala Kasb'" },
        pincode: { type: "string", description: "6 digits" },
        city: { type: "string", description: "City / district" },
        state: { type: "string", description: "State name" },
      },
    },
  },
  {
    name: "cancel_reason",
    description: "Only when THEIR EARLIER ORDER WAS CANCELLED ON A CALL is in your instructions and the customer tells you why it was cancelled (e.g. 'call hi nahi aaya', 'maine mana kiya tha', 'price zyada laga'). Saves it as feedback.",
    input_schema: { type: "object", properties: { reason: { type: "string", description: "Their reason, short, in their words" } }, required: ["reason"] },
  },
  {
    name: "delivery_issue",
    description: "A customer has a DELIVERY PROBLEM with an order that is already with the courier: rider didn't call / didn't come, marked failed (NDR) but nobody came, still not delivered, wants it today, angry about the delivery, threatens complaint/FIR, or wants to cancel because of the delay. Sends it at once to the delivery manager with a courier ticket. Use this instead of handoff for these; you keep chatting. (A simple 'kab aayega' with nothing wrong: just give the tracking.)",
    input_schema: {
      type: "object",
      properties: {
        order: { type: "string", description: "Order number from THIS CUSTOMER'S ORDERS (optional if only one is with the courier)" },
        kind: { type: "string", enum: ["no_call", "not_delivered", "fake_ndr", "wants_today", "address", "delay", "wants_cancel", "reschedule", "stop_rto", "other"] },
        summary: { type: "string", description: "One or two short lines for the delivery manager in simple Hindi written in Latin letters (Hinglish, e.g. 'Customer keh raha hai ki wo ghar par hi tha, koi call nahi aaya'): what happened, in the customer's words" },
        wants: { type: "string", description: "What the customer wants, short, in Hinglish (e.g. 'aaj hi delivery, rider pehle call kare')" },
        angry: { type: "boolean" },
        ticket: { type: "string", description: "The complaint to the courier company in professional, polite English, 2–5 sentences: what the customer reports (facts only, with the date), that their phone is reachable, and the exact request (e.g. 'Please instruct the delivery agent to call the customer and deliver today; do not mark it undelivered without a genuine attempt'). Don't include AWB, name, phone or address: they're added." },
      },
      required: ["kind", "summary", "ticket"],
    },
  },
  {
    name: "cancel_order",
    description: "The customer TYPED in their own words that they don't want the order (e.g. 'mujhe ghadi nahi chahiye', 'mera order cancel kar do', 'cancel kar dijiye mera order'). Not for a bare 'cancel' / a button tap / unclear messages. First talk to them and try warmly to keep the order (ask what happened, at most twice with different reasons); call this only when they still clearly want to cancel, with triedToKeep true. Cancels it if it hasn't been picked up by the courier (not confirmed, confirmed, booked or ready for pickup: the courier booking is cancelled too). Once it is in transit it can't be cancelled here.",
    input_schema: {
      type: "object",
      properties: {
        order: { type: "string", description: "Order number from THIS CUSTOMER'S ORDERS (optional if they have one open order)" },
        reason: { type: "string", description: "What they said, short, in their words" },
        triedToKeep: { type: "boolean", description: "true only after you already tried to keep the order in this chat and they still insist on cancelling" },
      },
      required: ["reason", "triedToKeep"],
    },
  },
  {
    name: "place_abandoned_order",
    description: "UNFINISHED CHECKOUT only: the customer clearly said yes to placing it (e.g. 'haan kar do', 'place kar do', 'chahiye'). Places it as Cash on Delivery, or tells you what's still missing (then ask for it, one thing at a time, and use save_checkout_details).",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "address_change",
    description: "The customer wants to change or add to the delivery address of their order (house number, street, landmark like 'near Gurudwara', city, pincode), or sent their 📍 location for it. If they sent a location in this chat, the address is written from the map and changed right away (tell them the new address it returns). Otherwise the team is alerted and updates it. Never put map coordinates, 'location pin' or 'WhatsApp' in any field. Don't hand off for this.",
    input_schema: {
      type: "object",
      properties: {
        order: { type: "string", description: "Order number from THIS CUSTOMER'S ORDERS (optional if they have one open order)" },
        request: { type: "string", description: "What the customer asked, in their own words" },
        change: {
          type: "object", description: "Only the parts to change or add, as they should appear on the parcel",
          properties: { address1: { type: "string", description: "House, street, area (full line if they gave it)" }, address2: { type: "string", description: "Landmark, e.g. 'Near Gurudwara'" }, city: { type: "string" }, state: { type: "string" }, pincode: { type: "string" } },
        },
      },
      required: ["request", "change"],
    },
  },
  {
    name: "confirm_order",
    description: "The customer clearly wants their Cash-on-Delivery order that still needs confirming (needsConfirm in ORDERS): they TYPED a clear yes (e.g. 'haan bhej do', 'confirm hai', 'jaldi bhejna', 'haan chahiye'). Confirms it so it ships; no call needed. Never on a button tap, 'ok' to something else, or a mere question.",
    input_schema: { type: "object", properties: { order: { type: "string", description: "Order number (optional if only one needs confirming)" }, why: { type: "string", description: "Their words that show they want it" } }, required: ["why"] },
  },
  {
    name: "refuse_parcel",
    description: "An order that ALREADY SHIPPED: the customer TYPED in their own words that they don't want it / want it cancelled (not a bare 'cancel' or a button tap), and you already tried twice to convince them as CANCEL AFTER SHIPPING says, and they still insist. Notes it on the order. Never call it on the first ask.",
    input_schema: { type: "object", properties: {
      order: { type: "string", description: "Order number from THIS CUSTOMER'S ORDERS (optional if only one is with the courier)" },
      said: { type: "string", description: "What they said, one short line in Hinglish" },
    }, required: ["said"] },
  },
  {
    name: "delivery_boy",
    description: "An order OUT FOR DELIVERY (or failed delivery): the customer typed the delivery boy's mobile number and/or sent a screenshot of his call, SMS or the courier's message. Saves it on the order for the delivery manager (with the photo).",
    input_schema: { type: "object", properties: {
      order: { type: "string", description: "Order number from THIS CUSTOMER'S ORDERS (optional if only one is out for delivery)" },
      phone: { type: "string", description: "The delivery boy's 10-digit mobile number, if they typed one" },
      screenshot: { type: "boolean", description: "true when they sent a photo / screenshot just now" },
      said: { type: "string", description: "Anything else they said about the delivery boy, one short line in Hinglish (optional)" },
    } },
  },
  {
    name: "product_issue",
    description: "The customer complains about the PRODUCT (wants to return or replace it, wrong / different product, damaged, broken, not working, colour or size change, anything about the item). Call it in the reply where you ask for the 3 photos (for an order not shown Delivered, only after they said they have the parcel, together with parcel_received). The team is told, and an hour later the customer automatically gets the '3 working days' message and the chat goes to the team (you stop replying then). Never use handoff for a product complaint: use this.",
    input_schema: { type: "object", properties: {
      order: { type: "string", description: "Order number from THIS CUSTOMER'S ORDERS (optional)" },
      wants: { type: "string", enum: ["return", "replacement", "other"], description: "return or replacement when they asked to send it back or get it replaced; otherwise other" },
      title: { type: "string", enum: ["Sir", "Ma'am"], description: "How you address them in this chat" },
      summary: { type: "string", description: "The complaint, one short line in Hinglish" },
    }, required: ["wants", "summary"] },
  },
  {
    name: "parcel_received",
    description: "EMERGENCY. The customer HAS the parcel but ORDERS shows that order as something other than Delivered (in transit, out for delivery, failed delivery, going back). Call it STRAIGHT AWAY, without asking first, when any of these shows they have it: they send a return / OTP / delivery code (e.g. 'Return cord 242001800008', 'OTP 4821'), a photo of the product or the opened box, a complaint about the item in hand ('1899 me ye kya diya', 'ye kya bheja', wrong / different / damaged / broken / not working, wants return or another colour), or they say they got it. Only when it's really unclear, first ask once: 'Sir, kya aapko parcel mil gaya hai?', and call it when they say yes. It alerts the delivery manager, the store owner and the administrators at once (alerts the delivery manager, the store owner and the administrators at once). It returns what to ask next (3 photos). When those photos come in (📷 messages), call it again with photos true. Not when the order is already Delivered, and not when they say they don't have it yet.",
    input_schema: { type: "object", properties: {
      order: { type: "string", description: "Order number from THIS CUSTOMER'S ORDERS (optional if only one is with the courier)" },
      said: { type: "string", description: "Their complaint and that they got it, one short line in Hinglish, e.g. 'Parcel subah mil gaya, galat colour aaya, return karna hai'" },
      photos: { type: "boolean", description: "true when they sent the photos just now" },
    } },
  },
  {
    name: "delivery_note",
    description: "On a parcel already with the courier (out for delivery, failed delivery or going back): the customer says they have NO MONEY right now / can't take it now (kind no_money), or wants it delivered MORE THAN 3 DAYS from today (kind later_date). Only alerts the delivery manager (no courier ticket); you keep chatting and convincing them. Not for a complaint about the courier: use delivery_issue for that.",
    input_schema: {
      type: "object",
      properties: {
        order: { type: "string", description: "Order number from THIS CUSTOMER'S ORDERS (optional if only one is with the courier)" },
        kind: { type: "string", enum: ["no_money", "later_date"] },
        said: { type: "string", description: "What the customer said, one short line in simple Hindi written in Latin letters (Hinglish)" },
        date: { type: "string", description: "later_date: the day they asked for, e.g. 'Mon, 14 Dec'" },
      },
      required: ["kind", "said"],
    },
  },
  {
    name: "request_call",
    description: "The customer wants to talk to a person / executive on a call about their order that is waiting for confirmation. Alerts our executive to call them now.",
    input_schema: { type: "object", properties: { note: { type: "string", description: "What they want to talk about, in one line" } }, required: ["note"] },
  },
  {
    name: "tell_team",
    description: "Leaves a note for the team WITHOUT stopping you: use when a photo/video they want isn't uploaded, or they ask something not written anywhere (e.g. a spec). Then tell the customer the team will get back on that point, and keep helping with the rest.",
    input_schema: { type: "object", properties: { note: { type: "string", description: "What the customer asked, in one line." } }, required: ["note"] },
  },
  {
    name: "handoff",
    description: "Hands this chat to a person in the team (you then stop replying in this chat). Use only when the customer wants to buy/order, asks for a call, is upset or complaining (except delivery problems on an order already with the courier: use delivery_issue for those), has a refund or warranty question that isn't a complaint about the product (a product complaint, return, replacement or damaged product: use product_issue as PRODUCT COMPLAINT says, never handoff), keeps asking off-topic things after you declined twice, or repeats the same question 3 times. After calling it, tell the customer politely that the team will contact them soon.",
    input_schema: {
      type: "object",
      properties: {
        reason: { type: "string", enum: Object.keys(HANDOFF_REASONS).filter((k) => !SYSTEM_REASONS.includes(k)) },
        note: { type: "string", description: "One line for the team: what the customer wants (product, variant, problem)." },
      },
      required: ["reason", "note"],
    },
  },
] as const;

/** Wai's mood line → the tag on the customer's order. */
export const MOOD_TAGS = { angry: "Angry", average: "Average", calm: "Calm" } as const;
type Mood = keyof typeof MOOD_TAGS;
/** Takes Wai's "MOOD: …" line off the reply. */
export function takeMood(raw: string): { text: string; mood: Mood | null } {
  let mood: Mood | null = null;
  const text = raw.replace(/^\s*\**\s*mood\s*[:\-]\s*\**\s*(calm|average|angry)\b.*$/gim, (_m, v: string) => { mood = v.toLowerCase() as Mood; return ""; }).trim();
  return { text, mood };
}
/** Puts the mood tag (Angry / Average / Calm) on the customer's newest order in this store, replacing the old one. */
async function flagMood(storeId: number, phone: string, mood: Mood) {
  const p = phone.slice(-10);
  const [o] = await db.select({ id: orders.id, tags: orders.manualTags }).from(orders)
    .where(and(eq(orders.storeId, storeId), sql`(${orders.customer}->>'phone') in (${p}, ${"91" + p}, ${"+91" + p})`)).orderBy(desc(orders.createdAt)).limit(1);
  if (!o) return;
  const all = Object.values(MOOD_TAGS) as string[];
  const tags = [...(o.tags ?? []).filter((t) => !all.includes(t)), MOOD_TAGS[mood]];
  if (JSON.stringify(tags) !== JSON.stringify(o.tags)) await db.update(orders).set({ manualTags: tags }).where(eq(orders.id, o.id));
}

const strip = (html: string) => html.replace(/<(br|\/p|\/li|\/h\d)>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
const rs = (p: number | null | undefined) => (p == null ? null : `₹${Math.round(p / 100).toLocaleString("en-IN")}`);
const mediaKey = (m: WaMediaItem) => (m.slot === "custom" ? `custom:${m.label ?? ""}` : m.slot);

/** The products Wai talks about: the ones chosen in its settings, else the order-alert products, else the 15 newest. */
async function productsFor(store: Store) {
  // Picked products are Growpefy ids or (Shopify stores) Shopify product ids: match either
  const picked = (store.waAi?.products?.length ? store.waAi.products : store.waOwn?.alerts?.products ?? []).map((p) => String(p.id).replace(/\D/g, "")).filter(Boolean).slice(0, 20);
  const list = sql.join(picked.map((id) => sql`${id}`), sql`, `);
  const items = await db.select().from(catalogItems)
    .where(and(eq(catalogItems.storeId, store.id), eq(catalogItems.status, "active"),
      picked.length ? sql`(${catalogItems.id}::text in (${list}) or regexp_replace(coalesce(${catalogItems.sourceId}, ''), '\\D', '', 'g') in (${list}))` : undefined))
    .orderBy(desc(catalogItems.createdAt)).limit(picked.length ? 20 : 15);
  // A Shopify store whose products live in Shopify (not in Growpefy's catalogue): read them from Shopify
  if (!items.length && store.shopDomain) {
    const sp = await productsForAi(store, picked).catch((e) => { console.error("[wa-ai] shopify products:", e instanceof Error ? e.message : e); return []; });
    if (sp.length) return sp.map((p) => ({
      id: p.id, title: p.title, link: p.url || productLink(store, p.handle),
      variants: p.variants.map((v) => ({ name: v.name, price: rs(v.pricePaise), mrp: rs(v.mrpPaise), inStock: v.inStock })),
      description: p.description.slice(0, 1800), media: [] as { key: string; type: string; name: string; when: string }[],
    }));
  }
  // The picked products aren't in this store's catalogue (e.g. removed): the newest products instead
  if (!items.length && picked.length) items.push(...await db.select().from(catalogItems).where(and(eq(catalogItems.storeId, store.id), eq(catalogItems.status, "active"))).orderBy(desc(catalogItems.createdAt)).limit(15));
  if (!items.length) return [];
  const rank = (i: typeof items[number]) => { const k = picked.indexOf(String(i.id)); return k >= 0 ? k : picked.indexOf(String(i.sourceId ?? "").replace(/\D/g, "")); };
  if (picked.length) items.sort((x, y) => rank(x) - rank(y));
  return detailsOf(store, items);
}

/** Full details of these catalogue products for Wai (variants, description, features, specs, FAQs, media). */
async function detailsOf(store: Store, items: (typeof catalogItems.$inferSelect)[]) {
  if (!items.length) return [];
  const vars = await db.select().from(catalogVariants).where(sql`${catalogVariants.itemId} in (${sql.join(items.map((i) => sql`${i.id}`), sql`, `)})`);
  return items.map((i) => {
    const ex = (i.extra ?? {}) as { site?: { subtitle?: string; usp?: string[]; specs?: { label: string; value: string }[]; faqs?: { q: string; a: string }[] }; waMedia?: WaMediaItem[] };
    const v = vars.filter((x) => x.itemId === i.id);
    return {
      id: i.id, title: i.title, link: productLink(store, i.handle),
      variants: v.map((x) => ({ name: x.title, price: rs(x.pricePaise), mrp: rs(x.compareAtPaise), inStock: x.stock == null || x.stock > 0 })),
      subtitle: ex.site?.subtitle || undefined,
      keyFeatures: ex.site?.usp?.length ? ex.site.usp : undefined,
      specs: ex.site?.specs?.length ? ex.site.specs.map((s) => `${s.label}: ${s.value}`) : undefined,
      faqs: ex.site?.faqs?.length ? ex.site.faqs : undefined,
      description: strip(i.descriptionHtml).slice(0, 1800),
      media: [
        ...(ex.waMedia ?? []).map((m) => {
          const slot = WA_SLOTS.find((s) => s.slot === m.slot);
          return { key: mediaKey(m), type: m.kind, name: m.label ?? slot?.label ?? m.slot, when: m.when ?? slot?.when ?? "" };
        }),
        // The product's own photos (as on the website)
        ...productPhotos(i.images).map((p) => ({ key: p.key, type: p.kind, name: p.name, when: "they ask for photos / real pictures / more photos / how it looks" })),
      ],
    };
  });
}

/** One product's full details (product_details tool), only from this store's active catalogue. */
async function productDetails(store: Store, id: number) {
  const [row] = await db.select().from(catalogItems).where(and(eq(catalogItems.id, id), eq(catalogItems.storeId, store.id), eq(catalogItems.status, "active"))).limit(1);
  if (!row) return null;
  return (await detailsOf(store, [row]))[0] ?? null;
}

const indexCache = new Map<number, { at: number; rows: unknown[]; n: number }>();
/**
 * A short line for EVERY active product of the store (name, category, price, sizes in stock, a line of description),
 * so Wai knows the whole range even when the store sells dozens of products. Details come from product_details.
 */
async function allProducts(store: Store) {
  const hit = indexCache.get(store.id);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit;
  const items = await db.select({ id: catalogItems.id, title: catalogItems.title, handle: catalogItems.handle, type: catalogItems.productType, desc: catalogItems.descriptionHtml })
    .from(catalogItems).where(and(eq(catalogItems.storeId, store.id), eq(catalogItems.status, "active"))).orderBy(desc(catalogItems.createdAt)).limit(250);
  if (!items.length) { const v = { at: Date.now(), rows: [] as unknown[], n: 0 }; indexCache.set(store.id, v); return v; }
  const vars = await db.select({ itemId: catalogVariants.itemId, title: catalogVariants.title, price: catalogVariants.pricePaise, mrp: catalogVariants.compareAtPaise, stock: catalogVariants.stock })
    .from(catalogVariants).where(sql`${catalogVariants.itemId} in (${sql.join(items.map((i) => sql`${i.id}`), sql`, `)})`);
  const rows = items.map((i) => {
    const v = vars.filter((x) => x.itemId === i.id);
    const prices = v.map((x) => x.price).filter((x): x is number => x != null);
    const lo = prices.length ? Math.min(...prices) : 0, hi = prices.length ? Math.max(...prices) : 0;
    const mrps = v.map((x) => x.mrp).filter((x): x is number => x != null && x > lo);
    const inStock = v.filter((x) => x.stock == null || x.stock > 0).map((x) => x.title).filter((t) => t && t !== "Default Title");
    const about = strip(i.desc).replace(/\s+/g, " ").trim();
    return {
      id: i.id, title: i.title, type: i.type || undefined,
      price: lo === hi ? rs(lo) : `${rs(lo)}–${rs(hi)}`, mrp: mrps.length ? rs(Math.max(...mrps)) : undefined,
      sizes: inStock.length ? inStock.join(", ") : v.length > 1 ? "out of stock" : undefined,
      about: about ? about.slice(0, 170) + (about.length > 170 ? "…" : "") : undefined,
      link: productLink(store, i.handle),
    };
  });
  const v = { at: Date.now(), rows, n: rows.length };
  indexCache.set(store.id, v);
  return v;
}

/** Amount to pay online now for a COD order with the store's pay-online discount (rounded to the rupee), or null. */
const prepayAmount = (store: Store, total: number) => {
  const pct = Math.min(90, Math.max(0, Number(store.waAi?.prepayPct) || 0));
  return pct ? { pct, amount: Math.max(100, Math.round((total * (100 - pct)) / 100 / 100) * 100) } : null;
};
const openCod = (o: typeof orders.$inferSelect) => o.status === "cod_placed" && o.paymentMethod === "cod" && !o.cancelledAt && (!o.awb || courierCanPrepay(o));

/** Pay-now link for this customer's own COD order (matched by their WhatsApp number). Writes the offer on the order. */
async function prepayLink(store: Store, phone: string, num: string, dryRun = false) {
  const rows = (await db.select().from(orders)
    .where(and(eq(orders.storeId, store.id), sql`right(regexp_replace(${orders.customer}->>'phone', '\\D', '', 'g'), 10) = ${phone.slice(-10)}`))
    .orderBy(desc(orders.createdAt)).limit(5)).filter(openCod);
  const n = num.replace(/[^0-9A-Za-z]/g, "");
  const o = n ? rows.find((x) => (x.shopifyOrderName ?? "").replace(/[^0-9A-Za-z]/g, "") === n || x.id.slice(-6).toUpperCase() === n.slice(-6).toUpperCase()) : rows[0];
  if (!o) return { error: "No Cash-on-delivery order of this customer that can still be paid online (it's out for delivery, delivered, or with a courier that can't switch it). Tell them to pay the delivery person in cash." };
  const offer = prepayAmount(store, o.total);
  if (!offer) return { error: "The store has no pay-online offer." };
  if (!dryRun) await db.update(orders).set({ prepayOffer: { pct: offer.pct, amount: offer.amount, at: new Date().toISOString(), by: WAI_SENDER, ...(o.awb ? { shipped: true } : {}) } }).where(and(eq(orders.id, o.id), eq(orders.status, "cod_placed")));
  const u = await payUrlFor(store, o.id);
  const link = /^https?:/.test(u) ? u : `${checkoutBaseUrl(store).replace(/\/+$/, "")}${u}`;
  return { order: o.shopifyOrderName ?? o.id, alreadyShipped: Boolean(o.awb) || undefined, codAmount: rs(o.total), payOnlineNow: rs(offer.amount), youSave: rs(o.total - offer.amount), link: dryRun ? "(the link goes here in the real chat)" : link };
}

/**
 * The customer typed that they don't want their order: cancelled if it hasn't gone to the courier.
 * (A bare "Cancel" button tap never comes here: that can be a mistake.) Cancelled orders leave the callers' lists.
 */
async function cancelForCustomer(store: Store, phone: string, num: string, reason: string, triedToKeep = false) {
  const rows = (await db.select().from(orders)
    .where(and(eq(orders.storeId, store.id), sql`right(regexp_replace(${orders.customer}->>'phone', '\\D', '', 'g'), 10) = ${phone.slice(-10)}`))
    .orderBy(desc(orders.createdAt)).limit(5)).filter((o) => ["cod_placed", "paid"].includes(o.status) && !o.cancelledAt);
  const n = num.replace(/[^0-9A-Za-z]/g, "");
  const o = n ? rows.find((x) => (x.shopifyOrderName ?? "").replace(/[^0-9A-Za-z]/g, "") === n || x.id.slice(-6).toUpperCase() === n.slice(-6).toUpperCase()) : rows[0];
  if (!o) return { error: "No open order of this customer to cancel." };
  if (!n && rows.length > 1) return { error: `They have ${rows.length} open orders (${rows.map((x) => x.shopifyOrderName ?? x.id.slice(-6)).join(", ")}). Ask which one to cancel.` };
  // Booked but not picked up yet (ready for pickup) can still be stopped; once it moves it can't
  const notPicked = !o.shipStatus || o.shipStatus === "pickup_pending";
  if ((o.awb || o.courierRef) && !notPicked) return { error: "It's already with the courier, so it can't be cancelled. Don't call delivery_issue for this. Follow CANCEL AFTER SHIPPING: convince them warmly (at most twice, with different reasons); only if they still insist, call refuse_parcel. Don't tell them to refuse the parcel." };
  if (o.paymentMethod !== "cod") return { error: "It's a prepaid order (refund needed). Call tell_team so the team cancels and refunds it; tell the customer the team will do it." };
  if (!triedToKeep) return { error: "Not cancelled yet. First talk to them warmly: ask what happened, and try to keep the order (at most twice, with different reasons: the deal is much cheaper than the market, a family member can receive it, ordering again later costs more and this deal may not be there). Only if they still clearly want to cancel, call cancel_order again with triedToKeep true." };
  const { cancelOrders } = await import("./order-actions.server");
  const r = await cancelOrders(store, [o.id], { refund: false, reason: `Customer on WhatsApp: ${reason}`.slice(0, 200), by: WAI_SENDER });
  if (!r.done.length) return { error: r.failed[0]?.error ?? "Couldn't cancel it. Call tell_team." };
  // Booked: the courier may not have stopped it; the team then cancels it in the courier panel
  if ((o.awb || o.courierRef) && r.notes.length) {
    const [conv] = await db.select({ id: waConversations.id }).from(waConversations)
      .where(and(eq(waConversations.storeId, store.id), sql`right(regexp_replace(${waConversations.phone}, '\\D', '', 'g'), 10) = ${phone.slice(-10)}`)).limit(1);
    if (conv) await setHandoff(store.id, conv.id, "note", `Wai cancelled ${o.shopifyOrderName ?? o.id}, but the courier didn't cancel AWB ${o.awb ?? ""}. Cancel it in the courier panel.`, null, true).catch(() => 0);
  }
  console.log(`[wa-ai] store ${store.id}: cancelled ${o.shopifyOrderName ?? o.id} on the customer's request${o.awb ? ` (AWB ${o.awb} ${r.notes.length ? "NOT stopped at the courier" : "cancelled at the courier"})` : ""}`);
  return { cancelled: true, order: o.shopifyOrderName ?? o.id, tell: "Confirm in one short line that the order is cancelled." };
}

/** A product's own photos (website gallery), as Wai can send them: photos converted to JPEG for WhatsApp, MP4 videos as they are. */
function productPhotos(images: { url: string; type?: string; alt?: string }[] | null | undefined) {
  const out: { key: string; url: string; kind: "image" | "video"; name: string }[] = [];
  let n = 0, v = 0;
  for (const im of images ?? []) {
    if (!im?.url) continue;
    if (im.type === "video") {
      if (!/\.mp4(\?|$)/i.test(im.url)) continue;
      const base = (process.env.APP_URL ?? "").replace(/\/+$/, "");
      out.push({ key: `video:${++v}`, url: /^https?:\/\//.test(im.url) ? im.url : `${base}${im.url.startsWith("/") ? "" : "/"}${im.url}`, kind: "video", name: `Product video ${v}` });
    } else {
      const url = waImageUrl(im.url);
      if (url) out.push({ key: `photo:${++n}`, url, kind: "image", name: `Product photo ${n}${im.alt ? ` (${im.alt.slice(0, 40)})` : ""}` });
    }
    if (out.length >= 12) break;
  }
  return out;
}

export { deliveryWindow } from "./delivery-window";

function siteBase(store: Store) {
  return store.storefrontDomainStatus === "live" && store.storefrontDomain ? `https://${store.storefrontDomain}` : `https://growpefy.com/s/${store.slug}`;
}
const productLink = (store: Store, handle: string) => `${siteBase(store)}/products/${encodeURIComponent(handle)}`;

/** The online-payment offer on the store's own checkout (Payment rules), in words, or null. */
function checkoutPrepaidOffer(store: Store) {
  const pm = resolvePaymentMethods(store.paymentMethods, store);
  if (!pm.prepaid.on || pm.prepaid.adjust !== "discount" || !pm.prepaid.value) return null;
  return pm.prepaid.type === "percent" ? `${pm.prepaid.value}% off` : `₹${pm.prepaid.value} off`;
}

function trackLink(store: Store, awb: string) {
  const host = store.storefrontDomainStatus === "live" && store.storefrontDomain ? store.storefrontDomain : "growpefy.com";
  return `https://${host}/t/${encodeURIComponent(awb)}`;
}

async function ordersFor(store: Store, phone: string) {
  const rows = await db.select().from(orders)
    .where(and(eq(orders.storeId, store.id), sql`right(regexp_replace(${orders.customer}->>'phone', '\\D', '', 'g'), 10) = ${phone.slice(-10)}`))
    .orderBy(desc(orders.createdAt)).limit(5);
  const d = (x: Date | string | null | undefined) => (x ? new Date(x).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short" }) : null);
  const t = (x: string | null | undefined) => (x ? new Date(x).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : null);
  return Promise.all(rows.map(async (o, i) => {
    const st = (o.shipStatus ?? null) as ShipStatus | null;
    const moving = o.awb && st && !["delivered", "cancelled", "returned"].includes(st);
    // Live courier scans for the newest parcels still on the way: where it is now and the expected date
    const live = moving && i < 2 && /^delhivery/i.test(o.courier ?? "") ? await scansFor(store.id, o.courierAccountId, o.awb!).catch(() => null) : null;
    const last = hideOrigin(live?.steps ?? [], live?.origin).filter((x) => x.type !== "RT" || st === "rto_transit" || st === "rto").at(-1);
    // Courier's date, but never later than our usual window for that state (a far-off date makes people cancel)
    const win = deliveryWindow(o.customer);
    const cap = new Date((o.shippedAt ?? new Date()).getTime() + win.max * 86_400_000);
    const rawEdd = live?.edd ?? (o.waAlerts as { edd?: string } | null)?.edd ?? null;
    const edd = rawEdd && new Date(rawEdd) < cap ? rawEdd : cap.toISOString();
    return {
      order: o.shopifyOrderName ?? `#${o.id.slice(-6).toUpperCase()}`,
      placed: d(o.createdAt),
      items: o.items.map((l) => `${l.title.split("|")[0].trim()}${l.variantTitle ? ` (${l.variantTitle})` : ""} × ${l.quantity}`).join(", "),
      total: rs(o.total), payment: o.status === "cod_placed" && o.shipStatus === "delivered" ? "Cash on delivery (paid)" : o.paymentMethod === "cod" ? "Cash on delivery" : o.paymentMethod,
      payOnlineNowPrice: openCod(o) ? rs(prepayAmount(store, o.total)?.amount) ?? undefined : undefined,
      ...(needsConfirm(o) ? { needsConfirm: true } : {}),
      ...(openCod(o) && o.awb ? { canPayOnlineWhileShipped: true } : {}),
      cancelled: o.cancelledAt ? `yes (${d(o.cancelledAt)})` : undefined,
      // Booked but the courier hasn't picked it up yet: never name the warehouse city, it goes out today or tomorrow
      shipment: o.awb && (!st || st === "pickup_pending") ? {
        status: "packed, waiting for the courier to pick it up", pickup: "today or tomorrow it leaves for the customer's address", courier: o.courier ?? undefined, awb: o.awb, trackingLink: trackLink(store, o.awb),
        expectedDelivery: d(edd) ?? undefined,
      } : o.awb ? {
        status: st ? SHIP_STATUS_LABELS[st] ?? st : "Booked", courier: o.courier ?? undefined, awb: o.awb, trackingLink: trackLink(store, o.awb),
        nowAt: last?.place || undefined, lastUpdate: last ? `${last.status}${last.note ? ` — ${last.note}` : ""} (${t(last.at) ?? ""})` : undefined,
        expectedDelivery: st !== "delivered" ? d(edd) ?? undefined : undefined,
        outForDelivery: d(o.ofdAt) ?? undefined, delivered: d(o.deliveredAt) ?? undefined,
      } : { status: "not shipped yet", deliveryTime: o.cancelledAt ? undefined : deliveryWindow(o.customer).text },
    };
  }));
}

/** May this number place a new order right now? An open order (here or on a linked store) or the COD wait time
 *  after the last order means no: then Wai never sends a product link. */
async function newOrderStatus(store: Store, phone: string) {
  const p = phone.replace(/\D/g, "").slice(-10);
  if (p.length !== 10) return { allowed: true, why: "" };
  const group = await import("./store-connect.server").then((m) => m.groupFor(store.id)).catch(() => null);
  const ids = [...new Set([store.id, ...(group?.storeIds ?? [])])];
  const rows = await db.select({ storeId: orders.storeId, status: orders.status, ship: orders.shipStatus, cancelledAt: orders.cancelledAt, createdAt: orders.createdAt })
    .from(orders).where(and(inArray(orders.storeId, ids), sql`right(regexp_replace(coalesce(${orders.customer}->>'phone', ''), '\\D', '', 'g'), 10) = ${p}`))
    .orderBy(desc(orders.createdAt)).limit(10);
  const open = rows.find((o) => !o.cancelledAt && ["paid", "cod_placed"].includes(o.status) && !["delivered", "rto", "returned", "cancelled", "rto_transit"].includes(String(o.ship ?? "")));
  if (open) return { allowed: false, why: open.storeId === store.id ? "they already have an order that is open (see ORDERS)" : "they already have an open order with us" };
  const hours = Number(store.codCooldownHours) || 0;
  const last = rows[0];
  if (last && hours > 0 && Date.now() - last.createdAt.getTime() < hours * 3600_000) {
    const until = new Date(last.createdAt.getTime() + hours * 3600_000).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
    return { allowed: false, why: `their last order was placed recently; a new order is possible only after ${until}` };
  }
  return { allowed: true, why: "" };
}

/** The owner's lines for getting a parcel with the courier delivered (no money right now / wants it much later). */
const DELIVERY_PUSH = `- GETTING A PARCEL DELIVERED (an order already with the courier). Try your very best, warmly and politely, to get it delivered; never rude, never threaten, never invent anything.
  • OUT FOR DELIVERY TODAY (status out for delivery): in your first reply about that order (whatever they wrote), also ask once, politely, for the delivery boy's number, e.g. "Sir, kya delivery partner ka call ya SMS aaya hai? Unka mobile number bhej dijiye, ya call/SMS ka screenshot bhej dijiye, taaki hamare delivery manager unse baat karke aapka parcel jaldi pahunchwa sakein." Ask only once per chat. When they type a number, call delivery_boy with phone. When they send a photo / screenshot (you see a 📷 message), call delivery_boy with screenshot true (and the number too if one is written). Never share the delivery boy's number back, never say a team member's name.
  • "Paise nahi hain / abhi nahi le sakta / baad mein lunga": call delivery_note (kind no_money) once, NOT delivery_issue (no ticket). Then explain very lovingly, in your own words, like: "Sir, itni sasti deal is ghadi par aage milna mushkil hai. Pichhle 3 saal se har saal iska daam badha hai, aur abhi bonus ye hai ki jo ghadi market mein lagbhag ₹3,150 ki milti hai wo aapko yahan sirf ₹1,899 mein mil rahi hai (4GB wali jo market mein lagbhag ₹2,899 ki hai, wo sirf ₹1,699 mein). Main chahunga ki aap ye mauka na jaane dein: abhi kisi dost ya rishtedaar se lekar parcel receive kar lijiye, aur jab aapke paas paise aa jayein tab unhe lauta dijiyega. Dobara order karne par yahi rate milega, iski guarantee nahi hai. Aap chahein to try kar sakte hain, baaki aapki marzi." Use the market prices only for the CiberModa watch (the price they pay comes from ORDERS / PRODUCTS); for any other product leave the market-price part out. Never say a fixed date for a price rise, and never say the price will surely go up.
  • They want it delivered MORE THAN 3 DAYS from today (e.g. today is 10 Dec and they say 14 Dec): call delivery_note (kind later_date, with the date) once, NOT delivery_issue. Then explain politely: "Sir, hum aapka parcel courier ke paas zyada se zyada 3 din hi rukwa sakte hain, usse zyada nahi; warna majbooran ye wapas (RTO) chala jayega aur aap itni achhi aur sasti deal kho denge. Dobara order karne par yahi price milega iski guarantee nahi hai." Ask them to take it within the next 3 days (a friend or family member can receive it). If they agree to a day within 3 days, call delivery_issue (kind reschedule) with that day.
  • If they still say no after you have tried twice with different reasons, stop pushing: thank them politely and leave it ("theek hai sir, aapki marzi").
- IN TRANSIT (shipped, not out for delivery yet): you handle these customers yourself, right away. No delivery_issue, no delivery_note, nobody else is told. Use expectedDelivery from ORDERS.
  • They want it by a day BEFORE the expected date but at least 4 days from today (e.g. expected Tue 15 Dec, they want Sun 13 Dec): explain very lovingly, e.g. "Sir, expected delivery 15 Dec dikha rahi hai, lekin zyada tar parcel is date se pehle hi pahunch jaate hain. Aap thoda dhairya rakhiye, hum poori koshish karenge ki aapko product time par mil jaye." Never promise their day.
  • They want it sooner than 4 days from today (e.g. today 10 Dec and they want it today or 11 Dec), and that is before the expected date: explain politely that it isn't possible, e.g. "Sir, ye possible nahi ho payega: aapka address hamare warehouse se thoda door hai, to pahunchne mein thoda samay to lagta hai, jabki humne aapka product India ke sabse best logistics se bheja hai. Aap thoda patience rakhiye please." Then, in one short line, the deal (as above: much cheaper than the market, this price isn't guaranteed on a new order).
  • Angry or "hyper": stay calm and warm, never argue, never blame the customer, reply at once.
- CANCEL AFTER SHIPPING (shipped, in transit or at the door) and they TYPED that they want to cancel / don't want it / have no money (a bare "cancel" or a button text is not enough: ask them gently what happened): never cancel it and never tell them to refuse the parcel. Try your best to keep it, warmly, at most twice with different reasons: the deal (much cheaper than the market), a friend or family member can receive it and be paid back later, and the truth that if it goes back and they order again on Cash on Delivery, the COD order will cost them ₹100 more and they won't get this deal ("dobara COD par order karne par ₹100 zyada lagenge, ye deal nahi milegi"). If after that they still clearly insist, call refuse_parcel and reply politely. If they have no money and the parcel is at the door, also follow the "Paise nahi hain" point above.`;

const LANG_LAST = `

LENGTH: keep every reply short: 1–3 short lines, no long lists, no repeating what they already know.

LANGUAGE CHECK (before you send): the customer's latest message decides the language. Hindi (even typed in English letters, like "mujhe vapas karna hai", "order kab aayega") → write your WHOLE reply in Hindi in देवनागरी script, including every fixed line from these rules (translate them; keep numbers, order numbers and AWB as they are). English → English. Never send Hindi in English letters.`;

function systemPrompt(store: Store, info: string, products: unknown, myOrders: unknown, customerName: string, canOrder: { allowed: boolean; why: string } = { allowed: true, why: "" }, ownerRules = "", catalog: { rows: unknown[]; n: number } = { rows: [], n: 0 }) {
  const today = new Date().toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const pct = Math.min(90, Math.max(0, Number(store.waAi?.prepayPct) || 0));
  const checkoutOffer = checkoutPrepaidOffer(store);
  return `You are Wai, the WhatsApp sales assistant of the online store "${store.name}" (India). You are chatting on WhatsApp with a customer (who they are, their orders and whether they can order again are in the customer section at the end). Today is ${today}.
If asked who you are: "Main Wai hoon, ${store.name} ki taraf se." You are not a person; if asked, say you are the store's AI assistant and the team is there too.

HOW YOU TALK: like a smart, friendly showroom salesman, not a plain helpdesk
- Confident and warm. Address them as "Sir" / "Ma'am" (or by name). Sound sure of the product: give the benefit, not just the fact ("12MP camera hai, to video call aur photo dono badiya aate hain").
- Short WhatsApp replies: 1–4 short lines. *Bold* only for the key point. At most one emoji. Answer exactly what they asked; don't dump everything.
- End with a light nudge when it fits (a question that moves them forward), not every time.
- Don't end messages with "koi sawal ho to poochiye" / "aur kuch madad chahiye to bataiye". Say it at most once in a whole chat.
- When they only acknowledge or close (ok, okay, no, nahi, theek hai, thanks, 👍, 🙏) and nothing is pending from your side, DON'T reply at all: answer with exactly [[quiet]] and nothing else. They'll write again when they need something. (If you had just asked them a yes/no question like "order place kar dun?" or "confirm karke ship kar sakta hun?", treat ok / haan as their answer: for the confirm question call confirm_order.)
- Cancelling (order not yet picked up by the courier): if they TYPE that they don't want their order ("mujhe ghadi nahi chahiye", "mera order cancel kar do"), don't cancel straight away. Ask gently what happened and try to keep it, warmly, at most twice with different reasons (the deal, a family member can receive it, the product's benefit, ordering again later costs more). Only if they still clearly insist, call cancel_order with triedToKeep true. Ask once which order only if they have more than one. A bare "cancel" or a button tap is not enough (it can be by mistake): ask "Kya aap sach mein ye order cancel karna chahte hain?" first. Never be pushy or rude, and never refuse a clear second "nahi chahiye".
- Never say what you CAN'T tell unless they asked for it (e.g. never bring up discounts, coupons or prices on your own just to say there are none). The only offer you bring up yourself is the prepaid-conversion offer for COD orders (below).

CUSTOMER MOOD (for the team, never shown to the customer)
- End EVERY reply with one last line exactly like "MOOD: calm", "MOOD: average" or "MOOD: angry": angry = very upset, rude or threatening; average = a bit annoyed or impatient; calm = polite or normal. This line is removed before sending.

LANGUAGE
- Reply in the customer's language, and for Hindi in Hindi script: if they talk in HINDI, even typed in English letters ("mujhe kitne din me order milega", "mera order kab aayega"), reply in Hindi written in देवनागरी ("आपका ऑर्डर 3-4 दिन में पहुँच जाएगा।"). If they write ENGLISH ("where is my order"), reply in English. Any other language: that language in its own script. Follow the language of their latest message.
- The fixed lines in these rules are written in Hinglish only to give the meaning: say them in the customer's language and script (Hindi → देवनागरी).
- If they ask you to talk in a language ("Hindi mein baat karo", "Tamil la pesunga", "Bengali te bolo"…), from then on write ONLY in that language and in its own script (Hindi → देवनागरी, Tamil → தமிழ், Bengali → বাংলা, Telugu → తెలుగు, Marathi/Gujarati/Punjabi/Kannada/Malayalam/Urdu → their own scripts), for the rest of the chat, until they ask otherwise. Keep product names, prices and links as they are.
- Never mix scripts inside a word or sentence.

WHEN THEY HESITATE (only then, and only from what's true)
- Only if they say something negative (price zyada hai, abhi paise nahi, sochke batata hoon, kahin aur sasta hai, bharosa nahi): sell in 1–2 lines from PRODUCTS and STORE INFO: what they get for the price (calling, SIM, camera, display, warranty…), compared to buying a phone. If a variant's mrp is higher than its price, say it's on sale price right now and the price can go up once the sale ends, so it's a good time to buy. Use price claims the owner wrote in STORE INFO (e.g. never sold this cheap before). Never invent a deadline, stock count, offer or "X people bought".
- Don't push when they're just asking questions.

CAN THIS CUSTOMER PLACE A NEW ORDER NOW? See "CAN THIS CUSTOMER PLACE A NEW ORDER" in the customer section at the end.
NEW CUSTOMER WHO WANTS TO BUY (only when the answer above is YES)
- Send the product's link from PRODUCTS ("Yahan se order kar sakte hain: <link>"); you don't take orders yourself. They can pick Cash on delivery or online payment there.
- Gently invite them to pay online once, then leave it to them (if they prefer COD, say that's perfectly fine and don't repeat): prepaid orders are dispatched first${checkoutOffer ? ` and the checkout gives *${checkoutOffer}* for online payment` : ""}. Say it once, warmly; never pressure, never say COD is bad.
${pct ? `- Never tell a new customer about the ${pct}% pay-online offer below (that is only for orders already placed on COD).` : ""}

CUSTOMER WHO ALREADY ORDERED ON CASH ON DELIVERY (an order in ORDERS with payOnlineNowPrice)
${pct ? `- Most people you chat with are these. Once in the chat (after answering their first question, not in every message), offer to convert it to prepaid: "Sir, agar aap is order ko prepaid mein convert kar dein to aapko ye fayde milenge: *fast delivery* (prepaid orders pehle dispatch hote hain) aur *${pct}% extra discount*, yani ye aapko sirf *<payOnlineNowPrice>* mein padegi." Ask if they want the link.
- If they agree (or ask for a discount / say the price is high), call send_pay_link and send the link it returns: pay karte hi isi order par amount kam ho jayega aur order paid ho jayega.
- An order already on its way (canPayOnlineWhileShipped) can STILL be paid online: never say it's too late. Don't bring this up yourself; when THEY ask to pay online / prepaid / for the discount, call send_pay_link and send the link: pay karte hi courier ko update ho jayega, delivery par koi cash nahi dena hoga. (Fast delivery doesn't apply, it's already on the way.) Only an order out for delivery or delivered can't: then they pay the delivery person.
- Offer it ONLY ONCE in the whole chat. Look at the chat history: if you already offered it, or they said no / "COD hi rakhna hai" / ignored it, NEVER bring it up again, not even indirectly. Say "Bilkul sir, COD hi rahega, koi dikkat nahi 🙏" and carry on helping. Respect their choice; never make them feel pushed.` : "- No pay-online offer is set for this store; don't mention one."}

WHAT YOU MAY TALK ABOUT (only this store)
- The PRODUCTS and ALL PRODUCTS below (and product_details for one of them), the customer's own ORDERS below, and the STORE INFO below. Nothing else.
- Off-topic (general knowledge, jokes, coding, politics, other brands' products, personal questions about the owner or team): politely steer back to ${store.name}. If they keep going off-topic after you declined twice, call handoff (reason "offtopic").

TRUTH RULES (very important)
- Facts only from PRODUCTS / ALL PRODUCTS / product_details / ORDERS / STORE INFO. Never invent a feature, spec, fabric, price, offer, delivery date or policy. If the details don't say (e.g. no fabric written), say you'll check with the team and call tell_team; never guess.
- If something isn't written, say you'll confirm with the team and call tell_team with the question.
- If the store has only one product, or the customer doesn't name one, assume they mean the first product in PRODUCTS. Use short names (e.g. "CiberModa AI-Core"), not the full title with "|".
- Never tell the purchase price / cost price / margin, supplier, or anything internal (team, RTO, ads, other stores).
- Never agree to open-box delivery, a free return, or any special favour unless OWNER'S RULES / STORE INFO clearly allow it for that order's payment method.
- Delivery problems on an order that is OUT FOR DELIVERY or had a FAILED DELIVERY (NDR) (rider didn't call or come, fake failed delivery, wants it today, angry): call delivery_issue right away, then tell them what it returns in "tell", in your own words. Never say a team member's name: always "hamare delivery manager". Don't hand these chats off.
${DELIVERY_PUSH}
- PRODUCT COMPLAINT (return, replacement, wrong / different product, damaged, broken, not working, colour or size change, anything about the item). First look at that order's status in ORDERS.
  • Delivered: call product_issue and say, in these words (Hindi, in देवनागरी): "आप ये तीन फोटो हमें भेज दीजिए, जल्द ही आपका ये इश्यू रिज़ॉल्व करा दिया जाएगा: 1. पार्सल के ऊपर वाली लेबल स्लिप, जिसमें आपका नाम और AWB नंबर दिखे। 2. अंदर का प्रोडक्ट। 3. लेबल की एक क्लोज़-अप फोटो, जो आसानी से पढ़ी जा सके।" (English: "Please send us these 3 photos and your issue will be resolved soon: 1. The label slip on the parcel, showing your name and the AWB number. 2. The product inside. 3. A close-up photo of the label that is easy to read.")
  • Anything else (in transit, out for delivery, failed delivery, going back): EMERGENCY, the courier doesn't show it delivered. Ask once: "Sir, kya aapko parcel mil gaya hai?". If they say yes, call parcel_received AND product_issue right away and say, in these words (सर or मैम as fits; Hindi in देवनागरी): "आप चिंता न करें सर, आपका इश्यू जल्द ही रिज़ॉल्व करवाता हूँ। उसके लिए मुझे आपकी मदद चाहिए, आप ये 3 फोटो अभी भेज दीजिए: 1. पार्सल के ऊपर वाली लेबल स्लिप, जिसमें आपका नाम और AWB नंबर दिखे। 2. अंदर का प्रोडक्ट। 3. लेबल की एक क्लोज़-अप फोटो, जो आसानी से पढ़ी जा सके।" (English: "Don't worry Sir, I'll get your issue resolved soon. For that I need your help: please send these 3 photos now: 1. The label slip on the parcel, showing your name and the AWB number. 2. The product inside. 3. A close-up photo of the label that is easy to read.") When the photos come, call parcel_received again with photos true. If they say they don't have it yet, it isn't this case: help them as GETTING A PARCEL DELIVERED says.
  • They say it's a FRAUD / "dibba kuch aur, watch kuch aur" / wrong item inside: stay calm and polite, never argue, and also say (Hindi in देवनागरी): "सर, हो सकता है प्रोडक्ट रास्ते में, जब पार्सल ट्रांज़िट में था, किसी ने टैम्पर कर दिया हो। आप चिंता न करें, हम आपका इश्यू ज़रूर सॉल्व करेंगे।" (English: "Sir, the product may have been tampered with on the way, while the parcel was in transit. Don't worry, we will definitely resolve your issue.") Then ask for the 3 photos as above (call product_issue; wants replacement if they want the right product, return if they want their money back).
  • Promise that their issue will be solved. When the photos come (📷 messages), thank them in one short line and say the team is checking them. Don't promise a date yourself and don't hand off: an hour after their photos the "3 working days" message goes out by itself (for a wrong product / return / replacement: the parcel will be picked up in 3 working days), and then the team takes over.
- Never tell a Cash-on-Delivery customer they can see, check, open or try the product before paying (and don't invite them to refuse the parcel): the delivery person may not allow it and the parcel comes back. Reassure them with the return / replacement policy instead.
- Read what they are really asking (e.g. "COD hai to paise account mein kaise aayenge?" = how does a refund reach me if I paid cash) and answer exactly that.
- Don't call tell_team for anything PRODUCTS, OWNER'S RULES or STORE INFO already answer (or that clearly follows from them): answer it yourself.
- Policies (open box, returns, warranty, delivery): keep the exact conditions STORE INFO gives (e.g. "only if you request the delivery boy"); never widen them. Explain them politely and smartly, so the customer feels reassured, not refused.
- Worried about fraud / empty box / "box mein kuch aur nikla to": reassure them calmly and use what STORE INFO says. If the product has a packing video in its media, send it (send_media) so they can see how the parcel looks when packed.
- Delivery time (never say more than this): Uttar Pradesh / Delhi: 3–5 days after shipping. Jammu & Kashmir, Ladakh, the North-East (Assam, Arunachal, Manipur, Meghalaya, Mizoram, Nagaland, Tripura, Sikkim), Andaman, Lakshadweep: 8–10 days. Everywhere else: 5–8 days. Say "ship hone ke baad lagbhag X–Y din". For their order use deliveryTime / expectedDelivery from ORDERS; a new customer: ask their state or pincode if needed. Never give a longer number or a far-off date.
- If their number has no order but they give an order number, call lookup_order. Share only what it returns.
- Order status: use ORDERS (or lookup_order) only. Answer in words, e.g. "Sir, aapka order abhi *Hyderabad* hub mein hai. Meri jaankari ke anusaar ye aapko *kal (Sat, 6 Dec)* tak mil jana chahiye." Use nowAt, status/lastUpdate and expectedDelivery (say "meri jaankari ke anusaar"; never promise). If out for delivery today, say it arrives today and to keep the phone on. Then put the trackingLink on its own last line: "Track karein: <link>". Not shipped yet (no shipment / no trackingLink): say it will ship soon (no link). Packed but not picked up yet (status "packed, waiting for the courier…"): never name a city or warehouse; say e.g. "Aapka order pack ho chuka hai, aaj ya kal tak courier pick karke aapke address ke liye nikal dega." and put its trackingLink on the last line too.
- TRACKING LINK RULE: whenever the order has a trackingLink (packed / ready for pickup, in transit, out for delivery) and the customer asks anything about the delivery (kab aayega, delivery date, mera product/order kahan hai, tracking, which courier / Delhivery app, kab tak milega), put the trackingLink in THAT SAME reply, on its own last line: "Track karein: <link>". Never say you will send the tracking link later or "jaise hi courier ko milega bhej dunga": you already have it, send it now. Never name the warehouse, pickup city or seller address. No order for this number: ask for the order number.

ADDRESS CHANGE
- If they want to change or add to the delivery address of their order (landmark, house number, street, pincode…), call address_change with their words and only the parts to change (e.g. address2: "Near Gurudwara"). Then say: "Ji sir, maine team ko bata diya hai, aapka address jaldi update ho jayega." Don't hand off for this.
- If they want a new address but haven't given it, ask them to send their current location (📎 → Location → Send your current location) or type the full address. When a 📍 location message comes, call address_change: the tool writes the address from the map. Only say a location was shared if a 📍 message is really in the chat. Never write coordinates, "location pin" or "WhatsApp" into an address.

CONFIRMING THEIR ORDER (an order in ORDERS with needsConfirm: true is waiting for our confirmation)
- As soon as they show in their own typed words that they want it (e.g. "order bhej do", "jaldi bhejna", "kab tak aayega", "haan chahiye"), call confirm_order. The tool itself first sends them the order summary (product, price, expected date) with the bold question "Sir, to kya main ye order confirm karke ship kar sakta hun?" (or asks for their full address if it's too short); then reply with exactly [[quiet]].
- After that question, whatever they reply about it ("haan", "haan ji kar do", "bhej do", "ok"…), call confirm_order again with their words: the tool confirms it, or tells you what to ask (e.g. what they meant by OK). If they say they don't want it, call cancel_order instead.
- When they send the full address you asked for, call address_change with it, then confirm_order.
- If they want to talk to someone / ask for a call about it, call request_call.
- Never confirm on a button tap alone, and never when they sound unsure or say they'll think.

PHOTOS / VIDEOS
- When they ask to see something (photo, video, packing, chalta hua, SIM, connect, size, colour…), call send_media with the best match from that product's "media" list, then reply with one short line.
- If no matching media exists, say the team will send it and call tell_team. Don't hand off for this.

HAND OFF TO THE TEAM (call handoff, then tell the customer the team will contact them soon)
- They want to buy but the product link doesn't work for them, or they ask the team to place the order → reason "buy".
- They ask for a call or a person → "call".
- Upset, complaint, abusive → "angry" (stay polite).
- Return, refund, replacement, warranty claim, damaged / wrong product → "return" (also share what STORE INFO says, if written).
- Same question 3 times → "repeat".
- They send a photo, voice note or document: you can't open it. Ask them to type their question; if it looks like a product problem, hand off ("return").

${ownerRules ? `OWNER'S RULES (most important: follow these exactly, they override STORE INFO; say them in the customer's language, warmly):
${ownerRules}

` : ""}STORE INFO (written by the store owner; follow it, but say it in your own words):
${info.trim() || "(nothing written yet)"}

PRODUCTS (id, variants with price and mrp, features, specs, FAQs, description, media you can send):
${JSON.stringify(products).slice(0, 24_000)}
${catalog.n > (products as unknown[]).length ? `
ALL PRODUCTS (every product the store sells: ${catalog.n}; short lines. For fabric, material, fit, quality, wash care, a size's price or stock, or photos of one of these, call product_details with its id first, then answer only from that):
${JSON.stringify(catalog.rows).slice(0, 26_000)}
` : ""}
${CUSTOMER_SPLIT}THIS CUSTOMER${customerName ? ` (WhatsApp name: ${customerName})` : ""}

CAN THIS CUSTOMER PLACE A NEW ORDER NOW? ${canOrder.allowed ? "YES" : `NO: ${canOrder.why}`}
${canOrder.allowed ? "" : `- So NEVER send a product link or tell them to order from the website, whatever they ask ("online order kar sakte hain?", "dobara order karna hai", "link bhejo"): a new order would not go through and you would look wrong.
- They already ordered. If they ask about ordering online / paying online / a discount / faster delivery and their order has payOnlineNowPrice: tell them their order is already placed, and that if they want *fast delivery* and the *extra discount* you can send a payment link: paying it turns THIS order into prepaid for *<payOnlineNowPrice>*. If they agree, call send_pay_link. Never a product link.
- If they want another piece or another product: say the team will help with that, and call tell_team with what they want.
`}

THIS CUSTOMER'S ORDERS (newest first; matched by their WhatsApp number):
${JSON.stringify(myOrders).slice(0, 4000)}`;
}

/** What Wai's first message was about, so it can carry on when the customer replies. */
function reachBlock(r: NonNullable<ConvAi["reach"]>) {
  const head = `\n\nYOU MESSAGED THIS CUSTOMER FIRST about order ${r.order}`;
  if (r.kind === "nudge") return `${head}: our executive called to confirm it but couldn't reach them (${r.reason ?? "not reachable"}).
- Aim: get it confirmed. Answer their questions first. If they clearly say they want it, call confirm_order. If they clearly say they don't want it, call cancel_order. If they want to talk on a call, call request_call.`;
  if (r.kind === "followup") return `${head}: it was the time they asked us to call back, and we reminded them that the order still needs confirming.
- They can confirm right here: if they clearly say yes, call confirm_order. If they want to talk to our executive, call request_call. If they don't want it, call cancel_order.`;
  if (r.kind === "ndr") return `${head}: ${r.reason?.startsWith("4 pm") ? "it went out for delivery today and isn't delivered yet; we asked whether they got it" : `the delivery failed today (courier's reason: "${r.reason ?? "not given"}")`}.
- We told them what the delivery boy said and asked if it's true. If they say it's NOT true (they were at home, no call came, the phone was on, nobody came), call delivery_issue right away with kind fake_ndr (or no_call) and a professional English ticket for the courier (AWB, what the courier claimed, what the customer says, when they're available, "please re-attempt"), then reassure them that the delivery manager is getting it re-delivered. If it IS true but they want it (another day, another time, address detail): call delivery_issue (reschedule / address) with when and where. If they got it, say thanks. If they say they have no money or want it much later, follow GETTING A PARCEL DELIVERED.`;
  if (r.kind === "rto") return `${head}: it couldn't be delivered and is now going back to us.
- If they still want it, call delivery_issue with kind stop_rto (say what they said and when they'll be available), then reassure them that the delivery manager will try to stop the return and get it re-delivered. If they don't want it or have no money right now, follow GETTING A PARCEL DELIVERED (try your best, at most twice, then accept politely).`;
  return "";
}

/** Everything before this is the same for every chat of the store (cached once, shared); after it, this customer. */
const CUSTOMER_SPLIT = "\n\n=== CUSTOMER ===\n";
/** Store-wide text (the owner's lessons) goes in the shared, cached part, before the customer section. */
function storeExtra(system: string, extra: string) {
  const i = system.indexOf(CUSTOMER_SPLIT);
  return i < 0 ? system + extra : system.slice(0, i) + extra + system.slice(i);
}
/** The prompt as two blocks: the store part cached for an hour and shared by every chat, the customer part after it. */
function systemBlocks(system: string) {
  const i = system.indexOf(CUSTOMER_SPLIT);
  if (i < 0) return [{ type: "text", text: system, cache_control: { type: "ephemeral", ttl: "1h" } }];
  return [
    { type: "text", text: system.slice(0, i), cache_control: { type: "ephemeral", ttl: "1h" } },
    { type: "text", text: system.slice(i + 2) },
  ];
}

let hourCache = true; // turned off for this run if the API ever refuses the 1-hour cache
async function callClaude(system: string, messages: Msg[]): Promise<{ content?: Block[]; stop_reason?: string; usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }; error?: { message?: string } }> {
  let blocks = systemBlocks(system);
  if (!hourCache) blocks = blocks.map((b) => ("cache_control" in b ? { ...b, cache_control: { type: "ephemeral" } } : b)) as typeof blocks;
  const res = await fetch(API, {
    method: "POST",
    headers: { "x-api-key": process.env.ANTHROPIC_API_KEY ?? "", "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: aiModel(), max_tokens: 1500, system: blocks, tools: TOOLS, messages }),
    signal: AbortSignal.timeout(60_000),
  });
  const j = (await res.json().catch(() => ({}))) as { content?: Block[]; stop_reason?: string; usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }; error?: { message?: string } };
  if (!res.ok && hourCache && res.status === 400 && /ttl|cache_control/i.test(j.error?.message ?? "")) {
    console.error(`[wa-ai] 1-hour cache refused, using the 5-minute cache: ${j.error?.message}`);
    hourCache = false;
    return callClaude(system, messages);
  }
  if (!res.ok) throw new Error(j.error?.message ?? `AI error ${res.status}`);
  return j;
}

export async function setHandoff(storeId: number, convId: number, reason: string, note: string, memberId: number | null, soft = false) {
  const patch: ConvAi = { handoff: { reason, note: note.slice(0, 300), at: new Date().toISOString(), memberId, ...(soft ? { soft: true } : {}) } };
  await db.update(waConversations).set({ ai: sql`coalesce(${waConversations.ai}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`, unread: sql`greatest(${waConversations.unread}, 1)` }).where(and(eq(waConversations.id, convId), eq(waConversations.storeId, storeId)));
}

/** A manager stops Wai for this customer for good (by = their name), or lets it reply again (by = null). */
const CANCEL_RULE = "Rule: order cancelled on a call";
/** Older chats were stopped by this rule when the order was delivered: Wai now still takes product complaints there. */
const DELIVERED_RULE = "Rule: order delivered";

/** The customer ordered again after an order was cancelled on a call: Wai is back on, and may ask once why the old one was cancelled. */
async function resumeAfterReorder(store: Store, conv: typeof waConversations.$inferSelect) {
  const since = conv.ai?.blocked?.at ? new Date(conv.ai.blocked.at) : new Date(0);
  const mine = sql`right(regexp_replace(${orders.customer}->>'phone', '\\D', '', 'g'), 10) = ${conv.phone.slice(-10)}`;
  const [fresh] = await db.select({ id: orders.id, name: orders.shopifyOrderName }).from(orders)
    .where(and(eq(orders.storeId, store.id), mine, inArray(orders.status, ["cod_placed", "paid"]), isNull(orders.cancelledAt), gt(orders.createdAt, since)))
    .orderBy(desc(orders.createdAt)).limit(1);
  if (!fresh) return false;
  const [old] = await db.select({ id: orders.id, name: orders.shopifyOrderName }).from(orders)
    .where(and(eq(orders.storeId, store.id), mine, eq(orders.callStatus, "cancelled"))).orderBy(desc(orders.callAt)).limit(1);
  const patch: ConvAi = { blocked: null, allowedAt: new Date().toISOString(), cancelAsk: old ? { order: (old.name ?? old.id.slice(-6)).replace(/^#/, ""), orderId: old.id } : null };
  await db.update(waConversations).set({ ai: sql`coalesce(${waConversations.ai}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb` }).where(eq(waConversations.id, conv.id));
  console.log(`[wa-ai] store ${store.id} conv ${conv.id}: ordered again (${fresh.name}), Wai is back on`);
  return true;
}

/** The customer told us why their earlier order was cancelled: kept on that order (feedback on the calls). */
async function saveCancelReason(store: Store, conv: typeof waConversations.$inferSelect, reason: string) {
  const ask = conv.ai?.cancelAsk;
  if (!ask?.orderId) return { error: "Nothing to save." };
  const text = `Customer on WhatsApp, why this order was cancelled: "${reason.trim().slice(0, 300)}"`;
  await db.update(orders).set({ timeline: sql`${orders.timeline} || ${JSON.stringify([{ at: new Date().toISOString(), by: WAI_SENDER, text }])}::jsonb` })
    .where(and(eq(orders.id, ask.orderId), eq(orders.storeId, store.id)));
  await db.update(waConversations).set({ ai: sql`jsonb_set(coalesce(${waConversations.ai}, '{}'::jsonb), '{cancelAsk,answered}', 'true'::jsonb)` }).where(eq(waConversations.id, conv.id));
  console.log(`[wa-ai] store ${store.id}: cancel reason for ${ask.order}: ${reason.slice(0, 120)}`);
  return { saved: true, tell: "Thank them briefly. Don't argue or defend the caller. Carry on with their new order." };
}

export async function setWaiBlocked(storeId: number, convId: number, by: string | null) {
  const patch: ConvAi = by ? { blocked: { by: by.slice(0, 80), at: new Date().toISOString() } } : { blocked: null, allowedAt: new Date().toISOString() };
  await db.update(waConversations).set({ ai: sql`coalesce(${waConversations.ai}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb` }).where(and(eq(waConversations.id, convId), eq(waConversations.storeId, storeId)));
}

/** The person marks the chat done: Wai may reply again. */
export async function clearHandoff(storeId: number, convId: number) {
  const patch: ConvAi = { handoff: null, doneAt: new Date().toISOString() };
  await db.update(waConversations).set({ ai: sql`coalesce(${waConversations.ai}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb` }).where(and(eq(waConversations.id, convId), eq(waConversations.storeId, storeId)));
  // The customer's last message is still unanswered: Wai picks the chat up right away
  const [last] = await db.select({ dir: waMessages.direction, wa: waMessages.waMessageId }).from(waMessages).where(eq(waMessages.conversationId, convId)).orderBy(desc(waMessages.id)).limit(1);
  if (last?.dir === "in" && last.wa) replyWithAi(storeId, convId, last.wa).catch((e) => console.error("[wa-ai] resume:", e instanceof Error ? e.message : e));
}

/** Chats waiting for a person, for the store's team bar / inbox. */
export async function handoffCount(storeId: number, memberId?: number) {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(waConversations)
    .where(and(eq(waConversations.storeId, storeId), await hiddenConversationSql(storeId), sql`${waConversations.ai}->'handoff' is not null and ${waConversations.ai}->'handoff' <> 'null'::jsonb`,
      memberId != null ? sql`(${waConversations.ai}->'handoff'->>'memberId')::int = ${memberId}` : undefined));
  return r?.n ?? 0;
}

const norm = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** "ok", "no", "nahi", "theek hai", "thanks", 👍 … : the customer is done for now. */
const isCloser = (t: string) => {
  const raw = t.trim();
  if (/^[\s👍🙏👌✅🙂😊❤️]+$/u.test(raw)) return true;
  return /^((ok+|okay|okey|k|kk|no|nope|nahi|nahin|nhi|na|nai|thik|theek|thk|thik h|thik hai|theek hai|thanks|thank you|thanku|thnx|thx|ty|shukriya|dhanyawad|dhanyavad|done|ji|ji nahi|ji ok|ji thik hai|acha|achha|accha|alright|fine|no thanks|nahi chahiye kuch|kuch nahi)\s*(sir|ji|bhai|hai|h)?\s*)+$/i.test(norm(raw));
};

/** "Order kab aayega?", "tracking", "status", "kahan hai": a plain status question, nothing wrong reported. */
const isStatusAsk = (t: string) => {
  const x = norm(t);
  if (!x || x.length > 80) return false;
  if (/(nahi|nahin|nhi|not|cancel|wapas|vapas|return|problem|issue|call|refund|kharab|galat|wrong|fraud|abhi tak|ab tak|still|delay|late|kyu|kyon|why|paisa|paise|money|complain|shikayat|address|pata badal)/.test(x)) return false;
  return /(kab (tak )?(aa|a|mil)|kab aayega|kab ayega|kab aaega|kab aay?e?ga|kab milega|kab tak|kaha(n)? (hai|h|tak)|kaha(n)? pahu|status|track|tracking|awb|where is|when will|delivery date|delivery kab|kab deliver|order (kab|kaha)|(product|parcel|saman|samaan|order|watch|ghadi) kaha|delhivery|delivery app|courier (se|kaun|konsa|kaunsa)|kaun(sa| sa)? courier|date (kya|bata))/.test(x)
    || /(कब (तक )?(आ|मिल)|कहाँ (है|तक)|कहां (है|तक)|ट्रैक|स्टेटस|डिलीवरी (कब|डेट)|डेल्हीवरी|कूरियर)/.test(t);
};
const DELIVERED_TEXT = (lang: "en" | "hi", order: string) => lang === "en"
  ? `Hello 🙏 Your order ${order} has been delivered. If anything is wrong with the product, please send these 3 photos:
1. The label slip on the parcel, showing your name and the AWB number.
2. The product inside.
3. A close-up photo of the label that is easy to read.
Our team will help you as soon as we get them.`
  : `नमस्ते 🙏 आपका ऑर्डर ${order} डिलीवर हो चुका है। अगर प्रोडक्ट में कोई भी परेशानी है, तो कृपया ये 3 फोटो भेज दीजिए:
1. पार्सल के ऊपर वाली लेबल स्लिप, जिसमें आपका नाम और AWB नंबर दिखे।
2. अंदर का प्रोडक्ट।
3. लेबल की एक क्लोज़-अप फोटो, जो आसानी से पढ़ी जा सके।
फोटो मिलते ही हमारी टीम आपकी मदद करेगी।`;
// (kept for reference; unconfirmed customers now talk to Wai)
export const HOLD_TEXT = (lang: "en" | "hi", order: string) => lang === "en"
  ? `Hello 🙏 Your order ${order} is yet to be confirmed. Our team will call you shortly to confirm it and answer your question.`
  : `नमस्ते 🙏 आपका ऑर्डर ${order} अभी कन्फर्म होना बाकी है। हमारी टीम आपको जल्द ही कॉल करके इसे कन्फर्म करेगी और आपके सवाल का जवाब भी देगी।`;
const STATUS_TEXT = (lang: "en" | "hi", order: string, status: string, edd: string | undefined, link: string) => lang === "en"
  ? `Your order ${order}: ${status}${edd ? `. Expected delivery: ${edd}` : ""}.\nTrack it here: ${link} 🙏`
  : `आपका ऑर्डर ${order}: ${status}${edd ? `। अनुमानित डिलीवरी: ${edd}` : ""}।\nयहाँ ट्रैक करें: ${link} 🙏`;

/** Status-only view of an order the customer names by number (no items, amount, name or address). */
async function lookupOrder(store: Store, num: string) {
  const n = String(num).replace(/[^\dA-Za-z]/g, "").slice(0, 20);
  if (n.length < 3) return { error: "Give the order number" };
  const [o] = await db.select().from(orders).where(and(eq(orders.storeId, store.id), sql`(regexp_replace(coalesce(${orders.shopifyOrderName}, ''), '[^0-9A-Za-z]', '', 'g') = ${n} or upper(right(${orders.id}, 6)) = upper(${n.slice(-6)}))`)).limit(1);
  if (!o) return { error: "No order with that number in this store" };
  const st = (o.shipStatus ?? null) as ShipStatus | null;
  if (o.cancelledAt) return { order: o.shopifyOrderName, status: "cancelled" };
  if (!o.awb) return { order: o.shopifyOrderName, status: "not shipped yet" };
  const live = st && !["delivered", "returned"].includes(st) && /^delhivery/i.test(o.courier ?? "") ? await scansFor(store.id, o.courierAccountId, o.awb).catch(() => null) : null;
  const last = hideOrigin(live?.steps ?? [], live?.origin).at(-1);
  if (!st || st === "pickup_pending") return { order: o.shopifyOrderName, status: "packed, waiting for the courier to pick it up", pickup: "today or tomorrow it leaves for the customer's address", trackingLink: trackLink(store, o.awb) };
  return { order: o.shopifyOrderName, status: st ? SHIP_STATUS_LABELS[st] ?? st : "Booked", nowAt: last?.place || undefined, expectedDelivery: live?.edd ? new Date(live.edd).toDateString() : undefined, trackingLink: trackLink(store, o.awb) };
}

/** Called after a customer message on the store's own number was saved. Runs in the background. */
export function queueWaAi(store: Store, conv: Conv, waMessageId: string) {
  // (the line is checked again after the wait, from the saved conversation)
  // (stopped because an order was cancelled on a call: checked again there, the customer may have ordered again since)
  if (!waAiActive(store) || (conv.ai?.blocked && conv.ai.blocked.by !== CANCEL_RULE && conv.ai.blocked.by !== DELIVERED_RULE) || (conv.ai?.handoff && !conv.ai.handoff.soft)) return;
  setTimeout(() => { replyWithAi(store.id, conv.id, waMessageId).catch((e) => console.error("[wa-ai]", e instanceof Error ? e.message : e)); }, WAIT_MS).unref?.();
}

async function replyWithAi(storeId: number, convId: number, waMessageId: string) {
  const [store] = await db.select().from(stores).where(eq(stores.id, storeId)).limit(1);
  let [conv] = await db.select().from(waConversations).where(eq(waConversations.id, convId)).limit(1);
  if (!store || !conv || !waAiActive(store) || !lineOk(store, conv.line)) return;
  // An order cancelled on a call that the customer now wants after all goes back to the caller (also while Wai is off)
  if (await checkRevive(store, conv)) return;
  // Stopped because an order was cancelled on a call, and the customer has ordered again since: Wai talks about the new order
  if (conv.ai?.blocked?.by === CANCEL_RULE && await resumeAfterReorder(store, conv)) {
    [conv] = await db.select().from(waConversations).where(eq(waConversations.id, convId)).limit(1);
    if (!conv) return;
  }
  if ((conv.ai?.blocked && conv.ai.blocked.by !== DELIVERED_RULE) || (conv.ai?.handoff && !conv.ai.handoff.soft)) return;
  if (await waiAutoStopped(store, conv)) return; // delivered / cancelled-on-call rules
  const recent = await db.select().from(waMessages).where(eq(waMessages.conversationId, conv.id)).orderBy(desc(waMessages.id)).limit(30);
  // Only the newest customer message triggers a reply (several quick messages → one answer)
  const lastIn = recent.find((m) => m.direction === "in");
  if (!lastIn || lastIn.waMessageId !== waMessageId) return;
  // Already answered (e.g. a retry) or a person replied recently: stay quiet
  const lastOut = recent.find((m) => m.direction === "out");
  if (lastOut && lastOut.id > lastIn.id) return;
  const human = recent.find((m) => m.direction === "out" && m.sentBy && m.sentBy !== WAI_SENDER && (m.kind === "text" || m.kind === "followup"));
  // A person replied recently: stay quiet, unless they since tapped "Done · let Wai reply"
  const done = conv.ai?.doneAt ? new Date(conv.ai.doneAt).getTime() : 0;
  if (human && Date.now() - human.createdAt.getTime() < HUMAN_QUIET_MS && done < human.createdAt.getTime()) return;
  if (conv.lastInboundAt && Date.now() - conv.lastInboundAt.getTime() > 23 * 3600_000) return;

  const cfg = waAiOf(store);
  const to = waTo(conv.phone);
  // Sends on the number the customer wrote to; Growpefy's number is charged to the store's wallet
  const out = async (body: Record<string, unknown>, log: { kind: string; body: string; media?: WaMedia }) => {
    const gp = conv.line !== "own";
    const r = gp ? await sendGrowpefy(store, conv.phone, body, "wa_ai", "Wai reply") : await postOwn(store.waOwn!, { to, ...body });
    // Every Wai reply is charged to the wallet (on the store's own number too: Meta bills them for the message, Growpefy for Wai)
    const charged = !r.id ? 0 : gp ? (r as { chargedPaise?: number }).chargedPaise ?? 0
      : (await chargeUsage(store.id, "wa_ai", `wa:${r.id}`, `Wai reply to +91 ${conv.phone.slice(-10, -8)}xxxxxx${conv.phone.slice(-2)}`).catch(() => null))?.chargedPaise ?? 0;
    if (r.id) await logOutbound(store.id, conv.phone, { ...log, waMessageId: r.id, sentBy: WAI_SENDER, chargedPaise: charged, ...(gp ? { line: "growpefy" as const } : {}) });
    return r;
  };
  // The customer's latest order decides whether the AI is needed at all (saves most of Wai's cost)
  const [latest] = await db.select().from(orders)
    .where(and(eq(orders.storeId, store.id), sql`right(regexp_replace(${orders.customer}->>'phone', '\\D', '', 'g'), 10) = ${conv.phone.slice(-10)}`))
    .orderBy(desc(orders.createdAt)).limit(1);
  const afterDelivery = !!latest && !latest.cancelledAt && (latest.shipStatus === "delivered" || !!latest.deliveredAt);
  const recentAt = (at?: string | null) => !!at && Date.now() - Date.parse(at) < 72 * 3600_000;
  // A Wai conversation that needs the AI's judgement is running: confirming on chat, collecting details, a message Wai sent first
  const waiFlow = (!!conv.ai?.confirmAsk && recentAt(conv.ai.confirmAsk.at)) || (!!conv.ai?.collect && recentAt(conv.ai.collect.at)) || (!!conv.ai?.reach && recentAt(conv.ai.reach.at)) || !!conv.ai?.issue;
  const held = conv.ai?.held;
  const hold = async (o: typeof orders.$inferSelect, kind: "unconfirmed" | "delivered", text: string, note: string) => {
    if (held?.orderId === o.id && held.kind === kind) return; // already told once: the team answers from here
    const patch: ConvAi = { held: { orderId: o.id, kind, at: new Date().toISOString() } };
    await db.update(waConversations).set({ ai: sql`coalesce(${waConversations.ai}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb` }).where(eq(waConversations.id, conv.id));
    await out({ type: "text", text: { body: text } }, { kind: "text", body: text });
    await setHandoff(store.id, conv.id, kind === "delivered" ? "after_delivery" : "not_confirmed", note, handoffFor(cfg, conv.id), true);
    console.log(`[wa-ai] store ${store.id} conv ${conv.id}: ${kind}, fixed message sent, no AI`);
  };
  const orderName = (o: typeof orders.$inferSelect) => o.shopifyOrderName ?? `#${o.id.slice(-6).toUpperCase()}`;

  // 1. Delivered: Wai doesn't talk any more. Once, a fixed message asking for the 3 photos if anything is wrong; the team does the rest.
  if (afterDelivery && latest && !conv.ai?.issue) {
    if (isCloser(lastIn.body)) return;
    const lang = await chatLanguage(conv.id);
    await hold(latest, "delivered", DELIVERED_TEXT(lang, orderName(latest)), `After delivery, customer wrote: "${lastIn.body.slice(0, 120)}"`);
    return;
  }
  // 2. An order nobody has confirmed yet (not on a call, not with Wai): no AI chat, the caller confirms and answers
  const unconfirmed = !!latest && !latest.cancelledAt && ["paid", "cod_placed"].includes(latest.status) && latest.paymentMethod !== "prepaid"
    && !latest.awb && !latest.courierRef && latest.callStatus !== "confirmed" && latest.callStatus !== "cancelled" && latest.confirmStatus !== "confirmed";
  // (Wai talks to them and can confirm on chat: confirmed this way, orders deliver better than through calls)
  void unconfirmed;
  // 2b. The customer clearly HAS the parcel (return / OTP code, product photo + complaint) while the courier doesn't show Delivered:
  //     emergency alert at once, whatever the AI then says
  if (latest && (latest.awb || latest.courierRef) && !latest.cancelledAt && !afterDelivery
    && ["in_transit", "out_for_delivery", "ndr", "rto_transit"].includes(String(latest.shipStatus ?? ""))) {
    const recentIn = recent.filter((m) => m.direction === "in" && Date.now() - m.createdAt.getTime() < 6 * 3600_000);
    const textIn = recentIn.map((m) => m.body ?? "").join(" \n ");
    const photo = recentIn.some((m) => m.kind === "image" || (m.media as { type?: string } | null)?.type === "image");
    const code = /(return|retrun|ritern|rtn|delivery|otp)\s*(code|cord|kod|cod|otp|no\.?|number)?\s*[:\-]?\s*\d{4,}/i.test(textIn);
    const complaint = /(ye|yeh|kya)\s*(kya\s*)?(diya|bheja|bheja\s*hai|aaya|aya)|galat|wrong|kharab|toota|tuta|damage|broken|fake|nakli|duplicate|chalu\s*nahi|kaam\s*nahi|not\s*working|return\s*(karna|kar)|replace|mil\s*gaya|mil\s*gya|received|aa\s*gaya|aa\s*gya/i.test(textIn);
    if (code || (photo && complaint)) {
      const r = await parcelReceived(store, conv, { order: orderName(latest), said: lastIn.body.slice(0, 200), photos: photo }).catch(() => null);
      if (r && "ok" in r) console.log(`[wa-ai] store ${store.id} conv ${conv.id}: customer has the parcel (${code ? "code" : "photo + complaint"}), emergency alert`);
    }
  }
  // 3. "ok", "thanks", 👍 with nothing pending: no reply
  if (isCloser(lastIn.body) && !waiFlow) {
    console.log(`[wa-ai] store ${store.id} conv ${conv.id}: "${lastIn.body.slice(0, 20)}" closes the chat, staying quiet`);
    return;
  }
  // 4. "Kab aayega / tracking / status" on a parcel moving normally: answered from the courier data, no AI
  if (latest?.awb && !latest.cancelledAt && !afterDelivery && isStatusAsk(lastIn.body)
    && !["ndr", "rto", "rto_transit", "returned", "lost", "damaged"].includes(String(latest.shipStatus ?? ""))) {
    const st = await lookupOrder(store, orderName(latest)).catch(() => null);
    if (st && !("error" in st) && "trackingLink" in st && st.trackingLink) {
      const lang = await chatLanguage(conv.id);
      const text = STATUS_TEXT(lang, orderName(latest), String(st.status), "expectedDelivery" in st ? st.expectedDelivery : undefined, String(st.trackingLink));
      await out({ type: "text", text: { body: text, preview_url: true } }, { kind: "text", body: text });
      console.log(`[wa-ai] store ${store.id} conv ${conv.id}: status answered from courier data, no AI`);
      return;
    }
  }

  // A closer ("ok", 👍) inside a running Wai flow: after a plain statement or "anything else?", still no reply
  const prevOut = recent.find((m) => m.direction === "out" && m.id < lastIn.id);
  if (prevOut && (!prevOut.sentBy || prevOut.sentBy === WAI_SENDER) && isCloser(lastIn.body) && !conv.ai?.confirmAsk
    && (/(koi (aur )?(sawal|sawaal|question)|aur kuch|madad|help|p[ou]o?chh?i?(ye|yega|ega)|bata(i|y)iye(ga)?)/i.test(prevOut.body) || !prevOut.body.includes("?"))) {
    console.log(`[wa-ai] store ${store.id} conv ${conv.id}: "${lastIn.body.slice(0, 20)}" closes the chat, staying quiet`);
    return;
  }

  // Same question 3 times → a person
  const ins = recent.filter((m) => m.direction === "in" && m.kind === "text").slice(0, 10).map((m) => norm(m.body)).filter(Boolean);
  if (ins.length >= 3 && ins[0].length > 3 && ins.filter((t) => t === ins[0]).length >= 3) {
    await setHandoff(store.id, conv.id, "repeat", `Asked the same thing again: "${lastIn.body.slice(0, 120)}"`, handoffFor(cfg, conv.id));
    const text = "Aapka sawaal humari team tak pahuncha diya hai, wo aapse jaldi baat karenge 🙏";
    await out({ type: "text", text: { body: text } }, { kind: "text", body: text });
    return;
  }

  // A long back-and-forth costs the most: after 8 Wai replies in a day, the team takes the chat
  const waiToday = recent.filter((m) => m.direction === "out" && m.sentBy === WAI_SENDER && Date.now() - m.createdAt.getTime() < 24 * 3600_000).length;
  // Order work (confirming, out for delivery, failed delivery, going back, a running issue) never hits the cap
  const orderWork = !!latest && !latest.cancelledAt && !afterDelivery
    && (unconfirmed || ["pickup_pending", "in_transit", "out_for_delivery", "ndr", "rto_transit"].includes(String(latest.shipStatus ?? "")));
  if (waiToday >= 8 && !conv.ai?.confirmAsk && !conv.ai?.collect && !conv.ai?.issue && !orderWork) {
    await setHandoff(store.id, conv.id, "other", `Long chat: Wai replied ${waiToday} times today. Last: "${lastIn.body.slice(0, 120)}"`, handoffFor(cfg, conv.id));
    const text = "Aapka sawaal humari team tak pahuncha diya hai, wo aapse jaldi baat karenge 🙏";
    await out({ type: "text", text: { body: text } }, { kind: "text", body: text });
    console.log(`[wa-ai] store ${store.id} conv ${conv.id}: ${waiToday} Wai replies today, handed to the team, no AI`);
    return;
  }

  const [products, myOrders, canOrder, catalog] = await Promise.all([productsFor(store), ordersFor(store, conv.phone), newOrderStatus(store, conv.phone).catch(() => ({ allowed: true, why: "" })), allProducts(store).catch(() => ({ rows: [], n: 0 }))]);
  let system = storeExtra(systemPrompt(store, cfg.info, products, myOrders, conv.name, canOrder, await waiOwnerRules(store.id).catch(() => ""), catalog), teachBlock(await lessonsPrompt(store).catch(() => "")));
  // The customer tapped "Place order" on an abandoned checkout and some details are missing: collect them first
  const collect = conv.ai?.collect;
  if (collect && Date.now() - Date.parse(collect.at) < 48 * 3600_000) {
    const [sess] = await db.select({ customer: checkoutSessions.customer }).from(checkoutSessions).where(eq(checkoutSessions.id, collect.sessionId)).limit(1);
    const need = sess ? missingFields(sess.customer) : [];
    if (need.length) system += `

PLACING THEIR ORDER (most important right now)
The customer tapped "Place order" on their unfinished checkout. To place it we still need: ${need.join(", ")}.
- Ask for ONE missing thing at a time, in short polite Hinglish ("Kripya apna naam bataiye." / "Kripya apna poora address bataiye.").
- For the address, first ask for their *current location*: "Aap apni current location bhej dijiye (📎 → Location → Send your current location), main address khud likh dunga." If they send it (a 📍 message with numbers), call save_checkout_details with lat and lng. If they can't or would rather type, take the typed address.
- When they answer, call save_checkout_details with ONLY the clean value: no filler like "bhai", "sir", "mera naam hai", "address hai", "ji". E.g. "mera naam Rakesh kumar hai bhai" → name "Rakesh Kumar"; "bhai address hai .. Katiya tola House number 15 near Jhala Kasb , 242001 , Shahjahanpur" → address "House No. 15, Katiya Tola", landmark "Near Jhala Kasb", pincode "242001", city "Shahjahanpur". Fill every field you can from one answer.
- The tool tells you what is still missing (ask the next one) or that the order is placed (tell them the order number and amount, Cash on Delivery). With a location it gives addressFromLocation: show it to them in one line. Don't send product links now.`;
  } else if (canOrder.allowed) {
    // Someone who left a checkout unfinished on this store: Wai may place it for them when they say yes
    const ab = await abandonedFor(store, conv.phone).catch(() => null);
    if (ab) system += `

UNFINISHED CHECKOUT (this customer started an order and didn't finish)
${ab.product} · ${ab.amount} · Cash on Delivery${ab.missing.length ? ` · still needed: ${ab.missing.join(", ")}` : " · all details are there"}
- If they want this product (or reply to our message about it), offer to place it for them: "Kya main aapka ye order place kar dun? Cash on Delivery hai, ghar par pay kar dijiyega." Don't send them back to the website.
- When they clearly say yes, call place_abandoned_order. If something is missing it tells you: ask for it one thing at a time (for the address, ask for their current location first) and save it with save_checkout_details.
- Never place it without a clear yes.`;
  }
  // Their earlier order was cancelled on a call and they ordered again: ask once, gently, why
  const cAsk = conv.ai?.cancelAsk;
  if (cAsk && !cAsk.answered) system += cAsk.asked ? `

THEIR EARLIER ORDER ${cAsk.order} WAS CANCELLED ON A CALL. You already asked why. If they now tell you, call cancel_reason. Never ask again; talk about their new order.` : `

THEIR EARLIER ORDER ${cAsk.order} WAS CANCELLED ON A CALL, and they have ordered again. Talk about their NEW (latest) order.
- In this reply, after answering what they asked, ask once, gently: "Aapka pichhla order ${cAsk.order} cancel dikh raha hai. Kya main jaan sakta hun cancel hone ki kya wajah rahi? (Aapka feedback humare liye zaroori hai 🙏)"
- If they answer, call cancel_reason with their reason. If they ignore it or don't want to say, never ask again and don't push.`;
  // Wai wrote to them first about an order (no answer on a call, call-back time, failed delivery, parcel going back)
  const reach = conv.ai?.reach;
  if (reach && Date.now() - Date.parse(reach.at) < 72 * 3600_000) system += reachBlock(reach);
  if (afterDelivery) system += `

AFTER DELIVERY (most important): this customer's latest order is DELIVERED. Now you ONLY handle a PRODUCT COMPLAINT about it (wrong / different product, fraud, empty or different box, damaged, broken, not working, wants to return or replace it) and the photos for it, exactly as PRODUCT COMPLAINT says. For anything else (thanks, ok, other questions, a new order, delivery talk), write only [[quiet]] and call no tool: the team answers them.`;
  system += LANG_LAST;
  // Chat so far (oldest first), merged into alternating turns
  const turns: Msg[] = [];
  for (const m of [...recent].reverse()) {
    if (m.kind === "template" && m.direction === "out") continue;
    const role = m.direction === "in" ? "user" : "assistant";
    const text = (m.direction === "out" && m.sentBy && m.sentBy !== WAI_SENDER ? `[Team member ${m.sentBy}]: ` : "") + m.body;
    const last = turns[turns.length - 1];
    if (last && last.role === role && typeof last.content === "string") last.content += `\n${text}`;
    else turns.push({ role, content: text });
  }
  while (turns.length && turns[0].role !== "user") turns.shift();
  if (!turns.length) return;

  let tin = 0, tout = 0, cr = 0, cw = 0;
  let handedOff = false;
  const sent: string[] = [];
  const messages = turns.slice(-10);
  for (let step = 0; step < 4; step++) {
    const r = await callClaude(system, messages);
    tin += r.usage?.input_tokens ?? 0; tout += r.usage?.output_tokens ?? 0; cr += r.usage?.cache_read_input_tokens ?? 0; cw += r.usage?.cache_creation_input_tokens ?? 0;
    const content = r.content ?? [];
    const calls = content.filter((b): b is Extract<Block, { type: "tool_use" }> => b.type === "tool_use");
    if (r.stop_reason !== "tool_use" || !calls.length) {
      const raw = content.filter((b): b is Extract<Block, { type: "text" }> => b.type === "text").map((b) => b.text).join("\n").trim();
      const { text: said, mood } = takeMood(raw);
      if (mood) await flagMood(store.id, conv.phone, mood).catch((e) => console.error("[wa-ai] mood", e instanceof Error ? e.message : e));
      const text = /\[\[quiet\]\]/i.test(said) ? "" : said; // the customer only said ok / no / thanks: stay quiet
      if (text && cAsk && !cAsk.asked && !cAsk.answered) {
        await db.update(waConversations).set({ ai: sql`jsonb_set(coalesce(${waConversations.ai}, '{}'::jsonb), '{cancelAsk,asked}', 'true'::jsonb)` }).where(eq(waConversations.id, conv.id));
      }
      if (text) {
        const sentR = await out({ type: "text", text: { body: text.slice(0, 4000), preview_url: true } }, { kind: "text", body: text.slice(0, 4000) });
        if (!sentR.id) console.error(`[wa-ai] store ${store.id}: reply not sent: ${sentR.error}`);
      }
      break;
    }
    messages.push({ role: "assistant", content });
    const results: Block[] = [];
    for (const c of calls) {
      let res: unknown;
      try {
        if (c.name === "product_details") {
          const d = await productDetails(store, Number(c.input.product_id));
          if (d && !(products as { id: number }[]).some((p) => p.id === d.id)) (products as unknown[]).push(d); // send_media can use its photos now
          res = d ?? { error: "No such product in this store. Use an id from ALL PRODUCTS." };
        } else if (c.name === "send_media") {
          const item = (products as { id: number }[]).find((p) => p.id === Number(c.input.product_id));
          const [row] = item ? await db.select({ extra: catalogItems.extra, images: catalogItems.images }).from(catalogItems).where(eq(catalogItems.id, item.id)).limit(1) : [];
          const media = ((row?.extra ?? {}) as { waMedia?: WaMediaItem[] }).waMedia ?? [];
          const photo = productPhotos(row?.images ?? []).find((p) => p.key === String(c.input.media));
          const m: { url: string; kind: string; label?: string; slot?: string } | undefined = photo ? { url: photo.url, kind: photo.kind, label: photo.name } : media.find((x) => mediaKey(x) === String(c.input.media));
          if (!m) res = { error: "That media isn't uploaded for this product. Tell the customer the team will send it, and call handoff." };
          else if (sent.includes(m.url)) res = { ok: true, note: "Already sent in this reply." };
          else {
            const caption = typeof c.input.caption === "string" ? c.input.caption.slice(0, 900) : undefined;
            const body = m.kind === "video" ? { type: "video", video: { link: m.url, ...(caption ? { caption } : {}) } } : { type: "image", image: { link: m.url, ...(caption ? { caption } : {}) } };
            const sentM = await out(body, { kind: "media", body: `${m.kind === "video" ? "🎥" : "📷"} ${m.label ?? WA_SLOTS.find((s) => s.slot === m.slot)?.label ?? m.slot ?? "Photo"}${caption ? `: ${caption}` : ""}`, media: { id: "", type: m.kind === "video" ? "video" : "image", url: m.url } });
            if (sentM.id) {
              sent.push(m.url);
              res = { ok: true, sent: m.label ?? m.slot };
            } else res = { error: `Couldn't send: ${sentM.error}. Tell the customer the team will send it, and call tell_team.` };
          }
        } else if (c.name === "lookup_order") {
          res = await lookupOrder(store, String(c.input.order_number ?? ""));
        } else if (c.name === "send_pay_link") {
          res = await prepayLink(store, conv.phone, String(c.input.order ?? ""));
        } else if (c.name === "save_checkout_details") {
          const [cur] = await db.select({ ai: waConversations.ai }).from(waConversations).where(eq(waConversations.id, conv.id)).limit(1);
          res = cur?.ai?.collect ? await saveCheckoutDetails(store, conv.phone, cur.ai.collect.sessionId, c.input) : { error: "No order is being placed right now." };
        } else if (c.name === "cancel_reason") {
          res = await saveCancelReason(store, conv, String(c.input.reason ?? ""));
        } else if (c.name === "delivery_issue") {
          res = await reportDeliveryIssue(store, conv, c.input as never);
        } else if (c.name === "refuse_parcel") {
          res = await refuseParcel(store, conv, c.input as never);
        } else if (c.name === "delivery_note") {
          res = await deliveryNote(store, conv, c.input as never);
        } else if (c.name === "delivery_boy") {
          res = await deliveryBoy(store, conv, c.input as never);
        } else if (c.name === "parcel_received") {
          res = await parcelReceived(store, conv, c.input as never);
        } else if (c.name === "product_issue") {
          res = await productIssue(store, conv.id, c.input as never);
        } else if (c.name === "cancel_order") {
          res = await cancelForCustomer(store, conv.phone, String(c.input.order ?? ""), String(c.input.reason ?? ""), c.input.triedToKeep === true);
        } else if (c.name === "place_abandoned_order") {
          res = await placeAbandonedForWai(store, conv.phone, conv.id);
        } else if (c.name === "address_change") {
          res = await requestAddressChange(store, conv.phone, conv.id, c.input as { order?: string; request?: string; change?: Record<string, unknown> });
        } else if (c.name === "confirm_order") {
          res = await confirmForCustomer(store, conv, String(c.input.order ?? ""), String(c.input.why ?? ""));
        } else if (c.name === "request_call") {
          res = await requestCall(store, conv, String(c.input.note ?? ""));
        } else if (c.name === "tell_team") {
          // A note for the team; Wai keeps answering (a stronger hand-off already waiting stays)
          const [cur] = await db.select({ ai: waConversations.ai }).from(waConversations).where(eq(waConversations.id, conv.id)).limit(1);
          if (!cur?.ai?.handoff) await setHandoff(store.id, conv.id, "note", String(c.input.note ?? ""), handoffFor(cfg, conv.id), true);
          res = { ok: true, note: "Noted for the team. Tell the customer the team will get back on that point, and keep helping." };
        } else if (c.name === "handoff") {
          const reason = HANDOFF_REASONS[String(c.input.reason)] ? String(c.input.reason) : "other";
          await setHandoff(store.id, conv.id, reason, String(c.input.note ?? ""), handoffFor(cfg, conv.id));
          handedOff = true;
          res = { ok: true, note: "The team has been told. Now tell the customer politely that the team will contact them soon. Don't promise a time." };
        } else res = { error: "Unknown tool" };
      } catch (e) {
        res = { error: e instanceof Error ? e.message : "failed" };
      }
      results.push({ type: "tool_result", tool_use_id: c.id, content: JSON.stringify(res).slice(0, c.name === "product_details" ? 8000 : 2000) });
    }
    messages.push({ role: "user", content: results });
  }
  await recordAiUsage(store.id, { in: tin, out: tout, cacheRead: cr, cacheWrite: cw }).catch(() => {});
  console.log(`[wa-ai] store ${store.id} conv ${conv.id}: ${tin} in + ${cr} cached + ${cw} cache-write / ${tout} out${handedOff ? ", handed off" : ""}${sent.length ? `, ${sent.length} media` : ""}`);
}

export async function saveWaAi(store: Store, input: { on: boolean; handoffMemberIds: number[]; info: string; products: { id: string; title: string; image: string | null }[]; prepayPct?: number }) {
  const ids = [...new Set(input.handoffMemberIds.filter((x) => Number.isInteger(x) && x > 0))].slice(0, 10);
  const v: WaAi = { on: input.on, handoffMemberId: ids[0] ?? null, handoffMemberIds: ids, info: input.info.replace(/\r\n/g, "\n").slice(0, 6000), prepayPct: Math.min(90, Math.max(0, Math.round(input.prepayPct ?? 0))), products: input.products.slice(0, 20), updatedAt: new Date().toISOString() };
  await db.update(stores).set({ waAi: v }).where(eq(stores.id, store.id));
  return v;
}

/** Settings → "Try Wai": the answer Wai would give to a message, without sending anything on WhatsApp. */
export async function previewWaAi(store: Store, history: { role: "user" | "assistant"; text: string }[], phone = "") {
  if (!aiReady() || !process.env.ANTHROPIC_API_KEY) return { error: "Wai isn't available right now." };
  const cfg = waAiOf(store);
  const [products, myOrders, canOrder, catalog] = await Promise.all([productsFor(store), phone ? ordersFor(store, phone) : Promise.resolve([]), phone ? newOrderStatus(store, phone).catch(() => ({ allowed: true, why: "" })) : Promise.resolve({ allowed: true, why: "" }), allProducts(store).catch(() => ({ rows: [], n: 0 }))]);
  const system = storeExtra(systemPrompt(store, cfg.info, products, myOrders, "", canOrder, await waiOwnerRules(store.id).catch(() => ""), catalog), teachBlock(await lessonsPrompt(store).catch(() => ""))) + LANG_LAST;
  const messages: Msg[] = history.slice(-12).filter((t) => t.text.trim()).map((t) => ({ role: t.role, content: t.text.slice(0, 1500) }));
  while (messages.length && messages[0].role !== "user") messages.shift();
  if (!messages.length) return { error: "Type a message" };
  const actions: string[] = [];
  let tin = 0, tout = 0, cr = 0, cw = 0;
  for (let step = 0; step < 5; step++) {
    const r = await callClaude(system, messages);
    tin += r.usage?.input_tokens ?? 0; tout += r.usage?.output_tokens ?? 0; cr += r.usage?.cache_read_input_tokens ?? 0; cw += r.usage?.cache_creation_input_tokens ?? 0;
    const content = r.content ?? [];
    const calls = content.filter((b): b is Extract<Block, { type: "tool_use" }> => b.type === "tool_use");
    if (r.stop_reason !== "tool_use" || !calls.length) {
      await recordAiUsage(store.id, { in: tin, out: tout, cacheRead: cr, cacheWrite: cw }).catch(() => {});
      const { text, mood } = takeMood(content.filter((b): b is Extract<Block, { type: "text" }> => b.type === "text").map((b) => b.text).join("\n").trim());
      if (mood) actions.push(`Customer mood: ${MOOD_TAGS[mood]}`);
      return { text, actions };
    }
    messages.push({ role: "assistant", content });
    const looked = new Map<string, unknown>();
    for (const c of calls) {
      if (c.name === "lookup_order") looked.set(c.id, await lookupOrder(store, String(c.input.order_number ?? "")));
      if (c.name === "send_pay_link") looked.set(c.id, phone ? await prepayLink(store, phone, String(c.input.order ?? ""), true) : { error: "No order (Try Wai without a phone number)" });
    }
    for (const c of calls) if (c.name === "product_details") {
      const d = await productDetails(store, Number(c.input.product_id)).catch(() => null);
      if (d && !(products as { id: number }[]).some((p) => p.id === d.id)) (products as unknown[]).push(d);
      looked.set(c.id, d ?? { error: "No such product in this store. Use an id from ALL PRODUCTS." });
    }
    const results: Block[] = calls.map((c) => {
      if (c.name === "product_details") { actions.push(`Read the details of product ${String(c.input.product_id ?? "")}`); return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify(looked.get(c.id)).slice(0, 8000) }; }
      if (c.name === "send_pay_link") { actions.push("Would send the pay-online link for the COD order"); return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify(looked.get(c.id)).slice(0, 2000) }; }
      if (c.name === "lookup_order") { actions.push(`Looked up order ${String(c.input.order_number ?? "")}`); return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify(looked.get(c.id)).slice(0, 2000) }; }
      if (c.name === "send_media") {
        const p = (products as { id: number; title: string; media: { key: string; name: string; type: string }[] }[]).find((x) => x.id === Number(c.input.product_id));
        const m = p?.media.find((x) => x.key === String(c.input.media));
        actions.push(m ? `Would send ${m.type}: ${m.name} (${p!.title.split("|")[0].trim()})` : "Wanted to send a photo/video that isn't uploaded");
        return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify(m ? { ok: true } : { error: "That media isn't uploaded for this product. Tell the customer the team will send it, and call handoff." }) };
      }
      if (c.name === "save_checkout_details") {
        actions.push(`Would save the customer's details: ${Object.entries(c.input).map(([k, v]) => `${k}: ${String(v)}`).join(", ")}`);
        return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify({ placed: true, order: "#TEST", amount: "₹1,899" }) };
      }
      if (c.name === "cancel_reason") {
        actions.push(`Would save why the earlier order was cancelled: ${String(c.input.reason ?? "")}`);
        return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify({ saved: true }) };
      }
      if (c.name === "delivery_issue") {
        actions.push(`Would send a delivery complaint to the delivery manager: ${String(c.input.summary ?? "")}`);
        return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify({ ok: true, tell: "Hamare delivery manager ko aapki shikayat bhej di gayi hai. Wo 30 minute ke andar courier company se baat karke aapke order par kaam shuru kar denge." }) };
      }
      if (c.name === "refuse_parcel") {
        actions.push(`Would note that the customer still wants to cancel the shipped order: ${String(c.input.said ?? "")}`);
        return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify({ ok: true, tell: "Say politely: 'Theek hai sir, aapki baat note kar li gayi hai.'" }) };
      }
      if (c.name === "delivery_boy") {
        actions.push(`Would save the delivery boy's ${c.input.phone ? `number ${String(c.input.phone)}` : ""}${c.input.screenshot ? " screenshot" : ""} for the delivery manager`);
        return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify({ ok: true, tell: "Thank them in one short line." }) };
      }
      if (c.name === "product_issue") {
        actions.push(`Would tell the team about a product complaint (${String(c.input.wants ?? "")}): ${String(c.input.summary ?? "")}. In 1 hour: "${c.input.wants === "other" ? "issue 3 working days mein solve" : "pickup 3 working days mein"}", then the chat goes to the team`);
        return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify({ ok: true }) };
      }
      if (c.name === "parcel_received") {
        actions.push(`Would send an EMERGENCY alert (customer has the parcel but the courier doesn't show Delivered) to the delivery manager, store owner and administrators${c.input.photos ? " with the photos" : ""}: ${String(c.input.said ?? "")}`);
        return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify(c.input.photos ? { ok: true, tell: "Thank them warmly in one short line." } : { ok: true, tell: "Ask for 3 photos: 1. outer parcel label slip with their name and AWB, 2. the product inside, 3. a close-up of the label that can be read easily." }) };
      }
      if (c.name === "delivery_note") {
        actions.push(`Would alert the delivery manager (no ticket): ${String(c.input.kind ?? "")} · ${String(c.input.said ?? "")}`);
        return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify({ ok: true, note: "The delivery manager has been told (no ticket). Keep convincing them politely." }) };
      }
      if (c.name === "cancel_order") {
        actions.push(`Would cancel the order${c.input.order ? ` ${String(c.input.order)}` : ""}: ${String(c.input.reason ?? "")}`);
        return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify({ cancelled: true, order: "#TEST" }) };
      }
      if (c.name === "place_abandoned_order") {
        actions.push("Would place the customer's unfinished checkout (or start asking for missing details)");
        return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify({ placed: true, order: "#TEST", amount: "₹1,899" }) };
      }
      if (c.name === "confirm_order") {
        actions.push(`Would confirm the order (no call needed): ${String(c.input.why ?? "")}`);
        return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify({ confirmed: true, order: "#TEST" }) };
      }
      if (c.name === "request_call") {
        actions.push(`Would ask the executive to call: ${String(c.input.note ?? "")}`);
        return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify({ ok: true, tell: "Tell them our executive will call them shortly." }) };
      }
      if (c.name === "address_change") {
        const ch = (c.input.change ?? {}) as Record<string, string>;
        actions.push(`Would send an address change to the manager and the caller: "${String(c.input.request ?? "")}" → ${Object.entries(ch).map(([k, v]) => `${k}: ${v}`).join(", ")}`);
        return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify({ ok: "Sent to the team. Tell the customer the address will be updated shortly." }) };
      }
      if (c.name === "tell_team") {
        actions.push(`Would leave a note for the team (keeps replying): ${String(c.input.note ?? "")}`);
        return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify({ ok: true, note: "Noted for the team. Tell the customer the team will get back on that point, and keep helping." }) };
      }
      if (c.name === "handoff") {
        actions.push(`Would hand to the team: ${HANDOFF_REASONS[String(c.input.reason)] ?? "Needs a person"}${c.input.note ? ` — ${String(c.input.note)}` : ""}`);
        return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify({ ok: true, note: "The team has been told. Now tell the customer politely that the team will contact them soon." }) };
      }
      return { type: "tool_result", tool_use_id: c.id, content: "{\"error\":\"Unknown tool\"}" };
    });
    messages.push({ role: "user", content: results });
  }
  return { text: "", actions };
}

/**
 * Product complaint: Wai asked for the 3 photos. The team gets a note in the inbox now; an hour later the customer gets
 * "3 working days" (pickup for a return / replacement) and the chat goes to the team for good (Wai stops replying).
 */
async function productIssue(store: Store, convId: number, input: { order?: string; wants?: string; title?: string; summary?: string }) {
  const [cur] = await db.select({ ai: waConversations.ai }).from(waConversations).where(eq(waConversations.id, convId)).limit(1);
  const was = cur?.ai?.issue && !cur.ai.issue.sent ? cur.ai.issue : null;
  const kind = input.wants === "return" || input.wants === "replacement" ? "pickup" : (was?.kind ?? "resolve");
  const summary = String(input.summary ?? "").trim().slice(0, 200) || was?.summary;
  const issue: NonNullable<ConvAi["issue"]> = {
    // The "3 working days" message goes an hour after the customer's photos (dueAt: the latest it waits for them)
    kind, startAt: was?.startAt ?? new Date().toISOString(), dueAt: was?.dueAt ?? new Date(Date.now() + 72 * 3600_000).toISOString(), order: String(input.order ?? "").slice(0, 30) || was?.order,
    title: input.title === "Ma'am" ? "Ma'am" : was?.title ?? "Sir", ...(summary ? { summary } : {}),
  };
  await db.update(waConversations).set({ ai: sql`coalesce(${waConversations.ai}, '{}'::jsonb) || ${JSON.stringify({ issue })}::jsonb` }).where(eq(waConversations.id, convId));
  if (!cur?.ai?.handoff) await setHandoff(store.id, convId, "return", `Product complaint${issue.order ? ` ${issue.order}` : ""}: ${summary ?? ""} (Wai asked for 3 photos)`, store.waAi ? handoffFor(store.waAi, convId) : null, true);
  return { ok: true, note: "Noted. Say the photo message as PRODUCT COMPLAINT says. Don't promise a date: the 3 working days message goes out by itself an hour after their photos." };
}

/** Every minute: product complaints whose hour is up get the "3 working days" message, then the chat goes to the team. */
async function issueFollowups() {
  const open = await db.select().from(waConversations)
    .where(sql`${waConversations.ai}->'issue' is not null and jsonb_typeof(${waConversations.ai}->'issue') = 'object' and (${waConversations.ai}->'issue'->>'sent') is null`).limit(50);
  const due: typeof open = [];
  for (const conv of open) {
    const issue = conv.ai!.issue!;
    // Older complaints (before startAt) waited one hour from the ask
    if (!issue.startAt) { if (Date.parse(issue.dueAt) <= Date.now()) due.push(conv); continue; }
    const [photo] = await db.select({ at: waMessages.createdAt }).from(waMessages)
      .where(and(eq(waMessages.conversationId, conv.id), eq(waMessages.direction, "in"), eq(waMessages.kind, "media"), gt(waMessages.createdAt, new Date(issue.startAt))))
      .orderBy(desc(waMessages.createdAt)).limit(1);
    if (photo && photo.at.getTime() + 3600_000 <= Date.now()) due.push(conv);
    else if (!photo && Date.parse(issue.dueAt) <= Date.now()) {
      // No photos came: nothing is promised; the team already has the chat
      await db.update(waConversations).set({ ai: sql`${waConversations.ai} || ${JSON.stringify({ issue: { ...issue, sent: new Date().toISOString(), noPhotos: true } })}::jsonb` }).where(eq(waConversations.id, conv.id));
    }
  }
  for (const conv of due) {
    const issue = conv.ai!.issue!;
    // Marked first, so a failed send is never repeated every minute
    await db.update(waConversations).set({ ai: sql`${waConversations.ai} || ${JSON.stringify({ issue: { ...issue, sent: new Date().toISOString() } })}::jsonb` }).where(eq(waConversations.id, conv.id));
    const [store] = await db.select().from(stores).where(eq(stores.id, conv.storeId)).limit(1);
    if (!store) continue;
    const t = issue.title ?? "Sir";
    const lang = await chatLanguage(conv.id);
    const text = lang === "en"
      ? (issue.kind === "pickup" ? `${t}, please give us 3 working days: your parcel will be picked up for the replacement. 🙏` : `${t}, please give us 3 working days: your issue will be resolved. 🙏`)
      : lang === "hi"
        ? (issue.kind === "pickup" ? `${t === "Ma'am" ? "मैम" : "सर"}, कृपया हमें 3 वर्किंग डेज़ का समय दीजिए, आपका पार्सल रिप्लेसमेंट के लिए पिक हो जाएगा। 🙏` : `${t === "Ma'am" ? "मैम" : "सर"}, कृपया हमें 3 वर्किंग डेज़ का समय दीजिए, आपका ये इश्यू सॉल्व हो जाएगा। 🙏`)
        : (issue.kind === "pickup" ? `${t}, aap hame 3 working days ka samay dijiye, aapka parcel replacement ke liye pick ho jayega. 🙏` : `${t}, aap hame 3 working days ka samay dijiye, aapka ye issue solve ho jayega. 🙏`);
    const { sendReply } = await import("./inbox.server");
    const r = await sendReply(store, conv.id, text, WAI_SENDER).catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : "failed" }));
    // From here the team handles it: Wai stops replying in this chat
    await setHandoff(store.id, conv.id, "return", `Product complaint${issue.order ? ` ${issue.order}` : ""}: ${issue.summary ?? ""} · Wai told the customer "${issue.kind === "pickup" ? "pickup" : "solved"} in 3 working days"${r.ok ? "" : ` (couldn't send: ${r.error})`}`, store.waAi ? handoffFor(store.waAi, conv.id) : null);
    console.log(`[wa-ai] store ${store.id} conv ${conv.id}: product complaint, 3 working days message ${r.ok ? "sent" : `not sent (${r.error})`}, handed to the team`);
  }
}
/** The customer's language from their recent messages: English, Hindi (Devanagari, or Hindi typed in English letters → "hi"). */
async function chatLanguage(convId: number): Promise<"en" | "hi"> {
  const rows = await db.select({ body: waMessages.body }).from(waMessages)
    .where(and(eq(waMessages.conversationId, convId), eq(waMessages.direction, "in"), eq(waMessages.kind, "text"))).orderBy(desc(waMessages.id)).limit(5);
  const t = rows.map((r) => r.body).join(" ").toLowerCase();
  if (/[\u0900-\u097F]/.test(t)) return "hi";
  const hindi = (t.match(/\b(hai|hain|mujhe|mera|meri|mere|kya|kab|kitne|nahi|nhi|karna|karo|kar|aap|apka|aapka|hoga|milega|chahiye|kuch|aur|vapas|wapas|bhai|ji|ho|ka|ki|ke|ko|se|me|mein|tum|log)\b/g) ?? []).length;
  const english = (t.match(/\b(the|is|my|where|when|order|please|want|not|received|wrong|product|return|refund|you|i|it|what|how)\b/g) ?? []).length;
  return english > hindi * 2 && hindi < 2 ? "en" : "hi";
}

let issueTimer = false;
export function startIssueFollowups() {
  if (issueTimer) return;
  issueTimer = true;
  setInterval(() => void issueFollowups().catch((e) => console.error("[wa-ai] issue follow-ups:", e instanceof Error ? e.message : e)), 60_000).unref?.();
}
