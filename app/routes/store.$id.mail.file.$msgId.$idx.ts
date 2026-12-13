// A file attached to a mail, read again from the store's mailbox for its team.
import type { LoaderFunctionArgs } from "@remix-run/node";
import { requireStore, requireViewer } from "~/lib/auth.server";
import { mailAttachment } from "~/lib/mail.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  if (!store.mailEnabled) return new Response("Not found", { status: 404 });
  const f = await mailAttachment(store, Number(params.msgId), Number(params.idx));
  if (!f) return new Response("This file isn't available any more.", { status: 404 });
  const type = f.type.split(";")[0];
  const inline = /^image\/(png|jpe?g|gif|webp)$/.test(type) || type === "application/pdf";
  const headers = new Headers({
    "Content-Type": type, "Content-Length": String(f.content.length), "Cache-Control": "private, max-age=3600",
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox",
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${f.name.replace(/[^\w .()-]+/g, "_")}"`,
  });
  return new Response(new Uint8Array(f.content), { headers });
}
