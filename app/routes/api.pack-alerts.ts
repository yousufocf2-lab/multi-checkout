// Stock and packing running low, for the home page pop-up (the owner only). The same lines run in the home ticker.
import { json, type LoaderFunctionArgs } from "@remix-run/node";
import { isPrincipal, requireViewer, viewerStores } from "~/lib/auth.server";
import { stockAlerts } from "~/lib/stock.server";
import { waDownAlerts } from "~/lib/wa-down.server";

type Alert = { text: string; tone: string; kind?: "whatsapp"; url?: string };

export async function loader({ request }: LoaderFunctionArgs) {
  const v = await requireViewer(request);
  if (!isPrincipal(v) || v.role !== "owner") return json({ alerts: [] as Alert[] });
  const mine = await viewerStores(v);
  const owners = [...new Set(mine.map((s) => s.ownerId).filter((x): x is number => x != null))];
  const alerts = (await Promise.all(owners.map((o) => stockAlerts(o).catch(() => [])))).flat();
  // WhatsApp messages failing on a store's own number: first
  const wa = await waDownAlerts(mine.map((s) => s.id)).catch(() => []);
  return json({ alerts: [...wa, ...alerts] as Alert[] });
}
