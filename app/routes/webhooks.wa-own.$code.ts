import { noteWaDelivered, noteWaFailure } from "~/lib/wa-down.server";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { handleCartButton } from "~/lib/cart-whatsapp.server";
import { handleWhatsappReply } from "~/lib/rto.server";
import { db, stores } from "~/db.server";
import { eq } from "drizzle-orm";
import { inboundBody, inboundMedia, updateStatus, type InboundMessage } from "~/lib/inbox.server";
import { verifyMetaSignature } from "~/lib/rto.server";
import { storeIdFromCode } from "~/lib/store-code";
import { markWebhookSeen, normPhone, ownSecret, recordOwnInbound } from "~/lib/wa-own.server";
import { handleCheckReply } from "~/lib/wa-alerts.server";
import { queueWaAi } from "~/lib/wa-ai.server";

/**
 * Webhook for a store's own WhatsApp number (Meta Cloud API), one URL per store: /webhooks/wa-own/<store code>.
 * GET: Meta checks the callback URL with the store's verify token. POST: signed with the store's own app secret.
 */
async function storeFor(code: string | undefined) {
  const id = storeIdFromCode(code);
  if (!id) return null;
  const [s] = await db.select().from(stores).where(eq(stores.id, id)).limit(1);
  return s ?? null;
}

export async function loader({ request, params }: LoaderFunctionArgs) {
  const u = new URL(request.url);
  const s = await storeFor(params.code);
  const vt = s?.waOwn?.verifyToken;
  if (vt && u.searchParams.get("hub.mode") === "subscribe" && u.searchParams.get("hub.verify_token") === vt) {
    return new Response(u.searchParams.get("hub.challenge") ?? "", { headers: { "Content-Type": "text/plain" } });
  }
  return new Response("Forbidden", { status: 403 });
}

type Payload = { entry?: { changes?: { field?: string; value?: {
  metadata?: { phone_number_id?: string };
  messages?: InboundMessage[];
  contacts?: { wa_id?: string; profile?: { name?: string } }[];
  statuses?: { id?: string; status?: string; recipient_id?: string; errors?: { code?: number; title?: string; message?: string; error_data?: { details?: string } }[] }[];
} }[] }[] };

export async function action({ request, params }: ActionFunctionArgs) {
  const raw = await request.text();
  const s = await storeFor(params.code);
  const w = s?.waOwn;
  if (!s || !w?.phoneNumberId || !w.appSecret) return new Response("Not connected", { status: 404 });
  let secret = "";
  try { secret = ownSecret(w); } catch { secret = ""; }
  if (!secret || !verifyMetaSignature(raw, request.headers.get("x-hub-signature-256"), secret)) {
    console.warn(`[wa-own] store ${s.id}: webhook signature missing or wrong`);
    return new Response("Bad signature", { status: 401 });
  }
  let data: Payload;
  try { data = JSON.parse(raw) as Payload; } catch { return new Response("ok"); }
  await markWebhookSeen(s).catch(() => {});
  for (const e of data.entry ?? []) {
    for (const c of e.changes ?? []) {
      // Only this store's number (a Meta app can carry several numbers)
      if (c.value?.metadata?.phone_number_id && c.value.metadata.phone_number_id !== w.phoneNumberId) continue;
      for (const st of c.value?.statuses ?? []) {
        const er = st.errors?.[0];
        const why = er ? `${er.code ?? ""} ${er.title ?? er.message ?? ""}${er.error_data?.details ? ` · ${er.error_data.details}` : ""}`.trim().slice(0, 300) : null;
        if (st.status === "failed") console.error(`[wa-own] failed to ${String(st.recipient_id ?? "").slice(-4).padStart(10, "•")}: ${why ?? "no reason given"}`);
        try { await updateStatus(st.id, st.status, why); } catch (err) { console.error("[wa-own] status:", err instanceof Error ? err.message : err); }
        // Several failures in a row for the whole number (e.g. Meta balance over): tell the owner
        const down = st.status === "failed" ? noteWaFailure(s.id, er?.code, why ?? "") : st.status === "delivered" || st.status === "read" ? noteWaDelivered(s.id, w.downAt, st.id) : null;
        await down?.catch((err) => console.error("[wa-down]", err));
      }
      for (const msg of c.value?.messages ?? []) {
        const phone = normPhone(msg.from);
        if (!phone || !msg.id) continue;
        const name = c.value?.contacts?.find((x) => x.wa_id === msg.from)?.profile?.name;
        const { kind, body } = inboundBody(msg);
        let conv: Awaited<ReturnType<typeof recordOwnInbound>> = null;
        try { conv = await recordOwnInbound(s.id, phone, msg.id, kind, body, name, inboundMedia(msg)); } catch (err) { console.error("[wa-own] inbound:", err instanceof Error ? err.message : err); }
        // A button on the delivery-day check (only once per message: a Meta retry is a duplicate and returns null)
        if (conv && msg.type === "button" && msg.button?.payload?.startsWith("ofd:")) {
          try { await handleCheckReply(s, phone, msg.button.payload); } catch (err) { console.error("[wa-alerts] reply:", err instanceof Error ? err.message : err); }
        }
        // Confirm / Cancel (order ask, stand-in permission) and Place order / Cancel order, sent from this number
        else if (conv && msg.type === "button" && /^(gp|ac):/.test(msg.button?.payload ?? "")) {
          const payload = msg.button!.payload!;
          try {
            if (payload.startsWith("ac:")) await handleCartButton(payload, String(msg.from ?? ""), s);
            else await handleWhatsappReply(msg as never, s);
          } catch (err) { console.error("[wa-own] button:", err instanceof Error ? err.message : err); }
        }
        // Wai answers the customer (if the store turned it on); not for delivery-check buttons
        else if (conv) queueWaAi(s, conv, msg.id);
      }
    }
  }
  return new Response("ok");
}
