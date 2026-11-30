// Wai's store actions: create a new product and create a coupon. Both need the user's yes first (confirmed: true),
// both only ADD things (Wai never edits or deletes products or coupons the owner made).
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { catalogCategories, catalogItems, coupons, db, type Store } from "~/db.server";
import { saveItem } from "./catalog.server";

const mediaPrefix = (storeId: number) => `/media/stores/${storeId}/`;
/** Only photos already uploaded to this store can be used (no outside images). */
export const isStoreImage = (storeId: number, url: unknown) => typeof url === "string" && /^https:\/\/[^/]+\/media\/stores\/\d+\//.test(url) && url.includes(mediaPrefix(storeId)) && url.length < 300;

export async function storeImages(store: Store) {
  const items = await db.select({ title: catalogItems.title, images: catalogItems.images }).from(catalogItems)
    .where(eq(catalogItems.storeId, store.id)).orderBy(desc(catalogItems.updatedAt)).limit(40);
  const cats = await db.select({ title: catalogCategories.title, img: catalogCategories.imageUrl }).from(catalogCategories)
    .where(and(eq(catalogCategories.storeId, store.id), isNotNull(catalogCategories.imageUrl))).limit(30);
  return {
    note: "Photos already in this store. Only these URLs can be used for products or the website.",
    productPhotos: items.flatMap((i) => (i.images ?? []).filter((m) => m.type !== "video").slice(0, 3).map((m) => ({ of: i.title, url: m.url }))).slice(0, 80),
    categoryPhotos: cats.map((c) => ({ of: c.title, url: c.img })),
  };
}

const rupeesToPaise = (v: unknown) => { const n = Number(String(v ?? "").replace(/[₹,\s]/g, "")); return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : NaN; };

export async function createProduct(store: Store, i: Record<string, unknown>) {
  if (i.confirmed !== true && i.confirmed !== "true") return { ok: false, error: "Show the user the product details first and create it only after they say yes (confirmed: true)." };
  const title = String(i.title ?? "").trim().slice(0, 200);
  if (!title) return { ok: false, error: "A product name is needed." };
  const price = rupeesToPaise(i.price);
  if (!Number.isFinite(price)) return { ok: false, error: "A price in rupees is needed (the user must give it)." };
  const compare = i.compareAtPrice != null && i.compareAtPrice !== "" ? rupeesToPaise(i.compareAtPrice) : null;
  const stock = i.stock != null && i.stock !== "" ? Math.max(0, Math.round(Number(i.stock))) : null;
  const desc = String(i.description ?? "").trim().slice(0, 4000);
  const html = desc.split(/\n{2,}/).map((p) => `<p>${p.replace(/[<>]/g, "").replace(/\n/g, "<br>")}</p>`).join("");
  const imgs = (Array.isArray(i.imageUrls) ? i.imageUrls : []).filter((u) => isStoreImage(store.id, u)).slice(0, 8).map((url) => ({ url: String(url), alt: title, type: "image" as const }));
  let categoryIds: number[] = [];
  if (typeof i.category === "string" && i.category.trim()) {
    const [c] = await db.select({ id: catalogCategories.id }).from(catalogCategories)
      .where(and(eq(catalogCategories.storeId, store.id), sql`(lower(${catalogCategories.title}) = lower(${i.category.trim()}) or ${catalogCategories.handle} = lower(${i.category.trim()}))`)).limit(1);
    if (c) categoryIds = [c.id];
  }
  const status = i.status === "active" ? "active" : "draft";
  const id = await saveItem(store, {
    title, descriptionHtml: html, status, vendor: typeof i.brand === "string" ? i.brand.slice(0, 80) : null, productType: typeof i.type === "string" ? i.type.slice(0, 80) : null,
    tags: [], images: imgs, options: [], categoryIds,
    variants: [{ title: "Default", optionValues: [], sku: null, pricePaise: price, compareAtPaise: compare != null && Number.isFinite(compare) && compare > price ? compare : null, stock }],
  });
  console.log(`[ai] store ${store.id}: Wai created product #${id} "${title}" (${status})`);
  return { ok: true, productId: id, status, photos: imgs.length, note: status === "draft" ? "Created as a DRAFT (not on the website yet). The owner can review it in Products and make it Active." : "Created and live on the website." };
}

export async function createCoupon(store: Store, i: Record<string, unknown>) {
  if (i.confirmed !== true && i.confirmed !== "true") return { ok: false, error: "Show the user the coupon details first and create it only after they say yes (confirmed: true)." };
  const code = String(i.code ?? "").trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 30);
  if (code.length < 3) return { ok: false, error: "Coupon code must be at least 3 letters/numbers." };
  const type = i.type === "flat" ? "flat" : "percent";
  const value = Math.round(Number(i.value));
  if (!Number.isFinite(value) || value <= 0 || (type === "percent" && value > 90)) return { ok: false, error: "Value must be above 0 (and at most 90 for percent)." };
  const [dupe] = await db.select({ id: coupons.id }).from(coupons).where(and(eq(coupons.storeId, store.id), eq(coupons.code, code))).limit(1);
  if (dupe) return { ok: false, error: `Coupon ${code} already exists.` };
  const date = (v: unknown, end = false) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T${end ? "23:59:59" : "00:00:00"}+05:30`) : null);
  const pay = i.payment === "prepaid" || i.payment === "cod" ? String(i.payment) : "any";
  await db.insert(coupons).values({
    storeId: store.id, code, description: typeof i.description === "string" ? i.description.slice(0, 200) : null, type, value,
    minCartRupees: Math.max(0, Math.round(Number(i.minCart) || 0)), maxDiscountRupees: Number(i.maxDiscount) > 0 ? Math.round(Number(i.maxDiscount)) : null,
    paymentRestriction: pay, showInList: i.showInList !== false && i.showInList !== "false",
    usageLimit: Number(i.usageLimit) > 0 ? Math.round(Number(i.usageLimit)) : null, startsAt: date(i.startDate), endsAt: date(i.endDate, true), active: true,
  });
  console.log(`[ai] store ${store.id}: Wai created coupon ${code} (${type} ${value})`);
  return { ok: true, code, note: "Coupon is live at checkout now. It can be edited or turned off in Offers → Coupons." };
}

export const ACTION_TOOLS = [
  {
    name: "store_images",
    description: "Lists photos already uploaded to this store (product and category photos) with their URLs. Only these URLs can be used for new products or on the website.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "create_product",
    description: "Adds a NEW product (never edits existing ones). First show the user name, price, compare-at price, stock, category, description and photos, and call with confirmed: true only after they say yes. Created as a draft unless the user clearly asks to make it live (status 'active'). Price must come from the user — never invent it. Photos only from store_images.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string" }, description: { type: "string", description: "Plain text, paragraphs separated by a blank line." },
        price: { type: "number", description: "Selling price in rupees." }, compareAtPrice: { type: "number", description: "Optional MRP in rupees, higher than price." },
        stock: { type: "number" }, category: { type: "string", description: "Existing category name." }, brand: { type: "string" }, type: { type: "string" },
        imageUrls: { type: "array", items: { type: "string" } }, status: { type: "string", enum: ["draft", "active"] }, confirmed: { type: "boolean" },
      },
      required: ["title", "price", "confirmed"],
    },
  },
  {
    name: "create_coupon",
    description: "Creates a real coupon code for the checkout (never edits existing ones). First show the user the code, discount, minimum cart, limits and dates, and call with confirmed: true only after they say yes. Never create a coupon the user didn't ask for.",
    input_schema: {
      type: "object",
      properties: {
        code: { type: "string" }, type: { type: "string", enum: ["percent", "flat"] }, value: { type: "number", description: "Percent (1-90) or rupees off." },
        minCart: { type: "number", description: "Minimum cart in rupees." }, maxDiscount: { type: "number", description: "Max discount in rupees for percent coupons." },
        payment: { type: "string", enum: ["any", "prepaid", "cod"] }, usageLimit: { type: "number" }, showInList: { type: "boolean", description: "Show in the checkout's coupon list (default true)." },
        startDate: { type: "string", description: "YYYY-MM-DD" }, endDate: { type: "string", description: "YYYY-MM-DD" }, description: { type: "string" }, confirmed: { type: "boolean" },
      },
      required: ["code", "type", "value", "confirmed"],
    },
  },
] as const;
