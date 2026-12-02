// Checkout: expected delivery date for a pincode (?s=<checkout session>).
import type { LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { eq } from "drizzle-orm";
import { checkoutSessions, db } from "~/db.server";
import { deliveryBy } from "~/lib/eta.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const sid = new URL(request.url).searchParams.get("s") ?? "";
  const [s] = sid ? await db.select({ storeId: checkoutSessions.storeId }).from(checkoutSessions).where(eq(checkoutSessions.id, sid)).limit(1) : [];
  const r = s ? await deliveryBy(s.storeId, String(params.pin ?? "")).catch(() => null) : null;
  return json(r ?? { by: null }, { headers: { "Cache-Control": "no-store" } });
}
