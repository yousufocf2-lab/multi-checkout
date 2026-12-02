// Short tracking link used in WhatsApp messages (www.brand.com/t/<AWB>): opens the store's own tracking page
// (Delhivery parcels), or the courier's tracking page.
import type { LoaderFunctionArgs } from "@remix-run/node";
import { redirect } from "@remix-run/node";
import { and, eq } from "drizzle-orm";
import { db, orders, stores } from "~/db.server";
import { trackingUrl } from "~/lib/customer-accounts";
import { storeCode } from "~/lib/store-code";

export async function loader({ params }: LoaderFunctionArgs) {
  const awb = String(params.awb ?? "").replace(/[^\w-]/g, "").slice(0, 40);
  if (!awb) throw new Response("Not found", { status: 404 });
  const [o] = await db.select({ courier: orders.courier, storeId: orders.storeId, domain: stores.storefrontDomain }).from(orders)
    .innerJoin(stores, eq(stores.id, orders.storeId)).where(and(eq(orders.awb, awb))).limit(1);
  const h = { headers: { "Cache-Control": "no-store" } };
  if (o && /^delhivery/i.test(o.courier ?? "")) {
    return redirect(o.domain ? `https://${o.domain}/track?q=${awb}` : `/track/${storeCode(o.storeId)}?q=${awb}`, h);
  }
  const url = trackingUrl(o?.courier ?? "delhivery", awb);
  if (!url) throw new Response("Not found", { status: 404 });
  return redirect(url, h);
}
