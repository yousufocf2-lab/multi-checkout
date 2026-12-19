// WhatsApp order alerts from a store's own number (Meta Cloud API templates):
//   confirmed → shipped (picked up) → reached the customer's city → out for delivery → 4 pm "did you get it?" check.
// Only for orders that contain one of the chosen products, only between 8 am and 8 pm IST, each message once.
// NDR and delivered get nothing (the courier sends those). The check's buttons come back through the webhook.
import { GP_LANG, GP_T } from "./wa-gp-templates.server";
import { sendGrowpefy } from "./inbox.server";
import { and, eq, gte, isNull, ne, sql } from "drizzle-orm";
import { waConversations } from "~/db.server";
import { db, orders, stores, type Order, type Store, type WaAlertConfig, type WaAlertState, type WaOwn } from "~/db.server";
import { logOutbound } from "./inbox.server";
import { codAmount } from "./store-fulfil.server";
import { courierById } from "./courier-catalog";
import { normPhone, ownConnected, postOwn, waTo } from "./wa-own.server";

const LANG = "en";
const T = { confirmed: "fp_order_confirmed", shipped: "fp_order_shipped", city: "fp_order_in_city", ofd: "fp_out_for_delivery", check: "fp_ofd_check" } as const;
/** Buttons on the 4 pm check, in the template's order. 3+ = a problem to escalate to the courier now. */
export const CHECK_BUTTONS = ["Parcel mil gaya", "Delivery boy ka call aaya", "Koi call nahi aaya", "Delivery boy ne mana kiya", "Kahin aur bula raha hai"];
const FLAG_FROM = 3;

const IST = 330 * 60_000;
const istDay = (d: Date | string) => new Date(new Date(d).getTime() + IST).toISOString().slice(0, 10);
const istMins = (d: Date | string) => { const x = new Date(new Date(d).getTime() + IST); return x.getUTCHours() * 60 + x.getUTCMinutes(); };
const inr = (paise: number) => `₹${Math.round(paise / 100).toLocaleString("en-IN")}`;
const shortDate = (iso: string) => new Date(new Date(iso).getTime() + IST).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });

/** "gp:12", "gid://shopify/Product/12" or "12" → "12" */
const bareId = (id: string | null | undefined) => String(id ?? "").replace(/^gp:/, "").replace(/^gid:\/\/shopify\/Product\//, "");

export function alertConfig(w: WaOwn | null | undefined): WaAlertConfig { return w?.alerts ?? {}; }
/** Alerts (and Wai) go from Growpefy's shared number: chosen by the store, or the store has no number of its own. */
export const viaGrowpefy = (s: Pick<Store, "waOwn">) => s.waOwn?.alerts?.via === "growpefy" || !ownConnected(s.waOwn);
/** Growpefy's templates carry the store's name as the last body variable. */
function withStore(components: unknown[], storeName: string) {
  return components.map((c) => {
    const x = c as { type?: string; parameters?: unknown[] };
    return x.type === "body" ? { ...x, parameters: [...(x.parameters ?? []), text(storeName)] } : c;
  });
}
/** One alert template to one customer, on the store's own number or Growpefy's. */
async function sendTemplate(store: Store, phone: string, step: { key: keyof typeof T; components: unknown[] }) {
  if (viaGrowpefy(store)) {
    const r = await sendGrowpefy(store, phone, { type: "template", template: { name: GP_T[step.key], language: { code: GP_LANG }, components: withStore(step.components, store.name) } }, "wa_tracking", "Order update");
    return { id: r.id, error: r.error, line: "growpefy" as const, charged: r.id ? (r as { chargedPaise?: number }).chargedPaise ?? 0 : 0 };
  }
  const r = await postOwn(store.waOwn ?? {}, { to: waTo(phone), type: "template", template: { name: T[step.key], language: { code: LANG }, components: step.components } });
  return { id: r.id, error: r.error, line: "own" as const, charged: 0 };
}

/** The order's line with one of the chosen products, or null (then nothing is sent for it). */
/** The product name before the first "|", lower-case: "CiberModa AI-Core Smartwatch (HW-512)". */
const nameKey = (t: string | null | undefined) => String(t ?? "").split("|")[0].toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
function alertLine(o: Pick<Order, "items">, cfg: WaAlertConfig) {
  const ids = new Set((cfg.products ?? []).map((p) => bareId(p.id)));
  if (!ids.size) return null;
  // The same product can carry another id (picked from Shopify, ordered on the Growpefy store, an order made by hand): match the name too
  const names = new Set((cfg.products ?? []).map((p) => nameKey((p as { title?: string }).title)).filter((n) => n.length >= 6));
  return o.items.find((l) => ids.has(bareId(l.productId))) ?? o.items.find((l) => names.has(nameKey(l.title))) ?? null;
}

function productText(o: Pick<Order, "items">, line: Order["items"][number]) {
  const more = o.items.filter((l) => l !== line).reduce((n, l) => n + l.quantity, 0) + Math.max(0, line.quantity - 1);
  // Short name: the part before "|" (titles like "Watch X | 1.96\" display | …" read badly in a message)
  const short = line.title.split("|")[0].trim() || line.title;
  return `${short}${more ? ` + ${more} more` : ""}`.slice(0, 120);
}
const firstName = (o: Order) => (o.customer?.firstName || "").trim().split(/\s+/)[0]?.slice(0, 40) || "Customer";
const orderName = (o: Order) => o.shopifyOrderName ?? `#${o.id.slice(-6).toUpperCase()}`;
const isConfirmed = (o: Order) => o.callStatus === "confirmed" || o.status === "paid" || Boolean(o.awb);

const text = (t: string) => ({ type: "text", text: t.replace(/[\n\t]+/g, " ").replace(/ {4,}/g, "   ").slice(0, 200) });
const bodyParams = (vals: string[]) => ({ type: "body", parameters: vals.map(text) });
const imageHeader = (link: string) => ({ type: "header", parameters: [{ type: "image", image: { link } }] });
const trackButton = (awb: string) => ({ type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: awb }] });

type Step = { key: keyof typeof T; name: string; components: unknown[]; preview: string; mark: Partial<WaAlertState> };

/** What to send for this order right now (one step at a time), or null. */
function nextStep(o: Order, cfg: WaAlertConfig, now: Date): Step | null {
  const line = alertLine(o, cfg);
  if (!line) return null;
  const a = o.waAlerts ?? {};
  const st = o.shipStatus;
  const name = firstName(o), num = orderName(o), product = productText(o, line);
  const banner = (k: "confirmed" | "shipped" | "ofd") => cfg.banners?.[k] || line.image || "";
  const cod = codAmount(o);
  const today = istDay(now);

  if (st && ["delivered", "ndr", "rto", "rto_transit", "returned", "cancelled", "lost"].includes(st)) return null;

  // 1. Confirmed (before the parcel leaves; within 3 days of the order)
  if (!a.confirmed && isConfirmed(o) && (!st || st === "pickup_pending") && now.getTime() - o.createdAt.getTime() < 3 * 86400_000) {
    const amount = o.paymentMethod === "prepaid" ? `${inr(o.total)} (Paid online)` : o.paymentMethod === "partial" ? `${inr(cod)} (Cash on Delivery, rest paid)` : `${inr(o.total)} (Cash on Delivery)`;
    const img = banner("confirmed");
    if (!img) return null;
    return { key: "confirmed", name: T.confirmed, mark: { confirmed: now.toISOString() },
      components: [imageHeader(img), bodyParams([name, num, product, amount])],
      preview: `Order confirmed: ${num}, ${product}, ${amount}` };
  }
  const awb = o.awb ?? "";
  const courier = (o.courier ? courierById(o.courier)?.name : null) ?? "Courier";
  // 2. Shipped (picked up by the courier)
  if (!a.shipped && st === "in_transit" && awb) {
    const img = banner("shipped");
    if (!img) return null;
    const edd = a.edd ? shortDate(a.edd) : "2-5 din me";
    return { key: "shipped", name: T.shipped, mark: { shipped: now.toISOString(), confirmed: a.confirmed ?? "skipped" },
      components: [imageHeader(img), bodyParams([name, product, num, courier, awb, edd]), trackButton(awb)],
      preview: `Shipped: ${num}, ${courier} AWB ${awb}, expected ${edd}` };
  }
  // 3. Reached the customer's city (once)
  if (!a.city && a.shipped && st === "in_transit" && a.hubAt && awb) {
    const city = (a.hubCity || o.customer?.city || "").trim().slice(0, 40) || "aapke shehar";
    return { key: "city", name: T.city, mark: { city: now.toISOString() },
      components: [bodyParams([name, city, num]), trackButton(awb)],
      preview: `Reached ${city}: ${num}` };
  }
  // 4. Out for delivery (today's trip; a re-attempt on another day gets it again)
  if (st === "out_for_delivery" && o.ofdAt && istDay(o.ofdAt) === today && a.ofdDay !== today && awb) {
    const img = banner("ofd");
    if (!img) return null;
    const pay = cod > 0 ? `${inr(cod)} cash ya UPI se delivery par` : "Paid online ✅";
    return { key: "ofd", name: T.ofd, mark: { ofdDay: today, shipped: a.shipped ?? "skipped", city: a.city ?? "skipped" },
      components: [imageHeader(img), bodyParams([name, product, num, pay]), trackButton(awb)],
      preview: `Out for delivery: ${num}, ${pay}` };
  }
  // 5. 4 pm check (not before 4 pm, at least 2 h after going out, before 8 pm), only if still not delivered
  if (st === "out_for_delivery" && o.ofdAt && istDay(o.ofdAt) === today && a.ofdDay === today && a.checkDay !== today) {
    const due = Math.max(16 * 60, istMins(o.ofdAt) + 120);
    if (istMins(now) < due || istMins(now) >= 20 * 60) return null;
    return { key: "check", name: T.check, mark: { checkDay: today },
      components: [bodyParams([name, num]), ...CHECK_BUTTONS.map((_, i) => ({ type: "button", sub_type: "quick_reply", index: String(i), parameters: [{ type: "payload", payload: `ofd:${o.id}:${i}` }] }))],
      preview: `Did you get your parcel? ${num}` };
  }
  return null;
}

/** Claims the step (so two runs can't both send it), sends it, logs it in the inbox. */
async function send(store: Store, w: WaOwn, o: Order, step: Step, phone: string) {
  const firstKey = Object.keys(step.mark)[0] as keyof WaAlertState;
  const claimed = await db.update(orders).set({ waAlerts: sql`${orders.waAlerts} || ${JSON.stringify(step.mark)}::jsonb` })
    .where(and(eq(orders.id, o.id), sql`coalesce(${orders.waAlerts}->>${firstKey}, '') = coalesce(${(o.waAlerts ?? {})[firstKey] as string | undefined ?? null}::text, '')`))
    .returning({ id: orders.id });
  if (!claimed.length) return false;
  void w;
  const r = await sendTemplate(store, phone, step);
  if (!r.id) {
    console.log(`[wa-alerts] store ${store.id} order ${o.id}: ${step.name} failed: ${r.error}`);
    // Undo the claim so a later run sends it once Meta allows (e.g. display name still in review); keep the error
    const undo: Record<string, unknown> = { error: `${step.name}: ${r.error}`.slice(0, 200) };
    for (const k of Object.keys(step.mark) as (keyof WaAlertState)[]) undo[k] = (o.waAlerts ?? {})[k] ?? null;
    await db.update(orders).set({ waAlerts: sql`jsonb_strip_nulls(${orders.waAlerts} || ${JSON.stringify(undo)}::jsonb)` }).where(eq(orders.id, o.id));
    failing.set(store.id, Date.now());
    return false;
  }
  await logOutbound(store.id, phone, { kind: "template", body: `🔔 ${step.preview}`, waMessageId: r.id, orderId: o.id, name: `${o.customer?.firstName ?? ""} ${o.customer?.lastName ?? ""}`.trim(), sentBy: "Order alerts", line: r.line, chargedPaise: r.charged }).catch(() => {});
  console.log(`[wa-alerts] store ${store.id} order ${o.id}: sent ${r.line === "growpefy" ? GP_T[step.key] : step.name}${r.line === "growpefy" ? " (Growpefy number)" : ""}`);
  return true;
}

let running = false;
/** Stores whose last send failed: wait 30 min before trying again, so a blocked number isn't hammered every 5 min. */
const failing = new Map<number, number>();
/** One pass over every store with alerts on. Quiet hours: nothing between 8 pm and 8 am IST. */
export async function runOrderAlerts(now = new Date()) {
  if (running) return;
  const m = istMins(now);
  if (m < 8 * 60 || m >= 20 * 60) return;
  running = true;
  try {
    const list = await db.select().from(stores).where(sql`${stores.waOwn}->'alerts'->>'on' = 'true'`);
    for (const store of list) {
      const w = store.waOwn ?? {};
      const cfg = alertConfig(w);
      if (!(ownConnected(w) || viaGrowpefy(store)) || !cfg.on || !cfg.since || !(cfg.products ?? []).length) continue;
      if (Date.now() - (failing.get(store.id) ?? 0) < 30 * 60_000) continue;
      const since = new Date(Math.max(new Date(cfg.since).getTime(), now.getTime() - 20 * 86400_000));
      const rows = await db.select().from(orders)
        .where(and(eq(orders.storeId, store.id), gte(orders.createdAt, since), ne(orders.status, "cancelled"), isNull(orders.cancelledAt),
          sql`(${orders.standInFor} is null or ${orders.callStatus} = 'confirmed' or ${orders.confirmStatus} = 'confirmed')`))
        .limit(2000);
      let sent = 0;
      for (const o of rows) {
        const phone = normPhone(o.customer?.phone ?? "");
        if (!/^[6-9]\d{9}$/.test(phone)) continue;
        const step = nextStep(o, cfg, now);
        if (!step) continue;
        if (failing.has(store.id) && Date.now() - failing.get(store.id)! < 30 * 60_000) break;
        try { if (await send(store, w, o, step, phone)) { sent++; failing.delete(store.id); } } catch (e) { console.error(`[wa-alerts] store ${store.id} order ${o.id}:`, e instanceof Error ? e.message : e); }
        if (sent >= 200) break; // spread a big backlog over runs
      }
    }
  } catch (e) {
    console.error("[wa-alerts] run failed:", e instanceof Error ? e.message : e);
  } finally {
    running = false;
  }
}

let started = false;
export function startOrderAlerts() {
  if (started) return;
  started = true;
  setInterval(() => void runOrderAlerts(), 5 * 60_000).unref?.();
  setTimeout(() => void runOrderAlerts(), 60_000).unref?.();
}

/**
 * The customer tapped a button on the 4 pm check. Saves it on the order (the delivery-day caller sees it, problems
 * flagged red and moved back to "To call"), adds it to the timeline and thanks them (free: they just wrote to us).
 */
export async function handleCheckReply(store: Store, phone: string, payload: string) {
  const m = /^ofd:([^:]+):(\d)$/.exec(payload);
  if (!m) return false;
  const [o] = await db.select().from(orders).where(and(eq(orders.id, m[1]), eq(orders.storeId, store.id))).limit(1);
  if (!o) return false;
  const idx = Number(m[2]);
  const label = CHECK_BUTTONS[idx] ?? "Reply";
  const now = new Date();
  const flag = idx >= FLAG_FROM;
  const reply = { text: label, at: now.toISOString(), flag, day: istDay(now) };
  const ev = { at: now.toISOString(), by: "Customer (WhatsApp)", text: `Delivery-day check: "${label}"` };
  await db.update(orders).set({
    waAlerts: sql`${orders.waAlerts} || ${JSON.stringify({ reply })}::jsonb`,
    timeline: [...(o.timeline ?? []), ev].slice(-80),
    // A problem: back to the top of the delivery-day calls
    ...(idx > 0 && o.shipStatus === "out_for_delivery" ? { ofdCallStatus: null, ofdFollowUpAt: null } : {}),
  }).where(eq(orders.id, o.id));
  const w = store.waOwn ?? {};
  const thanks = idx === 0
    ? `Shukriya batane ke liye! 💙 Aapka ${store.name} product enjoy karein. Koi bhi madad chahiye to isi number par message karein.`
    : "Shukriya batane ke liye! 🙏 Hum abhi courier se baat kar rahe hain aur jaldi aapko update denge.";
  const gp = viaGrowpefy(store);
  const r = gp
    ? await sendGrowpefy(store, phone, { type: "text", text: { body: thanks } }, "wa_reply", "Delivery-check reply").catch(() => ({ id: null, error: "send failed" }))
    : await postOwn(w, { to: waTo(phone), type: "text", text: { body: thanks } }).catch(() => ({ id: null, error: "send failed" }));
  if (r.id) await logOutbound(store.id, phone, { kind: "auto", body: thanks, waMessageId: r.id, orderId: o.id, sentBy: "Order alerts", line: gp ? "growpefy" : "own" }).catch(() => {});
  console.log(`[wa-alerts] store ${store.id} order ${o.id}: check reply "${label}"${flag ? " (flagged)" : ""}`);
  return true;
}

/** Owner's preview: all five messages to one number, filled from the latest order with a chosen product. Marks nothing. */
export async function sendAlertTest(store: Store, rawPhone: string) {
  const w = store.waOwn ?? {};
  const cfg = alertConfig(w);
  const phone = normPhone(rawPhone);
  if (!/^[6-9]\d{9}$/.test(phone)) return { error: "Enter a 10-digit mobile number" };
  if (!ownConnected(w) && !viaGrowpefy(store)) return { error: "Connect your WhatsApp number first" };
  if (!(cfg.products ?? []).length) return { error: "Choose the product first and save" };
  const recent = await db.select().from(orders).where(and(eq(orders.storeId, store.id), isNotNullAwb())).orderBy(sql`${orders.createdAt} desc`).limit(300);
  const o = recent.find((x) => alertLine(x, cfg));
  if (!o) return { error: "No shipped order with the chosen product yet to fill the test from" };
  const line = alertLine(o, cfg)!;
  const name = firstName(o), num = orderName(o), product = productText(o, line), awb = o.awb!;
  const img = (k: "confirmed" | "shipped" | "ofd") => cfg.banners?.[k] || line.image || "";
  const cod = codAmount(o);
  const courier = (o.courier ? courierById(o.courier)?.name : null) ?? "Courier";
  const a = o.waAlerts ?? {};
  const msgs: { name: string; key: keyof typeof T; components: unknown[] }[] = [
    { key: "confirmed", name: T.confirmed, components: [imageHeader(img("confirmed")), bodyParams([name, num, product, cod ? `${inr(o.total)} (Cash on Delivery)` : `${inr(o.total)} (Paid online)`])] },
    { key: "shipped", name: T.shipped, components: [imageHeader(img("shipped")), bodyParams([name, product, num, courier, awb, a.edd ? shortDate(a.edd) : "2-5 din me"]), trackButton(awb)] },
    { key: "city", name: T.city, components: [bodyParams([name, (a.hubCity || o.customer?.city || "aapke shehar").slice(0, 40), num]), trackButton(awb)] },
    { key: "ofd", name: T.ofd, components: [imageHeader(img("ofd")), bodyParams([name, product, num, cod ? `${inr(cod)} cash ya UPI se delivery par` : "Paid online ✅"]), trackButton(awb)] },
    { key: "check", name: T.check, components: [bodyParams([name, num]), ...CHECK_BUTTONS.map((_, i) => ({ type: "button", sub_type: "quick_reply", index: String(i), parameters: [{ type: "payload", payload: `test:${i}` }] }))] },
  ];
  const failed: string[] = [];
  // A test is a fresh start: if Wai had handed this chat to the team, let it reply again
  await db.update(waConversations).set({ ai: sql`coalesce(${waConversations.ai}, '{}'::jsonb) || ${JSON.stringify({ handoff: null, doneAt: new Date().toISOString() })}::jsonb` }).where(and(eq(waConversations.storeId, store.id), eq(waConversations.phone, phone))).catch(() => {});
  let sent = 0, waiting = false;
  // 0. Confirm or cancel (with the store's photo), the first message a customer gets
  if (cfg.banners?.ask && store.confirmEnabled && store.confirmWhatsapp) {
    const pay = cod ? "Cash on Delivery" : "Paid online";
    const r = await sendGrowpefy(store, phone, { type: "template", template: { name: GP_T.ask, language: { code: GP_LANG }, components: [
      imageHeader(cfg.banners.ask), bodyParams([name, num, inr(o.total), pay, store.name]),
      ...["confirm", "cancel"].map((x, i) => ({ type: "button", sub_type: "quick_reply", index: String(i), parameters: [{ type: "payload", payload: `test:${x}` }] }))] } }, "wa_tracking", "Test: confirm or cancel");
    // Meta still reviewing the new template: not an error, just not yet
    if (!r.id && /132001|does not exist|132015|not approved|paused/i.test(r.error ?? "")) waiting = true;
    else if (!r.id) failed.push(`${GP_T.ask}: ${r.error}`);
    else { sent++; await logOutbound(store.id, phone, { kind: "template", body: "🔔 Test: confirm or cancel\n[✅ Confirm order]  [❌ Cancel order]", waMessageId: r.id, sentBy: "Test", line: "growpefy", chargedPaise: r.chargedPaise }).catch(() => {}); }
  }
  for (const m of msgs) {
    const r = await sendTemplate(store, phone, m);
    if (!r.id) failed.push(`${r.line === "growpefy" ? GP_T[m.key] : m.name}: ${r.error}`);
    // In the inbox too, so a reply to the test reaches this store (and Wai), like a real customer's
    else sent++, await logOutbound(store.id, phone, { kind: "template", body: `🔔 Test: ${m.key}`, waMessageId: r.id, sentBy: "Test", line: r.line, chargedPaise: r.charged }).catch(() => {});
  }
  console.log(`[wa-alerts] store ${store.id}: test to ${phone.slice(0, 2)}…${phone.slice(-3)} from order ${o.id}${failed.length ? `; failed ${failed.join(" | ")}` : ""}`);
  return failed.length ? { error: `Some didn't send: ${failed.join(" · ")}`.slice(0, 400) } : { ok: `${sent} test messages sent (filled from order ${num})${waiting ? ". The Confirm / Cancel photo message is waiting for Meta's approval (usually minutes to a few hours); until then new orders get the text one" : ""}` };
}
const isNotNullAwb = () => sql`${orders.awb} is not null`;
