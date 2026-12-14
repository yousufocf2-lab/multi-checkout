// NDR escalation mail for one order, from any delivery screen (delivery-day calls, NDR, order page).
// GET: is the mailbox ready, what Wai already noted, and what was sent. POST: write it in professional English and send.
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { can, requireStore, requireViewer, type Viewer } from "~/lib/auth.server";
import { ndrMailInfo, sendNdrMail } from "~/lib/mail.server";

const allowed = (v: Viewer) => v.role === "admin" || !v.member || ["ofd_calls", "orders", "rto", "calls"].some((p) => can(v, p));
const byName = (v: Viewer) => v.role === "admin" ? (v.staff ? `${v.staff.name} (Growpefy)` : "Growpefy admin") : (v.member?.name ?? v.name);

export async function loader({ request }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  if (!allowed(viewer)) return json({ error: "Not allowed" }, { status: 403 });
  const url = new URL(request.url);
  const store = await requireStore(viewer, Number(url.searchParams.get("storeId")));
  if (!store.mailEnabled) return json({ ready: false, off: true });
  return json(await ndrMailInfo(store, String(url.searchParams.get("orderId") ?? "")));
}

export async function action({ request }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  if (!allowed(viewer)) return json({ error: "Not allowed" }, { status: 403 });
  const fd = await request.formData();
  const store = await requireStore(viewer, Number(fd.get("storeId")));
  if (!store.mailEnabled) return json({ error: "Mail isn't on for this store." });
  const level = fd.get("level") === "2" ? 2 : 1;
  const r = await sendNdrMail(store, String(fd.get("orderId") ?? ""), level, String(fd.get("ticket") ?? ""), byName(viewer),
    String(fd.get("note") ?? "").slice(0, 1500), fd.get("useIssue") === "1");
  return json("ok" in r ? { ok: level === 1 ? "Mail sent to the courier" : "Escalation sent", text: r.text, to: r.to } : r);
}
