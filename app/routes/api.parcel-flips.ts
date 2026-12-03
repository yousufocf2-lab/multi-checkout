// Delivered-then-changed parcels for the red alert on every dashboard page (polled), and "Got it".
import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { requireViewer } from "~/lib/auth.server";
import { flipStores, flipsFor, markFlipSeen } from "~/lib/delivery-flips.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const ids = await flipStores(viewer).catch(() => []);
  return json({ items: await flipsFor(ids, { unseen: true, limit: 10 }).catch(() => []) }, { headers: { "Cache-Control": "no-store" } });
}

export async function action({ request }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  const fd = await request.formData();
  const by = (viewer.role === "owner" ? viewer.member?.name : viewer.staff?.name) ?? viewer.name;
  await markFlipSeen(await flipStores(viewer), String(fd.get("id") ?? ""), by);
  return json({ ok: true });
}
