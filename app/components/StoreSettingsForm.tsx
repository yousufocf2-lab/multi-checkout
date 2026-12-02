import { Form } from "@remix-run/react";
import { useState } from "react";
import { Section, SelectField, SubmitButton, TextField, Toggle } from "./ui";
import { GatewaysEditor, type GatewayView } from "./GatewaysEditor";
import { storePath } from "~/lib/store-code";

export type StoreFormValues = {
  name?: string; slug?: string; platform?: "shopify" | "woocommerce" | "growpefy"; hasWooSecret?: boolean; shopDomain?: string; storefrontUrl?: string; checkoutDomain?: string | null; active?: boolean;
  clientId?: string | null; apiVersion?: string; hasAdminToken?: boolean; hasClientSecret?: boolean;
  payuViaStorefront?: boolean; gatewayViews?: GatewayView[]; webhookBase?: string;
  codEnabled?: boolean; codCooldownHours?: number; codBlockAfterPrepaid?: boolean;
  metaAdAccountId?: string | null; metaPixelId?: string | null; metaApiVersion?: string; metaFireCodPurchase?: boolean; metaDelivered?: boolean;
  hasMetaToken?: boolean; hasCapiToken?: boolean;
  id?: number; googleConnected?: boolean; googleAdsCustomerId?: string | null; googleConversionActionName?: string | null; googleTagId?: string | null;
  logoUrl?: string | null; primaryColor?: string; supportPhone?: string | null; popupCheckout?: boolean; proxyCheckout?: boolean;
  connectStatus?: string | null; installUrl?: string | null;
};


const saved = (yes?: boolean) => (yes ? "Saved. Leave blank to keep it." : undefined);

export function StoreSettingsForm({ values = {}, errors = {}, submitLabel, isNew, siteSuggestions = [], lockPlatform, isAdmin }: {
  values?: StoreFormValues; errors?: Record<string, string>; submitLabel: string; isNew?: boolean;
  /** The platform was already picked on the page (no picker in the form). */
  lockPlatform?: boolean;
  /** Growpefy team viewing: always show the Shopify app fields. */
  isAdmin?: boolean;
  /** Websites the owner gave at signup (not yet connected): pre-fill and suggest them. */
  siteSuggestions?: { url: string; platform: string }[];
}) {
  const v = values;
  const own = v.platform === "growpefy"; // Growpefy Store: no Shopify / WordPress fields
  const [platform, setPlatform] = useState<"shopify" | "woocommerce">(v.platform === "woocommerce" ? "woocommerce" : "shopify");
  // Picking a suggested website also picks its platform (when it's Shopify or WooCommerce)
  const onSite = (url: string) => {
    const hit = siteSuggestions.find((x) => x.url === url || x.url.replace(/^https?:\/\//, "") === url);
    if (isNew && !lockPlatform && hit && (hit.platform === "shopify" || hit.platform === "woocommerce")) setPlatform(hit.platform);
  };
  const woo = platform === "woocommerce";
  // Stores connected with "Get credentials": Growpefy's team made the app, so the owner doesn't see its keys
  const managed = !woo && !isAdmin && Boolean(v.connectStatus || v.installUrl);

  return (
    <Form method="post" className="space-y-5" noValidate>
      {isNew && lockPlatform && <input type="hidden" name="platform" value={platform} />}
      {isNew && !lockPlatform ? (
        <Section title="Store platform" description="Where your store runs. This can't be changed later.">
          <input type="hidden" name="platform" value={platform} />
          <div className="grid gap-3 sm:grid-cols-2" role="radiogroup" aria-label="Store platform">
            {([["shopify", "Shopify", "Connect with a Shopify app. Checkout and Buy it now open Growpefy."], ["woocommerce", "WooCommerce", "Install the Growpefy plugin on WordPress. The Checkout page opens Growpefy."]] as const).map(([id, label, text]) => (
              <button key={id} type="button" role="radio" aria-checked={platform === id} onClick={() => setPlatform(id)}
                className={`rounded-xl border-2 p-4 text-left transition ${platform === id ? "border-pine bg-pine-tint/40" : "border-rule hover:border-rule-strong"}`}>
                <span className="flex items-center gap-2 font-semibold"><span className={`h-4 w-4 rounded-full border-2 ${platform === id ? "border-pine bg-pine shadow-[inset_0_0_0_3px_white]" : "border-rule-strong"}`} />{label}</span>
                <span className="mt-1 block text-xs text-ink-soft">{text}</span>
              </button>
            ))}
          </div>
        </Section>
      ) : null}

      <Section title="Store details" description="How this store is identified on your checkout.">
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField label="Store name" name="name" defaultValue={v.name} error={errors.name} placeholder="Your brand" required />
          <TextField label="Store ID" name="slug" defaultValue={v.slug} error={errors.slug} placeholder="your-brand" hint="Lowercase letters, numbers and dashes. Used in the theme script and your checkout address." required />
          {!woo && !own && <TextField label="Shopify domain" name="shopDomain" defaultValue={v.shopDomain} error={errors.shopDomain} placeholder="your-brand.myshopify.com" hint="Settings → Domains in Shopify admin" required />}
          {!own && <TextField label={woo ? "WordPress site address" : "Store website"} name="storefrontUrl" defaultValue={v.storefrontUrl} error={errors.storefrontUrl} placeholder="https://yourbrand.com"
            hint={woo ? "Settings → General → Site Address (URL) in WordPress" : siteSuggestions.length > 1 ? "Pick one of the websites you gave us, or type another." : undefined} required
            list={siteSuggestions.length ? "gp-site-suggestions" : undefined} onChange={(e) => onSite(e.currentTarget.value)} />}
          {siteSuggestions.length > 0 && <datalist id="gp-site-suggestions">{siteSuggestions.map((x) => <option key={x.url} value={x.url} />)}</datalist>}
          <TextField label="Support phone" name="supportPhone" defaultValue={v.supportPhone ?? ""} placeholder="+91 98765 43210" hint="Shown on the checkout for help." />
        </div>
        <div className={`mt-4 space-y-4 border-t border-rule pt-4 ${woo || own ? "hidden" : ""}`}>
          <Toggle name="proxyCheckout" label="Open checkout on your own website (recommended)"
            description={`Checkout, payment and the thank-you page open on ${v.storefrontUrl ? v.storefrontUrl.replace(/^https?:\/\//, "").replace(/\/+$/, "") : "your store"}/apps/growpefy/…, so your Meta and Google ads see every order on your own store. Uses the App Proxy in your Shopify app. If it isn't working, checkout opens on your Growpefy address instead.`}
            defaultChecked={v.proxyCheckout ?? true} />
          <Toggle name="popupCheckout" label="Open checkout as a popup" description="Only when checkout can't open on your own website. Checkout opens over your store; on phones it fills the screen like a normal page." defaultChecked={v.popupCheckout ?? true} />
        </div>
        {!isNew && <div className="mt-4 border-t border-rule pt-4"><Toggle name="active" label="Checkout is live" description="When off, the theme script stops opening this checkout." defaultChecked={v.active ?? true} /></div>}
        {isNew && <input type="hidden" name="active" value="on" />}
      </Section>

      {own ? null : woo ? (
        <Section title="WooCommerce plugin" description="Growpefy talks to your store through a small WordPress plugin. Every request is signed with a secret key.">
          <p className="text-sm text-ink-soft">{isNew ? "After you save, the Setup page gives you the plugin to install and the Store ID and secret key to paste in it." : <>Plugin download, Store ID and secret key are on the <b className="text-ink">Setup</b> page.</>}</p>
          {!isNew && v.hasWooSecret && <div className="mt-4 border-t border-rule pt-4"><Toggle name="rotateWooSecret" label="Make a new secret key" description="The old key stops working right away. Paste the new one in the plugin after saving." /></div>}
        </Section>
      ) : managed ? (
        <Section title="Shopify connection" description="Growpefy set up the Shopify app for this store. Nothing to fill in here.">
          <p className="text-sm text-ink-soft">{v.hasAdminToken ? "Your Shopify store is connected." : <>Connect your store from the <b className="text-ink">Setup</b> page.</>}</p>
        </Section>
      ) : (
      <Section title="Shopify app" description="Create an app in the Shopify Dev Dashboard, then paste its credentials here. You'll connect it in the next step.">
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField label="Client ID" name="clientId" defaultValue={v.clientId ?? ""} error={errors.clientId} autoComplete="off" />
          <TextField label="Client secret" name="clientSecret" type="password" autoComplete="new-password" hint={saved(v.hasClientSecret)} />
          <TextField label="Admin API token (optional)" name="adminToken" type="password" autoComplete="new-password" placeholder="shpat_…"
            hint={v.hasAdminToken ? "Connected. Leave blank to keep it." : "Only for older custom apps. Most stores use Connect with Shopify."} />
          <TextField label="API version" name="apiVersion" defaultValue={v.apiVersion ?? "2025-07"} />
        </div>
        {v.hasAdminToken && <div className="mt-4 border-t border-rule pt-4"><Toggle name="clearAdminToken" label="Disconnect Shopify" description="Removes the saved access token on save." /></div>}
      </Section>
      )}

      {isNew ? (<>
      <Section title="Payment gateways" description="Connect up to 3 gateways. Payments go straight to your account. If the primary has a problem, the backup takes over.">
        <GatewaysEditor initial={v.gatewayViews ?? []} errors={errors} webhookBase={v.webhookBase} />
        <label className={`mt-4 flex cursor-pointer items-start gap-2.5 rounded-lg border border-rule p-3 ${woo || own ? "hidden" : ""}`}>
          <input type="checkbox" name="payuViaStorefront" defaultChecked={v.payuViaStorefront} className="mt-0.5 h-4 w-4" />
          <span className="text-sm"><b>Start payments from the store's own website</b>
            <span className="block text-xs text-ink-faint">For gateways that only allow your registered website (PayU, Cashfree, CCAvenue). Payments start from {v.storefrontUrl ? v.storefrontUrl.replace(/^https?:\/\//, "") : "your store"}/apps/growpefy/… Needs App Proxy in your Shopify app (subpath prefix <b>apps</b>, subpath <b>growpefy</b>, proxy URL <b>https://growpefy.com/proxy</b>).{v.storefrontUrl && <> <a href={`${v.storefrontUrl.replace(/\/+$/, "")}/apps/growpefy/ping`} target="_blank" rel="noreferrer" className="font-medium text-pine underline">Test App Proxy</a></>}</span></span>
        </label>
      </Section>

      <Section title="Payment methods" description="Prepaid, Cash on Delivery and Partial COD.">
        <p className="text-sm text-ink-soft">
          Turn COD, Prepaid and Partial COD on or off, and set their discount or fee, in <b className="text-ink">Payment methods</b> in the menu.
          COD wait time, OTP and blocking customers are in <b className="text-ink">RTO Suite</b>.
        </p>
      </Section>
      </>) : null}

      <Section id="meta" title="Meta ads" description="Shows ad spend, ROAS and cost per order on your dashboard, and sends purchases to your pixel.">
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField label="Ad account ID" name="metaAdAccountId" defaultValue={v.metaAdAccountId ?? ""} placeholder="Digits after act_" />
          <TextField label="System user access token" name="metaAccessToken" type="password" autoComplete="new-password" placeholder="EAA…" hint={v.hasMetaToken ? "Saved. Leave blank to keep it." : "Needs ads_read, ads_management and business_management."} />
          <TextField label="Pixel ID" name="metaPixelId" defaultValue={v.metaPixelId ?? ""} />
          <TextField label="Conversions API token (optional)" name="metaCapiToken" type="password" autoComplete="new-password" hint={v.hasCapiToken ? "Saved. Leave blank to keep it." : "Leave blank to use the token above."} />
          <TextField label="Graph API version" name="metaApiVersion" defaultValue={v.metaApiVersion ?? "v23.0"} />
        </div>
        <div className="mt-4 space-y-3 border-t border-rule pt-4">
          <Toggle name="metaFireCodPurchase" label="Count COD orders as purchases" description="Sends a Purchase event when a COD order is placed, not only when paid online." defaultChecked={v.metaFireCodPurchase ?? true} />
          <Toggle name="metaDelivered" label="Send Delivered events" description={"Sends a \"Delivered\" event when the courier delivers the order. In Ads Manager, make a custom conversion on it to optimise ads for orders that actually get delivered."} defaultChecked={v.metaDelivered ?? false} />
          {v.hasMetaToken && <Toggle name="clearMetaToken" label="Remove saved Meta token" />}
        </div>
      </Section>

      {!isNew && v.id && (
        <Section id="google" title="Google Ads" description="Spend, conversions and campaigns from Google Ads next to Meta, and purchases sent back to Google.">
          <div className="flex flex-wrap items-center gap-3">
            <img src="/brand/ads/google-ads.png" alt="Google Ads" className="h-7 w-auto" />
            <p className="min-w-0 flex-1 text-sm text-ink-soft">
              {v.googleConnected && v.googleAdsCustomerId
                ? <>Connected to ad account <b className="num text-ink">{v.googleAdsCustomerId.replace(/(\d{3})(\d{3})(\d{4})/, "$1-$2-$3")}</b>{v.googleConversionActionName ? <> · purchases go to “{v.googleConversionActionName}”</> : " · purchase uploads off"}{v.googleTagId ? <> · tag {v.googleTagId}</> : ""}</>
                : v.googleConnected ? "Signed in. Pick the ad account to finish." : "Not connected."}
            </p>
            <a href={`${storePath(v.id)}/ads?ch=google`} className="btn-secondary">{v.googleConnected ? "Manage Google Ads" : "Connect Google Ads"}</a>
          </div>
        </Section>
      )}

      {!isNew && <p className="text-sm text-ink-soft">Payment gateways and methods are in <b>Settings → Payments</b>. Logo, brand color and the checkout's look are in <b>Settings → Checkout</b>.</p>}
      <div className="sticky bottom-16 -mx-4 flex justify-end border-t border-rule bg-paper/95 px-4 py-3 backdrop-blur sm:mx-0 sm:rounded-xl sm:border sm:px-5 lg:bottom-0">
        <SubmitButton intent="saveStore" busyText="Saving">{submitLabel}</SubmitButton>
      </div>
    </Form>
  );
}
