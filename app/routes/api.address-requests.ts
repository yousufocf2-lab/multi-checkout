// "Address change" alerts for the logged-in manager / caller (polled by the alert on every dashboard page).
import { json, type LoaderFunctionArgs } from "@remix-run/node";
import { openAddressRequests } from "~/lib/address-request.server";
import { requireViewer } from "~/lib/auth.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  return json({ items: await openAddressRequests(viewer).catch(() => []) }, { headers: { "Cache-Control": "no-store" } });
}
