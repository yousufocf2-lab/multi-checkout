// Delhivery scan push requirement form (PDF) for one of the store's Delhivery accounts. Owner / super admin only:
// it carries the account's webhook token.
import type { LoaderFunctionArgs } from "@remix-run/node";
import { and, eq } from "drizzle-orm";
import { courierAccounts, db } from "~/db.server";
import { isPrincipal, requireStore, requireViewer } from "~/lib/auth.server";
import { delhiveryFormPdf } from "~/lib/delhivery-form-pdf.server";
import { pushEndpoint } from "~/lib/delhivery-push.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  if (!isPrincipal(viewer)) throw new Response("Not allowed", { status: 403 });
  const q = new URL(request.url).searchParams;
  const get = (k: string, max = 80) => (q.get(k) ?? "").trim().slice(0, max);
  const [a] = await db.select().from(courierAccounts)
    .where(and(eq(courierAccounts.id, Number(q.get("account")) || 0), eq(courierAccounts.storeId, store.id), eq(courierAccounts.courier, "delhivery"))).limit(1);
  if (!a?.push?.token) throw new Response("Turn on live scans first.", { status: 400 });
  const client = get("client") || a.creds.clientName || store.name;
  const pdf = await delhiveryFormPdf({
    client, endpoint: pushEndpoint(), header: `Authorization: Bearer ${a.push.token}`,
    contact: { name: get("name"), email: get("email", 120), phone: get("phone", 20) },
  });
  const file = `delhivery-scan-push-${client.replace(/[^\w-]+/g, "-").slice(0, 40)}.pdf`;
  return new Response(new Uint8Array(pdf), { headers: { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${file}"`, "Cache-Control": "no-store" } });
}
