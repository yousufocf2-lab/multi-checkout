// One-off (delete after use): submits Fusion Prime's order-journey WhatsApp templates to Meta for approval.
import { and, eq, ilike } from "drizzle-orm";
import { catalogItems, db, stores } from "~/db.server";
import { unseal } from "./couriers/common.server";
import { coverOf } from "./catalog.server";

const G = "https://graph.facebook.com/v23.0";
const APP_ID = "2256025361626833";
const TRACK = "https://www.fusionprimes.in/t/{{1}}";
const TRACK_EX = ["https://www.fusionprimes.in/t/45596510118182"];
const track = { type: "BUTTONS", buttons: [{ type: "URL", text: "Track order", url: TRACK, example: TRACK_EX }] };
const footer = { type: "FOOTER", text: "Team Fusion Prime" };

let done = false;
export async function submitFpTemplates() {
  if (done) return; done = true;
  try {
    const [s] = await db.select().from(stores).where(eq(stores.id, 8));
    const w = s?.waOwn; const token = unseal(w?.token);
    if (!w?.wabaId || !token) { console.log("[fp-templates] not connected"); return; }
    const auth = { Authorization: `Bearer ${token}` };
    // Sample photo for the image headers (Meta needs one example): the AI-Core watch
    const [item] = await db.select().from(catalogItems).where(and(eq(catalogItems.storeId, 8), ilike(catalogItems.title, "%AI-Core%"))).limit(1);
    const imgUrl = item ? coverOf(item.images) : null;
    if (!imgUrl) { console.log("[fp-templates] no sample image"); return; }
    const img = Buffer.from(await (await fetch(imgUrl)).arrayBuffer());
    const type = /\.png(\?|$)/i.test(imgUrl) ? "image/png" : "image/jpeg";
    const ses = await (await fetch(`${G}/${APP_ID}/uploads?file_name=sample.${type === "image/png" ? "png" : "jpg"}&file_length=${img.length}&file_type=${type}`, { method: "POST", headers: auth })).json() as { id?: string; error?: { message?: string } };
    if (!ses.id) { console.log(`[fp-templates] upload session failed: ${ses.error?.message}`); return; }
    const up = await (await fetch(`${G}/${ses.id}`, { method: "POST", headers: { Authorization: `OAuth ${token}`, file_offset: "0" }, body: img })).json() as { h?: string; error?: { message?: string } };
    if (!up.h) { console.log(`[fp-templates] upload failed: ${up.error?.message}`); return; }
    const imageHeader = { type: "HEADER", format: "IMAGE", example: { header_handle: [up.h] } };
    const body = (text: string, ex: string[]) => ({ type: "BODY", text, example: { body_text: [ex] } });

    const templates = [
      { name: "fp_order_confirmed", components: [imageHeader, body(
        "Hi {{1}}, Fusion Prime chunne ke liye dil se shukriya! 🎉\n\nAapka order {{2}} confirm ho gaya hai.\n🛍️ Product: {{3}}\n💰 Amount: {{4}}\n\n📦 Hum aapka order dhyan se pack karke jaldi bhej rahe hain. Ship hote hi tracking link isi WhatsApp par milega.",
        ["Santu", "#34670", "CiberModa AI-Core Smartwatch", "₹1,799 (Cash on Delivery)"]), footer] },
      { name: "fp_order_shipped", components: [imageHeader, body(
        "Good news {{1}}! 🚚 Aapka order ship ho gaya hai.\n\n🛍️ {{2}}\n🧾 Order: {{3}}\n📦 Courier: {{4}} | AWB: {{5}}\n📅 Expected delivery: {{6}}\n\nNeeche button se apna parcel live track karein.",
        ["Santu", "CiberModa AI-Core Smartwatch", "#34670", "Delhivery", "45596510118182", "4 Dec"]), footer, track] },
      { name: "fp_order_in_city", components: [body(
        "{{1}}, aapka Fusion Prime parcel aapke shehar {{2}} pahunch gaya hai! 📍\n\nOrder {{3}} jaldi hi delivery ke liye niklega. Kripya apna phone switched on rakhein, delivery partner aapko call kar sakte hain.",
        ["Santu", "Patna", "#34670"]), footer, track] },
      { name: "fp_out_for_delivery", components: [imageHeader, body(
        "{{1}}, aaj aapka Fusion Prime order deliver hoga! 🛵\n\n🛍️ {{2}}\n🧾 Order: {{3}}\n💵 Payment: {{4}}\n\n📞 Delivery partner kisi naye number se call kar sakte hain, kripya call zaroor uthayein.",
        ["Santu", "CiberModa AI-Core Smartwatch", "#34670", "₹1,799 cash ya UPI se delivery par"]), footer, track] },
      { name: "fp_ofd_check", components: [body(
        "{{1}}, kya aapko aaj aapka Fusion Prime parcel (order {{2}}) mil gaya? 📦\n\nAbhi tak nahi mila ho to neeche se batayein, hum turant courier se baat karenge.",
        ["Santu", "#34670"]), footer, { type: "BUTTONS", buttons: ["Parcel mil gaya", "Delivery boy ka call aaya", "Koi call nahi aaya", "Delivery boy ne mana kiya", "Kahin aur bula raha hai"].map((text) => ({ type: "QUICK_REPLY", text })) }] },
      { name: "fp_order_delivered", components: [imageHeader, body(
        "{{1}}, aapka {{2}} deliver ho gaya! 🎉 Fusion Prime family me aapka swagat hai.\n\nProduct chalane me koi madad chahiye, ya warranty se juda koi sawal ho, to bas isi number par message karein. Hum yahin hain! 💙",
        ["Santu", "CiberModa AI-Core Smartwatch"]), footer] },
    ];
    for (const t of templates) {
      const res = await fetch(`${G}/${w.wabaId}/message_templates`, {
        method: "POST", headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ name: t.name, language: "en", category: "UTILITY", components: t.components }),
      });
      const j = await res.json() as { id?: string; status?: string; category?: string; error?: { message?: string; error_user_msg?: string } };
      console.log(`[fp-templates] ${t.name}: ${j.id ? `submitted id=${j.id} status=${j.status} category=${j.category}` : `FAILED ${j.error?.error_user_msg ?? j.error?.message}`}`);
    }
  } catch (e) { console.error("[fp-templates] failed:", e instanceof Error ? e.message : e); }
}
