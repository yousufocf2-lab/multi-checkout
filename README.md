# Growpefy

Growpefy is a D2C growth platform for Indian online stores. It gives one admin panel for many stores:
a fast mobile-first checkout, full storefront websites, orders and shipping, COD/RTO control,
WhatsApp with an AI salesman (Wai), ads reporting, a prepaid wallet and P&L.

Stack: **Remix (Vite) + Express**, **Postgres with Drizzle**, Tailwind. Hosted on Railway.
Repo: <https://github.com/yousufocf2-lab/multi-checkout> (deploys from `main`).

---

## What it does

### Checkout
- One-page or 3-step checkout (mobile → address → payment), opened from a Shopify theme, a WooCommerce site
  or a Growpefy storefront.
- Payment methods: **Pay online**, **Cash on Delivery**, **Partial COD** (pay a part now).
  The store chooses which method shows first and is selected (Checkout design → "Payment method shown first").
- Online / COD discounts, coupons, bank offers, upsells ("You may also like"), tipping, free gifts.
- OTP verification (MSG91), saved addresses, pincode → city/state lookup.
- Checkout design: colours, fonts, logo, section order, button text, presets, live preview.
- Prices are always re-read on the server; the price sent by the browser is never trusted.
- COD prepaid offer: COD orders can be converted to prepaid later through a pay link.

### Payment gateways (`app/lib/gateways`)
PayU, Cashfree, Razorpay, PhonePe, Paytm, Easebuzz, CCAvenue.
- Every payment is verified with the gateway (callback, webhook and re-check) before the order changes.
- Keys are tested on save; masked keys (`****…`) are rejected.
- A store can take online payments through another store's gateway account (no keys needed on the borrowing store).

### Stores and storefronts
- Shopify (OAuth app, order push, product sync), WooCommerce (`wordpress/growpefy-woocommerce` plugin)
  and native Growpefy storefronts (themes, pages, menus, custom domains via Cloudflare).
- Copy a full website from one store to another.
- Store PIN lock, team members with roles, collaborators.

### Orders, shipping, RTO
- Orders list with filters, edit, notes, tags, calls, follow-ups, abandoned checkout recovery.
- Couriers: Delhivery, Shiprocket and others (`app/lib/couriers`). Labels (single, batch, marketplace),
  invoices, auto-ship, tracking page, NDR / out-for-delivery calls and tickets.
- COD rules, blocklist, RTO Shield and risk scoring.
- Remittance and COD settlement tracking.

### WhatsApp and Wai
- Growpefy's shared WhatsApp number, or the store's own number (Meta Cloud API, own WABA).
- Template alerts (order confirm with Confirm / Cancel buttons, shipped, delivered, recovery…);
  "Create all templates" for own numbers.
- Inbox with customer photos, videos and voice notes.
- **Wai**: an AI salesman that answers customers in their own language and script, looks up orders,
  gives delivery windows by state, sends pay links and the prepaid offer. Managers can stop or turn Wai back on
  per customer; staff hand-offs resume Wai when they finish.

### Ads and analytics
- Meta (Facebook) ads: spend, ROAS, real cost per order, campaign/day breakdown; Pixel + Conversions API.
- Google Ads reporting.
- Overview dashboard, compare stores, sales rank, team reports.

### Money
- Prepaid wallet per store: usage charges (OTP, WhatsApp templates, Wai replies, sale fees) with
  fractional-paise carry. Platform rates in `app/lib/wallet.ts`; per-store special rates on the store's Wallet page.
- Billing override per store (subscription, sale fee, P&L from counts, no hosting).
- **P&L** (`app/lib/pnl.server.ts`): revenue, product/shipping/ad costs and Growpefy costs
  (sale fees, OTP, WhatsApp, hosting by bill period, monthly subscription). Month picker on the P&L page.
- Super-admin: wallets, recharges, plans, usage bills, dropshipping (Shipnex).

---

## Project layout

```
app/
  routes/        Remix routes
    c.$sessionId.tsx      the checkout
    store.$id.*           store admin pages (orders, payments, design, whatsapp, wallet, P&L…)
    dashboard.*           super-admin / owner dashboard pages
    s.$slug.* sfhost.*    storefront
    api.* webhooks.* payu.* proxy.*   integrations and callbacks
  lib/           server logic (*.server.ts) and shared helpers
    gateways/    payment gateway adapters
    couriers/    courier adapters
  components/    UI components
  db/schema.ts   Drizzle schema
drizzle/         SQL migrations + meta/_journal.json
scripts/migrate.mjs   runs pending migrations on every start
server.mjs       Express server
wordpress/       WooCommerce plugin
```

---

## Run locally

```bash
cp .env.example .env     # fill in the values
npm install
npm run dev              # or: npm run build && npm start
```

`npm start` runs the migrations first, then starts the server. Node 20+.

## Migrations

Migrations are hand-written SQL:

1. Add `drizzle/NNNN_short_name.sql` (next number after the last file).
2. Add a matching entry to `drizzle/meta/_journal.json`.
3. Update `app/db/schema.ts` if columns change.

They run automatically on deploy.

## Before committing

```bash
npx tsc --noEmit
npm run build
```

## Deploy (Railway)

- Service builds with `npm run build` and starts with `npm start` (`railway.json`); health check `/healthz`.
- Push to `main` → Railway deploys. Check the deploy logs and the live site after each push.

## Environment variables

Required:

| Variable | What it is |
|---|---|
| `DATABASE_URL` | Postgres connection string |
| `APP_URL` | Public URL of the app |
| `ADMIN_PASSWORD` | Super-admin password (`ADMIN_EMAIL` optional, default `admin`) |
| `SESSION_SECRET` | Long random string for sessions |

Optional, by feature:

- **Checkout / domains**: `CHECKOUT_DOMAIN`, `CLOUDFLARE_API_TOKEN`, `CF_PROXY_KEY`, `ALLOW_SIGNUP`, `SESSION_IDLE_MINUTES`
- **OTP (MSG91)**: `MSG91_AUTH_KEY`, `MSG91_WIDGET_ID`, `MSG91_TOKEN_AUTH`, `MSG91_OTP_TEMPLATE_ID`, `MSG91_OTP_LENGTH`
- **WhatsApp (shared number)**: `WA_ACCESS_TOKEN`, `WA_PHONE_NUMBER_ID`, `WA_APP_SECRET`, `WA_VERIFY_TOKEN`,
  `WA_CONFIRM_TEMPLATE`, `WA_FOLLOWUP_TEMPLATE`, `WA_RECOVERY_TEMPLATE`, `META_API_VERSION`
- **AI**: `AI_PROVIDER`, `AI_MODEL`, `AI_STORES`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GEMINI_MODEL`
- **Platform payments (wallet recharges)**: `PLATFORM_PAYU_KEY`, `PLATFORM_PAYU_SALT`, `PLATFORM_PAYU_MODE`
- **Email**: `RESEND_API_KEY`, `MAIL_FROM`, `STORE_MAIL_FROM`, `EMAIL_TEST_MODE`, `ADMIN_NOTIFY_EMAIL`, `ADMIN_NOTIFY_PHONE`
- **Media storage (S3)**: `MEDIA_S3_BUCKET`, `MEDIA_S3_ENDPOINT`, `MEDIA_S3_REGION`, `MEDIA_S3_KEY`, `MEDIA_S3_SECRET`
- **Google**: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_ADS_*`, `GOOGLE_SITE_VERIFICATION`, `BING_SITE_VERIFICATION`
- **Couriers / calls**: `DELHIVERY_BASE_URL`, `ORDER_CALL_PROVIDERS`
- **Demo**: `DEMO_PASSWORD`

## Notes

- Store gateway keys and tokens live in the database: keep Postgres private (Railway private networking).
- Customers never see the words "Shopify" or "Railway" in checkout or messages.
- No fake content in stores: no made-up coupons, counters or countdowns.
