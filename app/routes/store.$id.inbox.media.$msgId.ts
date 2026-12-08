// A photo / voice note / video / document a customer sent on WhatsApp, streamed from Meta for the store's team.
// Only this store's own conversations; Meta keeps customer media for about 30 days.
import type { LoaderFunctionArgs } from "@remix-run/node";
import { and, eq } from "drizzle-orm";
import { db, waConversations, waMessages } from "~/db.server";
import { requireStore, requireViewer } from "~/lib/auth.server";
import { messaging } from "~/lib/rto.server";
import { ownToken } from "~/lib/wa-own.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  const [row] = await db.select({ media: waMessages.media, line: waConversations.line })
    .from(waMessages).innerJoin(waConversations, eq(waConversations.id, waMessages.conversationId))
    .where(and(eq(waMessages.id, Number(params.msgId)), eq(waMessages.storeId, store.id), eq(waConversations.storeId, store.id))).limit(1);
  // A file sent by link (Wai's product photos / videos, order message photos): it's already public
  if (!row?.media?.id && row?.media?.url && /^https?:\/\//.test(row.media.url)) return Response.redirect(row.media.url, 302);
  if (!row?.media?.id) return new Response("Not found", { status: 404 });
  const token = row.line === "own" && store.waOwn?.token ? ownToken(store.waOwn) : (await messaging()).waToken;
  if (!token) return new Response("WhatsApp isn't connected", { status: 503 });
  const meta = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(row.media.id)}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
  const j = (await meta.json().catch(() => ({}))) as { url?: string; mime_type?: string };
  if (!meta.ok || !j.url) return new Response("This file is no longer available on WhatsApp (they keep it about 30 days).", { status: 410 });
  const file = await fetch(j.url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  if (!file.ok || !file.body) return new Response("Couldn't load the file", { status: 502 });
  const type = (j.mime_type ?? row.media.mime ?? "application/octet-stream").split(";")[0];
  const inline = /^(image|audio|video)\//.test(type) || type === "application/pdf";
  const headers = new Headers({ "Content-Type": type, "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox" });
  const len = file.headers.get("content-length");
  if (len) headers.set("Content-Length", len);
  if (!inline) headers.set("Content-Disposition", `attachment; filename="${(row.media.filename ?? "file").replace(/[^\w .()-]+/g, "_")}"`);
  return new Response(file.body, { headers });
}
