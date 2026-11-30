// One-off (delete after use): Tasqari (store 23) catalog + theme snapshot for the product import.
import { asc, eq, sql } from "drizzle-orm";
import { catalogCategories, catalogItems, catalogVariants, db, stores, storeThemes } from "~/db.server";

let done = false;
export async function logTqAudit() {
  if (done) return; done = true;
  try {
    const [s] = await db.select().from(stores).where(eq(stores.id, 23));
    console.log("[tq-audit] store", JSON.stringify({ name: s?.name, platform: s?.platform, type: s?.businessType, storefront: s?.storefrontEnabled, domain: s?.storefrontDomain, shop: s?.shopDomain }));
    const cats = await db.select().from(catalogCategories).where(eq(catalogCategories.storeId, 23)).orderBy(asc(catalogCategories.position));
    for (const c of cats) console.log("[tq-audit] cat", JSON.stringify({ id: c.id, t: c.title, h: c.handle, img: c.imageUrl, pos: c.position, n: (await db.execute(sql`select count(*)::int n from catalog_category_items where category_id=${c.id}`))[0] }));
    const items = await db.select({ id: catalogItems.id, t: catalogItems.title, st: catalogItems.status, type: catalogItems.productType, vendor: catalogItems.vendor, d: sql<number>`length(${catalogItems.descriptionHtml})`, imgs: sql<number>`jsonb_array_length(${catalogItems.images})`, tags: catalogItems.tags }).from(catalogItems).where(eq(catalogItems.storeId, 23)).orderBy(asc(catalogItems.id));
    console.log("[tq-audit] items", items.length, JSON.stringify(items.slice(0, 60)));
    if (items[0]) {
      const [full] = await db.select().from(catalogItems).where(eq(catalogItems.id, items[items.length - 1].id));
      console.log("[tq-audit] sample", JSON.stringify({ ...full, descriptionHtml: full.descriptionHtml.slice(0, 1500) }));
      const v = await db.select().from(catalogVariants).where(eq(catalogVariants.itemId, full.id));
      console.log("[tq-audit] sample variants", JSON.stringify(v));
    }
    const [th] = await db.select().from(storeThemes).where(eq(storeThemes.storeId, 23));
    const live = th?.live;
    console.log("[tq-audit] theme", th?.theme, JSON.stringify({ settingsKeys: Object.keys(live?.settings ?? {}), templates: Object.keys(live?.templates ?? {}) }));
    const idx = live?.templates?.index as unknown as { sections?: Record<string, { type: string; settings?: unknown; blocks?: unknown }>; order?: string[] } | undefined;
    for (const k of idx?.order ?? Object.keys(idx?.sections ?? {})) {
      const sec = idx?.sections?.[k];
      console.log("[tq-audit] index section", k, JSON.stringify(sec).slice(0, 3000));
    }
  } catch (e) { console.error("[tq-audit] failed:", e instanceof Error ? e.message : e); }
}
