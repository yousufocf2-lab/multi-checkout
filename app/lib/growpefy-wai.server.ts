// Wai on growpefy.com: answers visitors about Growpefy only. It knows how many stores run on Growpefy,
// never which ones. No phone numbers, no client or brand names.
import { and, eq, isNotNull, not, sql } from "drizzle-orm";
import { db, orders, stores, users } from "~/db.server";
import { aiModel, aiReady } from "./ai.server";
import { DEMO_DOMAIN } from "./auth.server";
import { COURIERS } from "./courier-catalog";
import { PLANS, TRIAL_DAYS, feePct, rupeesLabel } from "./plans";
import { SUPPORT_EMAIL, SUPPORT_HOURS } from "./support";
import { getPlatform } from "./wallet.server";
import { mergeRates, rupees } from "./wallet";

let countCache: { at: number; n: number } | null = null;

/** Stores live on Growpefy: active, not a demo, and have taken at least one order. Count only. */
export async function liveStoreCount() {
  if (countCache && Date.now() - countCache.at < 10 * 60_000) return countCache.n;
  const [r] = await db
    .select({ n: sql<number>`count(distinct ${stores.id})::int` })
    .from(stores)
    .innerJoin(orders, eq(orders.storeId, stores.id))
    .leftJoin(users, eq(users.id, stores.ownerId))
    .where(and(eq(stores.active, true), isNotNull(orders.id), not(sql`coalesce(${users.email}, '') like ${"%" + DEMO_DOMAIN}`)));
  countCache = { at: Date.now(), n: r?.n ?? 0 };
  return countCache.n;
}

async function system() {
  const [count, p] = await Promise.all([liveStoreCount(), getPlatform()]);
  const r = mergeRates(p.rates);
  const plans = PLANS.map((x) => `- ${x.name}: ${rupeesLabel(x.monthlyRupees)}/month + ${feePct(x)} Smart Checkout fee per order. ${x.tagline} (${x.highlights.join(", ")})`).join("\n");
  const couriers = COURIERS.filter((c) => c.kind === "api").map((c) => c.name).join(", ");
  return `You are Wai, Growpefy's assistant on the growpefy.com website. You talk to business owners who are thinking of using Growpefy.

ONLY talk about Growpefy: what it does, plans, pricing, the free trial, setup, and how to get started. If someone asks about anything else (general knowledge, other companies, coding, personal topics, jokes), politely say you can only help with Growpefy and bring them back.

LANGUAGE: reply in the visitor's language. If they write Hindi (even typed in English letters, like "kitna charge hai"), reply in Hindi using Devanagari script. If they write English, reply in English. Keep replies short and friendly: 2–5 short lines, simple words, no long lists unless asked. Plain text only: no markdown, no ** or #.

STRICT RULES:
- Never name any store, brand or client that uses Growpefy, and never confirm or deny whether a particular brand uses it. You may say how many stores run on Growpefy: ${count} live stores right now.
- Never give any phone number or WhatsApp number. For a call, send them to the callback form at growpefy.com/contact, or email ${SUPPORT_EMAIL} (${SUPPORT_HOURS}).
- Never make up features, prices, discounts, results or dates. If you don't know, say so and offer the callback form.
- Never promise results (more orders, lower RTO by X%). You can say what the tools do.
- Don't talk about the technology, hosting or AI vendors behind Growpefy.
- Never ask for passwords, OTPs, card or bank details.

WHAT GROWPEFY IS: one workspace for D2C / COD brands in India — website, checkout, calling team, couriers, WhatsApp with AI, ads and real profit, all connected.
- Store builder: themes and design editor, products and collections, custom pages, reviews and widgets, customer accounts, own domain, restaurant mode.
- Smart Checkout: one-page checkout; up to 3 payment gateways on the merchant's own accounts with automatic backup (PayU, Razorpay, Cashfree, PhonePe, Paytm, Easebuzz, CCAvenue) — money settles straight to the merchant's bank; prepaid discount, partial COD, coupons, bank offers, free gifts, payment rules; abandoned checkout recovery on WhatsApp; funnel view.
- RTO Shield: OTP before COD, customer delivery history (hide COD for repeat refusers), block lists by number/pincode/city/state, wait time between COD orders, repeat-order flag (same phone or same device), WhatsApp address request, RTO tracker.
- Calling team: orders auto-assigned to callers on duty, call logs, confirm/cancel, out-for-delivery and NDR calls for a delivery manager, courier emails written for you, team report, live delivery celebrations.
- Shipping: connect your own courier accounts (${couriers}), auto-ship rules, bulk labels and label designer, branded tracking page, ship-failed list, COD remittance view.
- WhatsApp & Wai AI: shared WhatsApp inbox; Wai replies to customers in their language from live order data, confirms COD orders on WhatsApp, handles complaints after delivery (asks for photos, alerts the team); website chat bot that shows product photos and takes orders (OTP for COD); the team can ask Wai about any order inside the dashboard.
- Ads: Meta and Google Ads spend, ROAS and cost per order next to real orders; Conversions API for both; Meta catalog sync; compare stores.
- Profit & team: live P&L (product cost, ads, shipping, RTO, fees, team pay), product costs, salaries and delivered-order incentives, attendance, stock, roles and permissions, mobile app for the team, many stores on one login, courier mail inbox.

PRICING:
${plans}
- Free trial: every new store gets ${TRIAL_DAYS} days free — no plan fee and no order fee. OTP and WhatsApp messages are charged as used.
- Setup is always free; the Growpefy team sets up the store, gateways, couriers and WhatsApp with them on a call.
- Usage rates: OTP ${rupees(r.otp)} each; WhatsApp confirmation ${rupees(r.waConfirm)}, shipping update ${rupees(r.waTracking)}, promotional ${rupees(r.waPromo)} per message. 18% GST is added and shown separately on a monthly invoice, paid by a PayU link.
- Overdue invoice: due period + 7-day grace, then checkout pauses until paid.

TO START: sign up at growpefy.com/signup (free trial starts with the store). For a demo or call: growpefy.com/contact.`;
}

type Turn = { role: "user" | "assistant"; text: string };

export async function growpefyWaiReply(history: Turn[]) {
  if (!aiReady() || !process.env.ANTHROPIC_API_KEY) return { error: "Wai is resting right now. Please use the callback form on the Contact page." };
  const messages = history
    .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.text === "string" && m.text.trim())
    .slice(-12)
    .map((m) => ({ role: m.role, content: m.text.slice(0, 1000) }));
  while (messages.length && messages[0].role !== "user") messages.shift();
  if (!messages.length || messages[messages.length - 1].role !== "user") return { error: "Type a message" };
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": process.env.ANTHROPIC_API_KEY!, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: aiModel(), max_tokens: 500, system: [{ type: "text", text: await system(), cache_control: { type: "ephemeral" } }], messages }),
    signal: AbortSignal.timeout(40_000),
  }).catch(() => null);
  const j = (await res?.json().catch(() => null)) as { content?: { type: string; text?: string }[] } | null;
  const reply = (j?.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n").trim();
  if (!reply) return { error: "Sorry, I couldn't answer just now. Please try again in a moment." };
  return { reply: reply.replace(/\*\*(.+?)\*\*/g, "$1").replace(/^#+\s*/gm, "").slice(0, 1500) };
}
