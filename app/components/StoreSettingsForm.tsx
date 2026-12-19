import { Form } from "@remix-run/react";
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
  /** Growpefy team viewing. */
  isAdmin?: boolean;
  /** Websites the owner gave at signup (not yet connected): pre-fill and suggest them. */
  siteSuggestions?: { url: string; platform: string }[];
}) {
  const v = values;
  // Every store runs on Growpefy itself, except a WooCommerce store that connects through the WordPress plugin
  const woo = v.platform === "woocommerce";
  const own = !woo;
  const platform = woo ? "woocommerce" : (v.platform ?? "growpefy");
  void lockPlatform; void siteSuggestions; void isAdmin;

  return (
    <Form method="post" className="space-y-5" noValidate>
      {isNew && <input type="hidden" name="platform" value={platform} />}

      <Section title="Store details" description="How this store is identified on your checkout.">
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField label="Store name" name="name" defaultValue={v.name} error={errors.name} placeholder="Your brand" required />
          <TextField label="Store ID" name="slug" defaultValue={v.slug} error={errors.slug} placeholder="your-brand" hint="Lowercase letters, numbers and dashes. Used in the theme script and your checkout address." required />
          {!own && <TextField label={woo ? "WordPress site address" : "Store website"} name="storefrontUrl" defaultValue={v.storefrontUrl} error={errors.storefrontUrl} placeholder="https://yourbrand.com"
            hint="Settings → General → Site Address (URL) in WordPress" required />}
          <TextField label="Support phone" name="supportPhone" defaultValue={v.supportPhone ?? ""} placeholder="+91 98765 43210" hint="Shown on the checkout for help." />
        </div>
        {!isNew && <div className="mt-4 border-t border-rule pt-4"><Toggle name="active" label="Checkout is live" description="When off, the theme script stops opening this checkout." defaultChecked={v.active ?? true} /></div>}
        {isNew && <input type="hidden" name="active" value="on" />}
      </Section>

      {own ? null : woo ? (
        <Section title="WooCommerce plugin" description="Growpefy talks to your store through a small WordPress plugin. Every request is signed with a secret key.">
          <p className="text-sm text-ink-soft">{isNew ? "After you save, the Setup page gives you the plugin to install and the Store ID and secret key to paste in it." : <>Plugin download, Store ID and secret key are on the <b className="text-ink">Setup</b> page.</>}</p>
          {!isNew && v.hasWooSecret && <div className="mt-4 border-t border-rule pt-4"><Toggle name="rotateWooSecret" label="Make a new secret key" description="The old key stops working right away. Paste the new one in the plugin after saving." /></div>}
        </Section>
      ) : null}

      {isNew ? (<>
      <Section title="Payment gateways" description="Connect up to 3 gateways. Payments go straight to your account. If the primary has a problem, the backup takes over.">
        <GatewaysEditor initial={v.gatewayViews ?? []} errors={errors} webhookBase={v.webhookBase} />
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
