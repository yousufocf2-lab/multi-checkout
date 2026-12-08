// The store's team sends a photo / video / voice note / document from the inbox, like on WhatsApp.
// The file is uploaded to Meta (no copy kept by Growpefy) and sent by its media id on the number the customer wrote to.
import sharp from "sharp";
import type { Store, WaMedia } from "~/db.server";
import { chargeUsage } from "./wallet.server";
import { logOutbound, storeConversation, windowOpen } from "./inbox.server";
import { messaging, waApproved } from "./rto.server";
import { ownConnected, ownToken, postOwn, waTo } from "./wa-own.server";

export const MAX_FILE_BYTES = 16 * 1024 * 1024; // WhatsApp's limit for video and audio (photos 5 MB)

const AUDIO = ["audio/aac", "audio/mp4", "audio/mpeg", "audio/amr", "audio/ogg", "audio/opus"];
const VIDEO = ["video/mp4", "video/3gpp"];

/** What WhatsApp will call this file, and the bytes in a form it accepts (photos become JPEG). */
async function prepare(bytes: Buffer, mime: string): Promise<{ type: WaMedia["type"]; bytes: Buffer; mime: string } | { error: string }> {
  mime = mime.split(";")[0].trim().toLowerCase();
  if (mime.startsWith("image/") && mime !== "image/svg+xml") {
    const out = mime === "image/jpeg" || mime === "image/png" ? bytes : await sharp(bytes).rotate().jpeg({ quality: 85 }).toBuffer().catch(() => null);
    if (!out) return { error: "Couldn't read this photo." };
    if (out.length > 5 * 1024 * 1024) {
      const small = await sharp(out).rotate().resize({ width: 2000, height: 2000, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer().catch(() => null);
      if (!small || small.length > 5 * 1024 * 1024) return { error: "Photos can be up to 5 MB." };
      return { type: "image", bytes: small, mime: "image/jpeg" };
    }
    return { type: "image", bytes: out, mime: out === bytes ? mime : "image/jpeg" };
  }
  if (VIDEO.includes(mime)) return { type: "video", bytes, mime };
  if (mime === "video/quicktime" || mime === "video/webm") return { type: "document", bytes, mime }; // WhatsApp plays only MP4: sent as a file
  if (AUDIO.includes(mime) || mime === "audio/x-m4a" || mime === "audio/webm") {
    if (mime === "audio/webm") return { error: "This voice format isn't supported by WhatsApp. Send an MP3, M4A or OGG file." };
    return { type: "audio", bytes, mime: mime === "audio/x-m4a" ? "audio/mp4" : mime };
  }
  return { type: "document", bytes, mime: mime || "application/octet-stream" };
}

async function upload(phoneNumberId: string, token: string, bytes: Buffer, mime: string, filename: string) {
  const fd = new FormData();
  fd.set("messaging_product", "whatsapp");
  fd.set("type", mime);
  fd.set("file", new Blob([new Uint8Array(bytes)], { type: mime }), filename);
  const res = await fetch(`https://graph.facebook.com/v21.0/${phoneNumberId}/media`, {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, body: fd, signal: AbortSignal.timeout(60_000),
  }).catch(() => null);
  if (!res) return { error: "Couldn't reach WhatsApp" };
  const j = (await res.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
  return j.id ? { id: j.id } : { error: j.error?.message ?? `WhatsApp error ${res.status}` };
}

export async function sendInboxFile(store: Store, convId: number, file: { bytes: Buffer; mime: string; name: string }, caption: string, by: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const conv = await storeConversation(store.id, convId);
  if (!conv) return { ok: false, error: "Conversation not found" };
  if (!conv.lastInboundAt || !windowOpen(conv.lastInboundAt)) return { ok: false, error: "You can send files while the chat is open (24 hours after the customer's last message)." };
  if (file.bytes.length > MAX_FILE_BYTES) return { ok: false, error: "Files can be up to 16 MB." };
  const p = await prepare(file.bytes, file.mime);
  if ("error" in p) return { ok: false, error: p.error };
  const own = conv.line === "own" && ownConnected(store.waOwn);
  const m = own ? null : await messaging();
  if (!own && !waApproved(store)) return { ok: false, error: "WhatsApp messages are off until Growpefy verifies your store." };
  const phoneId = own ? store.waOwn!.phoneNumberId! : m?.waPhoneNumberId;
  const token = own ? ownToken(store.waOwn!) : m?.waToken;
  if (!phoneId || !token) return { ok: false, error: "WhatsApp isn't set up yet." };
  const name = (file.name || "file").replace(/[^\w .()-]+/g, "_").slice(0, 100);
  const up = await upload(phoneId, token, p.bytes, p.mime, p.type === "image" && p.mime === "image/jpeg" ? name.replace(/\.\w+$/, "") + ".jpg" : name);
  if ("error" in up) return { ok: false, error: `WhatsApp didn't take the file: ${up.error}` };
  const cap = caption.trim().slice(0, 1000);
  const media: Record<string, unknown> = { id: up.id, ...(cap && p.type !== "audio" ? { caption: cap } : {}), ...(p.type === "document" ? { filename: name } : {}) };
  const body = { type: p.type, [p.type]: media };
  let id: string | null = null; let err: string | null = null; let charged = 0;
  if (own) { const r = await postOwn(store.waOwn!, { to: waTo(conv.phone), ...body }); id = r.id; err = r.error; }
  else {
    const res = await fetch(`https://graph.facebook.com/v21.0/${phoneId}/messages`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", to: `91${conv.phone.slice(-10)}`, ...body }), signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    const j = (await res?.json().catch(() => ({}))) as { messages?: { id: string }[]; error?: { message?: string } } | undefined;
    id = j?.messages?.[0]?.id ?? null; err = j?.error?.message ?? (res ? `WhatsApp error ${res.status}` : "Couldn't reach WhatsApp");
    if (id) charged = (await chargeUsage(store.id, "wa_reply", `wa:${id}`, `Inbox file to +91 ${conv.phone.slice(0, 2)}xxxxxx${conv.phone.slice(-2)}`).catch(() => null))?.chargedPaise ?? 0;
  }
  if (!id) return { ok: false, error: err ?? "Couldn't send" };
  const label = p.type === "image" ? "📷 Photo" : p.type === "video" ? "🎥 Video" : p.type === "audio" ? "🎤 Audio" : `📄 ${name}`;
  await logOutbound(store.id, conv.phone, {
    kind: "media", body: cap && p.type !== "audio" ? `${label}: ${cap}` : label, waMessageId: id, sentBy: by, chargedPaise: charged,
    media: { id: up.id, type: p.type, mime: p.mime, ...(p.type === "document" ? { filename: name } : {}) },
  });
  return { ok: true };
}
