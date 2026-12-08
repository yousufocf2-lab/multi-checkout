// Inbox: the team sends a file (photo, video, audio, document). The browser posts the raw file;
// conversation, file name and caption come in the query string.
import type { ActionFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { requireStore, requireViewer } from "~/lib/auth.server";
import { MAX_FILE_BYTES, sendInboxFile } from "~/lib/inbox-file.server";

export async function action({ request, params }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  if (request.method !== "POST") return json({ ok: false, error: "POST only" }, { status: 405 });
  const len = Number(request.headers.get("content-length") || 0);
  if (len > MAX_FILE_BYTES) return json({ ok: false, error: "Files can be up to 16 MB." }, { status: 413 });
  const u = new URL(request.url);
  const bytes = Buffer.from(await request.arrayBuffer());
  if (!bytes.length) return json({ ok: false, error: "The file is empty." }, { status: 400 });
  if (bytes.length > MAX_FILE_BYTES) return json({ ok: false, error: "Files can be up to 16 MB." }, { status: 413 });
  const by = viewer.role === "admin" ? (viewer.staff ? `${viewer.staff.name} (Growpefy)` : "Growpefy admin") : (viewer.member?.name ?? viewer.name);
  const r = await sendInboxFile(store, Number(u.searchParams.get("c")), {
    bytes, mime: request.headers.get("content-type") || "application/octet-stream", name: u.searchParams.get("name") ?? "file",
  }, u.searchParams.get("caption") ?? "", by);
  return json(r, { status: r.ok ? 200 : 400 });
}

export const loader = () => new Response("Not found", { status: 404 });
