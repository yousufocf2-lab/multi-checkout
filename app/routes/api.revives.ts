// "Wants the order back" alerts for the logged-in caller (polled by the red alert on every dashboard page).
import { json, type LoaderFunctionArgs } from "@remix-run/node";
import { requireViewer } from "~/lib/auth.server";
import { openRevives } from "~/lib/revive.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  return json({ items: await openRevives(viewer).catch(() => []) }, { headers: { "Cache-Control": "no-store" } });
}
