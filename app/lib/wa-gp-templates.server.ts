// Order-alert templates on Growpefy's own WhatsApp number (shared by the stores that use it): the same five messages
// as a store's own-number alerts, plus the store's name as the last variable ("Team {{n}}").
// Created through the Graph API on Growpefy's WhatsApp Business Account (super admin → Wallets → Messaging).
import { messaging } from "./rto.server";
import type { Store } from "~/db.server";
import { ownToken } from "./wa-own.server";

const GRAPH = "https://graph.facebook.com/v23.0";
export const GP_T = {
  ask: "gp_order_confirm_ask", confirmed: "gp_order_confirmed", shipped: "gp_order_shipped", city: "gp_order_in_city", ofd: "gp_out_for_delivery", check: "gp_ofd_check", permission: "gp_order_permission", recover: "gp_cart_recover",
  // Wai's first message when the chat is closed (24 h): couldn't reach them on a call, wrong number, call-back time, failed delivery, parcel going back
  nudge: "gp_call_missed", wrong: "gp_number_check", reminder: "gp_order_reminder", ndr: "gp_delivery_missed", rto: "gp_order_returning",
} as const;
/** Wai's five reach-out templates: the owner approved their text (10 Dec 2026), so they go to Meta. */
export const EXTRA_READY = true;
const EXTRA_KEYS = ["nudge", "wrong", "reminder", "ndr", "rto"] as const;
export type ExtraKey = (typeof EXTRA_KEYS)[number];
const allowed = (key: string) => EXTRA_READY || !(EXTRA_KEYS as readonly string[]).includes(key);
export const GP_LANG = "en";
const CHECK = ["Parcel mil gaya", "Delivery boy ka call aaya", "Koi call nahi aaya", "Delivery boy ne mana kiya", "Kahin aur bula raha hai"];
const TRACK = (base: string) => ({ type: "URL", text: "Track order", url: `${base}/t/{{1}}`, example: [`${base}/t/47132810037936`] });

function defs(base: string, handle: string) {
  const img = { type: "HEADER", format: "IMAGE", example: { header_handle: [handle] } };
  const body = (text: string, ex: string[]) => ({ type: "BODY", text, example: { body_text: [ex] } });
  return [
    { name: GP_T.ask, components: [img,
      body("Hi {{1}}, aapka order {{2}} hamein mil gaya hai 🛍️\n\nAmount: {{3}}\nPayment: {{4}}\n\nKripya neeche button dabakar order confirm karein, taaki hum ise jaldi ship kar sakein. Order nahi chahiye to Cancel dabayein.\n\n{{5}} team ki taraf se, shukriya!",
        ["Rahul", "#FP1042", "₹1,899", "Cash on Delivery", "Fusion Prime"]),
      { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Confirm order" }, { type: "QUICK_REPLY", text: "Cancel order" }] }] },
    { name: GP_T.confirmed, components: [img,
      body("Hi {{1}}, aapka order {{2}} confirm ho gaya hai ✅\n\nProduct: {{3}}\nAmount: {{4}}\n\nHum jaldi ise ship karenge aur har update yahin bhejte rahenge.\n\n{{5}} team ki taraf se, shukriya!",
        ["Rahul", "#FP1042", "CiberModa AI-Core Smartwatch", "₹1,899 (Cash on Delivery)", "Fusion Prime"])] },
    { name: GP_T.shipped, components: [img,
      body("Hi {{1}}, achhi khabar! Aapka {{2}} ship ho gaya hai aur aapke paas aa raha hai 🚚\n\nOrder number: {{3}}\nCourier partner: {{4}}\nTracking number (AWB): {{5}}\nExpected delivery: {{6}}\n\nNeeche diye Track order button se aap apne parcel ki jankari kabhi bhi dekh sakte hain.\n\n{{7}} team ki taraf se, shukriya!",
        ["Rahul", "CiberModa AI-Core Smartwatch", "#FP1042", "Delhivery", "47132810037936", "8 Dec", "Fusion Prime"]),
      { type: "BUTTONS", buttons: [TRACK(base)] }] },
    { name: GP_T.city, components: [
      body("Hi {{1}}, aapka parcel {{2}} pahunch gaya hai 📍\nOrder {{3}} jaldi hi delivery ke liye niklega. Kripya apna phone on rakhein.\n\n{{4}} team ki taraf se, shukriya!", ["Rahul", "Lucknow", "#FP1042", "Fusion Prime"]),
      { type: "BUTTONS", buttons: [TRACK(base)] }] },
    { name: GP_T.ofd, components: [img,
      body("Hi {{1}}, aapka {{2}} aaj delivery ke liye nikal chuka hai 🛵\n\nOrder: {{3}}\nPayment: {{4}}\n\nKripya phone on rakhein, delivery partner aapko call karega.\n\n{{5}} team ki taraf se, shukriya!",
        ["Rahul", "CiberModa AI-Core Smartwatch", "#FP1042", "₹1,899 cash ya UPI se delivery par", "Fusion Prime"]),
      { type: "BUTTONS", buttons: [TRACK(base)] }] },
    // An order made for a customer who stopped at checkout: ask before sending it
    { name: GP_T.permission, components: [img,
      body("Hi {{1}}, aap {{2}} ka order karte karte ruk gaye the. Hamare system ne aapka ye order place kar diya hai.\n\nOrder: {{3}}\nAmount: {{4}} (Cash on Delivery)\n\nPar ise aapko bhejne ke liye aapki anumati chahiye. Kya aap is order ko confirm karte hain?\n\n{{5}} team ki taraf se, shukriya!",
        ["Rahul", "CiberModa AI-Core Smartwatch", "#FP1042", "₹1,899", "Fusion Prime"]),
      { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Confirm order" }, { type: "QUICK_REPLY", text: "Cancel order" }] }] },
    // Checkout left without ordering: place it with one tap
    { name: GP_T.recover, components: [img,
      body("Hi {{1}}, aap {{2}} order kar rahe the, par kisi karan se aapka ye order place nahi ho paaya.\n\nAmount: {{3}}\n\nKya aap abhi is order ko complete karna chahenge? Neeche Place order dabayein.\n\n{{4}} team ki taraf se, shukriya!",
        ["Rahul", "CiberModa AI-Core Smartwatch", "₹1,899", "Fusion Prime"]),
      { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Place order" }, { type: "QUICK_REPLY", text: "Cancel order" }] }] },
    { name: GP_T.check, components: [
      body("Hi {{1}}, kya aapko aaj aapka order {{2}} mil gaya? Neeche button dabakar batayein, taaki hum turant madad kar sakein.\n\n{{3}} team ki taraf se, shukriya!", ["Rahul", "#FP1042", "Fusion Prime"]),
      { type: "BUTTONS", buttons: CHECK.map((text) => ({ type: "QUICK_REPLY", text })) }] },
    ...extraDefs().map((d) => ({ name: d.name, components: [body(d.text, d.example)] })),
  ];
}

/** Wai's reach-out messages (no buttons: the customer just replies and Wai answers). Shown to the owner before Meta. */
export function extraDefs() {
  const sign = (n: number) => `\n\n{{${n}}} team ki taraf se, shukriya!`;
  return [
    { key: "nudge" as const, name: GP_T.nudge,
      text: `Hi {{1}}, aapke order {{2}} ke liye humne aapko call kiya tha, par baat nahi ho payi 📞\n\nKya aap ye order confirm karte hain? Yahin reply karke bata dijiye, taaki hum ise jaldi ship kar sakein.${sign(3)}`,
      example: ["Rahul", "#FP1042", "Fusion Prime"] },
    { key: "wrong" as const, name: GP_T.wrong,
      text: `Namaste, order {{1}} ke liye humne is number par call kiya tha, par bataya gaya ki ye number order karne wale ka nahi hai.\n\nKya ye order aapne kiya tha? Agar haan, to yahin reply kar dijiye. Agar nahi, to is message ko ignore kar dein, hum dobara message nahi karenge.${sign(2)}`,
      example: ["#FP1042", "Fusion Prime"] },
    { key: "reminder" as const, name: GP_T.reminder,
      text: `Hi {{1}}, aapke order {{2}} ({{3}}) ka confirmation abhi baaki hai.\n\nAap yahin reply karke order confirm kar sakte hain, ya bataiye to hamare executive aapse baat kar lenge.${sign(4)}`,
      example: ["Rahul", "#FP1042", "CiberModa AI-Core Smartwatch", "Fusion Prime"] },
    { key: "ndr" as const, name: GP_T.ndr,
      text: `Hi {{1}}, aapke order {{2}} ki delivery aaj nahi ho payi. Courier ke hisaab se wajah: {{3}}.\n\nKya hua tha? Yahin reply karke batayein, hamare delivery manager courier se baat karke dobara delivery karwayenge.${sign(4)}`,
      example: ["Rahul", "#FP1042", "Customer not available", "Fusion Prime"] },
    { key: "rto" as const, name: GP_T.rto,
      text: `Hi {{1}}, aapka order {{2}} deliver nahi ho paya aur ab wapas ja raha hai.\n\nKya aapko abhi bhi ye order chahiye? Yahin reply karein, hum ise rukwakar dobara delivery ki koshish karenge.${sign(3)}`,
      example: ["Rahul", "#FP1042", "Fusion Prime"] },
  ];
}

async function g(path: string, token: string, init?: RequestInit) {
  const res = await fetch(`${GRAPH}/${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) }, signal: AbortSignal.timeout(30_000) });
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown> & { error?: { message?: string; error_user_msg?: string } };
  if (!res.ok) throw new Error(j.error?.error_user_msg || j.error?.message || `Meta error ${res.status}`);
  return j;
}

/** Status of the gp_ templates on the WhatsApp Business Account. */
export async function gpTemplateStatus(wabaId: string) {
  const m = await messaging();
  if (!m.waToken || !wabaId) return {};
  const j = await g(`${wabaId}/message_templates?fields=name,status,rejected_reason&limit=200`, m.waToken) as { data?: { name: string; status: string; rejected_reason?: string }[] };
  const out: Record<string, string> = {};
  for (const t of j.data ?? []) if (t.name.startsWith("gp_")) out[t.name] = t.status + (t.rejected_reason && t.rejected_reason !== "NONE" ? ` (${t.rejected_reason})` : "");
  return out;
}

/** Sample image for the image headers: Meta needs an uploaded file handle (resumable upload through the app). */
async function sampleHandle(token: string, imageUrl: string) {
  const img = await fetch(imageUrl, { signal: AbortSignal.timeout(20_000) });
  if (!img.ok) throw new Error(`Couldn't load the sample image (${img.status})`);
  const type = (img.headers.get("content-type") ?? "image/jpeg").split(";")[0];
  if (!/^image\/(jpeg|png)$/.test(type)) throw new Error("The sample image must be JPG or PNG");
  const bytes = Buffer.from(await img.arrayBuffer());
  const app = await g("app", token) as { id?: string };
  if (!app.id) throw new Error("Couldn't find the Meta app of this token");
  const ses = await g(`${app.id}/uploads?file_name=sample.${type === "image/png" ? "png" : "jpg"}&file_length=${bytes.length}&file_type=${type}`, token, { method: "POST" }) as { id?: string };
  if (!ses.id) throw new Error("Meta didn't start the upload");
  const res = await fetch(`${GRAPH}/${ses.id}`, { method: "POST", headers: { Authorization: `OAuth ${token}`, file_offset: "0" }, body: bytes, signal: AbortSignal.timeout(30_000) });
  const j = (await res.json().catch(() => ({}))) as { h?: string; error?: { message?: string } };
  if (!res.ok || !j.h) throw new Error(j.error?.message ?? `Upload failed (${res.status})`);
  return j.h;
}

/** Creates the gp_ templates that don't exist yet. Returns what happened to each. */
export async function createGpTemplates(wabaId: string, base: string, sampleImageUrl: string) {
  const m = await messaging();
  if (!m.waToken) throw new Error("Save the WhatsApp access token first");
  if (!/^\d{6,}$/.test(wabaId)) throw new Error("Enter the WhatsApp Business Account ID");
  const have = await gpTemplateStatus(wabaId);
  const todo = (Object.keys(GP_T) as (keyof typeof GP_T)[]).filter((k) => allowed(k)).map((k) => GP_T[k]).filter((n) => !have[n] || have[n].startsWith("REJECTED"));
  if (!todo.length) return have;
  const handle = await sampleHandle(m.waToken, sampleImageUrl);
  const out: Record<string, string> = { ...have };
  for (const t of defs(base.replace(/\/+$/, ""), handle).filter((d) => todo.includes(d.name as never))) {
    try {
      const r = await g(`${wabaId}/message_templates`, m.waToken, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: t.name, language: GP_LANG, category: "UTILITY", components: t.components }),
      }) as { status?: string };
      out[t.name] = r.status ?? "PENDING";
    } catch (e) {
      out[t.name] = `Error: ${e instanceof Error ? e.message : "failed"}`;
    }
  }
  return out;
}

// ---------------- a store's own WhatsApp number ----------------
// Same five order alerts, named fp_… (what wa-alerts sends on the store's own number), with the store's name written
// into the text instead of a variable.
// Plus the Confirm / Cancel ask, the stand-in permission ask and the abandoned-checkout Place order message:
// a store with its own number sends every message from it.
export const OWN_T = {
  confirmed: "fp_order_confirmed", shipped: "fp_order_shipped", city: "fp_order_in_city", ofd: "fp_out_for_delivery", check: "fp_ofd_check",
  ask: "fp_order_confirm_ask", permission: "fp_order_permission", recover: "fp_cart_recover",
  nudge: "fp_call_missed", wrong: "fp_number_check", reminder: "fp_order_reminder", ndr: "fp_delivery_missed", rto: "fp_order_returning",
} as const;

function ownDefs(base: string, handle: string, storeName: string) {
  const byGp = new Map(defs(base, handle).map((d) => [d.name, d]));
  const name = storeName.replace(/[{}\n]/g, "").trim().slice(0, 60) || "Our";
  return (Object.keys(OWN_T) as (keyof typeof OWN_T)[]).map((k) => {
    const gp = byGp.get(GP_T[k])!;
    const components = gp.components.map((c) => {
      const b = c as { type: string; text?: string; example?: { body_text: string[][] } };
      if (b.type !== "BODY" || !b.text) return c;
      const n = b.example!.body_text[0].length; // the last variable is the store's name
      return { ...b, text: b.text.replace(`{{${n}}} team ki taraf se`, `${name} team ki taraf se`), example: { body_text: [b.example!.body_text[0].slice(0, n - 1)] } };
    });
    return { name: OWN_T[k], components };
  });
}

/** Status of the fp_ templates on the store's own WhatsApp Business Account. */
export async function ownTemplateStatus(store: Store) {
  const w = store.waOwn;
  if (!w?.wabaId || !w.token) return {};
  const j = await g(`${w.wabaId}/message_templates?fields=name,status,rejected_reason&limit=200`, ownToken(w)) as { data?: { name: string; status: string; rejected_reason?: string }[] };
  const out: Record<string, string> = {};
  for (const t of j.data ?? []) if (t.name.startsWith("fp_")) out[t.name] = t.status + (t.rejected_reason && t.rejected_reason !== "NONE" ? ` (${t.rejected_reason})` : "");
  return out;
}

/** Creates the store's order-alert templates on its own number (only the missing or rejected ones). */
export async function createOwnTemplates(store: Store, base: string, sampleImageUrl: string) {
  const w = store.waOwn;
  if (!w?.wabaId || !w.token) throw new Error("Connect your WhatsApp number first");
  const token = ownToken(w);
  const have = await ownTemplateStatus(store);
  const todo = (Object.keys(OWN_T) as (keyof typeof OWN_T)[]).filter((k) => allowed(k)).map((k) => OWN_T[k]).filter((n) => !have[n] || have[n].startsWith("REJECTED"));
  if (!todo.length) return have;
  const handle = await sampleHandle(token, sampleImageUrl);
  const out: Record<string, string> = { ...have };
  for (const t of ownDefs(base.replace(/\/+$/, ""), handle, store.name).filter((d) => todo.includes(d.name as never))) {
    try {
      const r = await g(`${w.wabaId}/message_templates`, token, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: t.name, language: GP_LANG, category: "UTILITY", components: t.components }),
      }) as { status?: string };
      out[t.name] = r.status ?? "PENDING";
    } catch (e) {
      out[t.name] = `Error: ${e instanceof Error ? e.message : "failed"}`;
    }
  }
  return out;
}

const ownApproved = new Map<number, { at: number; v: Record<string, string> }>();
/** Is this fp_ template approved on the store's own number? (cached 10 minutes) */
export async function ownTemplateApproved(store: Store, name: string) {
  let c = ownApproved.get(store.id);
  if (!c || Date.now() - c.at > 10 * 60_000) { c = { at: Date.now(), v: await ownTemplateStatus(store).catch(() => ({})) }; ownApproved.set(store.id, c); }
  return (c.v[name] ?? "").startsWith("APPROVED");
}
export const clearOwnApproved = (storeId: number) => ownApproved.delete(storeId);

let approved: { at: number; v: Record<string, string> } | null = null;
/** Is this gp_ template approved on Growpefy's number? (cached 10 minutes) */
export async function gpTemplateApproved(name: string) {
  if (!approved || Date.now() - approved.at > 10 * 60_000) {
    const m = await messaging();
    const waba = (m as { waBusinessId?: string }).waBusinessId ?? "";
    approved = { at: Date.now(), v: waba ? await gpTemplateStatus(waba).catch(() => ({})) : {} };
  }
  return (approved.v[name] ?? "").startsWith("APPROVED");
}

/** On start: sends the gp_ templates that don't exist yet to Meta (once per server start). */
let ensured = false;
export async function ensureGpTemplates() {
  if (ensured) return;
  ensured = true;
  try {
    const m = await messaging();
    const waba = (m as { waBusinessId?: string }).waBusinessId ?? "";
    if (!waba || !m.waToken) return;
    const base = (process.env.APP_URL ?? "").replace(/\/+$/, "");
    if (!base) return;
    const r = await createGpTemplates(waba, base, `${base}/wa/signup-welcome.jpg`);
    console.log(`[gp-templates] ${Object.entries(r).map(([k, v]) => `${k}: ${v}`).join(" · ")}`);
    // Stores on their own WhatsApp number that already made their templates: add the missing ones (Wai's new ones)
    const { db, stores } = await import("~/db.server");
    const { sql } = await import("drizzle-orm");
    const own = await db.select().from(stores).where(sql`${stores.active} = true and ${stores.waOwn}->>'wabaId' is not null`);
    for (const st of own) {
      try {
        const have = await ownTemplateStatus(st);
        if (!Object.keys(have).length) continue; // never made them: the store owner does it from WhatsApp settings
        const site = st.storefrontDomainStatus === "live" && st.storefrontDomain ? `https://${st.storefrontDomain}` : base;
        const o = await createOwnTemplates(st, site, `${base}/wa/signup-welcome.jpg`);
        clearOwnApproved(st.id);
        console.log(`[own-templates] store ${st.id}: ${Object.entries(o).filter(([k]) => !have[k] || have[k].startsWith("REJECTED")).map(([k, v]) => `${k}: ${v}`).join(" · ") || "nothing new"}`);
      } catch (e) { console.error(`[own-templates] store ${st.id}:`, e instanceof Error ? e.message : e); }
    }
  } catch (e) { console.error("[gp-templates]", e instanceof Error ? e.message : e); }
}
