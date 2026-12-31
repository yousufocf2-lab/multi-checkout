import type { PaymentMethodsSettings } from "~/lib/payment-methods";
import {
  customType,
  bigint,
  date,
  boolean,
  integer,
  jsonb,
  pgTable,
  serial,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  index,
  primaryKey,
  real,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { CheckoutTheme } from "~/lib/theme";
import type { KycData, KycStatus } from "~/lib/kyc";
import type { RtoShieldSettings, ShipStatus } from "~/lib/rto-shield";
import type { Attribution } from "~/lib/attribution";

/** A product reference saved with rules / coupons / upsells (for display + matching). */
export type ProductRef = { id: string; title: string; image: string | null };

/** Store owners who log in to the dashboard. The super admin logs in via env vars. */
export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  email: text("email").unique(), // lowercase; null when the owner signed up with a mobile number
  phone: text("phone").unique(), // 10 digits; null when the owner signed up with email
  sessionsFrom: timestamp("sessions_from", { withTimezone: true }), // logins started before this are over (password changed)
  signupWith: text("signup_with").notNull().default("email"), // email | phone (that field can't be edited)
  name: text("name").notNull(), // brand name at signup
  passwordHash: text("password_hash"), // null for OTP-only accounts
  kyc: jsonb("kyc").$type<KycData>().notNull().default({}),
  kycStatus: text("kyc_status").$type<KycStatus>().notNull().default("pending"),
  kycSubmittedAt: timestamp("kyc_submitted_at", { withTimezone: true }),
  active: boolean("active").notNull().default(true),
  attribution: jsonb("attribution").$type<Attribution>(), // where the signup came from (Growpefy's own marketing)
  signup: jsonb("signup").$type<SignupProfile>(), // answers from the signup form (websites, ads, goals, urgency)
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** What a new owner told us at signup. */
export type SignupProfile = {
  /** What they sell, picked at signup (decides the store type). */
  industry?: BusinessType;
  websites?: { url: string; platform: "shopify" | "woocommerce" | "other"; other?: string }[];
  adChannels?: ("meta" | "google" | "other")[];
  adOther?: string;
  goals?: string[];
  goalOther?: string;
  urgency?: "immediate" | "high" | "medium" | "low";
};

/**
 * Team logins. scope "platform" = Growpefy staff (super admin's team);
 * scope "owner" = a store owner's employee (ownerId). Each sees only what its permissions allow.
 */
export const teamMembers = pgTable(
  "team_members",
  {
    id: serial("id").primaryKey(),
    scope: text("scope").$type<"platform" | "owner">().notNull(),
    ownerId: integer("owner_id").references((): AnyPgColumn => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    login: text("login").notNull().unique(), // lowercase email or 10-digit mobile
    passwordHash: text("password_hash").notNull(),
    role: text("role").notNull().default("custom"), // preset the permissions came from (label only)
    perms: jsonb("perms").$type<string[]>().notNull().default([]),
    storeIds: jsonb("store_ids").$type<number[] | null>(), // owner scope: null = all the owner's stores
    /** A CA login the super admin made: storeIds may belong to different owners (Accounts view, read only) */
    anyOwner: boolean("any_owner").notNull().default(false),
    // "collaborator" = someone outside the business (agency, freelancer) let in through a request code; can expire
    kind: text("kind").$type<"staff" | "collaborator">().notNull().default("staff"),
    company: text("company"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    active: boolean("active").notNull().default(true),
    createdBy: text("created_by"),
    salaryPaise: integer("salary_paise"), // monthly, for P&L and the member's own dashboard
    incentivePaise: integer("incentive_paise"), // monthly incentive (rules come later)
    // Order confirmation: only orders with these products (comma-separated words from the product title); null = all products
    callProducts: text("call_products"),
    joinedOn: date("joined_on", { mode: "string" }), // salary counts from this day
    shiftStart: text("shift_start"), // "10:00": coming in later than this (+10 min) shows a late warning (pay is never cut)
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
    sessionsFrom: timestamp("sessions_from", { withTimezone: true }), // logins started before this are over (new password set by the owner)
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("team_members_owner_idx").on(t.scope, t.ownerId)],
);

/** OTPs for store owner signup / login (hashed). */
/**
 * Passkeys: log in to the dashboard with Face ID / fingerprint / screen lock (WebAuthn).
 * kind + refId = who it logs in as: "admin" (super admin, refId 0), "user" (store owner), "member" (team login).
 */
export const passkeys = pgTable(
  "passkeys",
  {
    id: serial("id").primaryKey(),
    credentialId: text("credential_id").notNull(), // base64url
    publicKey: text("public_key").notNull(), // base64url (COSE)
    counter: bigint("counter", { mode: "number" }).notNull().default(0),
    transports: jsonb("transports").$type<string[]>(),
    kind: text("kind").$type<"admin" | "user" | "member">().notNull(),
    refId: integer("ref_id").notNull(),
    device: text("device").notNull().default(""), // "iPhone · Safari" etc., from the browser that added it
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("passkeys_credential_idx").on(t.credentialId), index("passkeys_owner_idx").on(t.kind, t.refId)],
);

export const ownerOtps = pgTable(
  "owner_otps",
  {
    id: text("id").primaryKey(),
    channel: text("channel").notNull(), // phone | email
    target: text("target").notNull(), // 10-digit phone or lowercase email
    purpose: text("purpose").notNull(), // signup | login
    codeHash: text("code_hash").notNull(),
    attempts: integer("attempts").notNull().default(0),
    ip: text("ip"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("owner_otps_target_idx").on(t.target, t.createdAt)],
);

/** WhatsApp inbox: one conversation per store + customer number. Only numbers Growpefy messaged for an order. */
/**
 * Wai's training: what the team taught it. From a correction in the inbox ("Wai said X, it should say Y"),
 * written by hand, or learnt from a team member's reply (those wait for approval unless the owner wrote them).
 * storeIds null = every store of the owner.
 */
export const waiLessons = pgTable("wai_lessons", {
  id: serial("id").primaryKey(),
  ownerId: integer("owner_id").notNull(),
  storeIds: jsonb("store_ids").$type<number[] | null>(),
  question: text("question").notNull().default(""),
  wrong: text("wrong").notNull().default(""),
  answer: text("answer").notNull(),
  source: text("source").notNull().default("manual"), // correction | manual | team
  status: text("status").notNull().default("active"), // active | pending | off
  createdBy: text("created_by"),
  convId: integer("conv_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("wai_lessons_owner_idx").on(t.ownerId, t.status)]);
export type WaiLesson = typeof waiLessons.$inferSelect;

/**
 * A customer's delivery complaint on WhatsApp (rider didn't call, not delivered, fake NDR, wants it today…), caught by Wai
 * and sent to whoever does delivery-day work on the store (else an administrator, else the owner). Comes with a ready
 * courier ticket in English. Not acted on within 30 working minutes: goes up to the owner.
 */
export const deliveryIssues = pgTable("delivery_issues", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull(),
  orderId: text("order_id").notNull(),
  convId: integer("conv_id"),
  memberId: integer("member_id"), // null = the store owner
  kind: text("kind").notNull().default("other"),
  summary: text("summary").notNull().default(""),
  wants: text("wants").notNull().default(""),
  angry: boolean("angry").notNull().default(false),
  ticket: jsonb("ticket").$type<string[]>().notNull().default([]),
  status: text("status").notNull().default("open"), // open | ticket | done
  dueAt: timestamp("due_at", { withTimezone: true }),
  ticketAt: timestamp("ticket_at", { withTimezone: true }),
  ticketBy: text("ticket_by"),
  escalatedAt: timestamp("escalated_at", { withTimezone: true }),
  doneAt: timestamp("done_at", { withTimezone: true }),
  doneBy: text("done_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("delivery_issues_store_idx").on(t.storeId, t.status)]);
export type DeliveryIssue = typeof deliveryIssues.$inferSelect;

export const waConversations = pgTable(
  "wa_conversations",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    phone: text("phone").notNull(), // 10 digits
    name: text("name").notNull().default(""),
    lastInboundAt: timestamp("last_inbound_at", { withTimezone: true }), // last customer message: opens the 24-hour window
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }).notNull().defaultNow(),
    unread: integer("unread").notNull().default(0),
    line: text("line").notNull().default("growpefy"), // number the customer last wrote to: growpefy | own (the store's own WhatsApp)
    ai: jsonb("ai").$type<ConvAi>(), // Wai on WhatsApp: handed to a person (Wai stops replying until they mark it done)
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("wa_conv_store_phone_idx").on(t.storeId, t.phone), index("wa_conv_phone_idx").on(t.phone, t.lastMessageAt)],
);

export const waMessages = pgTable(
  "wa_messages",
  {
    id: serial("id").primaryKey(),
    conversationId: integer("conversation_id").notNull().references(() => waConversations.id, { onDelete: "cascade" }),
    storeId: integer("store_id").notNull(),
    direction: text("direction").notNull(), // in | out
    kind: text("kind").notNull(), // template | text | button | auto | followup | media
    body: text("body").notNull(),
    waMessageId: text("wa_message_id"),
    status: text("status"), // sent | delivered | read | failed
    /** Why WhatsApp didn't deliver it (Meta's code and reason) */
    error: text("error"),
    orderId: text("order_id"),
    sentBy: text("sent_by"),
    chargedPaise: integer("charged_paise").notNull().default(0),
    /** A photo / voice note / video / document the customer sent: Meta's media id (fetched when someone opens it). */
    media: jsonb("media").$type<WaMedia>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("wa_msg_conv_idx").on(t.conversationId, t.createdAt), index("wa_msg_wamid_idx").on(t.waMessageId)],
);

/**
 * Growpefy's own WhatsApp inbox (super admin): leads, signups and anyone else who messages Growpefy's number,
 * plus what Growpefy sent them (welcome messages, payment entries, replies). Store order chats stay in wa_conversations.
 */
export const adminWaConversations = pgTable(
  "admin_wa_conversations",
  {
    id: serial("id").primaryKey(),
    phone: text("phone").notNull(), // 10 digits
    name: text("name").notNull().default(""),
    lastInboundAt: timestamp("last_inbound_at", { withTimezone: true }),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }).notNull().defaultNow(),
    unread: integer("unread").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("admin_wa_conv_phone_idx").on(t.phone), index("admin_wa_conv_last_idx").on(t.lastMessageAt)],
);

export const adminWaMessages = pgTable(
  "admin_wa_messages",
  {
    id: serial("id").primaryKey(),
    conversationId: integer("conversation_id").notNull().references(() => adminWaConversations.id, { onDelete: "cascade" }),
    direction: text("direction").notNull(), // in | out
    kind: text("kind").notNull(), // template | text | button | auto | followup | media
    body: text("body").notNull(),
    waMessageId: text("wa_message_id"),
    status: text("status"), // sent | delivered | read | failed
    sentBy: text("sent_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("admin_wa_msg_conv_idx").on(t.conversationId, t.createdAt), index("admin_wa_msg_wamid_idx").on(t.waMessageId)],
);

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

/** KYC documents (PAN card, GST certificate…) uploaded by store owners. Kept in the database, max 5 MB each. */
export const kycDocuments = pgTable(
  "kyc_documents",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(), // pan | gst | other
    filename: text("filename").notNull(),
    mime: text("mime").notNull(),
    size: integer("size").notNull(),
    data: bytea("data").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("kyc_documents_user_kind_idx").on(t.userId, t.kind)],
);

/** One row per connected Shopify store. */
export type FieldRule = "required" | "optional" | "hidden";
export type AccountSettings = {
  enabled: boolean;
  name: "full" | "first" | "none"; nameRequired: boolean;
  phone: FieldRule; phoneVerify: boolean;
  email: FieldRule; emailVerify: boolean;
  address: FieldRule; addressLine2: boolean; landmark: boolean;
};

export const stores = pgTable("stores", {
    aiSettings: jsonb("ai_settings").$type<AiSettings>().notNull().default({}), // Wai: on/off and question limits (super admin)
  id: serial("id").primaryKey(),
  ownerId: integer("owner_id").references((): AnyPgColumn => users.id, { onDelete: "set null" }),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  platform: text("platform").$type<"shopify" | "woocommerce" | "growpefy">().notNull().default("shopify"), // growpefy = Growpefy Store (own website)
  shopDomain: text("shop_domain").notNull(), // xyz.myshopify.com (WooCommerce: the site's host)
  // Super admin PIN (4 or 6 digits) the Growpefy admin must enter to open this store; OTP to the recovery contact if forgotten
  adminPinHash: text("admin_pin_hash"),
  adminPinLen: smallint("admin_pin_len"),
  adminPinContact: text("admin_pin_contact"),
  adminPinSetAt: timestamp("admin_pin_set_at", { withTimezone: true }),
  shopifyShop: text("shopify_shop"), // Growpefy store: a Shopify store connected only to read products and customers
  storefrontUrl: text("storefront_url").notNull(), // https://brand.com
  checkoutDomain: text("checkout_domain").unique(), // e.g. checkout.brand.com (CNAME -> Railway)
  // Shopify auth: either a static Admin API token (shpat_...) or client id + secret
  adminToken: text("admin_token"),
  clientId: text("client_id"),
  clientSecret: text("client_secret"),
  apiVersion: text("api_version").notNull().default("2025-07"),
  // One-click connect: the owner asks for credentials, Growpefy's team makes the Shopify app and saves its install link
  connectStatus: text("connect_status").$type<"requested" | "ready">(), // null once connected (or for stores added the old way)
  connectRequestedAt: timestamp("connect_requested_at", { withTimezone: true }),
  connectReadyAt: timestamp("connect_ready_at", { withTimezone: true }),
  installUrl: text("install_url"), // Shopify's custom-distribution install link for this store's app
  // WooCommerce: shared secret for the Growpefy plugin (signs every request both ways)
  wooSecret: text("woo_secret"),
  // Branding
  logoUrl: text("logo_url"),
  filesSyncedAt: timestamp("files_synced_at", { withTimezone: true }), // Files library filled from the media bucket once
  autoShip: boolean("auto_ship").notNull().default(true), // website orders go to the courier on their own; off = ship by hand from Orders
  shipRule: jsonb("ship_rule").$type<import("~/lib/ship-rule").ShipRule>(), // when orders go to the courier on their own (null = from autoShip + WhatsApp settings)
  callRr: integer("call_rr").notNull().default(0), // round-robin pointer for the calling team
  primaryColor: text("primary_color").notNull().default("#111827"),
  supportPhone: text("support_phone"),
  theme: jsonb("theme").$type<Partial<CheckoutTheme>>().notNull().default({}), // checkout design, see lib/theme.ts
  // Discounts (whole percentages)
  prepaidDiscountPct: integer("prepaid_discount_pct").notNull().default(70),
  codDiscountPct: integer("cod_discount_pct").notNull().default(10),
  codEnabled: boolean("cod_enabled").notNull().default(true),
  codCooldownHours: integer("cod_cooldown_hours").notNull().default(6), // 1 .. 8760
  codBlockAfterPrepaid: boolean("cod_block_after_prepaid").notNull().default(true),
  // Payment methods tab: Prepaid / COD / Partial COD on/off, discount or fee, coupons, show rules (lib/payment-methods.ts)
  paymentMethods: jsonb("payment_methods").$type<Partial<PaymentMethodsSettings>>().notNull().default({}),
  // RTO Suite
  codCooldownEnabled: boolean("cod_cooldown_enabled").notNull().default(true),
  otpEnabled: boolean("otp_enabled").notNull().default(false),
  otpPrepaid: boolean("otp_prepaid").notNull().default(false),
  otpCod: boolean("otp_cod").notNull().default(true),
  otpTiming: text("otp_timing").notNull().default("end"), // start (right after the mobile number) | end (before placing the order)
  blockEnabled: boolean("block_enabled").notNull().default(false),
  blockCodOnly: boolean("block_cod_only").notNull().default(true), // true: blocked customers lose COD only; false: can't order at all
  confirmEnabled: boolean("confirm_enabled").notNull().default(false),
  confirmWhatsapp: boolean("confirm_whatsapp").notNull().default(true),
  confirmWaPrepaid: boolean("confirm_wa_prepaid").notNull().default(true),
  confirmWaCod: boolean("confirm_wa_cod").notNull().default(true),
  confirmCall: boolean("confirm_call").notNull().default(false), // unlocks after 100 orders
  confirmAutoCancel: boolean("confirm_auto_cancel").notNull().default(false), // cancel COD orders in Shopify when the customer taps Cancel
  // RTO Shield: COD / order blocks from shipment history (unlocks when a courier is connected)
  rtoShield: jsonb("rto_shield").$type<Partial<RtoShieldSettings>>().notNull().default({}),
  // RTO Suite: a new order cancels the same number's older COD order that hasn't shipped
  reorderCancel: boolean("reorder_cancel").notNull().default(false),
  // COD only on a customer's first order: any earlier order (here, on its old website or the store it sends orders to) → prepaid only
  codFirstOnly: boolean("cod_first_only").notNull().default(false),
  // Checkout upsell ("You may also like")
  upsellEnabled: boolean("upsell_enabled").notNull().default(true),
  upsellProducts: jsonb("upsell_products").$type<ProductRef[]>().notNull().default([]),
  // Mix & Match deal: any `mixBuyQty` items in the cart → `mixFreeQty` of them free (cheapest or priciest)
  mixEnabled: boolean("mix_enabled").notNull().default(false),
  mixBuyQty: integer("mix_buy_qty").notNull().default(3), // min 2
  mixFreeQty: integer("mix_free_qty").notNull().default(1), // 1 .. mixBuyQty-1
  mixFreeWhich: text("mix_free_which").notNull().default("low"), // low | high
  mixTitle: text("mix_title"), // shown at checkout; default "Buy 3, Get 2 Free"
  mixKeepPrepaid: boolean("mix_keep_prepaid").notNull().default(true), // keep online payment discount when the deal applies
  mixKeepCod: boolean("mix_keep_cod").notNull().default(true), // keep COD discount when the deal applies
  // Per payment method: mixFreeQty / mixFreeWhich are for online payment, these for COD
  mixPrepaidOn: boolean("mix_prepaid_on").notNull().default(true),
  mixCodOn: boolean("mix_cod_on").notNull().default(true),
  mixCodFreeQty: integer("mix_cod_free_qty").notNull().default(1),
  mixCodFreeWhich: text("mix_cod_free_which").notNull().default("low"), // low | high
  // PayU
  payuKey: text("payu_key"),
  payuSalt: text("payu_salt"),
  payuMode: text("payu_mode").notNull().default("test"), // test | live
  payuViaStorefront: boolean("payu_via_storefront").notNull().default(false), // open PayU from the store's own website (Shopify App Proxy)
  // Take online payments through another store's website (its Shopify App Proxy): payment page and return URL on that domain
  /** Super admin: COD orders on this store's checkout are created on this other store instead (customer never sees it). */
  ordersTo: integer("orders_to"),
  billingOverride: jsonb("billing_override").$type<BillingOverride>(),
  ordersToTag: text("orders_to_tag"),
  /** Only orders with one of these products go (empty = every order). "cibermoda smartwatch" = every word in a title. */
  ordersToProducts: jsonb("orders_to_products").$type<string[]>().notNull().default([]),
  payViaStoreId: integer("pay_via_store_id"),
  // Online payment gateways in priority order (max 3): primary, then backups. Secrets live in creds.
  gateways: jsonb("gateways").$type<StoreGateway[]>().notNull().default([]),
  // Meta (Facebook) ads
  metaAdAccountId: text("meta_ad_account_id"), // digits only, without act_
  metaAccessToken: text("meta_access_token"), // System User token: ads_read (+ ads_management for CAPI)
  metaPixelId: text("meta_pixel_id"),
  metaCapiToken: text("meta_capi_token"), // optional; falls back to metaAccessToken
  metaApiVersion: text("meta_api_version").notNull().default("v23.0"),
  metaFireCodPurchase: boolean("meta_fire_cod_purchase").notNull().default(true),
  metaDelivered: boolean("meta_delivered").notNull().default(false), // "Delivered" event to the pixel when the courier delivers
  // Facebook & Instagram catalog (Growpefy Store products): only changed products are sent to Meta
  metaCatalogId: text("meta_catalog_id"),
  metaCatalogOn: boolean("meta_catalog_on").notNull().default(false),
  metaCatalogSyncedAt: timestamp("meta_catalog_synced_at", { withTimezone: true }),
  metaCatalogError: text("meta_catalog_error"),
  metaCatalogCount: integer("meta_catalog_count").notNull().default(0),
  // Customer accounts on the store's website: what to ask for and how to verify (see app/lib/customer-accounts.ts)
  accountSettings: jsonb("account_settings").$type<AccountSettings>(),
  // Settings → Widgets (reviews…), see app/lib/widgets.ts
  widgetSettings: jsonb("widget_settings").$type<Record<string, unknown>>().notNull().default({}),
  // Google Ads: connected with "Connect Google" (OAuth). Refresh token never leaves the server.
  googleAdsCustomerId: text("google_ads_customer_id"), // digits only, e.g. 1234567890
  googleLoginCustomerId: text("google_login_customer_id"), // manager (MCC) account the store reaches it through, if any
  googleRefreshToken: text("google_refresh_token"),
  googleAccountEmail: text("google_account_email"), // the Google login that connected it
  googleConversionAction: text("google_conversion_action"), // customers/{id}/conversionActions/{id}: server-side purchase uploads
  googleConversionActionName: text("google_conversion_action_name"),
  googleTagId: text("google_tag_id"), // AW-123456789: browser purchase tag on the thank-you page
  googleTagLabel: text("google_tag_label"),
  googleFireCod: boolean("google_fire_cod").notNull().default(true),
  // WhatsApp from Growpefy's number (order confirmation, inbox, abandoned cart) only after admin verifies the store
  waVerify: jsonb("wa_verify").$type<WaVerify>().notNull().default({}),
  waOwn: jsonb("wa_own").$type<WaOwn>().notNull().default({}), // the store's own WhatsApp Business number (Meta Cloud API)
  // Abandoned checkout recovery on WhatsApp: store picks 1-2 messages and when they go
  recovery: jsonb("recovery").$type<RecoverySettings>().notNull().default({}),
  // Open checkout as a popup over the store (full screen on phones); falls back to a page redirect
  popupCheckout: boolean("popup_checkout").notNull().default(true),
  // Open the checkout on the store's own domain (https://<store>/apps/growpefy/c/...) when its App Proxy works
  proxyCheckout: boolean("proxy_checkout").notNull().default(true),
  // Dropshipping (super admin only, never shown to the store): Shipnex ships prepaid orders, the wallet pays
  dropshipEnabled: boolean("dropship_enabled").notNull().default(false),
  dropship: jsonb("dropship").$type<StoreDropship>().notNull().default({}),
  profitEnabled: boolean("profit_enabled").notNull().default(false),
  profitShareBps: integer("profit_share_bps").notNull().default(5000), // Growpefy's share for non-dropshipping partnership stores
  profitEnabledAt: timestamp("profit_enabled_at", { withTimezone: true }),
  // Partnership start (YYYY-MM-DD, IST). Can be in the past: profit, settlements and Shopify orders count from here.
  profitStartDate: text("profit_start_date"),
  profitSettledFrom: text("profit_settled_from"), // PayU settlements are fetched for every day from this date (YYYY-MM-DD)
  // Growpefy Store (own storefront platform): what the business sells and where
  businessType: text("business_type").$type<BusinessType>().notNull().default("store"),
  usageBilling: boolean("usage_billing").notNull().default(false), // super admin: show "Railway Usage" (hosting bill) to this store
  restaurant: jsonb("restaurant").$type<import("~/lib/restaurant").RestaurantSettings>().notNull().default({}), // restaurant / cloud kitchen settings (businessType = restaurant)
  storefrontEnabled: boolean("storefront_enabled").notNull().default(false),
  // Own website domain (www.brand.com) and the DNS target Railway gave for it (CNAME); status: pending | live
  storefrontDomain: text("storefront_domain").unique(),
  storefrontDnsTarget: text("storefront_dns_target"),
  // Custom integration: every new order is POSTed to this URL, signed with the secret (X-Growpefy-Signature)
  orderWebhookUrl: text("order_webhook_url"),
  orderWebhookSecret: text("order_webhook_secret"),
  storefrontDomainStatus: text("storefront_domain_status").$type<"requested" | "dns" | "live">(),
  country: text("country").notNull().default("IN"),
  currency: text("currency").notNull().default("INR"),
  // Store profile: legal business details (invoices, taxes), public contact and defaults
  business: jsonb("business").$type<BusinessProfile>(),
  contactEmail: text("contact_email"),
  timezone: text("timezone").notNull().default("Asia/Kolkata"),
  unitSystem: text("unit_system").$type<"metric" | "imperial">().notNull().default("metric"),
  weightUnit: text("weight_unit").$type<"kg" | "g" | "lb" | "oz">().notNull().default("kg"),
  package: jsonb("package").$type<PackageSize>(), // default parcel size + pickup pincode for courier rates
  pnl: jsonb("pnl").$type<PnlSettings>(),
  /** Website assistant: a chat on the store's website that answers and can place COD orders (super admin turns it on). */
  siteBot: boolean("site_bot").notNull().default(false),
  /** Super admin turned the Mail inbox on for this store (it then connects its own mailbox). */
  mailEnabled: boolean("mail_enabled").notNull().default(false),
  /** The store's own mailbox (IMAP + SMTP), its password sealed; and where NDR escalations go. */
  mailbox: jsonb("mailbox").$type<Mailbox>(),
  waAi: jsonb("wa_ai").$type<WaAi>(), // Wai replies to customers on the store's own WhatsApp number
  callHook: jsonb("call_hook").$type<CallHook>(), // Superfone pushes call logs to /webhooks/call-logs/<token>
  // Order IDs on Growpefy Store orders: prefix + number + suffix. Numbers start at orderStart (1001); orderSeq is the last one used.
  orderPrefix: text("order_prefix").notNull().default(""),
  orderSuffix: text("order_suffix").notNull().default(""),
  orderStart: integer("order_start").notNull().default(1001),
  orderSeq: integer("order_seq"),
  ofdRr: integer("ofd_rr").notNull().default(0), // round-robin pointer for out-for-delivery calls
  abandonRr: integer("abandon_rr").notNull().default(0), // round-robin pointer for abandoned checkout calls
  labelConfig: jsonb("label_config").$type<Partial<import("~/lib/label-config").LabelConfig>>(), // shipping label design
  // Collaborators: people outside the business ask for access with this code (regenerate to stop old requests)
  collabCode: text("collab_code"),
  collabOpen: boolean("collab_open").notNull().default(true),
  // Smart Checkout: OTP, payment-method discounts and fees, Partial COD and method-specific offers. Off = standard checkout.
  smartCheckout: boolean("smart_checkout").notNull().default(false),
  smartActivatedAt: timestamp("smart_activated_at", { withTimezone: true }),
  smartConsent: jsonb("smart_consent").$type<SmartConsent>(),
  // Checkout fields (email / landmark: hidden, optional or required) and tipping
  checkoutRules: jsonb("checkout_rules").$type<CheckoutRules>(),
  tipping: jsonb("tipping").$type<TippingSettings>(),
  // Setup guide steps the owner ticked off by hand (home page)
  setupDone: jsonb("setup_done").$type<string[]>().notNull().default([]),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type SmartConsent = { by: string; at: string; ip?: string | null; terms: string; auto?: boolean; deactivatedBy?: string; deactivatedAt?: string };
export type FieldMode = "hidden" | "optional" | "required";
export type CheckoutRules = { email?: FieldMode; landmark?: FieldMode; orderNote?: boolean };
export type TippingSettings = { on?: boolean; presets?: number[]; custom?: boolean; label?: string };
export type EntityType = "individual" | "sole_proprietorship" | "partnership" | "llp" | "private_limited" | "public_limited" | "trust_society" | "other";
export type PostalAddress = { line1?: string; line2?: string; city?: string; state?: string; pincode?: string; country?: string };
export type BusinessProfile = {
  type?: EntityType; legalName?: string; gstin?: string; pan?: string; phone?: string; email?: string; address?: PostalAddress;
};

/** Warehouses, shops and other places a store keeps stock or ships from. */
export const storeLocations = pgTable(
  "store_locations",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").notNull().references((): AnyPgColumn => stores.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind").$type<"warehouse" | "shop" | "office" | "partner">().notNull().default("warehouse"),
    address: jsonb("address").$type<PostalAddress>().notNull().default({}),
    phone: text("phone"),
    fulfilsOnline: boolean("fulfils_online").notNull().default(true),
    pickup: boolean("pickup").notNull().default(false),
    isDefault: boolean("is_default").notNull().default(false),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("store_locations_store_idx").on(t.storeId)],
);
export type StoreLocation = typeof storeLocations.$inferSelect;

/** A store's own WhatsApp Business number on Meta's Cloud API. The token and app secret never go to the browser. */
export type WaOwn = {
  phoneNumberId?: string; wabaId?: string; token?: string; appSecret?: string; verifyToken?: string;
  displayPhone?: string; verifiedName?: string; quality?: string; connectedAt?: string; lastWebhookAt?: string;
  followupTemplate?: string; followupLang?: string;
  alerts?: WaAlertConfig;
  /** Messages failing on this number: since when, last time the owner was told, Meta's code (see wa-down.server.ts) */
  downAt?: string; downAlertAt?: string; downCode?: number;
};

export type WaVerifyStatus = "requested" | "submitted" | "approved" | "rejected" | "paused";
/** Store verification for WhatsApp messages. No status = not started. */
export type WaVerify = {
  status?: WaVerifyStatus; videoUrl?: string; storeNote?: string; adminNote?: string;
  submittedAt?: string; decidedAt?: string; decidedBy?: string;
};
/** Abandoned checkout WhatsApp: delays in minutes after the customer left (1 or 2 messages). */
export type RecoverySettings = { on?: boolean; delays?: number[] };

/** Files a store sends for verification (stock photos, invoices, licences…). */
export const storeDocuments = pgTable(
  "store_documents",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").notNull().references((): AnyPgColumn => stores.id, { onDelete: "cascade" }),
    purpose: text("purpose").notNull().default("wa_verify"),
    filename: text("filename").notNull(),
    mime: text("mime").notNull(),
    size: integer("size").notNull(),
    data: bytea("data").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("store_documents_store_idx").on(t.storeId, t.purpose)],
);

/** One payment gateway connected to a store. */
export type StoreGateway = { id: string; mode: "test" | "live"; on: boolean; creds: Record<string, string> };
/** One try at paying an order (each try has its own transaction id at the gateway). */
export type PayAttempt = { g: string; txn: string; ref?: string | null; at: string; /** upi://pay link (UPI app buttons) */ link?: string };

/** Per-store dropshipping options. Prices are paise, keyed by the 9-character SKU. */
export type StoreDropship = {
  rtoPaise?: number | null; prices?: Record<string, number>; enabledAt?: string;
  /** Orders from the store's own Shopify checkout are charged from this moment on (set the first time we look). */
  nativeFrom?: string;
};

/** Dropshipping price list (default for every store). Orders match on the first 9 characters of the SKU. */
export const dropshipSkus = pgTable("dropship_skus", {
  sku: text("sku").primaryKey(),
  name: text("name").notNull(),
  pricePaise: integer("price_paise").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type DropshipLine = { sku: string | null; title: string; quantity: number; unitPaise: number | null };

/**
 * One row per prepaid order on a dropshipping store.
 * charged → fulfilled (marked in Shopify 8 h later) → rto; or cancelled (refund by timing).
 */
export const dropshipOrders = pgTable(
  "dropship_orders",
  {
    // Growpefy order id, or "SH<shopify id>" for an order from the store's own Shopify checkout
    orderId: text("order_id").primaryKey(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    source: text("source").$type<"growpefy" | "shopify">().notNull().default("growpefy"),
    shopifyOrderId: text("shopify_order_id"), // Shopify checkout orders (Growpefy orders keep it on the order)
    orderName: text("order_name"), // #1234
    city: text("city"),
    pincode: text("pincode"),
    totalPaise: integer("total_paise"),
    status: text("status").notNull().default("charged"), // charged | fulfilled | cancelled | rto
    zone: text("zone").notNull(), // A..E
    lines: jsonb("lines").$type<DropshipLine[]>().notNull(),
    productPaise: integer("product_paise").notNull(),
    shippingPaise: integer("shipping_paise").notNull(),
    packingPaise: integer("packing_paise").notNull().default(0),
    rtoPaise: integer("rto_paise"),
    refundPaise: integer("refund_paise").notNull().default(0),
    missingSkus: jsonb("missing_skus").$type<string[]>().notNull().default([]),
    alertSeen: boolean("alert_seen").notNull().default(false),
    trackingNumber: text("tracking_number").unique(),
    fulfilAfter: timestamp("fulfil_after", { withTimezone: true }).notNull(),
    fulfilledAt: timestamp("fulfilled_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    rtoAt: timestamp("rto_at", { withTimezone: true }),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("dropship_orders_status_idx").on(t.status, t.fulfilAfter), index("dropship_orders_store_idx").on(t.storeId, t.createdAt)],
);

/** PayU settlement batches cached for cash-basis profit reporting. */
export const profitSettlements = pgTable(
  "profit_settlements",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    settlementId: text("settlement_id").notNull(),
    settlementDate: text("settlement_date").notNull(), // PayU's settlement date in YYYY-MM-DD
    settlementAmount: integer("settlement_amount").notNull(), // paise, actual bank remittance
    utrNumber: text("utr_number"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("profit_settlements_store_id_unique").on(t.storeId, t.settlementId), index("profit_settlements_store_date_idx").on(t.storeId, t.settlementDate)],
);

/**
 * Orders placed on the store's own Shopify checkout (not Growpefy's), copied from Shopify for stores with the
 * profit dashboard on. They count in the profit report and the store's Overview.
 */
export const shopifyNativeOrders = pgTable(
  "shopify_native_orders",
  {
    id: text("id").primaryKey(), // Shopify order id (numeric part of the gid)
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    name: text("name").notNull(), // #1234
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    totalPaise: integer("total_paise").notNull(), // current total (after refunds/edits)
    prepaid: boolean("prepaid").notNull(), // paid online (else COD / pending)
    financialStatus: text("financial_status"),
    gateway: text("gateway"),
    cancelled: boolean("cancelled").notNull().default(false),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("shopify_native_orders_store_created_idx").on(t.storeId, t.createdAt)],
);

/** Two-party-confirmed manual payments against Growpefy's accrued profit share. */
export const profitPayments = pgTable(
  "profit_payments",
  {
    id: text("id").primaryKey(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    amountPaise: integer("amount_paise").notNull(),
    // to_growpefy = the store paid Growpefy its share; to_store = Growpefy gave the store money (advance / loan)
    direction: text("direction").notNull().default("to_growpefy"),
    paymentDate: text("payment_date").notNull(), // date the transfer was made
    note: text("note"),
    createdByRole: text("created_by_role").notNull(), // admin | owner
    createdBy: text("created_by").notNull(),
    confirmRole: text("confirm_role").notNull(), // other party must confirm
    status: text("status").notNull().default("pending"), // pending | confirmed | rejected | expired
    waPhone: text("wa_phone"), // the 10-digit number the WhatsApp (I accept / I reject) went to; only it can answer
    respondedVia: text("responded_via"), // whatsapp | code
    otpHash: text("otp_hash"),
    otpExpiresAt: timestamp("otp_expires_at", { withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
    confirmedBy: text("confirmed_by"),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("profit_payments_store_date_idx").on(t.storeId, t.paymentDate), index("profit_payments_store_status_idx").on(t.storeId, t.status)],
);

/** RTO Suite block list: one row per blocked phone / email / pincode / city / state / country (values normalised). */
export const blockedCustomers = pgTable(
  "blocked_customers",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(), // phone | email | pincode | city | state | country
    value: text("value").notNull(),
    source: text("source").notNull().default("manual"), // manual | csv
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    uniq: uniqueIndex("blocked_customers_uniq").on(t.storeId, t.kind, t.value),
  }),
);

/** Courier accounts connected by a store (API token from the courier's own panel). */
/** Courier login. Passwords are sealed (AES-GCM) before saving. Shopify-tracked couriers have no creds. */
export type CourierCreds = { token?: string; clientName?: string; email?: string; password?: string; clientId?: string; username?: string; label?: string; viaShopify?: boolean;
  /** Book shipments for website orders automatically (Delhivery: registered pickup location / warehouse name). */
  pickupName?: string;
  /** Shiprocket: which courier gets the AWB. cheapest (default) | recommended (Shiprocket's pick) | fastest | manual (choose in the panel). */
  srPick?: "cheapest" | "recommended" | "fastest" | "manual" };
/** Scan push (courier webhook): the secret the courier sends, and when scans last came in. */
export type CourierPush = { token?: string; lastAt?: string; count?: number; lastAwb?: string };
export const courierAccounts = pgTable(
  "courier_accounts",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    courier: text("courier").notNull(), // see app/lib/courier-catalog.ts
    name: text("name"), // the store's own name for this account, e.g. "Delhivery Surat"
    priority: integer("priority").notNull().default(0), // booking order: 1 is tried first, then 2…
    autoShip: boolean("auto_ship").notNull().default(true), // used for automatic booking
    creds: jsonb("creds").$type<CourierCreds>().notNull(),
    status: text("status").notNull().default("connected"), // connected | error
    lastError: text("last_error"),
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    push: jsonb("push").$type<CourierPush>(), // Delhivery scan push (webhook) for this account
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("courier_accounts_store_idx").on(t.storeId, t.priority)],
);

/** Phones the store has let through RTO Shield (manual unblock). */
export const rtoShieldExempt = pgTable(
  "rto_shield_exempt",
  {
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    phone: text("phone").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.storeId, t.phone] })],
);

/**
 * Customer addresses saved at checkout, shared across every store on Growpefy (keyed by phone).
 * Shown masked until the customer verifies the phone with an OTP.
 */
export const customerAddresses = pgTable(
  "customer_addresses",
  {
    id: serial("id").primaryKey(),
    phone: text("phone").notNull(),
    addrKey: text("addr_key").notNull(), // normalised address1 + pincode, to avoid duplicates
    firstName: text("first_name").notNull(),
    lastName: text("last_name").notNull().default(""),
    email: text("email").notNull().default(""),
    address1: text("address1").notNull(),
    address2: text("address2").notNull().default(""),
    city: text("city").notNull(),
    state: text("state").notNull(), // province code
    pincode: text("pincode").notNull(),
    label: text("label").notNull().default("home"), // home | work
    sourceStoreId: integer("source_store_id").references(() => stores.id, { onDelete: "set null" }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("customer_addresses_phone_key").on(t.phone, t.addrKey), index("customer_addresses_phone_idx").on(t.phone, t.lastUsedAt)],
);

/** Checkout OTPs (hashed). A verified row lets that session place an order with that phone. */
export const checkoutOtps = pgTable(
  "checkout_otps",
  {
    id: text("id").primaryKey(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    sessionId: text("session_id").notNull(),
    phone: text("phone").notNull(),
    codeHash: text("code_hash").notNull(),
    attempts: integer("attempts").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    bySession: index("checkout_otps_session_idx").on(t.sessionId, t.phone),
  }),
);

/** Coupon codes, per store. Money fields are whole rupees. */
export const coupons = pgTable(
  "coupons",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    code: text("code").notNull(), // stored uppercase
    description: text("description"),
    type: text("type").notNull().default("percent"), // percent | flat
    value: integer("value").notNull(),
    minCartRupees: integer("min_cart_rupees").notNull().default(0),
    maxDiscountRupees: integer("max_discount_rupees"),
    stackable: boolean("stackable").notNull().default(true),
    paymentRestriction: text("payment_restriction").notNull().default("any"), // any | prepaid | cod
    showInList: boolean("show_in_list").notNull().default(true),
    products: jsonb("products").$type<ProductRef[]>(), // null/empty = all products
    usageLimit: integer("usage_limit"),
    usedCount: integer("used_count").notNull().default(0),
    startsAt: timestamp("starts_at", { withTimezone: true }),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("coupons_store_code_idx").on(t.storeId, t.code)],
);

/**
 * Free gift offers: "Buy 1 get 1", "Buy 2 get 1"…
 * When the cart has at least minQty of the qualifying products (or of anything, buyMode "any"),
 * each free product is added at ₹0 (freeQty each). With repeat on, buy 4 of a "buy 2 get 1" gets 2.
 */
export const freeOffers = pgTable("free_offers", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  buyMode: text("buy_mode").notNull().default("products"), // products | any
  buyProducts: jsonb("buy_products").$type<ProductRef[]>().notNull().default([]),
  minQty: integer("min_qty").notNull().default(1),
  freeProducts: jsonb("free_products").$type<ProductRef[]>().notNull(),
  freeQty: integer("free_qty").notNull().default(1),
  repeat: boolean("repeat").notNull().default(false),
  paymentRestriction: text("payment_restriction").notNull().default("any"), // any | prepaid | cod
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Product-level payment discounts. Lines not matched by a rule use the store default. */
export const discountRules = pgTable("discount_rules", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  products: jsonb("products").$type<ProductRef[]>().notNull(),
  type: text("type").notNull().default("percent"), // percent | flat (₹ off each item)
  prepaidPct: integer("prepaid_pct").notNull(), // % off, or rupees off per item when type = flat
  codPct: integer("cod_pct").notNull(),
  partialPct: integer("partial_pct"), // Partial COD; null = use the Payment methods setting
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Per-store memory of a customer (by phone) for COD rules. */
export const customerFlags = pgTable(
  "customer_flags",
  {
    storeId: integer("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    phone: text("phone").notNull(), // 10 digits
    prepaidAt: timestamp("prepaid_at", { withTimezone: true }),
    lastCodAt: timestamp("last_cod_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.storeId, t.phone] })],
);

/** Bank / card offers. Enforced by PayU's Offer Engine via payu_offer_key. */
export const bankOffers = pgTable("bank_offers", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id, { onDelete: "cascade" }),
  bankName: text("bank_name").notNull(), // e.g. Kotak, RBL
  title: text("title").notNull(), // e.g. "Extra 10% off on Kotak credit cards"
  type: text("type").notNull().default("percent"), // percent | flat (display estimate)
  value: integer("value").notNull(),
  maxDiscountRupees: integer("max_discount_rupees"),
  minCartRupees: integer("min_cart_rupees").notNull().default(0),
  payuOfferKey: text("payu_offer_key"),
  active: boolean("active").notNull().default(true),
  sort: integer("sort").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Cart snapshot sent from the storefront. Prices are re-read from Shopify. */
export const checkoutSessions = pgTable("checkout_sessions", {
  id: text("id").primaryKey(),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id, { onDelete: "cascade" }),
  items: jsonb("items").$type<{ variantId: string; quantity: number }[]>().notNull(),
  tracking: jsonb("tracking").$type<TrackingInfo>(),
  // Captured while the customer fills the form (for abandoned checkout recovery)
  customer: jsonb("customer").$type<Partial<OrderCustomer>>(),
  cartSnapshot: jsonb("cart_snapshot").$type<{ title: string; variantTitle: string | null; image: string | null; quantity: number; pricePaise: number }[]>(),
  cartValue: integer("cart_value"), // paise, selling price before discounts
  paymentAttempted: boolean("payment_attempted").notNull().default(false),
  addrLookups: integer("addr_lookups").notNull().default(0), // saved-address lookups (rate limit)
  recoverySent: integer("recovery_sent").notNull().default(0), // abandoned-cart WhatsApp messages sent
  recoveryAt: timestamp("recovery_at", { withTimezone: true }),
  // Abandoned checkout calling: a team member calls the customer, edits the cart and places the order
  callAssignedTo: integer("call_assigned_to"),
  callAssignedAt: timestamp("call_assigned_at", { withTimezone: true }),
  callStatus: text("call_status").$type<"follow_up" | "not_interested" | "converted">(),
  callAt: timestamp("call_at", { withTimezone: true }),
  callBy: text("call_by"),
  callFollowUpAt: timestamp("call_follow_up_at", { withTimezone: true }),
  callNote: text("call_note"),
  callAttempts: integer("call_attempts").notNull().default(0),
  callCart: jsonb("call_cart").$type<CallCartLine[]>(),
  callOrderId: text("call_order_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** A line of an abandoned checkout's cart as the calling team edits it (price per unit, paise). */
/** Per order: which WhatsApp alerts went out (ISO times / IST day), tracking bits they use, and the customer's button reply. */
export type WaAlertState = {
  confirmed?: string; shipped?: string; city?: string; ofdDay?: string; checkDay?: string;
  edd?: string; hubCity?: string; hubAt?: string;
  reply?: { text: string; at: string; flag: boolean; day: string };
  error?: string;
};
/** Store's own-number order alerts: on/off, from when, which products, banner per message. */
export type WaAlertConfig = { on?: boolean; via?: "own" | "growpefy"; since?: string; products?: { id: string; title: string; image: string | null }[]; banners?: { ask?: string; confirmed?: string; shipped?: string; ofd?: string } };

/** Wai for a store (super admin): on/off, and max questions per day / month (0 or empty = no limit). */
export type AiSettings = { on?: boolean; daily?: number; monthly?: number };
/** Call logs pushed by the store's phone system (Superfone). */
export type CallHook = { token: string; provider: "superfone"; createdAt: string; lastAt?: string; count?: number };
/** Wai replying to customers on the store's own WhatsApp number. */
export type WaAi = { on: boolean; handoffMemberId: number | null; /** several people share Wai's handovers (each chat goes to one of them); none = the store owner */ handoffMemberIds?: number[]; info: string; prepayPct?: number; products?: { id: string; title: string; image: string | null }[]; updatedAt?: string };
export type ConvAi = { handoff?: { reason: string; note: string; at: string; memberId: number | null; soft?: boolean } | null; doneAt?: string; /** A manager stopped Wai for this customer (until they turn it back on). */ blocked?: { by: string; at: string } | null; /** A person turned Wai back on: automatic stops only count what happens after this. */ allowedAt?: string; /** Customer tapped "Place order" on an abandoned checkout with details missing: Wai is collecting them. */ collect?: { sessionId: string; at: string }; /** Their earlier order was cancelled on a call and they ordered again: Wai asks once, gently, why it was cancelled. */ cancelAsk?: { order: string; orderId: string; asked?: boolean; answered?: boolean } | null; /** Wai sent the order summary and asked "confirm karke ship kar doon?" (stage addr: asked for the full address first). */ confirmAsk?: { orderId: string; at: string; stage: "ask" | "addr"; okAsked?: boolean; toCaller?: boolean } | null; /** Wai messaged them first about an order (couldn't reach them on a call, follow-up time, failed delivery, parcel going back). */ reach?: { orderId: string; order: string; kind: "nudge" | "wrong" | "followup" | "ndr" | "rto"; reason?: string; at: string } | null;
  /** Product complaint (return, replacement, damaged…): Wai asked for the 3 photos; an hour later it says "3 working days" and hands the chat to the team. */
  /** Wai stayed out without the AI: a fixed message was sent once for this order (not confirmed yet / delivered), the team takes it from there. */
  held?: { orderId: string; kind: "unconfirmed" | "delivered"; at: string } | null;
  issue?: { kind: "pickup" | "resolve"; dueAt: string; /** when Wai asked for the photos */ startAt?: string; order?: string; title?: string; summary?: string; sent?: string } | null };
/** id: Meta media id (customer's file, or one the team uploaded); url: a public file Wai sent by link. */
export type WaMedia = { id: string; type: "image" | "video" | "audio" | "document" | "sticker"; mime?: string; filename?: string; url?: string };
/** Wai talks to everyone in every store as the Growpefy founder's "digital avatar", using his own intro. */
export type WaiAvatar = { on: boolean; name: string; intro: string; updatedAt?: string };

export type CallCartLine = { variantId: string | null; productId?: string; title: string; variantTitle: string | null; image: string | null; quantity: number; pricePaise: number; listPaise: number; basePaise?: number };

/**
 * What happened inside one checkout, from the customer's browser: page opened, step reached, errors shown,
 * "Pay" pressed, payment page opened, left for the gateway / UPI app, came back. For Checkout diagnostics.
 */
export const checkoutEvents = pgTable(
  "checkout_events",
  {
    id: serial("id").primaryKey(),
    sessionId: text("session_id").notNull(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    orderId: text("order_id"),
    type: text("type").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("checkout_events_store_idx").on(t.storeId, t.at), index("checkout_events_session_idx").on(t.sessionId, t.at)],
);

/** Store shipping rules. The cheapest matching rule applies; no rules = free delivery. */
export const shippingRates = pgTable("shipping_rates", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id")
    .notNull()
    .references(() => stores.id, { onDelete: "cascade" }),
  name: text("name").notNull(), // shown to customer, e.g. "Standard delivery"
  pricePaise: integer("price_paise").notNull().default(0),
  minOrderRupees: integer("min_order_rupees").notNull().default(0),
  maxOrderRupees: integer("max_order_rupees"), // null = no upper limit
  states: jsonb("states").$type<string[]>().notNull().default([]), // province codes; empty = all India
  pincodePrefixes: jsonb("pincode_prefixes").$type<string[]>().notNull().default([]),
  paymentMethod: text("payment_method").notNull().default("any"), // any | prepaid | cod
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Raw payment notifications (PayU webhooks, callbacks, verifications) for audit/debugging. */
export const paymentEvents = pgTable(
  "payment_events",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").references(() => stores.id, { onDelete: "cascade" }),
    orderId: text("order_id"),
    source: text("source").notNull(), // webhook | callback | verify
    kind: text("kind").notNull(), // payment | refund | unknown
    status: text("status"),
    payload: jsonb("payload").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("payment_events_store_idx").on(t.storeId, t.createdAt)],
);

export type TrackingInfo = {
  outsource?: { from: number; noPixel?: boolean }; // order routing: placed on another store's checkout (super admin only, never shown); noPixel = no Meta events for it
  fbp?: string;
  fbc?: string;
  gclid?: string; // Google Ads click IDs (gbraid / wbraid on iOS)
  gbraid?: string;
  wbraid?: string;
  ip?: string;
  ua?: string;
  sourceUrl?: string;
  proxyOrigin?: string; // https://<store domain> when the checkout ran on the store's domain (Shopify App Proxy)
  src?: string; // where the website visit came from (utm_source / referrer), for Live view
  /** First and latest marketing visit on the store's website (utm tags, ad click, referrer) — see lib/attribution.ts */
  attr?: { f?: import("~/lib/attribution").Touch; l?: import("~/lib/attribution").Touch };
  /** Order source channel worked out when the order was placed (lib/order-source.ts), used by the Source filter */
  ch?: string;
  /** Brought in from another system (e.g. "old_checkout": the old Fusion checkout's abandoned carts) */
  import?: string;
  /** City-level location of the customer's IP when the order was placed */
  geo?: import("~/lib/geo").Geo;
  giftWrap?: boolean; // customer requested gift wrapping on the storefront
  /** Restaurants: how the food reaches the customer, worked out when checkout started */
  rest?: { mode: import("~/lib/restaurant").Fulfilment; table: string | null; km: number | null; feePaise: number; freeAbove: number | null; eta: number };
};

export type OrderCustomer = {
  firstName: string;
  lastName: string;
  phone: string;
  email: string;
  address1: string;
  address2: string;
  city: string;
  state: string; // Shopify province code, e.g. UP
  pincode: string;
  label?: "home" | "work"; // "Save address as"
};

/** Something that happened to an order after it was placed (address changed, note edited…). */
/** COD order offered to pay online now for less (sent by Wai on WhatsApp). amount: what to pay online, in paise. */
export type PrepayOffer = { pct: number; amount: number; at: string; by?: string; shipped?: boolean }; // shipped: already with the courier (Delhivery is told it's prepaid once paid)

export type OrderEvent = { at: string; by: string; text: string; kind?: "comment" };

export type OrderLine = {
  variantId: string;
  productId?: string;
  title: string;
  variantTitle: string | null;
  image: string | null;
  quantity: number;
  pricePaise: number;
  comparePaise: number | null;
  free?: boolean; // free gift from an offer (price 0)
  digital?: boolean; // digital product: no shipping, no COD, file downloads after payment
  offer?: string; // offer name, for free gifts
};

/** Orders placed through this checkout. Money fields are paise. */
/** Fake-NDR check on a failed delivery: why it looks doubtful, and what the customer told the team. */
export type NdrCheck = { flags: string[]; at: string; code?: string; verdict?: "fake" | "genuine"; by?: string; verdictAt?: string };
/** The courier marked the parcel delivered and later changed it. `seen` = someone dismissed the alert. */
export type DeliveryFlip = { at: string; to: string; raw?: string | null; deliveredAt?: string | null; seen?: { by: string; at: string } };
/** RTO just started: the team's last-chance call. */
export type RtoSave = { verdict?: "wants" | "refused" | "no_answer"; by?: string; at?: string };
/** Parcel size used for courier rates: grams and centimetres, and the pickup pincode. */
export type PackageSize = { weightG?: number; l?: number; b?: number; h?: number; pickupPin?: string };
/** P&L settings: packing cost per shipment. */
/** One packing material: "every" = new on every shipment (label, envelope); "box" = courier box, reused on a re-ship
 * of RTO stock (`uses` times in all); "product" = branded product box, comes back with the product and is reused. */
export type PackItem = { name: string; costPaise: number; mode: "every" | "box" | "product"; uses?: number };
/** A way of packing (box, pouch…): which products use it (none = everything else), and its materials, each set of
 * rates from a date. */
export type PackSet = { id: string; name: string; products?: number[]; versions: { from: string; items: PackItem[] }[] };
export type PnlSettings = { packingPaise?: number; codDays?: number; /** Bank holidays (YYYY-MM-DD) when the courier pays nothing */ codHolidays?: string[]; packing?: PackItem[]; packs?: PackSet[]; /** GST % Meta adds on top of ad spend (its API gives spend before tax); default 18 */ adsGstPct?: number };
export const orders = pgTable(
  "orders",
  {
    id: text("id").primaryKey(), // also used as PayU txnid
    storeId: integer("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    sessionId: text("session_id"),
    checkoutChannel: text("checkout_channel").$type<"native" | "premium_checkout" | "shopify_history">(),
    status: text("status").notNull(), // pending_payment | paid | failed | cod_placed
    paymentMethod: text("payment_method").notNull(), // prepaid | cod | partial
    customer: jsonb("customer").$type<OrderCustomer>().notNull(),
    items: jsonb("items").$type<OrderLine[]>().notNull(),
    subtotal: integer("subtotal").notNull(),
    paymentDiscount: integer("payment_discount").notNull().default(0),
    couponCode: text("coupon_code"),
    couponDiscount: integer("coupon_discount").notNull().default(0),
    bankDiscount: integer("bank_discount").notNull().default(0),
    offerDiscount: integer("offer_discount").notNull().default(0), // Mix & Match free items
    shipping: integer("shipping").notNull().default(0), // paise, included in total
    shippingTitle: text("shipping_title"),
    total: integer("total").notNull(), // amount sent to PayU / collected on COD (items + shipping)
    // WhatsApp order confirmation: sent | confirmed | cancelled
    confirmStatus: text("confirm_status"),
    shipError: text("ship_error"), // last automatic shipment booking error (website orders)
    undoUntil: timestamp("undo_until", { withTimezone: true }), // confirmed on a call: the caller can undo until then, and it isn't booked before
    shipBookAt: timestamp("ship_book_at", { withTimezone: true }), // last automatic booking attempt
    shippedAt: timestamp("shipped_at", { withTimezone: true }), // first got an AWB / courier order (set by a DB trigger)
    // Out for delivery / NDR (from courier scans) and the delivery-day call
    ofdAttempts: integer("ofd_attempts").notNull().default(0),
    ofdAt: timestamp("ofd_at", { withTimezone: true }),
    ndrReason: text("ndr_reason"),
    ndrAt: timestamp("ndr_at", { withTimezone: true }),
    reattemptAt: timestamp("reattempt_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    deliveredNoticedAt: timestamp("delivered_noticed_at", { withTimezone: true }), // when Growpefy first saw it delivered (alerts / pushes)
    standInFor: text("stand_in_for"), // routing: made on the source store from its own abandoned checkout, in place of this routed order (internal)
    addrRequest: jsonb("addr_request").$type<OrderAddrRequest>(), // customer asked Wai to change the address
    deliverOn: date("deliver_on", { mode: "string" }), // future delivery: wanted on this date; ships (state's longest delivery time + 1 day) before
    ofdAssignedTo: integer("ofd_assigned_to"),
    ofdCallStatus: text("ofd_call_status").$type<"ready" | "follow_up" | "denied">(),
    waAlerts: jsonb("wa_alerts").$type<WaAlertState>().notNull().default({}), // WhatsApp order alerts sent from the store's own number
    ofdCallAt: timestamp("ofd_call_at", { withTimezone: true }),
    ofdCallBy: text("ofd_call_by"),
    ofdFollowUpAt: timestamp("ofd_follow_up_at", { withTimezone: true }),
    ofdCallAttempt: integer("ofd_call_attempt"),
    courierAccountId: integer("courier_account_id"), // which of the store's courier accounts booked / tracks it
    // Shipping cost from the courier's rate API (estimate): forward delivery, and the whole cost if it goes RTO (out + back)
    shipCostPaise: integer("ship_cost_paise"),
    rtoCostPaise: integer("rto_cost_paise"),
    shipCostError: text("ship_cost_error"),
    shipCostAt: timestamp("ship_cost_at", { withTimezone: true }),
    scanAt: timestamp("scan_at", { withTimezone: true }), // the courier's latest scan (stuck parcels)
    hub: text("hub"), // delivery centre that handles it (e.g. Mumbai_TilakNagar_D)
    rtoStartedAt: timestamp("rto_started_at", { withTimezone: true }),
    ndrCheck: jsonb("ndr_check").$type<NdrCheck>(), // fake-NDR check: why it looks doubtful and what the customer said
    rtoSave: jsonb("rto_save").$type<RtoSave>(), // RTO just started: last-chance call
    metaDeliveredAt: timestamp("meta_delivered_at", { withTimezone: true }), // "Delivered" event sent to Meta
    deliveryFlip: jsonb("delivery_flip").$type<DeliveryFlip>(), // marked delivered, then changed (RTO, NDR…)
    labelPrintedAt: timestamp("label_printed_at", { withTimezone: true }), // shipping label printed from Growpefy
    labelBatch: text("label_batch"), // which print batch it was in
    labelStyle: text("label_style"), // label design on the parcel: marketplace | classic | courier (the courier's own label)
    courierRef: text("courier_ref"), // the order's id in the courier's panel (e.g. Shiprocket order id)
    staffNote: text("staff_note"), // only the store owner and their team see it
    customerNote: text("customer_note"), // shown to the customer on their order page and account
    prepayOffer: jsonb("prepay_offer").$type<PrepayOffer>(), // COD → prepaid offer sent on WhatsApp (amount in paise)
    timeline: jsonb("timeline").$type<OrderEvent[]>().notNull().default([]), // edits made after the order was placed
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelReason: text("cancel_reason"),
    cancelledBy: text("cancelled_by"),
    // Calling team (order confirmation by phone)
    assignedTo: integer("assigned_to"), // team_members.id
    assignedAt: timestamp("assigned_at", { withTimezone: true }),
    assignPinned: boolean("assign_pinned").notNull().default(false), // moved by the owner / a manager: auto-assign leaves it with that caller
    callStatus: text("call_status").$type<"confirmed" | "follow_up" | "cancelled" | "wai">(), // wai = caller couldn't reach them, Wai is talking on WhatsApp
    callAt: timestamp("call_at", { withTimezone: true }),
    callBy: text("call_by"),
    followUpAt: timestamp("follow_up_at", { withTimezone: true }),
    waiCall: jsonb("wai_call").$type<WaiCall>(), // Wai's WhatsApp message for this order (not reachable, wrong number, follow-up reminder, NDR, RTO)
    callBrief: text("call_brief"), // short note for the caller from the customer's WhatsApp chat
    waiFlag: jsonb("wai_flag").$type<WaiFlag>(),
    deliveryBoy: jsonb("delivery_boy").$type<DeliveryBoy>(), // out for delivery: the delivery boy's number / screenshots the customer sent Wai
    selfCancel: jsonb("self_cancel").$type<{ at: string; said: string }>(), // the customer themselves asked to cancel after it shipped (a later COD order costs ₹100 more if it went back)
    callAttempts: integer("call_attempts").notNull().default(0),
    confirmAt: timestamp("confirm_at", { withTimezone: true }),
    waMessageId: text("wa_message_id"),
    advance: integer("advance"), // Partial COD: paise paid online now; the rest (total - advance) is collected on delivery
    paymentFee: integer("payment_fee").notNull().default(0), // fee for the payment method (e.g. COD charges), included in total
    tip: integer("tip").notNull().default(0), // tip from the customer (paise), included in total
    refunded: integer("refunded").notNull().default(0), // paise
    refundStatus: text("refund_status"), // partial | full | pending
    manualTags: jsonb("manual_tags").$type<string[]>().notNull().default([]),
    // Cancelled on a call, then the customer wanted it after all: Wai sent it back to the caller
    revive: jsonb("revive").$type<OrderRevive>(),
    amountPaid: integer("amount_paid"),
    payuMihpayid: text("payu_mihpayid"),
    payuRaw: jsonb("payu_raw").$type<Record<string, string>>(),
    shopifyOrderId: text("shopify_order_id"),
    shopifyOrderName: text("shopify_order_name"),
    shopifyPushAt: timestamp("shopify_push_at", { withTimezone: true }),
    gateway: text("gateway"), // payment gateway that took the money (payu, cashfree, razorpay…)
    gatewayRef: text("gateway_ref"), // that gateway's payment / order id
    payAttempts: jsonb("pay_attempts").$type<PayAttempt[]>().notNull().default([]), // set while an order is being created in Shopify (stops duplicates)
    error: text("error"),
    tracking: jsonb("tracking").$type<TrackingInfo>(),
    capiSentAt: timestamp("capi_sent_at", { withTimezone: true }),
    googleSentAt: timestamp("google_sent_at", { withTimezone: true }), // purchase uploaded to Google Ads
    saveAddress: boolean("save_address").notNull().default(false), // customer agreed to save the address for next time
    // Shipment (from the connected courier)
    awb: text("awb"),
    courier: text("courier"),
    shipStatus: text("ship_status").$type<ShipStatus>(),
    shipStatusRaw: text("ship_status_raw"),
    shipStatusAt: timestamp("ship_status_at", { withTimezone: true }),
    shipCheckedAt: timestamp("ship_checked_at", { withTimezone: true }),
    // Restaurants: how the food reaches the customer, the table for dine-in, and the kitchen's progress
    fulfilment: text("fulfilment").$type<import("~/lib/restaurant").Fulfilment>(),
    tableNo: text("table_no"),
    kitchenStatus: text("kitchen_status").$type<import("~/lib/restaurant").KitchenStatus>(),
    kitchenAt: timestamp("kitchen_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("orders_store_created_idx").on(t.storeId, t.createdAt),
    index("orders_store_kitchen_idx").on(t.storeId, t.kitchenStatus),
    index("orders_store_ship_idx").on(t.storeId, t.shipStatus),
    index("orders_session_idx").on(t.sessionId),
    index("orders_store_phone_idx").on(t.storeId, sql`(customer->>'phone')`),
  ],
);

/** Meta ad account balance readings, used to detect prepaid recharges. Money is paise. storeId null = Growpefy's own ad account. */
export const orderCallEvents = pgTable("order_call_events", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
  orderId: text("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  actor: text("actor").notNull(),
  memberId: integer("member_id"),
  kind: text("kind").$type<"skip" | "manual" | "provider">().notNull(),
  provider: text("provider"),
  providerRef: text("provider_ref"),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("order_call_events_store_idx").on(t.storeId, t.kind, t.createdAt),
  index("order_call_events_order_idx").on(t.orderId),
  uniqueIndex("order_call_events_open_skip_idx").on(t.storeId, t.orderId, t.memberId)
    .where(sql`${t.kind} = 'skip' and ${t.resolvedAt} is null`),
]);

/** One delivery-day call outcome (Ready / Follow-up / Denied) for an out-for-delivery attempt. */
export const ofdCallEvents = pgTable("ofd_call_events", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
  orderId: text("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  memberId: integer("member_id"),
  actor: text("actor").notNull(),
  attempt: integer("attempt").notNull().default(1),
  outcome: text("outcome").$type<"ready" | "follow_up" | "denied">().notNull(),
  note: text("note"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("ofd_call_events_store_idx").on(t.storeId, t.createdAt), index("ofd_call_events_order_idx").on(t.orderId)]);

export const metaSnapshots = pgTable(
  "meta_snapshots",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").references(() => stores.id, { onDelete: "cascade" }),
    availablePaise: bigint("available_paise", { mode: "number" }).notNull(), // prepaid funds left
    spentPaise: bigint("spent_paise", { mode: "number" }).notNull(), // lifetime amount_spent
    takenAt: timestamp("taken_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("meta_snapshots_store_idx").on(t.storeId, t.takenAt)],
);

/** Meta ad account recharges. amount = what was paid (incl. GST), credit = what reached the ad account. storeId null = Growpefy's own. */
export const metaRecharges = pgTable(
  "meta_recharges",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").references(() => stores.id, { onDelete: "cascade" }),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    creditPaise: bigint("credit_paise", { mode: "number" }).notNull(),
    source: text("source").notNull(), // auto | manual
    note: text("note"),
    rechargedAt: timestamp("recharged_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("meta_recharges_store_idx").on(t.storeId, t.rechargedAt)],
);

// ---------------- Wallet (platform billing) ----------------

/** Charges in paise; saleFeeBps is basis points of the order total (100 = 1%). */
export type WalletRates = { saleFeeBps: number; otp: number; waConfirm: number; waTracking: number; waPromo: number; waReply?: number; waFollowup?: number; waRecovery?: number; /** Wai (AI) reply on WhatsApp; may be a fraction of a paisa */ waAi?: number };
/** Super admin per-store billing: subscription a month (for P&L) and a sale fee % that replaces the plan's. */
export type BillingOverride = { subscriptionPaise?: number; /** first day the subscription applies (YYYY-MM-DD) */ subscriptionFrom?: string; saleFeeBps?: number;
  /** P&L counts every OTP / message from day one at the store's current rates (instead of what the wallet charged) */ pnlFromCounts?: boolean;
  /** No server (Railway) bill in the P&L */ noHosting?: boolean };
export type MessagingSettings = {
  msg91AuthKey?: string; msg91TemplateId?: string;
  // MSG91 OTP Widget (works without DLT): widget ID + token auth, verified server-side with the auth key
  msg91WidgetId?: string; msg91TokenAuth?: string; msg91OtpLength?: number;
  waPhoneNumberId?: string; waToken?: string; waTemplate?: string; waLang?: string;
  waButtons?: boolean; // template has "Confirm order" / "Cancel order" quick-reply buttons
  waVerifyToken?: string; // webhook verify token (Meta → Configuration → Webhook)
  waAppSecret?: string; // Meta app secret, to check webhook signatures
  waFollowupTemplate?: string; // template the inbox sends after the 24-hour window: {{1}} customer name, {{2}} store
  waBusinessId?: string; // WhatsApp Business Account ID of Growpefy's number (to create the gp_ order-alert templates)
  waRecoveryTemplate?: string; // abandoned cart: {{1}} customer name, {{2}} store, {{3}} items; URL button suffix = checkout id
  profitOtpPhone?: string; // Super Admin WhatsApp for confirming store-entered direct payments
  profitOtpEmail?: string; // Super Admin email for confirming store-entered direct payments
  profitOtpTemplate?: string; // approved utility template: {{1}} store, {{2}} party, {{3}} amount, {{4}} OTP
};
export type DropshipZones = { A: number; B: number; C: number; D: number; E: number };
/** Growpefy's own ad accounts (Super admin → Marketing). Tokens never leave the server. */
export type MarketingSettings = {
  metaAdAccountId?: string;
  metaAccessToken?: string;
  metaAccountName?: string;
  googleRefreshToken?: string;
  googleEmail?: string;
  googleCustomerId?: string;
  googleLoginCustomerId?: string | null;
  googleAccountName?: string;
  metaPageId?: string; // Page whose Instant Form leads show under Leads
  metaPageName?: string;
  welcome?: WelcomeSettings;
};
/** Welcome WhatsApp + email to new leads and signups (Leads → Welcome messages). */
export type WelcomeSettings = {
  auto?: boolean; // send to new leads and signups automatically
  autoFrom?: string; // ISO: leads created after this are sent automatically
  whatsapp?: boolean; email?: boolean;
  waLeadTemplate?: string; waSignupTemplate?: string; waLang?: string; // templates: {{1}} = name
  waLeadImage?: string; waSignupImage?: string; // header image link ("/..." = on Growpefy's site), "none" = no image
  leadSubject?: string; leadBody?: string; signupSubject?: string; signupBody?: string; // {{name}} placeholder
  waAppTemplate?: string; waAppImage?: string; appSubject?: string; appBody?: string; // App service leads
  fromName?: string; fromEmail?: string; replyTo?: string; // who the welcome emails come from
  whatsappNumber?: string; // for the "Chat on WhatsApp" button, digits with country code
};
export type BillingDetails = { name?: string; gstin?: string; address?: string; state?: string; email?: string; phone?: string };

/** Super admin "Special logic". Stores never see these settings. */
export type StoreConnectGroup = {
  id: string;
  name: string;
  enabled: boolean;
  storeIds: number[]; // 2 to 10 stores that share customer order data
  blockOn: { placed: boolean; inTransit: boolean; delivered: boolean }; // COD is blocked while the customer has such an order
  sameStore: boolean; // also count the customer's orders on the store they are buying from
};
/** Order routing (super admin): every Nth order of one store goes to another store as a COD order. */
export type OrderRoute = {
  id?: string; on: boolean; from: number; to: number; every: number; count: number; routed: number; onlyMeta: boolean;
  products?: string[]; // only orders with these products are routed and counted (words of the product title); empty = every order
  pixel?: boolean; // the routed order's Purchase still goes to the original store's Meta pixel / Conversions API (default yes)
};
/** Inbox and Wai rules by store: customers with a delivered order are hidden from the inbox (no Wai), or Wai stops after delivery. */
/** The customer asked Wai to change the delivery address. memberIds: who was alerted (manager + caller). */
export type AddressChange = { address1?: string; address2?: string; city?: string; state?: string; pincode?: string };
export type OrderAddrRequest = { at: string; status: "open" | "done" | "closed"; memberIds: number[]; convId: number | null; text: string; change: AddressChange; doneAt?: string; doneBy?: string; /** the customer's 📍 location pin, as a Google Maps link */ map?: string; /** Wai changed it itself from the pin */ byWai?: boolean };
/** Wai messaged the customer about this order. kind: nudge = caller couldn't reach them; wrong = caller was told it's
 *  not the buyer's number; followup = the call-back time came; ndr = delivery failed; rto = parcel is going back. */
/** Wai heard something on a parcel with the courier that the delivery manager should know (an alert, no courier ticket). */
/** shots: ids of the customer's WhatsApp photo messages (opened through the inbox media link) */
export type DeliveryBoy = { phone?: string; shots?: number[]; said?: string; at: string; seen?: boolean };
export type WaiFlag = { kind: "no_money" | "later_date" | "refused" | "received"; said: string; date?: string; at: string; seen?: boolean;
  /** received: the courier's status when the customer said they already have it, and how many photos they sent */
  status?: string; shots?: number };

export type WaiCall = {
  kind: "nudge" | "wrong" | "followup" | "ndr" | "rto"; reason?: string; at: string; memberId?: number | null; by?: string;
  sent?: "chat" | "template" | null; error?: string; repliedAt?: string; wantsCall?: string; outcome?: "confirmed" | "cancelled" | "back_to_caller" | "call_asked";
  day?: string; // ndr: the IST day it was sent for
  noReply?: boolean; // the delivery manager was alerted that the customer didn't reply
  seen?: boolean; // the delivery manager tapped "Got it" in Wai alerts
  summary?: string; summaryAt?: string; // what the customer and Wai said after Wai's message, for the delivery manager
};
export type OrderRevive = { at: string; status: "open" | "restored" | "closed"; memberId: number | null; convId: number; message: string; doneAt?: string; doneBy?: string };
export type InboxRules = { hideDelivered?: number[]; stopWaiDelivered?: number[]; waiRules?: { text: string; storeIds: number[] } };
/** A client store worked by a host store's team and shipped on its courier (Special logic → serve a store). */
export type ServeLink = { on: boolean; client: number; host: number; tag: string; shipFeePaise: number };
export type SpecialLogic = { storeConnect?: { groups?: StoreConnectGroup[] }; orderRoute?: OrderRoute; orderRoutes?: OrderRoute[]; inboxRules?: InboxRules; served?: ServeLink[] };

/** One row (id = 1): default rate card, our business details for invoices, our PayU account for recharges. */
export const platformSettings = pgTable("platform_settings", {
  id: integer("id").primaryKey(),
  rates: jsonb("rates").$type<WalletRates>().notNull(),
  minRechargePaise: integer("min_recharge_paise").notNull().default(10000),
  defaultNegativeLimitPaise: integer("default_negative_limit_paise").notNull().default(50000),
  defaultLowAlertPaise: integer("default_low_alert_paise").notNull().default(50000),
  billing: jsonb("billing").$type<BillingDetails & { sac?: string; invoicePrefix?: string }>().notNull().default({}),
  payuKey: text("payu_key"),
  payuSalt: text("payu_salt"),
  payuMode: text("payu_mode").notNull().default("test"),
  /** Website PayU sends the customer back to after a recharge (a domain PayU has approved, e.g. https://fusionprime.in). Empty = growpefy.com */
  payuReturnBase: text("payu_return_base"),
  /** Take recharges and plan bills on this store's gateway account when its first gateway is Easebuzz (see platform-pay.server.ts) */
  gatewayStoreId: integer("gateway_store_id"),
  messaging: jsonb("messaging").$type<MessagingSettings>().notNull().default({}),
  /** Super admin gets notifications (orders, delivered, Wai alerts, parcel flips) only for these stores. */
  adminAlertStores: integer("admin_alert_stores").array().notNull().default(sql`'{8}'::integer[]`),
  dropshipZones: jsonb("dropship_zones").$type<Partial<DropshipZones>>().notNull().default({}), // paise per order
  marketing: jsonb("marketing").$type<MarketingSettings>().notNull().default({}),
  specialLogic: jsonb("special_logic").$type<SpecialLogic>().notNull().default({}), // super admin only, never shown to stores
  waiAvatar: jsonb("wai_avatar").$type<WaiAvatar>(), // Wai = the Growpefy founder's digital avatar in every store (super admin only)
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Prepaid wallet per store. balancePaise is a cache of the ledger; it can go negative (checkout never stops). */
export const wallets = pgTable("wallets", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull().unique().references(() => stores.id, { onDelete: "cascade" }),
  balancePaise: bigint("balance_paise", { mode: "number" }).notNull().default(0),
  negativeLimitPaise: integer("negative_limit_paise").notNull().default(50000), // e.g. 50000 = can go to −₹500
  lowAlertPaise: integer("low_alert_paise").notNull().default(50000),
  rates: jsonb("rates").$type<Partial<WalletRates>>(), // per-store override, null = platform default
  usageCarryMilli: integer("usage_carry_milli").notNull().default(0), // thousandths of a paisa not charged yet
  reverseFeeOnRefund: boolean("reverse_fee_on_refund").notNull().default(false),
  billing: jsonb("billing").$type<BillingDetails>().notNull().default({}),
  status: text("status").notNull().default("active"), // active | suspended
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Append-only ledger. Never updated or deleted. (type, ref_type, ref_id) is unique so retries never double charge. */
export const walletTransactions = pgTable(
  "wallet_transactions",
  {
    id: serial("id").primaryKey(),
    walletId: integer("wallet_id").notNull().references(() => wallets.id, { onDelete: "cascade" }),
    // recharge | sale_fee | otp | wa_confirm | wa_tracking | wa_promo | refund_reversal | manual_credit | manual_debit
    type: text("type").notNull(),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(), // + credit, − debit
    balanceAfterPaise: bigint("balance_after_paise", { mode: "number" }).notNull(),
    refType: text("ref_type").notNull(), // order | recharge | message | manual
    refId: text("ref_id").notNull(),
    note: text("note"),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("wallet_tx_ref_idx").on(t.type, t.refType, t.refId),
    index("wallet_tx_wallet_idx").on(t.walletId, t.createdAt),
  ],
);

/** Wallet top-ups paid to us through PayU. GST is on top: pay ₹2,360 → ₹2,000 credit. */
export const walletRecharges = pgTable(
  "wallet_recharges",
  {
    id: serial("id").primaryKey(),
    walletId: integer("wallet_id").notNull().references(() => wallets.id, { onDelete: "cascade" }),
    txnid: text("txnid").notNull().unique(),
    creditPaise: bigint("credit_paise", { mode: "number" }).notNull(), // added to the wallet
    gstPaise: bigint("gst_paise", { mode: "number" }).notNull(),
    totalPaise: bigint("total_paise", { mode: "number" }).notNull(), // charged on PayU
    status: text("status").notNull().default("pending"), // pending | paid | failed
    mihpayid: text("mihpayid"), // the gateway's payment id
    gateway: text("gateway"), // easebuzz | payu (null = PayU, before other gateways)
    invoiceNo: text("invoice_no").unique(),
    billing: jsonb("billing").$type<BillingDetails & { taxType?: "igst" | "cgst_sgst" }>(),
    createdBy: text("created_by"),
    source: text("source").$type<"payu" | "admin">().notNull().default("payu"), // admin = recorded by Growpefy (paid outside PayU)
    note: text("note"), // admin recharges: how it was paid (UPI ref, bank transfer…)
    paidAt: timestamp("paid_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("wallet_recharges_wallet_idx").on(t.walletId, t.createdAt)],
);

/** Monthly subscription billing. Wallets remain available only where a separate fulfilment workflow needs them. */
export const billingAccounts = pgTable("billing_accounts", {
  storeId: integer("store_id").primaryKey().references(() => stores.id, { onDelete: "cascade" }),
  planId: text("plan_id").$type<"starter" | "growth" | "pro">().notNull(),
  status: text("status").$type<"active" | "paused" | "cancelled">().notNull().default("active"),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  nextInvoiceAt: timestamp("next_invoice_at", { withTimezone: true }).notNull(),
  /** Unused old wallet principal + its already-paid GST, applied to later invoices. */
  creditPaise: bigint("credit_paise", { mode: "number" }).notNull().default(0),
  creditGstPaise: bigint("credit_gst_paise", { mode: "number" }).notNull().default(0),
  legacyDebtPaise: bigint("legacy_debt_paise", { mode: "number" }).notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type BillingLine = { label: string; amountPaise: number };
/** What a monthly bill is made of (see app/lib/billing-breakdown.server.ts). */
export type BillSummary = {
  planName: string; planPaise: number;
  orders: number; netSalesPaise: number; feeBps: number; feePaise: number;
  refundedOrders: number; feeReversedPaise: number;
  whatsapp: { count: number; paise: number; parts: { label: string; count: number; paise: number }[] };
  otp: { count: number; paise: number };
  other: { label: string; paise: number }[];
  previousDuePaise: number;
};

export const billingInvoices = pgTable("billing_invoices", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
  invoiceNo: text("invoice_no").notNull().unique(),
  planId: text("plan_id").$type<"starter" | "growth" | "pro">().notNull(),
  periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
  periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
  lines: jsonb("lines").$type<BillingLine[]>().notNull().default([]),
  summary: jsonb("summary").$type<BillSummary>(),
  subtotalPaise: bigint("subtotal_paise", { mode: "number" }).notNull(),
  gstPaise: bigint("gst_paise", { mode: "number" }).notNull(),
  creditPaise: bigint("credit_paise", { mode: "number" }).notNull().default(0),
  creditGstPaise: bigint("credit_gst_paise", { mode: "number" }).notNull().default(0),
  totalPaise: bigint("total_paise", { mode: "number" }).notNull(),
  duePaise: bigint("due_paise", { mode: "number" }).notNull(),
  status: text("status").$type<"open" | "paid" | "void">().notNull().default("open"),
  dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
  paymentTxnid: text("payment_txnid").unique(),
  paymentMihpayid: text("payment_mihpayid"),
  billing: jsonb("billing").$type<BillingDetails & { taxType?: "igst" | "cgst_sgst" }>(),
  paidAt: timestamp("paid_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("billing_invoice_period_idx").on(t.storeId, t.periodStart),
  index("billing_invoice_due_idx").on(t.storeId, t.status, t.dueAt),
]);

/** Order and message charges queued for the next monthly invoice. Amounts are before GST. */
export const billingUsage = pgTable("billing_usage", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
  invoiceId: integer("invoice_id").references(() => billingInvoices.id, { onDelete: "set null" }),
  type: text("type").notNull(),
  amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
  refType: text("ref_type").notNull(),
  refId: text("ref_id").notNull(),
  note: text("note"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("billing_usage_ref_idx").on(t.type, t.refType, t.refId),
  index("billing_usage_period_idx").on(t.storeId, t.invoiceId, t.createdAt),
]);

/** "Call me back" requests from the website contact page and the store dashboard. */
export const callbackRequests = pgTable(
  "callback_requests",
  {
    id: serial("id").primaryKey(),
    source: text("source").notNull().default("website"), // website | dashboard
    name: text("name").notNull(),
    phone: text("phone").notNull(), // 10 digits
    email: text("email"),
    reason: text("reason").notNull(), // see lib/support.ts
    message: text("message"),
    preferredTime: text("preferred_time"), // anytime | morning | afternoon | evening
    storeId: integer("store_id").references(() => stores.id, { onDelete: "set null" }),
    userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
    status: text("status").notNull().default("new"), // new | contacted | closed
    adminNote: text("admin_note"),
    ip: text("ip"),
    attribution: jsonb("attribution").$type<Attribution>(), // website requests: where the visitor came from
    phoneVerified: boolean("phone_verified").notNull().default(false), // mobile confirmed with an OTP
    handledAt: timestamp("handled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("callback_requests_status_idx").on(t.status, t.createdAt), index("callback_requests_ip_idx").on(t.ip, t.createdAt)],
);

/** Complaints raised by store owners from the dashboard. */
export const supportTickets = pgTable(
  "support_tickets",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
    storeId: integer("store_id").references(() => stores.id, { onDelete: "set null" }),
    category: text("category").notNull(),
    subject: text("subject").notNull(),
    status: text("status").notNull().default("open"), // open | in_progress | resolved | closed
    lastBy: text("last_by").notNull().default("owner"), // owner | admin: who wrote the latest message
    ownerSeenAt: timestamp("owner_seen_at", { withTimezone: true }),
    adminSeenAt: timestamp("admin_seen_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("support_tickets_user_idx").on(t.userId, t.updatedAt), index("support_tickets_status_idx").on(t.status, t.updatedAt)],
);

export const supportMessages = pgTable(
  "support_messages",
  {
    id: serial("id").primaryKey(),
    ticketId: integer("ticket_id").notNull().references(() => supportTickets.id, { onDelete: "cascade" }),
    by: text("by").notNull(), // owner | admin
    authorName: text("author_name").notNull(),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("support_messages_ticket_idx").on(t.ticketId, t.createdAt)],
);

/** Leads from Growpefy's own Meta Instant Forms (pulled from the Graph API). */
export const metaLeads = pgTable(
  "meta_leads",
  {
    id: text("id").primaryKey(), // Meta leadgen id
    formId: text("form_id").notNull(),
    formName: text("form_name"),
    adName: text("ad_name"),
    campaignName: text("campaign_name"),
    platform: text("platform"), // fb | ig
    name: text("name"),
    phone: text("phone"), // 10 digits when Indian
    email: text("email"),
    answers: jsonb("answers").$type<{ q: string; a: string }[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("meta_leads_created_idx").on(t.createdAt), index("meta_leads_phone_idx").on(t.phone)],
);

export type LeadNote = { at: string; text: string; status?: string; demoAt?: string | null; by?: string };
/** Follow-up for any lead (website callback, signup or Meta form): status, notes, demo time. */
export const leadCrm = pgTable(
  "lead_crm",
  {
    id: serial("id").primaryKey(),
    kind: text("kind").notNull(), // callback | signup | meta
    refId: text("ref_id").notNull(),
    status: text("status").notNull().default("new"),
    demoAt: timestamp("demo_at", { withTimezone: true }),
    storesCount: integer("stores_count"),
    notes: jsonb("notes").$type<LeadNote[]>().notNull().default([]),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("lead_crm_ref_idx").on(t.kind, t.refId), index("lead_crm_demo_idx").on(t.status, t.demoAt)],
);

/**
 * Welcome messages to Growpefy's own leads and signups. One row per (message, channel, recipient),
 * so a person who is both a Meta lead and a website callback gets the lead welcome once.
 */
export const leadMessages = pgTable(
  "lead_messages",
  {
    id: serial("id").primaryKey(),
    msg: text("msg").$type<"lead" | "signup" | "app">().notNull(), // app = App service lead
    channel: text("channel").$type<"whatsapp" | "email">().notNull(),
    target: text("target").notNull(), // 10-digit phone or lowercase email
    kind: text("kind").notNull(), // lead kind it was queued for: meta | callback | signup
    refId: text("ref_id").notNull(),
    name: text("name").notNull().default(""),
    status: text("status").$type<"queued" | "sent" | "retry" | "failed" | "skipped">().notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    error: text("error"),
    providerId: text("provider_id"),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("lead_messages_once").on(t.msg, t.channel, t.target),
    index("lead_messages_due_idx").on(t.status, t.nextAttemptAt),
    index("lead_messages_ref_idx").on(t.kind, t.refId),
  ],
);
export type LeadMessage = typeof leadMessages.$inferSelect;

export type TeamMember = typeof teamMembers.$inferSelect;
export type Store = typeof stores.$inferSelect;
export type CallbackRequest = typeof callbackRequests.$inferSelect;
export type SupportTicket = typeof supportTickets.$inferSelect;
export type SupportMessage = typeof supportMessages.$inferSelect;
export type CourierAccount = typeof courierAccounts.$inferSelect;
export type CustomerAddress = typeof customerAddresses.$inferSelect;
export type BlockedCustomer = typeof blockedCustomers.$inferSelect;
export type Wallet = typeof wallets.$inferSelect;
export type WalletTransaction = typeof walletTransactions.$inferSelect;
export type WalletRecharge = typeof walletRecharges.$inferSelect;
export type BillingAccount = typeof billingAccounts.$inferSelect;
export type BillingInvoice = typeof billingInvoices.$inferSelect;
export type BillingUsage = typeof billingUsage.$inferSelect;
export type PlatformSettings = typeof platformSettings.$inferSelect;
export type MetaRecharge = typeof metaRecharges.$inferSelect;
export type FreeOffer = typeof freeOffers.$inferSelect;
export type User = typeof users.$inferSelect;
export type DiscountRule = typeof discountRules.$inferSelect;
export type ShippingRate = typeof shippingRates.$inferSelect;
export type Coupon = typeof coupons.$inferSelect;
export type BankOffer = typeof bankOffers.$inferSelect;
export type Order = typeof orders.$inferSelect;
export type CheckoutSession = typeof checkoutSessions.$inferSelect;
export type DropshipOrder = typeof dropshipOrders.$inferSelect;
export type DropshipSku = typeof dropshipSkus.$inferSelect;
export type StoreDocument = typeof storeDocuments.$inferSelect;


// ---------- Growpefy Store: catalog (own storefront platform) ----------

/** What the business sells: decides menu names, item fields and themes (lib/business-types.ts). */
export type BusinessType = "store" | "restaurant" | "coaching" | "hotel" | "services" | "events";
/** Photo or video clip of an item (images column holds both, in display order). */
export type ItemImage = { url: string; alt?: string; type?: "image" | "video"; poster?: string; src?: string /* original URL when copied from another platform */ };
export type ItemOption = { name: string; values: string[] };

/** Something the business sells: a product, dish, course, room, service or event (kind follows the business type). */
export const catalogItems = pgTable(
  "catalog_items",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    kind: text("kind").$type<BusinessType>().notNull().default("store"),
    title: text("title").notNull(),
    handle: text("handle").notNull(), // URL part: /products/<handle>
    descriptionHtml: text("description_html").notNull().default(""),
    status: text("status").$type<"active" | "draft" | "archived">().notNull().default("draft"),
    vendor: text("vendor"),
    productType: text("product_type"),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    images: jsonb("images").$type<ItemImage[]>().notNull().default([]),
    options: jsonb("options").$type<ItemOption[]>().notNull().default([]),
    /** Pack-specific fields (veg, prep time, batch dates, room capacity, duration...). */
    extra: jsonb("extra").$type<Record<string, unknown>>().notNull().default({}),
    seoTitle: text("seo_title"),
    seoDescription: text("seo_description"),
    source: text("source").$type<"manual" | "shopify">().notNull().default("manual"),
    sourceId: text("source_id"), // gid://shopify/Product/123 when imported
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("catalog_items_handle_idx").on(t.storeId, t.handle),
    uniqueIndex("catalog_items_source_idx").on(t.storeId, t.sourceId),
    index("catalog_items_store_idx").on(t.storeId, t.status),
  ],
);

/** One buyable version of an item (size / colour / half-full). Every item has at least one. Prices in paise. */
export const catalogVariants = pgTable(
  "catalog_variants",
  {
    id: serial("id").primaryKey(),
    itemId: integer("item_id").notNull().references(() => catalogItems.id, { onDelete: "cascade" }),
    storeId: integer("store_id").notNull(),
    title: text("title").notNull().default("Default"),
    optionValues: jsonb("option_values").$type<string[]>().notNull().default([]),
    sku: text("sku"),
    pricePaise: integer("price_paise").notNull().default(0),
    compareAtPaise: integer("compare_at_paise"),
    stock: integer("stock"), // null = not tracked
    weightGrams: integer("weight_grams"),
    imageUrl: text("image_url"),
    position: integer("position").notNull().default(0),
    sourceId: text("source_id"),
  },
  (t) => [index("catalog_variants_item_idx").on(t.itemId), index("catalog_variants_sku_idx").on(t.storeId, t.sku)],
);

/** Costs that change over time, each from a date: product purchase cost (kind "product", ref = product id) and
 * team salary (kind "salary", ref = team member id; 0 = left / terminated). The latest row on or before a day applies. */
export const costHistory = pgTable("cost_history", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
  kind: text("kind").$type<"product" | "salary">().notNull(),
  ref: text("ref").notNull(),
  label: text("label"),
  valuePaise: integer("value_paise").notNull(),
  fromDate: date("from_date", { mode: "string" }).notNull(),
  note: text("note"),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("cost_history_ref_idx").on(t.storeId, t.kind, t.ref, t.fromDate)]);

/**
 * delivery_target: X% (amount) of the profit of the deliveries above a delivery-% target, on the month's batch.
 * profit_target: X% of the profit above a profit-% target (profit ÷ everything the store put in, salaries included).
 */
export type IncentiveType = "per_delivered" | "per_unit" | "profit_pct" | "batch_profit_pct" | "delivery_target" | "profit_target";
/** Incentive rules: per delivered order, per delivered unit of a product, or a % of profit; on the member's own
 * orders (they confirmed them) or all of the store's. Amount is paise, or basis points for profit_pct. */
export const incentiveRules = pgTable("incentive_rules", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
  memberId: integer("member_id").notNull().references(() => teamMembers.id, { onDelete: "cascade" }),
  type: text("type").$type<IncentiveType>().notNull(), // batch_profit_pct: % of the profit of the orders they confirmed in a month (all costs)
  amount: integer("amount").notNull(),
  /** Target rules: the target in basis points (3000 = 30% delivered / 45% profit); the incentive (amount) is paid only above it. */
  target: integer("target"),
  productRef: text("product_ref"),
  productLabel: text("product_label"),
  scope: text("scope").$type<"theirs" | "all">().notNull().default("theirs"),
  fromDate: date("from_date", { mode: "string" }).notNull(),
  toDate: date("to_date", { mode: "string" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("incentive_rules_store_idx").on(t.storeId, t.memberId)]);

/** Courier rate quotes, cached (Delhivery allows 50 rate calls per 5 minutes). */
export const rateQuotes = pgTable("rate_quotes", {
  key: text("key").primaryKey(),
  paise: integer("paise"),
  error: text("error"),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
});

/** Categories (Shopify: collections). */
export const catalogCategories = pgTable(
  "catalog_categories",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    handle: text("handle").notNull(),
    description: text("description").notNull().default(""),
    imageUrl: text("image_url"),
    position: integer("position").notNull().default(0),
    source: text("source").$type<"manual" | "shopify">().notNull().default("manual"),
    sourceId: text("source_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("catalog_categories_handle_idx").on(t.storeId, t.handle), uniqueIndex("catalog_categories_source_idx").on(t.storeId, t.sourceId)],
);

export const catalogCategoryItems = pgTable(
  "catalog_category_items",
  {
    categoryId: integer("category_id").notNull().references(() => catalogCategories.id, { onDelete: "cascade" }),
    itemId: integer("item_id").notNull().references(() => catalogItems.id, { onDelete: "cascade" }),
    position: integer("position").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.categoryId, t.itemId] }), index("catalog_category_items_item_idx").on(t.itemId)],
);

export type CatalogItem = typeof catalogItems.$inferSelect;
export type CatalogVariant = typeof catalogVariants.$inferSelect;

/** Customer reviews are private until a store owner approves them. */
export const productReviews = pgTable(
  "product_reviews",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    productId: integer("product_id").notNull().references(() => catalogItems.id, { onDelete: "cascade" }),
    authorName: text("author_name").notNull(),
    email: text("email"),
    rating: integer("rating").notNull(),
    /** Optional short headline the shopper gives their review */
    title: text("title"),
    body: text("body").notNull(),
    status: text("status").$type<"pending" | "approved" | "rejected">().notNull().default("pending"),
    /** Photos and short videos the customer added (or the owner, for reviews they enter themselves) */
    media: jsonb("media").$type<{ url: string; type: "image" | "video" }[]>().notNull().default([]),
    source: text("source").$type<"customer" | "owner">().notNull().default("customer"),
    /** Shown as "Verified buyer" */
    verified: boolean("verified").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("product_reviews_store_status_idx").on(t.storeId, t.status), index("product_reviews_product_status_idx").on(t.productId, t.status)],
);
export type ProductReview = typeof productReviews.$inferSelect;
export type CatalogCategory = typeof catalogCategories.$inferSelect;

/** Website pages of a Growpefy Store: policies (shipping, returns, privacy, terms), about, contact. */
export const storePages = pgTable(
  "store_pages",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    handle: text("handle").notNull(),
    bodyHtml: text("body_html").notNull().default(""),
    published: boolean("published").notNull().default(false),
    inFooter: boolean("in_footer").notNull().default(true),
    position: integer("position").notNull().default(0),
    /** Search results: own title / description (empty = page title / first lines of text). */
    seoTitle: text("seo_title"),
    seoDescription: text("seo_description"),
    /** "narrow" (reading width) or "wide" (full site width). */
    layout: text("layout").notNull().default("narrow"),
    hideTitle: boolean("hide_title").notNull().default(false),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("store_pages_handle_idx").on(t.storeId, t.handle)],
);
export type StorePage = typeof storePages.$inferSelect;

/** One theme section placed on a page: its type (sections/<type>.liquid), settings, and whether it's hidden. */
export type ThemeSection = { type: string; settings?: Record<string, unknown>; disabled?: boolean };
export type ThemeTemplate = { sections: Record<string, ThemeSection>; order: string[] };
/** A store's own copy of its theme: global settings, page templates and the header/footer groups. */
/** theme: which theme folder (app/themes/<name>) renders this design; missing = "swift" (older saved designs). */
export type ThemeData = { theme?: string; settings: Record<string, unknown>; templates: Record<string, ThemeTemplate>; groups: Record<"header" | "footer", ThemeTemplate> };
export type ThemeVersion = { at: string; by: string | null; data: ThemeData };

/** Growpefy Store website design: the live (published) version, the draft being edited, and the last few versions. */
export const storeThemes = pgTable("store_themes", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull().unique().references(() => stores.id, { onDelete: "cascade" }),
  theme: text("theme").notNull().default("swift"),
  live: jsonb("live").$type<ThemeData>(),
  draft: jsonb("draft").$type<ThemeData>(),
  history: jsonb("history").$type<ThemeVersion[]>().notNull().default([]),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  publishedAt: timestamp("published_at", { withTimezone: true }),
});
export type StoreTheme = typeof storeThemes.$inferSelect;

/** Saved copies/imports in a store's theme library, separate from its live design and editor draft. */
export const storeThemeLibrary = pgTable("store_theme_library", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  data: jsonb("data").$type<ThemeData>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("store_theme_library_store_updated_idx").on(t.storeId, t.updatedAt)]);
export type StoreThemeLibraryItem = typeof storeThemeLibrary.$inferSelect;

/** A line on a draft order: a product variant from the store, or a custom item typed by the owner. */
export type DraftLine = { variantId: string; productId?: string; title: string; variantTitle: string | null; image: string | null; quantity: number; pricePaise: number; comparePaise: number | null; custom?: boolean };
export type DraftDiscount = { type: "percent" | "flat"; value: number; reason?: string };

/** Draft orders: made by the store owner (phone / WhatsApp / Instagram orders), then sent as a checkout link or turned into an order. */
export const draftOrders = pgTable("draft_orders", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
  number: integer("number").notNull(), // #D1001, per store
  status: text("status").$type<"open" | "link_sent" | "completed" | "cancelled">().notNull().default("open"),
  items: jsonb("items").$type<DraftLine[]>().notNull().default([]),
  customer: jsonb("customer").$type<Partial<OrderCustomer>>().notNull().default({}),
  discount: jsonb("discount").$type<DraftDiscount | null>(),
  shippingPaise: integer("shipping_paise").notNull().default(0),
  shippingTitle: text("shipping_title"),
  note: text("note"),
  tags: jsonb("tags").$type<string[]>().notNull().default([]),
  orderId: text("order_id"), // set when it became an order
  sessionId: text("session_id"), // checkout link sent to the customer
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("draft_orders_number_idx").on(t.storeId, t.number), index("draft_orders_store_idx").on(t.storeId, t.status)]);
export type DraftOrder = typeof draftOrders.$inferSelect;

/** Real shopper speed on Growpefy Store websites (one row per page view): Core Web Vitals for the Online Store page. */
export const storefrontVitals = pgTable("storefront_vitals", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
  page: text("page"), // Storefront path without query params
  visitorId: text("visitor_id"), // Session-scoped random ID; no name, IP, or browser fingerprint
  device: text("device").$type<"mobile" | "desktop">().notNull(),
  lcp: integer("lcp"), // ms
  inp: integer("inp"), // ms
  cls: real("cls"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("storefront_vitals_store_idx").on(t.storeId, t.createdAt)]);

/** Access requests from collaborators (agencies, freelancers) for one store, approved or rejected by the owner. */
export const collaboratorRequests = pgTable(
  "collaborator_requests",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").notNull().references((): AnyPgColumn => stores.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    login: text("login").notNull(), // lowercase email or 10-digit mobile
    passwordHash: text("password_hash").notNull(), // chosen by the collaborator; becomes their login password on approval
    company: text("company"),
    message: text("message"),
    perms: jsonb("perms").$type<string[]>().notNull().default([]),
    status: text("status").$type<"pending" | "approved" | "rejected">().notNull().default("pending"),
    memberId: integer("member_id"),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("collaborator_requests_store_idx").on(t.storeId, t.status)],
);

/** Who did what in the team: logins, access changes, collaborator requests. Kept for the activity log. */
export const teamActivity = pgTable(
  "team_activity",
  {
    id: serial("id").primaryKey(),
    scope: text("scope").$type<"platform" | "owner">().notNull(),
    ownerId: integer("owner_id"),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    detail: text("detail"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("team_activity_owner_idx").on(t.scope, t.ownerId, t.createdAt)],
);

/** What Growpefy last sent to a store's Meta catalog, per product variant (to send only what changed). */
export const metaCatalogItems = pgTable(
  "meta_catalog_items",
  {
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    retailerId: text("retailer_id").notNull(),
    hash: text("hash").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.storeId, t.retailerId] })],
);

/** A shopper's account on one store's website. Orders are matched by verified phone / email. */
export const storeCustomers = pgTable(
  "store_customers",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    firstName: text("first_name").notNull().default(""),
    lastName: text("last_name").notNull().default(""),
    phone: text("phone"), // 10 digits
    email: text("email"), // lowercase
    phoneVerifiedAt: timestamp("phone_verified_at", { withTimezone: true }),
    emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
    passwordHash: text("password_hash"),
    address: jsonb("address").$type<{ address1: string; address2: string; landmark: string; city: string; state: string; pincode: string } | null>(),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("store_customers_phone_key").on(t.storeId, t.phone).where(sql`phone is not null`),
    uniqueIndex("store_customers_email_key").on(t.storeId, t.email).where(sql`email is not null`),
  ],
);
export type StoreCustomer = typeof storeCustomers.$inferSelect;

/** One-time codes for shoppers logging in to a store's website. */
export const customerOtps = pgTable(
  "customer_otps",
  {
    id: text("id").primaryKey(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    channel: text("channel").notNull(), // phone | email
    target: text("target").notNull(),
    codeHash: text("code_hash").notNull(),
    attempts: integer("attempts").notNull().default(0),
    ip: text("ip"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("customer_otps_target_idx").on(t.storeId, t.target, t.createdAt)],
);

/** Files library: every photo, video and document a store uploaded (the file itself is in the media bucket). */
export const storeFiles = pgTable(
  "store_files",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    key: text("key").notNull().unique(), // bucket key: stores/<id>/<yyyy>/<mm>/<random>.<ext>
    url: text("url").notNull(),
    name: text("name").notNull(), // original file name
    kind: text("kind").$type<"image" | "video" | "document">().notNull(),
    mime: text("mime").notNull(),
    bytes: integer("bytes").notNull().default(0),
    width: integer("width"),
    height: integer("height"),
    alt: text("alt").notNull().default(""),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("store_files_store_idx").on(t.storeId, t.createdAt)],
);
export type StoreFile = typeof storeFiles.$inferSelect;

/** Navigation menus a store builds (Storefront → Menus) and shows in its header or footer. */
export type MenuItem = {
  id: string; title: string;
  kind: "home" | "all" | "category" | "product" | "page" | "url";
  ref?: string; // handle of the category / product / page
  url?: string; // custom link
  children?: MenuItem[]; // one level of sub-items (a dropdown in the header)
};
export const storeMenus = pgTable(
  "store_menus",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    handle: text("handle").notNull(),
    items: jsonb("items").$type<MenuItem[]>().notNull().default([]),
    inHeader: boolean("in_header").notNull().default(false),
    inFooter: boolean("in_footer").notNull().default(false),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("store_menus_handle_idx").on(t.storeId, t.handle)],
);
export type StoreMenu = typeof storeMenus.$inferSelect;

/** Emails from the website's newsletter signup (Growpefy Store themes). */
export const storeSubscribers = pgTable(
  "store_subscribers",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    source: text("source"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("store_subscribers_email_idx").on(t.storeId, t.email)],
);

/** Hosting usage bill for one store and one billing period (super admin fills it; the store sees it under Railway Usage). */
export type UsageLine = { key: string; label: string; unit: string; qty: number; ratePaise: number; amountPaise: number };
export const usageBills = pgTable("usage_bills", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
  periodStart: date("period_start", { mode: "string" }).notNull(),
  periodEnd: date("period_end", { mode: "string" }).notNull(),
  lines: jsonb("lines").$type<UsageLine[]>().notNull().default([]),
  status: text("status").$type<"draft" | "due" | "paid">().notNull().default("draft"),
  dueDate: date("due_date", { mode: "string" }),
  paidAt: timestamp("paid_at", { withTimezone: true }),
  note: text("note"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("usage_bills_store_idx").on(t.storeId, t.periodStart)]);
export type UsageBill = typeof usageBills.$inferSelect;

/** Wai questions and tokens per store per day (IST). */
export const aiUsage = pgTable("ai_usage", {
  storeId: integer("store_id").notNull(),
  day: date("day").notNull(),
  questions: integer("questions").notNull().default(0),
  tokensIn: bigint("tokens_in", { mode: "number" }).notNull().default(0),
  tokensOut: bigint("tokens_out", { mode: "number" }).notNull().default(0),
  cacheRead: bigint("cache_read", { mode: "number" }).notNull().default(0),
  cacheWrite: bigint("cache_write", { mode: "number" }).notNull().default(0),
}, (t) => ({ pk: primaryKey({ columns: [t.storeId, t.day] }) }));

/** One phone call from the store's phone system (Superfone call logs), deduplicated on the provider's call id. */
export const storeCalls = pgTable("store_calls", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
  callId: text("call_id").notNull(), // Superfone cdr_uuid
  direction: text("direction").notNull(), // in | out
  phone: text("phone").notNull().default(""), // customer, last 10 digits
  customerName: text("customer_name").notNull().default(""),
  agent: text("agent").notNull().default(""),
  agentPhone: text("agent_phone").notNull().default(""),
  disposition: text("disposition").notNull().default(""), // ANSWER, NOANSWER, BUSY, CANCEL…
  answered: boolean("answered").notNull().default(false),
  talkSec: integer("talk_sec").notNull().default(0),
  ringSec: integer("ring_sec").notNull().default(0),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  recordingUrl: text("recording_url"),
  recordingUntil: timestamp("recording_until", { withTimezone: true }),
  summary: text("summary"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("store_calls_call_uniq").on(t.storeId, t.callId), index("store_calls_store_started_idx").on(t.storeId, t.startedAt), index("store_calls_phone_idx").on(t.storeId, t.phone)]);

/** Questions Wai (as the founder's avatar) couldn't answer: the super admin sees them and can answer. */
export const waiQuestions = pgTable("wai_questions", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
  memberId: integer("member_id"),
  asker: text("asker").notNull(),
  question: text("question").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  answer: text("answer"),
  answeredAt: timestamp("answered_at", { withTimezone: true }),
  dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
});

/** Courier tickets from the delivery-day calls: the caller's note, the AI's English version (≤300 chars per part), status. */
export const ofdTickets = pgTable("ofd_tickets", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
  orderId: text("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  memberId: integer("member_id"),
  actor: text("actor").notNull(),
  original: text("original").notNull(),
  parts: jsonb("parts").$type<string[]>().notNull().default([]),
  status: text("status").$type<"open" | "raised" | "solved">().notNull().default("open"),
  courierTicket: text("courier_ticket"),
  raisedBy: text("raised_by"),
  raisedAt: timestamp("raised_at", { withTimezone: true }),
  solvedBy: text("solved_by"),
  solvedReason: text("solved_reason"),
  solvedAt: timestamp("solved_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("ofd_tickets_store_idx").on(t.storeId, t.status, t.createdAt), index("ofd_tickets_order_idx").on(t.orderId)]);

/** Team breaks: a member on a break still gets orders in turn (round robin doesn't stop). */
export const teamBreaks = pgTable("team_breaks", {
  id: serial("id").primaryKey(),
  memberId: integer("member_id").notNull().references(() => teamMembers.id, { onDelete: "cascade" }),
  ownerId: integer("owner_id").notNull(),
  kind: text("kind").notNull().default("break"), // lunch | namaz | tea | personal | break
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp("ended_at", { withTimezone: true }),
}, (t) => [index("team_breaks_member_idx").on(t.memberId, t.startedAt)]);

/** Leave requests. Approved full-day leave: the member gets no new orders on those days. */
export const teamLeaves = pgTable("team_leaves", {
  id: serial("id").primaryKey(),
  memberId: integer("member_id").notNull().references(() => teamMembers.id, { onDelete: "cascade" }),
  ownerId: integer("owner_id").notNull(),
  fromDate: date("from_date", { mode: "string" }).notNull(),
  toDate: date("to_date", { mode: "string" }).notNull(),
  kind: text("kind").$type<"full" | "half">().notNull().default("full"),
  reason: text("reason"),
  status: text("status").$type<"pending" | "approved" | "rejected" | "cancelled">().notNull().default("pending"),
  decidedBy: text("decided_by"),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  openEnded: boolean("open_ended").notNull().default(false), // until the owner presses "Back at work" (to_date is then far ahead)
  paidDays: integer("paid_days"), // approved: how many of the days are paid (the rest come off the salary)
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("team_leaves_owner_idx").on(t.ownerId, t.status), index("team_leaves_member_idx").on(t.memberId, t.fromDate)]);

/** Incentive amounts locked on payout day (25th): later changes go to the next payout as carry forward. */
export const paySnapshots = pgTable("pay_snapshots", {
  id: serial("id").primaryKey(),
  memberId: integer("member_id").notNull().references(() => teamMembers.id, { onDelete: "cascade" }),
  month: text("month").notNull(), // the batch month, YYYY-MM
  kind: text("kind").$type<"main" | "carry">().notNull(),
  paise: integer("paise").notNull(),
  detail: jsonb("detail"),
  lockedAt: timestamp("locked_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("pay_snapshots_uq").on(t.memberId, t.month, t.kind)]);

/** A member's first activity each day (late warnings against their shift start; pay is never cut for it). */
export const teamDays = pgTable("team_days", {
  memberId: integer("member_id").notNull().references(() => teamMembers.id, { onDelete: "cascade" }),
  day: date("day", { mode: "string" }).notNull(),
  firstSeen: timestamp("first_seen", { withTimezone: true }).notNull().defaultNow(),
  lateMins: integer("late_mins").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.memberId, t.day] })]);

/** Phone app installs that get push notifications (Firebase Cloud Messaging token). memberId null = the owner. */
export const pushTokens = pgTable("push_tokens", {
  token: text("token").primaryKey(),
  userId: integer("user_id").notNull(),
  memberId: integer("member_id"),
  platform: text("platform").notNull().default("android"),
  prefs: jsonb("prefs").$type<Partial<import("~/lib/notify-prefs").NotifyPrefs>>().notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  seenAt: timestamp("seen_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("push_tokens_user_idx").on(t.userId)]);

/** Website assistant chats (one per visitor's browser session). */
export const siteBotChats = pgTable(
  "site_bot_chats",
  {
    id: text("id").primaryKey(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    messages: jsonb("messages").$type<{ role: "user" | "assistant"; text: string; at: string }[]>().notNull().default([]),
    phone: text("phone"),
    orderId: text("order_id"),
    page: text("page"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("site_bot_chats_store_idx").on(t.storeId, t.updatedAt)],
);
export type SiteBotChat = typeof siteBotChats.$inferSelect;

// ---------- Stock (owner level, shared by all the owner's stores) ----------
// An item is the owner's own product name (e.g. "CiberModa Watch"); models are the manufacturer's models behind it
// (T500, S8 Pro…), which change over time. Each purchase brings lots (model × qty × rate) and one courier charge shared
// per piece. Pieces go out oldest first, but RTO pieces back at the warehouse go first of all.
export type PackStyle = "box" | "panni";
export type ReturnCondition = "ok" | "outer_damaged" | "inner_damaged" | "product_damaged" | "stolen";
export type PackKey = "label" | "outer_box" | "inner_box" | "heat_panni" | "meesho_panni";
export type LotState = "raw" | "box" | "panni" | "rto_box" | "rto_panni" | "rto_label";

export const stockItems = pgTable("stock_items", {
  id: serial("id").primaryKey(),
  ownerId: integer("owner_id").notNull(),
  name: text("name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("stock_items_owner_idx").on(t.ownerId)]);

export const stockModels = pgTable("stock_models", {
  id: serial("id").primaryKey(),
  itemId: integer("item_id").notNull().references(() => stockItems.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Which store products are this stock item (an order line of one of them takes a piece). */
export const stockLinks = pgTable("stock_links", {
  id: serial("id").primaryKey(),
  itemId: integer("item_id").notNull().references(() => stockItems.id, { onDelete: "cascade" }),
  storeId: integer("store_id").notNull(),
  catalogItemId: integer("catalog_item_id").notNull(),
}, (t) => [uniqueIndex("stock_links_uq").on(t.storeId, t.catalogItemId)]);

export const stockPurchases = pgTable("stock_purchases", {
  id: serial("id").primaryKey(),
  ownerId: integer("owner_id").notNull(),
  receivedOn: date("received_on", { mode: "string" }).notNull(),
  courierPaise: integer("courier_paise").notNull().default(0),
  note: text("note"),
  // The supplier's bill, for the CA (input tax credit). Amounts are this account's share of the bill.
  supplier: text("supplier"),
  supplierGstin: text("supplier_gstin"),
  invoiceNo: text("invoice_no"),
  invoiceDate: date("invoice_date", { mode: "string" }),
  taxablePaise: integer("taxable_paise"),
  gstPaise: integer("gst_paise"),
  /** The full bill when it is shared with another account (e.g. half each) */
  billTotalPaise: integer("bill_total_paise"),
  sharePct: integer("share_pct").notNull().default(100),
  billPending: boolean("bill_pending").notNull().default(false),
  /** The supplier's bill itself (PDF / photo), kept private: the owner, stock manager and CA can download it */
  billFiles: jsonb("bill_files").$type<{ key: string; name: string; type: string; at: string }[]>().notNull().default([]),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("stock_purchases_owner_idx").on(t.ownerId, t.receivedOn)]);

export const stockLots = pgTable("stock_lots", {
  id: serial("id").primaryKey(),
  purchaseId: integer("purchase_id").notNull().references(() => stockPurchases.id, { onDelete: "cascade" }),
  ownerId: integer("owner_id").notNull(),
  itemId: integer("item_id").notNull(),
  modelId: integer("model_id").notNull(),
  qty: integer("qty").notNull(),
  unitPaise: integer("unit_paise").notNull(),
  courierEachPaise: integer("courier_each_paise").notNull().default(0),
  /** raw = not packed yet (packed in the style of the day when it goes out); box / panni = already packed;
   *  rto_box / rto_panni / rto_label = RTO pieces at the start that go out first (outer box + label / courier panni + label / label only) */
  state: text("state").$type<LotState>().notNull().default("raw"),
}, (t) => [index("stock_lots_owner_idx").on(t.ownerId)]);

/** Packing material bought in a purchase. Its landed cost per piece (price + transport share, before GST) becomes the
 *  packing rate from the purchase date. key "other" (tape and the like) is only a bill line, not a per-parcel cost. */
export const stockPackBuys = pgTable("stock_pack_buys", {
  id: serial("id").primaryKey(),
  purchaseId: integer("purchase_id").notNull().references(() => stockPurchases.id, { onDelete: "cascade" }),
  ownerId: integer("owner_id").notNull(),
  key: text("key").$type<PackKey | "other">().notNull(),
  name: text("name").notNull(),
  /** Units on the bill (rolls, pieces) and pieces per unit (a label roll = 400 labels) */
  qty: integer("qty").notNull(),
  perUnit: integer("per_unit").notNull().default(1),
  costPaise: integer("cost_paise").notNull(),
  transportPaise: integer("transport_paise").notNull().default(0),
  rateId: integer("rate_id"),
  /** Orders this lot of material covers (300 panni can last 400 orders when RTO packs are reused). Empty = one per piece. */
  parcels: integer("parcels"),
}, (t) => [index("stock_pack_buys_owner_idx").on(t.ownerId)]);

/** Packing material rates from a date (label ₹0.40, outer box ₹12.5 …). */
export const stockPackRates = pgTable("stock_pack_rates", {
  id: serial("id").primaryKey(),
  ownerId: integer("owner_id").notNull(),
  key: text("key").$type<PackKey>().notNull(),
  paise: integer("paise").notNull(),
  fromDate: date("from_date", { mode: "string" }).notNull(),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("stock_pack_rates_owner_idx").on(t.ownerId, t.key, t.fromDate)]);

/** How new pieces are packed from a date: box (inner box + heat panni + outer box) or panni (inner box + heat panni + Meesho panni). */
export const stockPackStyles = pgTable("stock_pack_styles", {
  id: serial("id").primaryKey(),
  ownerId: integer("owner_id").notNull(),
  style: text("style").$type<PackStyle>().notNull(),
  fromDate: date("from_date", { mode: "string" }).notNull(),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** One piece sent out with an order. source: lot (new stock), return (an RTO piece sent again), short (no stock entered), skip (order has no stock items). */
export const stockMoves = pgTable("stock_moves", {
  id: serial("id").primaryKey(),
  ownerId: integer("owner_id").notNull(),
  orderId: text("order_id").notNull(),
  storeId: integer("store_id").notNull(),
  itemId: integer("item_id").notNull(),
  modelId: integer("model_id"),
  source: text("source").$type<"lot" | "return" | "short" | "skip" | "legacy">().notNull(), // legacy: already with the courier when stock began
  lotId: integer("lot_id"),
  returnId: integer("return_id"),
  productPaise: integer("product_paise"),
  packPaise: integer("pack_paise").notNull().default(0),
  packStyle: text("pack_style").$type<PackStyle>(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("stock_moves_order_idx").on(t.orderId), index("stock_moves_owner_idx").on(t.ownerId, t.at), index("stock_moves_lot_idx").on(t.lotId)]);

/** A piece back from RTO, checked by the stock manager. Usable ones go out again first. */
export const stockReturns = pgTable("stock_returns", {
  id: serial("id").primaryKey(),
  ownerId: integer("owner_id").notNull(),
  moveId: integer("move_id").notNull(),
  orderId: text("order_id").notNull(),
  storeId: integer("store_id").notNull(),
  itemId: integer("item_id").notNull(),
  modelId: integer("model_id"),
  productPaise: integer("product_paise"),
  packStyle: text("pack_style").$type<PackStyle>(),
  condition: text("condition").$type<ReturnCondition>().notNull(),
  repackStyle: text("repack_style").$type<PackStyle>(),
  repackPaise: integer("repack_paise").notNull().default(0),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  receivedBy: text("received_by"),
  usedMoveId: integer("used_move_id"),
}, (t) => [uniqueIndex("stock_returns_move_uq").on(t.moveId), index("stock_returns_owner_idx").on(t.ownerId, t.receivedAt)]);

/** A parcel the courier lost, or an RTO that came back stolen: the money claimed back from the courier.
 *  status: open (not claimed yet) → claimed (claim filed) → received (money came, counts in the P&L on that day) / rejected. */
export type LostClaimStatus = "open" | "claimed" | "received" | "rejected";
export const lostClaims = pgTable("lost_claims", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull(),
  orderId: text("order_id").notNull(),
  kind: text("kind").$type<"lost" | "stolen">().notNull(),
  /** What the piece(s) cost us (from Stock), for comparing with what the courier paid */
  valuePaise: integer("value_paise"),
  status: text("status").$type<LostClaimStatus>().notNull().default("open"),
  amountPaise: integer("amount_paise"),
  receivedOn: date("received_on", { mode: "string" }),
  note: text("note"),
  updatedBy: text("updated_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("lost_claims_order_uq").on(t.orderId), index("lost_claims_store_idx").on(t.storeId, t.status)]);

// ---------- Mail inbox (the store's own mailbox, e.g. ndr@growpefy.com) ----------
export type Mailbox = {
  address: string; name?: string; user: string; pass: string; // pass is sealed
  imapHost: string; imapPort: number; smtpHost: string; smtpPort: number;
  /** NDR escalations: level 1 (after the courier ticket) and level 2, plus anyone always copied */
  ndrTo?: string; ndrEscalate?: string; ndrCc?: string;
  /** Per folder: UIDVALIDITY and the last UID already copied */
  sync?: Record<string, { validity: string; last: number }>;
  lastSyncAt?: string; error?: string | null;
};
export type MailAttachment = { name: string; type: string; size: number; index: number };
export const mailMessages = pgTable(
  "mail_messages",
  {
    id: serial("id").primaryKey(),
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    /** in = received, out = sent */
    direction: text("direction").notNull(),
    folder: text("folder"),
    uid: integer("uid"),
    messageId: text("message_id"),
    threadKey: text("thread_key").notNull(),
    inReplyTo: text("in_reply_to"),
    refs: text("refs"),
    fromAddr: text("from_addr").notNull().default(""),
    fromName: text("from_name"),
    toAddr: text("to_addr").notNull().default(""),
    cc: text("cc"),
    subject: text("subject").notNull().default(""),
    text: text("text").notNull().default(""),
    html: text("html"),
    attachments: jsonb("attachments").$type<MailAttachment[]>().notNull().default([]),
    orderId: text("order_id"),
    awb: text("awb"),
    /** ndr1 / ndr2: escalation mail sent from a Wai alert */
    kind: text("kind"),
    ticket: text("ticket"),
    sentBy: text("sent_by"),
    /** Sent through the mail API: its id there, and the latest delivery event (delivered, bounced, ...) */
    providerId: text("provider_id"),
    delivery: text("delivery"),
    seen: boolean("seen").notNull().default(false),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("mail_messages_store_idx").on(t.storeId, t.at),
    index("mail_messages_thread_idx").on(t.storeId, t.threadKey),
    index("mail_messages_order_idx").on(t.orderId),
    uniqueIndex("mail_messages_msgid_uq").on(t.storeId, t.messageId),
  ],
);
export type MailMessage = typeof mailMessages.$inferSelect;

// ---------- Ad spend saved day by day (so the P&L keeps it when Meta doesn't answer) ----------
export const adSpendDaily = pgTable(
  "ad_spend_daily",
  {
    storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
    day: date("day").notNull(),
    /** Rupees, as Meta reports */
    spend: real("spend").notNull().default(0),
    purchases: integer("purchases").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.storeId, t.day] })],
);

/** A store's own other expenses (rent, electricity, internet, tea …) entered by the owner: a cost in the P&L on their day. */
export const storeExpenses = pgTable("store_expenses", {
  id: serial("id").primaryKey(),
  storeId: integer("store_id").notNull().references(() => stores.id, { onDelete: "cascade" }),
  day: date("day", { mode: "string" }).notNull(),
  category: text("category").notNull(),
  amountPaise: integer("amount_paise").notNull(),
  note: text("note"),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("store_expenses_store_day_idx").on(t.storeId, t.day)]);
export type StoreExpense = typeof storeExpenses.$inferSelect;
