// Team logins: what each permission unlocks, role presets, and which dashboard pages a member may open.
// Shared by the server (access checks) and the browser (sidebar, team page). No secrets here.

export type Scope = "platform" | "owner";

export type Perm = { id: string; label: string; description: string };

/** Growpefy staff (super admin's team). */
export const PLATFORM_PERMS: Perm[] = [
  { id: "leads", label: "Leads & demos", description: "See every lead, call them, log notes and book demos." },
  { id: "support", label: "Support inbox", description: "Callback requests and complaints from stores." },
  { id: "clients", label: "Clients", description: "Signups, onboarding progress, KYC and WhatsApp approvals." },
  { id: "marketing", label: "Growpefy marketing", description: "Our own Meta and Google ad spend and cost per lead." },
  { id: "stores", label: "Open client stores", description: "Orders, ads and settings inside each client's store." },
  { id: "billing", label: "Wallets & billing", description: "All wallets, recharges, rate card and invoice settings." },
  { id: "fulfilment", label: "Fulfilment", description: "Fulfilment orders, SKU prices and charges." },
  { id: "team", label: "Manage team", description: "Add team members and change their access." },
];

/** A store owner's employees and collaborators. Grouped for the role editor. No point-of-sale access: Growpefy has no POS. */
export const OWNER_PERMS: (Perm & { group: "Sell" | "Grow" | "Manage" })[] = [
  { id: "orders", label: "Orders", description: "Orders, draft orders, abandoned checkouts and orders to ship.", group: "Sell" },
  { id: "order_count", label: "Order count only", description: "Home shows only how many orders came. No order list, customer names, amounts or ad costs. Leave Orders off for this.", group: "Sell" },
  { id: "products", label: "Products", description: "Products, collections, inventory and media.", group: "Sell" },
  { id: "inbox", label: "WhatsApp inbox", description: "Read and reply to customers on WhatsApp.", group: "Sell" },
  { id: "confirm", label: "Order confirmation (calling)", description: "Gets new orders in turn to call the customer: confirm, follow up or cancel, fix the address and add notes. Sees mobile numbers only of their own orders.", group: "Sell" },
  { id: "followups_only", label: "Follow-ups only (calling)", description: "With Order confirmation: gets no new orders. Every follow-up another caller set comes to them 24 hours later, to keep follow-ups moving. Orders they already have stay with them.", group: "Sell" },
  { id: "abandoned_calls", label: "Abandoned checkout calling", description: "Gets abandoned checkouts in turn to call the customer: fill in missing details, change the cart and price, and place the order. Sees only real abandoned checkouts, and mobile numbers only of their own.", group: "Sell" },
  { id: "ofd_calls", label: "Out for delivery calling", description: "Gets parcels that are out for delivery in turn to call the customer: mark Ready, Follow-up or Denied, and ask the courier to re-attempt failed deliveries (NDR). Sees mobile numbers only of their own parcels.", group: "Sell" },
  { id: "stock", label: "Stock", description: "Stock of your own products: new stock coming in, packing rates, and checking RTO parcels that come back (good, box damaged, product damaged or stolen).", group: "Sell" },
  { id: "rto", label: "Shipping", description: "Shipping rates, couriers, shipments, failed shipping, remittance, RTO Shield and RTO suite.", group: "Sell" },
  { id: "ads", label: "Marketing & ads", description: "Meta and Google ad reports, profit share.", group: "Grow" },
  { id: "offers", label: "Discounts & offers", description: "Discounts, coupons, bank offers and free gifts.", group: "Grow" },
  { id: "analytics", label: "Analytics", description: "Checkout funnel and reports.", group: "Grow" },
  { id: "online_store", label: "Online store", description: "Themes, theme editor and pages of the website.", group: "Grow" },
  { id: "billing", label: "Plan & billing", description: "Plan, bills and receipts.", group: "Manage" },
  { id: "settings", label: "Store settings", description: "Store profile, payments, checkout, locations, domains and WhatsApp settings.", group: "Manage" },
  { id: "developer", label: "Developer tools", description: "Store connection, integrations and order webhooks.", group: "Manage" },
  { id: "team", label: "Manage team", description: "Add members, approve collaborators and change access.", group: "Manage" },
  { id: "finance", label: "Accounts view (read only)", description: "For a CA or accountant: sales, delivered, RTO and every cost on P&L Analytics, shipments, Growpefy bills and invoices, wallet and message usage. Can see and download, but can't change anything.", group: "Manage" },
];

/** Permissions that only let a member look: with these alone, every save, payment or change is refused. */
const VIEW_ONLY = ["finance"];

/** Older logins were given broader permissions; these keep them working after the split. */
const IMPLIES: Record<string, string[]> = { settings: ["products", "online_store", "developer"], orders: ["analytics", "confirm"] };
export function effectivePerms(scope: Scope, perms: string[]) {
  if (scope === "platform") return perms;
  return [...new Set(perms.flatMap((p) => [p, ...(IMPLIES[p] ?? [])]))];
}

export type RolePreset = { id: string; label: string; perms: string[] };

export const PLATFORM_ROLES: RolePreset[] = [
  { id: "sales", label: "Sales", perms: ["leads", "support"] },
  { id: "support", label: "Support", perms: ["support", "clients", "stores"] },
  { id: "accounts", label: "Accounts", perms: ["billing"] },
  { id: "marketing", label: "Marketing", perms: ["marketing", "leads"] },
  { id: "manager", label: "Manager", perms: ["leads", "support", "clients", "marketing", "stores", "billing", "fulfilment"] },
];

export type OwnerRole = RolePreset & { description: string; group: "Store" | "Organization" };
export const OWNER_ROLES: OwnerRole[] = [
  { id: "admin", label: "Administrator", group: "Organization", description: "Everything, including the team. Give this to a partner or co-owner.", perms: ["orders", "products", "inbox", "rto", "ads", "offers", "analytics", "online_store", "billing", "settings", "developer", "team"] },
  { id: "manager", label: "Store manager", group: "Store", description: "Runs the store day to day. No billing or team changes.", perms: ["orders", "products", "inbox", "rto", "ads", "offers", "analytics", "online_store", "settings"] },
  { id: "orders", label: "Order & fulfilment", group: "Store", description: "Confirms, packs and ships orders, handles RTO.", perms: ["orders", "inbox", "rto"] },
  { id: "caller", label: "Order confirmation (calling)", group: "Store", description: "Calls customers to confirm new orders. Orders are shared out in turn between everyone with this role.", perms: ["confirm"] },
  { id: "followup", label: "Follow-up caller", group: "Store", description: "Only works on follow-ups: gets no new orders, and every follow-up another caller set comes to them 24 hours later.", perms: ["confirm", "followups_only"] },
  { id: "abandoned", label: "Abandoned checkout calling", group: "Store", description: "Calls customers who left the checkout, fixes the cart and places their order. Checkouts are shared out in turn.", perms: ["abandoned_calls"] },
  { id: "ofd", label: "Out for delivery calling", group: "Store", description: "Calls customers on delivery day: Ready, Follow-up or Denied, and re-attempts failed deliveries. Parcels are shared out in turn.", perms: ["ofd_calls"] },
  { id: "stock", label: "Stock manager", group: "Store", description: "Enters new stock, checks every RTO parcel that comes back and keeps the packing rates up to date.", perms: ["stock"] },
  { id: "support", label: "Customer support", group: "Store", description: "Answers customers and looks up their orders.", perms: ["orders", "inbox"] },
  { id: "marketing", label: "Marketer", group: "Store", description: "Ads, discounts and the numbers behind them.", perms: ["ads", "offers", "analytics", "orders"] },
  { id: "merchandiser", label: "Merchandiser", group: "Store", description: "Adds products, prices and stock, runs product offers.", perms: ["products", "offers"] },
  { id: "editor", label: "Online store editor", group: "Store", description: "Designs the website: themes, pages and banners.", perms: ["online_store", "products"] },
  { id: "ca", label: "CA (accounts, read only)", group: "Organization", description: "For your CA: sales, delivered, RTO, bills and every cost. Sees and downloads everything, changes nothing.", perms: ["finance"] },
  { id: "accounts", label: "Accounts", group: "Organization", description: "Bills, receipts and order value for bookkeeping.", perms: ["billing", "orders", "analytics"] },
  { id: "developer", label: "Developer", group: "Organization", description: "Connects the store, apps and webhooks. Good for agencies.", perms: ["developer", "settings"] },
];

export const permsFor = (scope: Scope) => (scope === "platform" ? PLATFORM_PERMS : OWNER_PERMS);
export const rolesFor = (scope: Scope) => (scope === "platform" ? PLATFORM_ROLES : OWNER_ROLES);
export const cleanPerms = (scope: Scope, list: string[]) => permsFor(scope).map((p) => p.id).filter((id) => list.includes(id));
export const roleLabel = (scope: Scope, id: string) => rolesFor(scope).find((r) => r.id === id)?.label ?? "Custom";

/** Sees only the number of orders: never which ones, their value or the ad costs. */
export const onlyOrderCount = (perms: string[]) => perms.includes("order_count") && !perms.includes("orders");

/** "open" = any member, a permission id = needs it, null = not for team members. */
type Need = "open" | string | null;

const STORE_SECTION: Record<string, string> = {
  orders: "orders", funnel: "analytics", diagnostics: "analytics", ads: "ads", google: "ads", inbox: "inbox", whatsapp: "settings",
  discounts: "offers", coupons: "offers", offers: "offers", gifts: "offers",
  logistics: "rto|finance", shipping: "rto", rto: "rto", "rto-shield": "rto", "ship-failed": "rto", remittance: "rto|finance", kitchen: "orders", restaurant: "settings",
  wallet: "billing|finance", billing: "billing|finance", "message-usage": "billing|finance", "railway-usage": "billing|finance", settings: "settings", design: "settings", install: "developer", payments: "settings", locations: "settings", checkout: "settings", "payment-rules": "settings",
  products: "open",
  promotions: "offers", "to-ship": "orders", profit: "ads",
  catalog: "products", collections: "products", inventory: "products", media: "products", themes: "online_store", editor: "online_store",
  pages: "online_store", website: "settings", integrations: "developer", drafts: "orders", calls: "confirm|abandoned_calls|ofd_calls", revive: "confirm|orders", "address-request": "confirm|orders", "wai-training": "settings",
  mail: "inbox|ofd_calls|settings",
  live: "analytics", "team-report": "team|analytics", shopify: "settings", files: "products", menus: "online_store",
};

function needFor(scope: Scope, path: string): Need {
  const p = path.replace(/\/+$/, "") || "/";
  if (p === "/dashboard" || p === "/dashboard/account" || p === "/dashboard/security" || p === "/dashboard/select") return "open";
  if (p === "/dashboard/team") return "team";
  const store = p.match(/^\/dashboard\/stores\/(\d+)(?:\/([^/]+))?/) ?? p.match(/^\/store\/([a-z0-9-]+)(?:\/([^/]+))?/);

  if (scope === "platform") {
    if (p.startsWith("/dashboard/leads")) return "leads";
    if (p.startsWith("/dashboard/support")) return "support";
    if (p.startsWith("/dashboard/marketing")) return "marketing";
    if (p.startsWith("/dashboard/clients") || p.startsWith("/dashboard/owners") || p.startsWith("/dashboard/wa-verify") || p.startsWith("/dashboard/store-doc")) return "clients";
    if (p.startsWith("/dashboard/wallets") || p.startsWith("/dashboard/wallet/") || (store && store[2] === "wallet")) return "billing";
    if (p.startsWith("/dashboard/dropship")) return "fulfilment";
    if (store || p.startsWith("/dashboard/stores") || p.startsWith("/dashboard/connect-requests") || p.startsWith("/dashboard/orders") || p === "/dashboard/ads" || p === "/dashboard/compare") return "stores";
    return null;
  }

  if (p === "/dashboard/stores" || p.startsWith("/dashboard/support")) return "open";
  if (p === "/dashboard/stores/new" || p.startsWith("/dashboard/store-doc")) return "settings";
  if (p.startsWith("/dashboard/orders")) return "orders";
  if (p === "/dashboard/calls") return "confirm|abandoned_calls|ofd_calls"; // Order confirmation, all stores
  if (p.startsWith("/dashboard/my-pay")) return "open"; // own pay, breaks and leave
  if (p === "/dashboard/app-settings") return "open"; // own notification sounds
  if (p === "/dashboard/attendance") return "team";
  if (p === "/dashboard/stock" || p.startsWith("/dashboard/stock/bill/")) return "stock|finance"; // Accounts view: read only (purchases and bills for the CA)
  if (p === "/dashboard/ads" || p === "/dashboard/compare") return "ads";
  if (p.startsWith("/dashboard/wallet/")) return "billing";
  if (store) return store[2] ? STORE_SECTION[store[2]] ?? null : "open";
  return null;
}

/** Whether a team member with these permissions may open this dashboard path. `write` = a save or change (not a page view):
 *  view-only permissions (Accounts view) never count for those. */
export function memberMayOpen(scope: Scope, perms: string[], path: string, write = false) {
  const need = needFor(scope, path);
  if (need === "open") return true;
  if (need == null) return false;
  const have = effectivePerms(scope, perms).filter((p) => !write || !VIEW_ONLY.includes(p));
  return need.split("|").some((p) => have.includes(p)); // "a|b" = either permission
}


/** Team logins that celebrate every delivery of their stores, not only the orders they confirmed:
 *  store managers / administrators, and the out-for-delivery person (every delivery is their work). */
export const ALL_DELIVERIES_PERMS = ["settings", "team", "ofd_calls"];
export const seesAllDeliveries = (perms: string[]) => ALL_DELIVERIES_PERMS.some((p) => perms.includes(p));
