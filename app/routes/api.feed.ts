// Live alerts for the dashboard: new orders and deliveries since a time (polled by LiveAlerts on every page).
import { json, type LoaderFunctionArgs } from "@remix-run/node";
import { requireViewer } from "~/lib/auth.server";
import { liveEvents } from "~/lib/live-events.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const s = Number(new URL(request.url).searchParams.get("since"));
  const since = new Date(Number.isFinite(s) && s > 0 ? s : Date.now() - 60_000);
  const d = Number(new URL(request.url).searchParams.get("del"));
  const delSince = Number.isFinite(d) && d > 0 ? new Date(d) : undefined;
  const items = await liveEvents(viewer, since, delSince).catch((e) => { console.error("[live]", e instanceof Error ? e.message : e); return []; });
  // who: whose deliveries these are (the browser keeps a "last celebrated" mark per login)
  const who = viewer.role === "owner" ? `${viewer.userId}:${viewer.member?.id ?? 0}` : viewer.staff ? `staff:${viewer.staff.id}` : "admin";
  return json({ now: Date.now(), who, items }, { headers: { "Cache-Control": "no-store" } });
}
