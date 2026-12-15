import { handleCartButton } from "~/lib/cart-whatsapp.server";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { eq } from "drizzle-orm";
import { db, stores } from "~/db.server";
import { handleCheckReply } from "~/lib/wa-alerts.server";
import { queueWaAi } from "~/lib/wa-ai.server";
import { recordInbound, updateStatus } from "~/lib/inbox.server";
import { handleWhatsappReply, messaging, verifyMetaSignature } from "~/lib/rto.server";
import { handleProfitReply } from "~/lib/profit.server";

/**
 * Meta WhatsApp Cloud API webhook.
 * GET: Meta checks the callback URL with the verify token. POST: messages (Confirm / Cancel button replies).
 */
export async function loader({ request }: LoaderFunctionArgs) {
  const u = new URL(request.url);
  const m = await messaging();
  if (u.searchParams.get("hub.mode") === "subscribe" && m.waVerifyToken && u.searchParams.get("hub.verify_token") === m.waVerifyToken) {
    return new Response(u.searchParams.get("hub.challenge") ?? "", { headers: { "Content-Type": "text/plain" } });
  }
  return new Response("Forbidden", { status: 403 });
}

type Payload = { entry?: { changes?: { field?: string; value?: {
  messages?: (Parameters<typeof handleWhatsappReply>[0] & Parameters<typeof recordInbound>[0])[];
  contacts?: { wa_id?: string; profile?: { name?: string } }[];
  statuses?: { id?: string; status?: string; recipient_id?: string; errors?: { code?: number; title?: string; message?: string; error_data?: { details?: string } }[] }[];
} }[] }[] };

export async function action({ request }: ActionFunctionArgs) {
  const raw = await request.text();
  const m = await messaging();
  // Without the app secret anyone could post fake replies, so it's required
  if (!m.waAppSecret || !verifyMetaSignature(raw, request.headers.get("x-hub-signature-256"), m.waAppSecret)) {
    console.warn("[whatsapp] webhook signature missing or wrong");
    return new Response("Bad signature", { status: 401 });
  }
  let data: Payload;
  try { data = JSON.parse(raw) as Payload; } catch { return new Response("ok"); }
  for (const e of data.entry ?? []) {
    for (const c of e.changes ?? []) {
      for (const st of c.value?.statuses ?? []) {
        const er = st.errors?.[0];
        const why = er ? `${er.code ?? ""} ${er.title ?? er.message ?? ""}${er.error_data?.details ? ` · ${er.error_data.details}` : ""}`.trim().slice(0, 300) : null;
        if (st.status === "failed") console.error(`[whatsapp] failed to ${String(st.recipient_id ?? "").slice(-4).padStart(10, "•")}: ${why ?? "no reason given"}`);
        try { await updateStatus(st.id, st.status, why); } catch (err) { console.error("[whatsapp] status:", err instanceof Error ? err.message : err); }
      }
      for (const msg of c.value?.messages ?? []) {
        const name = c.value?.contacts?.find((x) => x.wa_id === msg.from)?.profile?.name;
        try {
          const conv = await recordInbound(msg, name);
          if (conv) {
            const [store] = await db.select().from(stores).where(eq(stores.id, conv.storeId)).limit(1);
            const payload = (msg as { button?: { payload?: string } }).button?.payload ?? "";
            // Delivery-day check buttons of order alerts sent from Growpefy's number
            if (store && payload.startsWith("ofd:")) await handleCheckReply(store, conv.phone, payload);
            // Abandoned checkout: Place order / Cancel order
            else if (payload.startsWith("ac:")) await handleCartButton(payload, String(msg.from ?? ""));
            // Wai answers the store's customer (if the store uses Growpefy's number and turned Wai on)
            else if (store && !payload) queueWaAi(store, conv, String(msg.id ?? ""));
          }
        } catch (err) { console.error("[inbox] inbound:", err instanceof Error ? err.message : err); }
        try { if (await handleProfitReply(msg)) continue; } catch (err) { console.error("[profit] reply:", err instanceof Error ? err.message : err); }
        try { await handleWhatsappReply(msg); } catch (err) { console.error("[whatsapp] reply:", err instanceof Error ? err.message : err); }
      }
    }
  }
  // Always 200 so Meta doesn't keep retrying
  return new Response("ok");
}
