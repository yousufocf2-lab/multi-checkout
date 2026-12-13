// Wai alerts for the delivery manager (polled by the popup on every dashboard page), and its buttons.
import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { requireViewer } from "~/lib/auth.server";
import { waiAlertAction, waiAlerts } from "~/lib/wai-alerts.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  return json({ items: await waiAlerts(viewer).catch((e) => { console.error("[wai-alerts]", e instanceof Error ? e.message : e); return []; }) }, { headers: { "Cache-Control": "no-store" } });
}

export async function action({ request }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  const fd = await request.formData();
  const by = (viewer.role === "owner" ? viewer.member?.name : viewer.staff?.name) ?? viewer.name;
  return json(await waiAlertAction(viewer, String(fd.get("intent") ?? ""), Number(fd.get("storeId")), String(fd.get("id") ?? ""), by,
    { ticket: String(fd.get("ticket") ?? ""), note: String(fd.get("note") ?? "") }));
}
