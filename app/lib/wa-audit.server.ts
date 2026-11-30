// One-off (delete after use): which Meta app / WhatsApp accounts / numbers Growpefy's WhatsApp token reaches.
// Logs ids and names only, never the token.
import { messaging } from "./rto.server";

let done = false;
export async function logWaAudit() {
  if (done) return; done = true;
  try {
    const m = await messaging();
    if (!m.waToken) { console.log("[wa-audit] no platform token"); return; }
    const g = async (path: string) => {
      const r = await fetch(`https://graph.facebook.com/v21.0/${path}${path.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(m.waToken!)}`, { signal: AbortSignal.timeout(12_000) });
      return (await r.json().catch(() => ({}))) as Record<string, unknown>;
    };
    const dbg = (await g(`debug_token?input_token=${encodeURIComponent(m.waToken)}`)).data as { app_id?: string; application?: string; user_id?: string; expires_at?: number; scopes?: string[]; granular_scopes?: { scope: string; target_ids?: string[] }[] } | undefined;
    console.log("[wa-audit] token:", JSON.stringify({ app: dbg?.application, appId: dbg?.app_id, user: dbg?.user_id, expires: dbg?.expires_at, scopes: dbg?.scopes }));
    console.log("[wa-audit] platform phone number id:", m.waPhoneNumberId, JSON.stringify(await g(`${m.waPhoneNumberId}?fields=display_phone_number,verified_name,quality_rating`)));
    const wabas = new Set<string>();
    for (const s of dbg?.granular_scopes ?? []) if (s.scope.startsWith("whatsapp")) for (const t of s.target_ids ?? []) wabas.add(t);
    for (const w of wabas) {
      const info = await g(`${w}?fields=name`);
      const nums = await g(`${w}/phone_numbers?fields=id,display_phone_number,verified_name,quality_rating,status`);
      const apps = await g(`${w}/subscribed_apps`);
      console.log("[wa-audit] waba", w, JSON.stringify({ name: info.name, numbers: nums.data ?? nums.error, apps: ((apps.data as { whatsapp_business_api_data?: { name?: string; id?: string } }[] | undefined) ?? []).map((a) => a.whatsapp_business_api_data) }));
    }
  } catch (e) { console.error("[wa-audit] failed:", e instanceof Error ? e.message : e); }
}
