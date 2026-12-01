// Short tracking link used in WhatsApp messages (www.brand.com/t/<AWB>): opens the courier's tracking page.
import type { LoaderFunctionArgs } from "@remix-run/node";
import { redirect } from "@remix-run/node";
import { and, eq } from "drizzle-orm";
import { db, orders } from "~/db.server";
import { trackingUrl } from "~/lib/customer-accounts";

export async function loader({ params }: LoaderFunctionArgs) {
  const awb = String(params.awb ?? "").replace(/[^\w-]/g, "").slice(0, 40);
  if (!awb) throw new Response("Not found", { status: 404 });
  const [o] = await db.select({ courier: orders.courier }).from(orders).where(and(eq(orders.awb, awb))).limit(1);
  const url = trackingUrl(o?.courier ?? "delhivery", awb);
  if (!url) throw new Response("Not found", { status: 404 });
  return redirect(url, { headers: { "Cache-Control": "no-store" } });
}
