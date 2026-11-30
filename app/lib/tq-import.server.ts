// One-off (delete after use): adds 18 products to Tasqari (store 23) as drafts with no price, and new category icons.
// Reads scripts/tq-import/. Safe to run twice: products with the same title are skipped; icons only once.
import fs from "node:fs";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { catalogCategories, catalogItems, db, stores, storeThemes, type ThemeData } from "~/db.server";
import { saveItem } from "./catalog.server";
import { uploadMedia } from "./media.server";

const STORE = 23;
const DIR = path.join(process.cwd(), "scripts", "tq-import");
const TILE = "#f1f5fb";

type P = { title: string; vendor: string; type: string; cat: string; qty: number; html: string; usp: string[]; specs: { label: string; value: string }[]; tags: string[]; files: string[]; seoDescription: string };

async function upload(file: string) {
  const buf = fs.readFileSync(file);
  const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(buf)); c.close(); } });
  return (await uploadMedia(STORE, "image/webp", body, buf.length)).url;
}

let done = false;
export async function runTqImport() {
  if (done) return; done = true;
  try {
    if (!fs.existsSync(DIR)) { console.log("[tq-import] folder missing"); return; }
    const [store] = await db.select().from(stores).where(eq(stores.id, STORE));
    if (!store || store.name !== "Tasqari") { console.log("[tq-import] store 23 is not Tasqari, stopping"); return; }
    const cats = await db.select().from(catalogCategories).where(eq(catalogCategories.storeId, STORE));
    const catId = (h: string) => cats.find((c) => c.handle === h)?.id;
    const products = JSON.parse(fs.readFileSync(path.join(DIR, "products.json"), "utf8")) as P[];
    let added = 0, skipped = 0;
    for (const p of products) {
      const [dupe] = await db.select({ id: catalogItems.id }).from(catalogItems).where(and(eq(catalogItems.storeId, STORE), eq(catalogItems.title, p.title))).limit(1);
      if (dupe) { skipped++; continue; }
      const images = [];
      for (const f of p.files) images.push({ url: await upload(path.join(DIR, "img", f)), alt: p.title, type: "image" as const });
      const id = await saveItem(store, {
        title: p.title, descriptionHtml: p.html, status: "draft", vendor: p.vendor, productType: p.type, tags: p.tags, images, options: [],
        variants: [{ title: "Default", optionValues: [], sku: null, pricePaise: 0, compareAtPaise: null, stock: p.qty }],
        categoryIds: [catId(p.cat), catId("components")].filter((x): x is number => Boolean(x)),
        seoTitle: p.title, seoDescription: p.seoDescription,
        extra: {
          hsn: null, dims: { h: null, l: null, w: null }, files: [], origin: null, barcode: null, gstRate: null, physical: true, chargeTax: false,
          costPaise: null, weightUnit: "kg", continueSelling: false,
          site: { usp: p.usp, faqs: [], badge: "", chips: [], specs: p.specs, banners: [], feature: "", subtitle: "" },
        },
      });
      added++;
      console.log(`[tq-import] added #${id} ${p.title} (${images.length} photos, stock ${p.qty})`);
    }
    console.log(`[tq-import] products done: ${added} added, ${skipped} already there`);

    // Category icons: same style for every category, on the category itself and in the home page row
    const [th] = await db.select().from(storeThemes).where(eq(storeThemes.storeId, STORE));
    const strip = (d: ThemeData | null | undefined) => {
      const idx = d?.templates?.index as unknown as { sections?: Record<string, { type: string; settings?: Record<string, unknown> }> } | undefined;
      return Object.values(idx?.sections ?? {}).filter((s) => s.type === "category-strip");
    };
    const already = strip(th?.live).some((s) => ((s.settings?.items as { color?: string }[] | undefined) ?? []).some((i) => i.color === TILE));
    if (already) { console.log("[tq-import] icons already set"); return; }
    const icon = new Map<string, string>();
    for (const f of fs.readdirSync(path.join(DIR, "icons"))) icon.set(f.replace(/\.webp$/, ""), await upload(path.join(DIR, "icons", f)));
    for (const c of cats) {
      const url = icon.get(c.handle);
      if (url) await db.update(catalogCategories).set({ imageUrl: url }).where(eq(catalogCategories.id, c.id));
    }
    const fix = (d: ThemeData | null | undefined) => {
      if (!d) return d;
      const copy = structuredClone(d);
      for (const s of strip(copy)) {
        s.settings = { ...(s.settings ?? {}), show: "photos", fit: "contain" };
        const items = (s.settings.items as { link?: string; image?: string; color?: string }[] | undefined) ?? [];
        for (const it of items) {
          const h = (it.link ?? "").match(/\/category\/([^/?#]+)/)?.[1];
          const url = h ? icon.get(h) : undefined;
          if (url) { it.image = url; it.color = TILE; }
        }
      }
      return copy;
    };
    if (th) await db.update(storeThemes).set({ live: fix(th.live) ?? null, draft: fix(th.draft) ?? null }).where(eq(storeThemes.id, th.id));
    console.log(`[tq-import] icons done: ${icon.size} uploaded, categories and home row updated`);
  } catch (e) { console.error("[tq-import] failed:", e instanceof Error ? e.stack : e); }
}
