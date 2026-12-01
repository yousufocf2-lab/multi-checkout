import type { LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { and, desc, eq, ilike } from "drizzle-orm";
import { catalogItems, db } from "~/db.server";
import { requireStore, requireViewer } from "~/lib/auth.server";
import { coverOf } from "~/lib/catalog.server";
import { searchProducts, storeConnected } from "~/lib/platform.server";

/** JSON product search for the dashboard product picker. Growpefy stores: their own catalog (id = catalog item id). */
export async function loader({ request, params }: LoaderFunctionArgs) {
  const store = await requireStore(await requireViewer(request), params.id);
  const q = (new URL(request.url).searchParams.get("q") ?? "").trim().slice(0, 80);
  if (store.platform === "growpefy") {
    const rows = await db.select({ id: catalogItems.id, title: catalogItems.title, images: catalogItems.images }).from(catalogItems)
      .where(and(eq(catalogItems.storeId, store.id), q ? ilike(catalogItems.title, `%${q.replace(/[\\%_]/g, "\\$&")}%`) : undefined))
      .orderBy(desc(catalogItems.createdAt)).limit(30);
    return json({ products: rows.map((r) => ({ id: String(r.id), title: r.title, image: coverOf(r.images) })) });
  }
  try {
    const items = await searchProducts(store, q);
    return json({ products: items.map((p) => ({ id: p.id, title: p.title, image: p.image })) });
  } catch (e) {
    return json({ products: [], error: storeConnected(store) ? (e instanceof Error ? e.message : "Search failed") : "Connect your store first (Setup tab)" });
  }
}
