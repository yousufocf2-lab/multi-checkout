// Wai's store-management tools: what the owner can do in the dashboard, through chat.
// Every change needs the user's yes first (confirmed: true) and is written to the logs with who asked.
// Not here on purpose: booking shipments, wallet / billing, refunds, Growpefy platform settings.
import { and, asc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { catalogCategories, catalogCategoryItems, catalogItems, catalogVariants, coupons, db, orders, stores, type Store } from "~/db.server";
import { getItem, saveItem } from "./catalog.server";
import { onlineReady } from "./gateways/index.server";
import { cancelOrders } from "./order-actions.server";
import { reattemptOrders } from "./ofd-calls.server";
import { resolvePaymentMethods, type MethodSettings } from "./payment-methods";

type In = Record<string, unknown>;
const yes = (i: In) => i.confirmed === true || i.confirmed === "true";
const ASK = (what: string) => ({ ok: false, error: `Show the user exactly what will change (${what}) and call again with confirmed: true only after they say yes.` });
const rupees = (v: unknown) => { const n = Number(String(v ?? "").replace(/[₹,\s]/g, "")); return Number.isFinite(n) && n >= 0 ? n : NaN; };

// ---------- products & stock ----------
export async function productsList(store: Store, i: In) {
  const q = typeof i.search === "string" ? i.search.trim().replace(/[%_]/g, "") : "";
  const status = i.status === "active" || i.status === "draft" || i.status === "archived" ? i.status : null;
  const items = await db.select({ id: catalogItems.id, title: catalogItems.title, status: catalogItems.status, handle: catalogItems.handle }).from(catalogItems)
    .where(and(eq(catalogItems.storeId, store.id), q ? ilike(catalogItems.title, `%${q}%`) : undefined, status ? eq(catalogItems.status, status) : undefined))
    .orderBy(asc(catalogItems.title)).limit(80);
  if (!items.length) return { products: [], note: store.platform === "growpefy" ? "No products match." : "This store's products live on its WooCommerce website; only Growpefy-store products are listed here." };
  const ids = items.map((x) => x.id);
  const [vars, cats] = await Promise.all([
    db.select().from(catalogVariants).where(inArray(catalogVariants.itemId, ids)).orderBy(asc(catalogVariants.position)),
    db.select({ itemId: catalogCategoryItems.itemId, title: catalogCategories.title }).from(catalogCategoryItems)
      .innerJoin(catalogCategories, eq(catalogCategories.id, catalogCategoryItems.categoryId)).where(inArray(catalogCategoryItems.itemId, ids)),
  ]);
  const low = Number(i.lowStockBelow);
  const out = items.map((it) => {
    const v = vars.filter((x) => x.itemId === it.id);
    return {
      productId: it.id, title: it.title, status: it.status, categories: cats.filter((c) => c.itemId === it.id).map((c) => c.title),
      totalStock: v.some((x) => x.stock == null) ? "not tracked" : v.reduce((a, x) => a + (x.stock ?? 0), 0),
      variants: v.map((x) => ({ variant: x.title, sku: x.sku, price: x.pricePaise / 100, mrp: x.compareAtPaise == null ? null : x.compareAtPaise / 100, stock: x.stock ?? "not tracked" })),
    };
  }).filter((p) => !(low > 0) || (typeof p.totalStock === "number" && p.totalStock < low));
  // Many products: one compact line each (ask with a search for variant details)
  if (out.length > 25) {
    return {
      count: out.length, note: "Compact list. Search by name for variant-level details.",
      products: out.map((p) => {
        const prices = p.variants.map((v) => v.price);
        const lo = Math.min(...prices), hi = Math.max(...prices);
        return { id: p.productId, title: p.title.slice(0, 70), status: p.status, price: lo === hi ? lo : `${lo}-${hi}`, mrp: p.variants[0]?.mrp ?? null, stock: p.totalStock, variants: p.variants.length };
      }),
    };
  }
  return { count: out.length, products: out };
}

export async function updateProduct(store: Store, i: In) {
  if (!yes(i)) return ASK("product changes");
  const id = Number(i.productId);
  const got = Number.isInteger(id) ? await getItem(store.id, id) : null;
  if (!got) return { ok: false, error: "Product not found. Use products_list to get the productId." };
  const { item, variants, categoryIds } = got;
  const pick = typeof i.variant === "string" && i.variant.trim() ? variants.filter((v) => v.title.toLowerCase() === String(i.variant).trim().toLowerCase()) : variants;
  if (!pick.length) return { ok: false, error: `Variant not found. Variants: ${variants.map((v) => v.title).join(", ")}` };
  const price = i.price != null && i.price !== "" ? rupees(i.price) : null;
  const mrp = i.compareAtPrice != null && i.compareAtPrice !== "" ? rupees(i.compareAtPrice) : null;
  const stock = i.stock != null && i.stock !== "" ? Math.max(0, Math.round(Number(i.stock))) : null;
  const addStock = i.addStock != null && i.addStock !== "" ? Math.round(Number(i.addStock)) : null;
  if ((price != null && !Number.isFinite(price)) || (mrp != null && !Number.isFinite(mrp))) return { ok: false, error: "Prices must be numbers in rupees." };
  const changed: string[] = [];
  const nextVariants = variants.map((v) => {
    if (!pick.includes(v)) return { ...v, compareAtPaise: v.compareAtPaise };
    const n = { ...v };
    if (price != null) { n.pricePaise = Math.round(price * 100); changed.push(`${v.title} price → ₹${price}`); }
    if (mrp != null) { n.compareAtPaise = mrp > 0 ? Math.round(mrp * 100) : null; changed.push(`${v.title} MRP → ${mrp > 0 ? `₹${mrp}` : "none"}`); }
    if (stock != null) { n.stock = stock; changed.push(`${v.title} stock → ${stock}`); }
    if (addStock != null && Number.isFinite(addStock)) { n.stock = Math.max(0, (v.stock ?? 0) + addStock); changed.push(`${v.title} stock → ${n.stock}`); }
    return n;
  });
  const status = i.status === "active" || i.status === "draft" || i.status === "archived" ? i.status : item.status;
  if (status !== item.status) changed.push(`status → ${status}`);
  const title = typeof i.title === "string" && i.title.trim() ? i.title.trim().slice(0, 200) : item.title;
  if (title !== item.title) changed.push(`name → ${title}`);
  if (!changed.length) return { ok: false, error: "Nothing to change." };
  await saveItem(store, {
    title, handle: item.handle, descriptionHtml: item.descriptionHtml, status, vendor: item.vendor, productType: item.productType, tags: item.tags,
    images: item.images, options: item.options, categoryIds, seoTitle: item.seoTitle, seoDescription: item.seoDescription,
    variants: nextVariants.map((v) => ({ title: v.title, optionValues: v.optionValues, sku: v.sku, pricePaise: v.pricePaise, compareAtPaise: v.compareAtPaise, stock: v.stock, weightGrams: v.weightGrams, imageUrl: v.imageUrl, sourceId: v.sourceId })),
  }, item.id);
  console.log(`[ai] store ${store.id}: Wai updated product #${item.id}: ${changed.join("; ")}`);
  return { ok: true, product: title, changed };
}

// ---------- payment methods ----------
const methodOut = (m: MethodSettings) => ({ on: m.on, adjust: m.adjust, type: m.type, value: m.value, couponsAllowed: m.coupons, showRules: m.rules.length });
export async function paymentSettings(store: Store) {
  const pm = resolvePaymentMethods(store.paymentMethods, store);
  return {
    onlineGatewayConnected: onlineReady(store), partialCodAvailable: Boolean(store.smartCheckout),
    prepaid: methodOut(pm.prepaid), cod: methodOut(pm.cod), partial: { ...methodOut(pm.partial), advanceType: pm.partial.advanceType, advanceValue: pm.partial.advanceValue },
    note: "adjust: off | discount | fee; type: percent | flat (rupees). Partial COD = customer pays an advance online, rest on delivery.",
  };
}

export async function updatePaymentSettings(store: Store, i: In) {
  if (!yes(i)) return ASK("payment method changes");
  const pm = resolvePaymentMethods(store.paymentMethods, store);
  const next = structuredClone(pm);
  const changed: string[] = [];
  for (const k of ["prepaid", "cod", "partial"] as const) {
    const v = i[k] as In | undefined;
    if (!v || typeof v !== "object") continue;
    const m = next[k];
    if (typeof v.on === "boolean" || v.on === "true" || v.on === "false") { m.on = v.on === true || v.on === "true"; changed.push(`${k} ${m.on ? "on" : "off"}`); }
    if (v.adjust === "off" || v.adjust === "discount" || v.adjust === "fee") { m.adjust = v.adjust; changed.push(`${k} ${v.adjust}`); }
    if (v.type === "percent" || v.type === "flat") m.type = v.type;
    if (v.value != null) { const n = Number(v.value); if (!Number.isFinite(n) || n < 0 || (m.type === "percent" && n > 90)) return { ok: false, error: `${k}: value must be 0-90 for percent, or rupees for flat.` }; m.value = n; changed.push(`${k} ${m.adjust} ${m.type === "percent" ? `${n}%` : `₹${n}`}`); }
    if (typeof v.couponsAllowed === "boolean") { m.coupons = v.couponsAllowed; changed.push(`${k} coupons ${m.coupons ? "allowed" : "not allowed"}`); }
    if (k === "partial") {
      const p = next.partial;
      if (v.advanceType === "percent" || v.advanceType === "flat") p.advanceType = v.advanceType;
      if (v.advanceValue != null) { const n = Number(v.advanceValue); if (!Number.isFinite(n) || n <= 0) return { ok: false, error: "Advance must be above 0." }; p.advanceValue = n; changed.push(`partial advance ${p.advanceType === "percent" ? `${n}%` : `₹${n}`}`); }
    }
  }
  if (!changed.length) return { ok: false, error: "Nothing to change." };
  if (!next.prepaid.on && !next.cod.on) return { ok: false, error: "Keep at least one of Prepaid or COD on." };
  if ((next.prepaid.on || next.partial.on) && !onlineReady(store)) return { ok: false, error: "Prepaid and Partial COD need a payment gateway; none is connected (Settings → Payments)." };
  if (next.partial.on && !store.smartCheckout) return { ok: false, error: "Partial COD isn't available on this store's plan." };
  await db.update(stores).set({ paymentMethods: next, codEnabled: next.cod.on }).where(eq(stores.id, store.id));
  console.log(`[ai] store ${store.id}: Wai changed payment methods: ${changed.join("; ")}`);
  return { ok: true, changed, note: "Live at checkout now." };
}

// ---------- orders: NDR re-attempt, cancel ----------
async function orderIdsFor(store: Store, refs: unknown) {
  const list = (Array.isArray(refs) ? refs : [refs]).map((x) => String(x ?? "").trim().replace(/^#/, "")).filter(Boolean).slice(0, 100);
  if (!list.length) return [];
  const rows = await db.select({ id: orders.id, name: orders.shopifyOrderName, awb: orders.awb }).from(orders)
    .where(and(eq(orders.storeId, store.id), or(inArray(orders.shopifyOrderName, [...list, ...list.map((x) => `#${x}`)]), inArray(orders.id, list), inArray(orders.awb, list))));
  return rows;
}

export async function ndrReattempt(store: Store, i: In, by: string) {
  if (!yes(i)) return ASK("which orders get a re-attempt");
  const rows = await orderIdsFor(store, i.orders);
  if (!rows.length) return { ok: false, error: "No matching orders. Give order numbers or AWBs." };
  const r = await reattemptOrders(store, rows.map((x) => x.id), `${by} (via Wai)`);
  console.log(`[ai] store ${store.id}: Wai re-attempt ${rows.map((x) => x.name ?? x.id).join(",")}: ${"ok" in r ? r.ok : r.error}`);
  return "ok" in r && r.ok ? { ok: true, result: r.ok } : { ok: false, error: (r as { error?: string }).error ?? "Couldn't request a re-attempt." };
}

export async function cancelOrder(store: Store, i: In, by: string) {
  if (!yes(i)) return ASK("which order is cancelled and why");
  const rows = await orderIdsFor(store, i.orders ?? i.order);
  if (!rows.length) return { ok: false, error: "Order not found." };
  const reason = typeof i.reason === "string" && i.reason.trim() ? i.reason.trim().slice(0, 120) : "Other";
  // Never refunds from chat: refunds stay a manual step in the order page
  const r = await cancelOrders(store, rows.map((x) => x.id), { refund: false, reason, by: `${by} (via Wai)` });
  console.log(`[ai] store ${store.id}: Wai cancel ${rows.map((x) => x.name ?? x.id).join(",")}`);
  return { ok: true, result: r, note: "No refund was made. Refunds, if any, are done from the order page." };
}

// ---------- coupons ----------
export async function couponsList(store: Store) {
  const rows = await db.select().from(coupons).where(eq(coupons.storeId, store.id)).orderBy(asc(coupons.code)).limit(100);
  return {
    coupons: rows.map((c) => ({
      code: c.code, active: c.active, type: c.type, value: c.value, minCart: c.minCartRupees, maxDiscount: c.maxDiscountRupees, payment: c.paymentRestriction,
      used: c.usedCount, usageLimit: c.usageLimit, showInList: c.showInList, starts: c.startsAt?.toISOString().slice(0, 10) ?? null, ends: c.endsAt?.toISOString().slice(0, 10) ?? null,
    })),
  };
}

export async function updateCoupon(store: Store, i: In) {
  if (!yes(i)) return ASK("coupon changes");
  const code = String(i.code ?? "").trim().toUpperCase();
  const [c] = await db.select().from(coupons).where(and(eq(coupons.storeId, store.id), eq(coupons.code, code))).limit(1);
  if (!c) return { ok: false, error: `Coupon ${code} not found.` };
  const set: Partial<typeof c> = {};
  if (typeof i.active === "boolean" || i.active === "true" || i.active === "false") set.active = i.active === true || i.active === "true";
  if (i.value != null) { const n = Math.round(Number(i.value)); if (!(n > 0) || (c.type === "percent" && n > 90)) return { ok: false, error: "Bad value." }; set.value = n; }
  if (i.minCart != null) set.minCartRupees = Math.max(0, Math.round(Number(i.minCart) || 0));
  if (i.maxDiscount != null) set.maxDiscountRupees = Number(i.maxDiscount) > 0 ? Math.round(Number(i.maxDiscount)) : null;
  if (i.usageLimit != null) set.usageLimit = Number(i.usageLimit) > 0 ? Math.round(Number(i.usageLimit)) : null;
  if (i.payment === "any" || i.payment === "prepaid" || i.payment === "cod") set.paymentRestriction = i.payment;
  if (typeof i.endDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(i.endDate)) set.endsAt = new Date(`${i.endDate}T23:59:59+05:30`);
  if (!Object.keys(set).length) return { ok: false, error: "Nothing to change." };
  await db.update(coupons).set(set).where(eq(coupons.id, c.id));
  console.log(`[ai] store ${store.id}: Wai updated coupon ${code}: ${JSON.stringify(set)}`);
  return { ok: true, code, changed: set };
}

export const STORE_TOOLS = {
  products: [
    { name: "products_list", description: "Lists products with status, categories, price, MRP and stock per variant. Filters: search (name), status, lowStockBelow (only products with total stock below this).", input_schema: { type: "object", properties: { search: { type: "string" }, status: { type: "string", enum: ["active", "draft", "archived"] }, lowStockBelow: { type: "number" } } } },
    { name: "update_product", description: "Changes an existing product: price, MRP (compareAtPrice), stock (set) or addStock (+/-), status (active/draft/archived) or name. Optional variant name, else all variants. Show the change, get a yes, then call with confirmed: true.", input_schema: { type: "object", properties: { productId: { type: "number" }, variant: { type: "string" }, price: { type: "number" }, compareAtPrice: { type: "number" }, stock: { type: "number" }, addStock: { type: "number" }, status: { type: "string", enum: ["active", "draft", "archived"] }, title: { type: "string" }, confirmed: { type: "boolean" } }, required: ["productId", "confirmed"] } },
  ],
  settings: [
    { name: "payment_settings", description: "Reads checkout payment methods: Prepaid, COD and Partial COD — on/off, discount or fee (percent or flat ₹), coupons allowed, partial COD advance.", input_schema: { type: "object", properties: {} } },
    { name: "update_payment_settings", description: "Turns Prepaid / COD / Partial COD on or off and sets each one's discount or fee. Each of prepaid / cod / partial is an object {on, adjust: off|discount|fee, type: percent|flat, value, couponsAllowed}; partial also {advanceType, advanceValue}. Show the change, get a yes, then confirmed: true.", input_schema: { type: "object", properties: { prepaid: { type: "object" }, cod: { type: "object" }, partial: { type: "object" }, confirmed: { type: "boolean" } }, required: ["confirmed"] } },
  ],
  ndr: [
    { name: "ndr_reattempt", description: "Asks the courier (Delhivery) to attempt delivery again for NDR shipments. orders: list of order numbers or AWBs. Show which orders, get a yes, then confirmed: true. (Find NDR orders with list_orders shipStatus 'ndr'.)", input_schema: { type: "object", properties: { orders: { type: "array", items: { type: "string" } }, confirmed: { type: "boolean" } }, required: ["orders", "confirmed"] } },
  ],
  orders: [
    { name: "cancel_order", description: "Cancels orders (stops the shipment at the courier if not picked up, restocks). Never refunds. orders: order numbers; reason: short reason. Show which orders, get a yes, then confirmed: true.", input_schema: { type: "object", properties: { orders: { type: "array", items: { type: "string" } }, reason: { type: "string" }, confirmed: { type: "boolean" } }, required: ["orders", "confirmed"] } },
  ],
  offers: [
    { name: "coupons_list", description: "Lists the store's coupons with status, discount, limits, usage and dates.", input_schema: { type: "object", properties: {} } },
    { name: "update_coupon", description: "Changes an existing coupon: active on/off, value, minCart, maxDiscount, usageLimit, payment (any/prepaid/cod), endDate. Show the change, get a yes, then confirmed: true.", input_schema: { type: "object", properties: { code: { type: "string" }, active: { type: "boolean" }, value: { type: "number" }, minCart: { type: "number" }, maxDiscount: { type: "number" }, usageLimit: { type: "number" }, payment: { type: "string", enum: ["any", "prepaid", "cod"] }, endDate: { type: "string" }, confirmed: { type: "boolean" } }, required: ["code", "confirmed"] } },
  ],
};
