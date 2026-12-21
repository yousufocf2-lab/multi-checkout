// Stock and packing running low, for the home page pop-up (the owner only). The same lines run in the home ticker.
import { json, type LoaderFunctionArgs } from "@remix-run/node";
import { isPrincipal, requireViewer, viewerStores } from "~/lib/auth.server";
import { stockAlerts } from "~/lib/stock.server";

export async function loader({ request }: LoaderFunctionArgs) {
  const v = await requireViewer(request);
  if (!isPrincipal(v) || v.role !== "owner") return json({ alerts: [] as { text: string; tone: string }[] });
  const owners = [...new Set((await viewerStores(v)).map((s) => s.ownerId).filter((x): x is number => x != null))];
  const alerts = (await Promise.all(owners.map((o) => stockAlerts(o).catch(() => [])))).flat();
  return json({ alerts });
}
