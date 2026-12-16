// The orders behind a number on the Shipments card (GET ?kind=delivered&range=…)
import type { LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { requireStore, requireViewer } from "~/lib/auth.server";
import { addDays, resolveRange } from "~/lib/dates";
import { shipmentActivityOrders, type ActivityKind, type DateWindow } from "~/lib/logistics.server";

const KINDS: ActivityKind[] = ["shipped", "delivered", "rto", "transit", "ofd", "ndr"];

export async function loader({ request, params }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  const sp = new URL(request.url).searchParams;
  const kind = sp.get("kind") as ActivityKind;
  if (!KINDS.includes(kind)) return json({ rows: [] }, { status: 400 });
  if (!sp.get("range")) sp.set("range", "this_month");
  const range = resolveRange(sp, store.createdAt.toISOString().slice(0, 10));
  const window: DateWindow = range.preset === "max" ? { from: null, to: null } : { from: new Date(`${range.since}T00:00:00+05:30`), to: new Date(`${addDays(range.until, 1)}T00:00:00+05:30`) };
  return json({ rows: await shipmentActivityOrders(store.id, window, kind) }, { headers: { "Cache-Control": "no-store" } });
}
