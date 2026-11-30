// Wai's open_page tool: takes the user to a dashboard page (the chat panel opens it right away).
import { and, eq, ilike, or } from "drizzle-orm";
import { db, orders, type Store } from "~/db.server";
import { storePath } from "./store-code";

const PAGES: Record<string, { label: string; to: (s: string) => string }> = {
  home: { label: "Home / overview", to: () => "/dashboard" },
  orders: { label: "Orders", to: () => "/dashboard/orders" },
  abandoned: { label: "Abandoned checkouts", to: () => "/dashboard/orders/abandoned" },
  draft_orders: { label: "Draft orders", to: (s) => `${s}/drafts` },
  order_calls: { label: "Order confirmation calls", to: (s) => `${s}/calls` },
  products: { label: "Products", to: (s) => `${s}/catalog` },
  collections: { label: "Product groups", to: (s) => `${s}/collections` },
  stock: { label: "Stock", to: (s) => `${s}/inventory` },
  offers: { label: "Offers & coupons", to: (s) => `${s}/promotions` },
  ads: { label: "Ads", to: (s) => `${s}/ads` },
  analytics: { label: "Analytics", to: (s) => `${s}/funnel` },
  live_view: { label: "Live view", to: (s) => `${s}/live` },
  shipments: { label: "Shipments", to: (s) => `${s}/logistics` },
  ship_queue: { label: "Ship queue", to: (s) => `${s}/to-ship` },
  failed_shipping: { label: "Failed shipping", to: (s) => `${s}/ship-failed` },
  remittance: { label: "COD remittance", to: (s) => `${s}/remittance` },
  rto_shield: { label: "RTO Shield", to: (s) => `${s}/rto-shield` },
  rto_suite: { label: "RTO Suite", to: (s) => `${s}/rto` },
  whatsapp_inbox: { label: "WhatsApp inbox", to: (s) => `${s}/inbox` },
  whatsapp_settings: { label: "WhatsApp settings", to: (s) => `${s}/whatsapp` },
  themes: { label: "Themes", to: (s) => `${s}/themes` },
  theme_editor: { label: "Theme editor", to: (s) => `${s}/editor` },
  pages: { label: "Website pages", to: (s) => `${s}/pages` },
  menus: { label: "Menus", to: (s) => `${s}/menus` },
  reviews: { label: "Product reviews", to: (s) => `${s}/reviews` },
  files: { label: "Files", to: (s) => `${s}/files` },
  meta_catalog: { label: "Facebook & Instagram catalog", to: (s) => `${s}/meta-catalog` },
  business_settings: { label: "Business profile", to: (s) => `${s}/settings` },
  payments: { label: "Payments", to: (s) => `${s}/payments` },
  checkout_settings: { label: "Checkout settings", to: (s) => `${s}/checkout` },
  shipping_settings: { label: "Shipping settings", to: (s) => `${s}/shipping` },
  wallet: { label: "Wallet & billing", to: (s) => `${s}/wallet` },
  team: { label: "Team & access", to: () => "/dashboard/team" },
  team_report: { label: "Team performance", to: (s) => `${s}/team-report` },
  support: { label: "Help & support", to: () => "/dashboard/support" },
};

export const NAV_TOOL = {
  name: "open_page",
  description: `Opens a page of the dashboard for the user right away (use it whenever they ask to go to / open / show / "le chalo" a page). page is one of: ${Object.keys(PAGES).join(", ")}. For one order use page "order" with the order number (e.g. #34436).`,
  input_schema: { type: "object", properties: { page: { type: "string" }, order: { type: "string", description: "Order number, only for page 'order'." } }, required: ["page"] },
} as const;

export async function openPage(store: Store, input: Record<string, unknown>) {
  const page = String(input.page ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  const base = storePath(store.id);
  if (page === "order") {
    const q = String(input.order ?? "").trim().replace(/^#/, "");
    if (!q) return { ok: false, error: "Which order number?" };
    const [o] = await db.select({ id: orders.id, name: orders.shopifyOrderName }).from(orders)
      .where(and(eq(orders.storeId, store.id), or(eq(orders.shopifyOrderName, `#${q}`), eq(orders.shopifyOrderName, q), eq(orders.id, q), ilike(orders.id, `%${q}`)))).limit(1);
    if (!o) return { ok: false, error: `Order ${q} not found in this store.` };
    return { ok: true, path: `/dashboard/orders/${encodeURIComponent(o.id)}`, label: `Order ${o.name ?? o.id}` };
  }
  const p = PAGES[page];
  if (!p) return { ok: false, error: `Unknown page. Pages: ${Object.keys(PAGES).join(", ")}` };
  return { ok: true, path: p.to(base), label: p.label };
}
