// Super admin: copy one store's website onto another store (products, categories, reviews, pages, menus, design,
// and the checkout / payment look). Handles stay the same, so the design's product and category picks keep working.
// Nothing on the target is deleted: products, categories, pages and menus whose handle already exists are left as they are.
import { and, eq, inArray } from "drizzle-orm";
import {
  catalogCategories, catalogCategoryItems, catalogItems, catalogVariants, db, productReviews, storeMenus, storePages, stores, storeThemes,
} from "~/db.server";

// Store settings that shape what the shopper sees (website + checkout). Not copied: identity, domains, keys,
// Meta / Google pixels and ad accounts, WhatsApp, wallet, team, couriers, billing.
const LOOK_FIELDS = [
  "logoUrl", "primaryColor", "supportPhone", "theme", "prepaidDiscountPct", "codDiscountPct", "codEnabled", "codCooldownHours",
  "codCooldownEnabled", "codBlockAfterPrepaid", "codFirstOnly", "paymentMethods", "otpEnabled", "otpPrepaid", "otpCod", "otpTiming",
  "mixEnabled", "mixBuyQty", "mixFreeQty", "mixFreeWhich", "mixTitle", "mixKeepPrepaid", "mixKeepCod", "mixPrepaidOn", "mixCodOn",
  "mixCodFreeQty", "mixCodFreeWhich", "widgetSettings", "popupCheckout", "tipping", "businessType", "country", "currency",
  "timezone", "unitSystem", "weightUnit", "contactEmail", "business",
] as const;

export type CopyResult = { products: number; skippedProducts: number; categories: number; reviews: number; pages: number; menus: number; design: boolean };

/** productsOnly: products, categories and their reviews only (the target keeps its own design, pages, menus and settings). */
export async function copyWebsite(fromId: number, toId: number, opts: { productsOnly?: boolean } = {}): Promise<CopyResult> {
  if (fromId === toId) throw new Error("Pick two different stores");
  const [from] = await db.select().from(stores).where(eq(stores.id, fromId)).limit(1);
  const [to] = await db.select().from(stores).where(eq(stores.id, toId)).limit(1);
  if (!from || !to) throw new Error("Store not found");

  return db.transaction(async (tx) => {
    const out: CopyResult = { products: 0, skippedProducts: 0, categories: 0, reviews: 0, pages: 0, menus: 0, design: false };

    // 1. Products + variants (new ids; same handles)
    const items = await tx.select().from(catalogItems).where(eq(catalogItems.storeId, fromId));
    const have = new Set((await tx.select({ h: catalogItems.handle }).from(catalogItems).where(eq(catalogItems.storeId, toId))).map((r) => r.h));
    const itemMap = new Map<number, number>();
    for (const it of items) {
      if (have.has(it.handle)) { out.skippedProducts++; continue; }
      const { id, storeId, createdAt, updatedAt, sourceId, ...rest } = it;
      void storeId; void createdAt; void updatedAt; void sourceId;
      const [n] = await tx.insert(catalogItems).values({ ...rest, storeId: toId, source: "manual", sourceId: null }).returning({ id: catalogItems.id });
      itemMap.set(id, n.id);
      out.products++;
    }
    if (itemMap.size) {
      const vars = await tx.select().from(catalogVariants).where(inArray(catalogVariants.itemId, [...itemMap.keys()]));
      for (const v of vars) {
        const { id, itemId, storeId, sourceId, ...rest } = v;
        void id; void storeId; void sourceId;
        await tx.insert(catalogVariants).values({ ...rest, itemId: itemMap.get(itemId)!, storeId: toId, sourceId: null });
      }
    }

    // 2. Categories + which products are in them
    const cats = await tx.select().from(catalogCategories).where(eq(catalogCategories.storeId, fromId));
    const haveCats = new Map((await tx.select({ id: catalogCategories.id, h: catalogCategories.handle }).from(catalogCategories).where(eq(catalogCategories.storeId, toId))).map((r) => [r.h, r.id]));
    const allToItems = new Map((await tx.select({ id: catalogItems.id, h: catalogItems.handle }).from(catalogItems).where(eq(catalogItems.storeId, toId))).map((r) => [r.h, r.id]));
    const fromHandle = new Map(items.map((i) => [i.id, i.handle]));
    for (const c of cats) {
      let cid = haveCats.get(c.handle);
      if (!cid) {
        const { id, storeId, createdAt, sourceId, ...rest } = c;
        void id; void storeId; void createdAt; void sourceId;
        [{ id: cid }] = await tx.insert(catalogCategories).values({ ...rest, storeId: toId, source: "manual", sourceId: null }).returning({ id: catalogCategories.id });
        out.categories++;
      }
      const links = await tx.select().from(catalogCategoryItems).where(eq(catalogCategoryItems.categoryId, c.id));
      for (const l of links) {
        const target = allToItems.get(fromHandle.get(l.itemId) ?? "");
        if (target) await tx.insert(catalogCategoryItems).values({ categoryId: cid!, itemId: target, position: l.position }).onConflictDoNothing();
      }
    }

    // 3. Reviews of the copied products (real reviews of the same products)
    if (itemMap.size) {
      const revs = await tx.select().from(productReviews).where(and(eq(productReviews.storeId, fromId), inArray(productReviews.productId, [...itemMap.keys()])));
      for (const r of revs) {
        const { id, storeId, productId, ...rest } = r;
        void id; void storeId;
        await tx.insert(productReviews).values({ ...rest, storeId: toId, productId: itemMap.get(productId)! });
        out.reviews++;
      }
    }

    if (opts.productsOnly) {
      console.log(`[store-copy] ${fromId} → ${toId} (products only): ${JSON.stringify(out)}`);
      return out;
    }

    // 4. Pages and menus (only handles the target doesn't have)
    const havePages = new Set((await tx.select({ h: storePages.handle }).from(storePages).where(eq(storePages.storeId, toId))).map((r) => r.h));
    for (const p of await tx.select().from(storePages).where(eq(storePages.storeId, fromId))) {
      if (havePages.has(p.handle)) continue;
      const { id, storeId, updatedAt, ...rest } = p;
      void id; void storeId; void updatedAt;
      await tx.insert(storePages).values({ ...rest, storeId: toId });
      out.pages++;
    }
    const haveMenus = new Set((await tx.select({ h: storeMenus.handle }).from(storeMenus).where(eq(storeMenus.storeId, toId))).map((r) => r.h));
    for (const m of await tx.select().from(storeMenus).where(eq(storeMenus.storeId, fromId))) {
      if (haveMenus.has(m.handle)) continue;
      const { id, storeId, updatedAt, ...rest } = m;
      void id; void storeId; void updatedAt;
      await tx.insert(storeMenus).values({ ...rest, storeId: toId });
      out.menus++;
    }

    // 5. Design: the source's live design becomes the target's live design and draft
    const [th] = await tx.select().from(storeThemes).where(eq(storeThemes.storeId, fromId)).limit(1);
    const design = th?.live ?? th?.draft ?? null;
    if (th && design) {
      await tx.insert(storeThemes).values({ storeId: toId, theme: th.theme, live: design, draft: design, publishedAt: new Date() })
        .onConflictDoUpdate({ target: storeThemes.storeId, set: { theme: th.theme, live: design, draft: design, publishedAt: new Date(), updatedAt: new Date() } });
      out.design = true;
    }

    // 6. Website + checkout look
    const set: Record<string, unknown> = { storefrontEnabled: true };
    for (const f of LOOK_FIELDS) set[f] = (from as Record<string, unknown>)[f];
    await tx.update(stores).set(set as Partial<typeof stores.$inferInsert>).where(eq(stores.id, toId));

    console.log(`[store-copy] ${fromId} → ${toId}: ${JSON.stringify(out)}`);
    return out;
  });
}
