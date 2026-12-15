import type { LoaderFunctionArgs, MetaFunction } from "@remix-run/node";
import { json, redirect } from "@remix-run/node";
import { Link, useLoaderData } from "@remix-run/react";
import { eq } from "drizzle-orm";
import { useEffect, useRef, useState } from "react";
import { CourierLogo } from "~/components/CourierLogo";
import { Icon, type IconName } from "~/components/Icons";
import {
  API_COURIERS, BrandLogo, CourierRow, CtaBand, Faq, GATEWAY_TILES, GatewayFallback, GatewayTile, IconTile, SectionHead, StatusPill,
} from "~/components/site/Blocks";
import { SiteLayout, faqLd, productLd, rv, siteMeta, verifyMeta } from "~/components/site/SiteLayout";
import { db, stores } from "~/db.server";
import { env } from "~/lib/env.server";
import { siteData } from "~/lib/site.server";
import { checkoutRoot, isAppHost, requestHost, slugFromHost } from "~/lib/urls.server";
import { PLANS, TRIAL_DAYS, feePct, rupeesLabel } from "~/lib/plans";
import { CaseStudy } from "~/components/site/CaseStudy";

export const meta: MetaFunction<typeof loader> = ({ data }) => [
  ...siteMeta("Growpefy · One workspace to run your commerce business",
    "Build and publish your storefront, manage products and orders, and run payments, shipping, customer accounts and growth from Growpefy.",
    "/", { ld: [productLd, faqLd(FAQ)] }),
  ...verifyMeta(data?.verify),
];

/** Platform domain → website. A store's checkout domain → that store's storefront. */
export async function loader({ request }: LoaderFunctionArgs) {
  // The Growpefy phone app never shows the marketing site: straight to the dashboard (or login)
  if (/GrowpefyApp/.test(request.headers.get("user-agent") ?? "")) throw redirect("/dashboard");
  if (!isAppHost(request)) {
    const host = requestHost(request);
    const slug = slugFromHost(host);
    const [store] = await db.select({ url: stores.storefrontUrl }).from(stores).where(slug ? eq(stores.slug, slug) : eq(stores.checkoutDomain, host)).limit(1);
    if (store) throw redirect(store.url);
    if (slug || host === checkoutRoot()) throw redirect(env.appUrl);
  }
  return json(await siteData(request));
}

const FAQ: [string, string][] = [
  ["How long does setup take, and what does it cost?", "Setup is always free. Our team sets up your store, checkout, couriers and WhatsApp with you on a call; most stores are ready within a day or two, depending on gateway and courier approvals."],
  ["Is there a free trial?", `Yes. Every new store gets ${TRIAL_DAYS} days free: no plan fee and no order fee. OTP and WhatsApp messages are charged as used, at the listed rates.`],
  ["Can I bring my existing store?", "Yes. You can connect supported sales channels and bring your catalog into Growpefy. You can also build and publish a storefront hosted on Growpefy."],
  ["Can I see my Meta and Google ads in Growpefy?", "Yes. Connect Meta Ads and Google Ads to see spend, cost per order and ROAS next to your real checkout orders, and which platform is working better. Purchases are sent back to Meta (Conversions API) and Google Ads so both can optimise."],
  ["Which payment gateways can I connect?", "PayU, Razorpay, Cashfree Payments, PhonePe, Paytm, Easebuzz and CCAvenue, using your own merchant account so money settles straight to your bank. You can connect up to three and choose the order: if the primary can't take a payment, the next one is used."],
  ["What does Growpefy charge?", "After the free trial, plans start at ₹1,000 per month. Smart Checkout transaction fees and OTP or WhatsApp message usage are itemized on a monthly invoice, with 18% GST shown separately."],
  ["How do monthly invoices work?", "Invoices follow the date your plan starts and can be paid through a secure PayU link in your dashboard. Unused prepaid wallet balance and its previously paid GST can be credited to future invoices."],
  ["What happens if an invoice is overdue?", "You have the invoice due period and a further 7-day grace period to pay. After that, checkout pauses until the overdue invoice is paid."],
  ["Can I change my plan?", "Contact Growpefy support to change or cancel a plan. The dashboard shows the active plan, invoices and payment status."],
  ["How does Growpefy help with COD risk?", "With rules you control: OTP before COD, a wait time between COD orders, block lists by number, pincode, city or state, WhatsApp order confirmation, and, when you connect your courier, each customer's delivery history to hide COD for repeat refusers."],
];

export default function Home() {
  const d = useLoaderData<typeof loader>();
  return (
    <SiteLayout loggedIn={d.loggedIn} company={d.company}>
      <Hero loggedIn={d.loggedIn} />
      <ProofStrip />
      <CaseStudy />
      <Problem />
      <Pillars />
      <PlatformSteps />
      <UseCases />
      <FeatureIndex />
      <Integrations />
      <AdsBand />

      {/* Plans & pricing */}
      <section className="border-y border-rule bg-paper/70">
        <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6 sm:py-24">
          <div>
            <SectionHead eyebrow="Plans & pricing" title="Clear monthly billing as your store grows." text="Choose a plan for your order volume. Transaction fees and message usage are itemized monthly; GST is shown separately." />
          </div>
          <div className="mt-8 grid gap-4 md:grid-cols-3">{PLANS.map((p) => <article key={p.id} className="rounded-2xl border border-rule bg-white p-5" {...rv(1)}><p className="font-semibold">{p.name}</p><p className="num mt-2 text-2xl font-semibold">{rupeesLabel(p.monthlyRupees)}<span className="ml-1 text-xs font-normal text-ink-soft">/ month</span></p><p className="mt-2 text-sm text-ink-soft">{feePct(p)} Smart Checkout transaction fee</p></article>)}</div>
          <p className="mt-6 text-center text-sm font-semibold text-pine">Free setup, always · First {TRIAL_DAYS} days free — no plan fee, no order fee</p>
          <p className="mt-2 text-center text-xs text-ink-faint">18% GST added to monthly invoices · Usage-based messaging charges · Pay securely through PayU</p>
          <div className="mt-6 text-center"><Link to="/pricing" className="group inline-flex items-center gap-1.5 font-semibold text-pine hover:text-pine-dark" {...rv(2)}>Compare plans and billing details<Icon name="arrow" className="nudge h-4 w-4" /></Link></div>
        </div>
      </section>

      <Security />

      <section>
        <div className="mx-auto max-w-3xl px-4 py-20 sm:px-6 sm:py-24">
          <SectionHead eyebrow="FAQs" title="Questions merchants ask us" />
          <div className="mt-10"><Faq items={FAQ} /></div>
          <p className="mt-6 text-center text-sm text-ink-soft" {...rv()}>Still have a question? <Link to="/contact" className="font-semibold text-pine underline-offset-2 hover:underline">Ask for a callback</Link>.</p>
        </div>
      </section>

      <OtherServices />

      <CtaBand loggedIn={d.loggedIn} title="Build your next chapter on Growpefy." text="Bring your products, shape a storefront around your brand, and manage the work behind every order in one place." />
    </SiteLayout>
  );
}

// ---------------- Other services ----------------

const OTHER: { icon: IconName; title: string; text: string }[] = [
  { icon: "phone", title: "Custom Android apps", text: "Your own branded app with orders, payments and push notifications, live on the Play Store." },
  { icon: "cart", title: "Online stores", text: "A complete store set up to sell: design, products, payments, COD and shipping." },
  { icon: "globe", title: "Business websites", text: "Fast, mobile-friendly websites that turn visitors into calls and enquiries." },
  { icon: "chat", title: "WhatsApp and ads setup", text: "WhatsApp automation, Meta Pixel, Conversions API and Google Ads tracking done right." },
];

function OtherServices() {
  return (
    <section className="border-t border-rule bg-gradient-to-b from-paper/70 to-white">
      <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6 sm:py-24">
        <SectionHead eyebrow="Other services" title="Need an app, a store or a website?" text="Beyond the checkout, our team builds the tools a growing business needs. Free call, fixed quote." />
        <div className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {OTHER.map((s, i) => (
            <Link key={s.title} to="/services" className="group rounded-2xl border border-rule bg-white p-6 transition duration-300 hover:-translate-y-1 hover:shadow-lift" {...rv(i)}>
              <IconTile icon={s.icon} tone={i === 0 ? "blue" : "mint"} />
              <h3 className="mt-4 font-semibold">{s.title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-ink-soft">{s.text}</p>
            </Link>
          ))}
        </div>
        <div className="mt-10 text-center" {...rv()}><Link to="/services" className="group inline-flex items-center gap-1.5 font-semibold text-pine hover:text-pine-dark">See all services<Icon name="arrow" className="nudge h-4 w-4" /></Link></div>
      </div>
    </section>
  );
}

// ---------------- 01 Hero ----------------

function Hero({ loggedIn }: { loggedIn: boolean }) {
  return (
    <section className="relative isolate overflow-hidden bg-[#101820] text-white">
      <div aria-hidden className="pointer-events-none absolute inset-0 bg-[radial-gradient(48%_60%_at_88%_14%,rgba(74,222,183,.19),transparent_70%),radial-gradient(38%_55%_at_12%_90%,rgba(70,112,195,.20),transparent_72%)]" />
      <div aria-hidden className="pointer-events-none absolute inset-0 opacity-50 [background-image:linear-gradient(rgba(11,22,48,.045)_1px,transparent_1px),linear-gradient(90deg,rgba(11,22,48,.045)_1px,transparent_1px)] [background-size:48px_48px] [mask-image:radial-gradient(70%_60%_at_60%_30%,#000,transparent)]" />
      <div className="relative mx-auto grid max-w-7xl items-center gap-14 px-4 pb-20 pt-14 sm:px-6 sm:pb-24 sm:pt-20 lg:grid-cols-[.88fr_1.12fr] lg:gap-10 lg:py-24">
        <div>
          <p className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/[.06] px-3 py-1.5 text-[11px] font-semibold uppercase tracking-[.14em] text-emerald-200">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-300 shadow-[0_0_12px_rgba(110,231,183,.8)]" />Free setup · {TRIAL_DAYS} days free trial
          </p>
          <h1 className="mt-6 max-w-2xl text-[42px] font-semibold leading-[1.02] tracking-[-.045em] sm:text-[60px] lg:text-[66px]">
            Your whole business. <span className="bg-gradient-to-r from-emerald-200 via-teal-200 to-sky-200 bg-clip-text text-transparent">Moving as one.</span>
          </h1>
          <p className="mt-6 max-w-xl text-base leading-7 text-slate-300 sm:text-lg sm:leading-8">
            Website, checkout, COD calls, couriers, WhatsApp with an AI assistant, ads and real profit — every part of a D2C brand, connected in one workspace.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <Link to={loggedIn ? "/dashboard" : "/signup"} className="inline-flex items-center gap-2 rounded-xl bg-white px-5 py-3.5 text-sm font-semibold text-[#101820] shadow-[0_12px_36px_-18px_rgba(255,255,255,.55)] transition hover:-translate-y-0.5 hover:bg-emerald-50">{loggedIn ? "Open your workspace" : `Start ${TRIAL_DAYS}-day free trial`}<Icon name="arrow" className="nudge h-4 w-4" /></Link>
            <Link to="/features" className="inline-flex items-center gap-2 rounded-xl border border-white/20 bg-white/[.04] px-5 py-3.5 text-sm font-semibold text-white transition hover:-translate-y-0.5 hover:border-white/40 hover:bg-white/[.08]">See every feature</Link>
          </div>
          <div className="mt-9 flex flex-wrap gap-x-6 gap-y-3 text-xs font-medium text-slate-300 sm:text-sm">
              {[["stores", "Storefront & themes"], ["orders", "Orders & operations"], ["trend", "Growth insights"]].map(([i, t]) => (
                <span key={t} className="flex items-center gap-2"><Icon name={i as IconName} className="h-4 w-4 text-emerald-200" />{t}</span>
              ))}
          </div>
        </div>
        <WorkspaceVisual />
      </div>
    </section>
  );
}

/** A product mockup that introduces Growpefy as a complete commerce workspace. */
function WorkspaceVisual() {
  const rows = [["#GP-2841", "Aarav Mehta", "Paid", "Preparing", "₹2,490"], ["#GP-2840", "Isha Verma", "COD", "Ready to ship", "₹1,280"], ["#GP-2839", "Kabir Shah", "Paid", "Delivered", "₹3,750"]];
  return <div className="relative mx-auto w-full max-w-[680px] lg:ml-auto" aria-label="Illustration of a Growpefy commerce workspace">
    <div aria-hidden className="absolute -inset-8 rounded-[40px] bg-gradient-to-br from-emerald-300/20 via-sky-400/10 to-violet-400/15 blur-3xl" />
    <div className="relative overflow-hidden rounded-[22px] border border-white/15 bg-[#f7f8fa] p-1.5 shadow-[0_40px_100px_-38px_rgba(0,0,0,.8)] transition-transform duration-700 hover:-translate-y-1 sm:rounded-[28px] sm:p-2">
      <div className="overflow-hidden rounded-[17px] border border-slate-200 bg-white sm:rounded-[21px]">
        <div className="flex h-12 items-center justify-between border-b border-slate-200 px-4 sm:h-14 sm:px-5">
          <div className="flex items-center gap-2"><img src="/brand/growpefy-icon.svg" alt="" className="h-6 w-6" /><span className="text-xs font-bold tracking-tight text-slate-800 sm:text-sm">Growpefy</span><span className="ml-2 hidden rounded-md bg-slate-100 px-2 py-1 text-[10px] font-medium text-slate-500 sm:inline">Store workspace</span></div>
          <div className="flex items-center gap-2"><span className="hidden rounded-full border border-slate-200 px-2.5 py-1 text-[10px] font-medium text-slate-500 sm:inline">Last 30 days</span><span className="h-7 w-7 rounded-full bg-gradient-to-br from-slate-700 to-slate-500" /></div>
        </div>
        <div className="grid min-h-[330px] grid-cols-[92px_1fr] sm:min-h-[390px] sm:grid-cols-[144px_1fr]">
          <aside className="space-y-1 border-r border-slate-200 bg-[#fafbfc] p-2 sm:p-3">{["Overview", "Orders", "Products", "Online store", "Customers", "Marketing", "Analytics"].map((item, n) => <div key={item} className={`flex items-center gap-2 rounded-lg px-2 py-2 text-[9px] font-medium sm:px-2.5 sm:text-[11px] ${n === 1 ? "bg-slate-900 text-white shadow-sm" : "text-slate-500"}`}><span className={`h-1.5 w-1.5 rounded-full ${n === 1 ? "bg-emerald-300" : "bg-slate-300"}`} />{item}</div>)}</aside>
          <div className="min-w-0 p-3 sm:p-5">
            <div className="flex items-start justify-between gap-2"><div><p className="text-[9px] font-semibold uppercase tracking-[.13em] text-slate-400 sm:text-[10px]">Store overview</p><p className="mt-1 text-base font-semibold tracking-tight text-slate-900 sm:text-xl">Good morning, Amir</p></div><span className="rounded-lg bg-slate-900 px-2.5 py-1.5 text-[9px] font-semibold text-white sm:text-[10px]">View store</span></div>
            <div className="mt-4 grid grid-cols-3 gap-2 sm:mt-5 sm:gap-3">{[["Orders", "1,284", "+12.8%"], ["Revenue", "₹8.42L", "+8.4%"], ["Visitors", "24.6K", "+18.2%"]].map(([label, value, change]) => <div key={label} className="rounded-xl border border-slate-200 bg-white p-2.5 sm:p-3.5"><p className="text-[8px] font-medium text-slate-400 sm:text-[10px]">{label}</p><p className="mt-1 text-sm font-semibold tracking-tight text-slate-900 sm:text-lg">{value}</p><p className="mt-1 text-[8px] font-medium text-emerald-700 sm:text-[9px]">↗ {change}</p></div>)}</div>
            <div className="mt-3 rounded-xl border border-slate-200 bg-white p-3 sm:mt-4 sm:p-4"><div className="flex items-center justify-between"><div><p className="text-[10px] font-semibold text-slate-800 sm:text-xs">Recent orders</p><p className="mt-0.5 text-[8px] text-slate-400 sm:text-[9px]">Your sales, from one clear view</p></div><span className="text-[8px] font-semibold text-slate-500 sm:text-[9px]">View all →</span></div>
              <div className="mt-3 space-y-2">{rows.map((row) => <div key={row[0]} className="grid grid-cols-[1fr_auto] items-center gap-1 border-t border-slate-100 pt-2 text-[8px] sm:grid-cols-[1fr_1.1fr_.7fr_1fr_auto] sm:text-[9px]"><span className="font-semibold text-slate-700">{row[0]}<span className="ml-2 font-normal text-slate-400 sm:hidden">{row[1]}</span></span><span className="hidden text-slate-500 sm:block">{row[1]}</span><span className="hidden w-fit rounded-full bg-emerald-50 px-2 py-1 text-emerald-700 sm:block">{row[2]}</span><span className="hidden text-slate-500 sm:block">{row[3]}</span><span className="text-right font-semibold text-slate-800">{row[4]}</span></div>)}</div>
            </div>
          </div>
        </div>
      </div>
    </div>
    <div className="seq absolute -bottom-5 -left-2 rounded-2xl border border-white/20 bg-white p-3 text-slate-900 shadow-[0_20px_45px_-22px_rgba(0,0,0,.65)] sm:-left-7 sm:p-4" style={{ "--d": "250ms" } as React.CSSProperties}><p className="flex items-center gap-2 text-[10px] font-semibold sm:text-xs"><span className="flex h-7 w-7 items-center justify-center rounded-lg bg-sky-50 text-sky-700"><Icon name="design" className="h-4 w-4" /></span>Storefront is ready to publish</p><p className="mt-1 pl-9 text-[9px] text-slate-500 sm:text-[10px]">Your brand, your storefront</p></div>
    <div className="seq absolute -right-1 top-14 rounded-2xl border border-white/20 bg-white p-3 text-slate-900 shadow-[0_20px_45px_-22px_rgba(0,0,0,.65)] sm:-right-5 sm:top-20 sm:p-4" style={{ "--d": "500ms" } as React.CSSProperties}><p className="flex items-center gap-2 text-[10px] font-semibold sm:text-xs"><span className="h-2 w-2 rounded-full bg-emerald-500 shadow-[0_0_12px_rgba(16,185,129,.5)]" />Orders keep moving</p><p className="mt-1 pl-4 text-[9px] text-slate-500 sm:text-[10px]">Payments · shipping · updates</p></div>
  </div>;
}

/** Legacy checkout illustration retained for the feature tour below. */
function HeroVisual() {
  return (
    <div className="relative mx-auto w-full max-w-[460px] pb-6 lg:max-w-none" aria-hidden>
      <div className="absolute inset-x-6 bottom-0 top-10 rounded-[40px] bg-gradient-to-tr from-emerald-200/50 via-transparent to-emerald-200/40 blur-2xl" />
      {/* connector lines */}
      <svg className="absolute inset-0 hidden h-full w-full sm:block" viewBox="0 0 460 520" preserveAspectRatio="none">
        <path d="M120 120 C 70 140, 60 170, 40 190" className="flow" fill="none" stroke="#0B5D4B" strokeOpacity=".35" strokeWidth="1.5" />
        <path d="M340 300 C 390 300, 410 320, 425 340" className="flow" fill="none" stroke="#2DD496" strokeOpacity=".6" strokeWidth="1.5" />
        <path d="M150 430 C 110 450, 90 460, 60 470" className="flow" fill="none" stroke="#0B5D4B" strokeOpacity=".35" strokeWidth="1.5" />
      </svg>

      {/* checkout */}
      <div className="seq relative mx-auto w-[300px] rounded-[30px] border border-rule bg-white p-2.5 shadow-[0_40px_80px_-30px_rgba(11,22,48,.45)]" style={{ "--d": "80ms" } as React.CSSProperties}>
        <div className="rounded-[22px] bg-paper p-3.5">
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-bold tracking-tight">YOUR BRAND</span>
            <span className="flex items-center gap-1 text-[10px] font-medium text-ink-faint"><Icon name="lock" className="h-3 w-3" />Secure checkout</span>
          </div>
          <div className="mt-3 flex items-center gap-2.5 rounded-xl border border-rule bg-white p-2.5">
            <span className="h-10 w-10 rounded-lg bg-gradient-to-br from-sky-100 to-emerald-200" />
            <span className="flex-1"><span className="block text-xs font-semibold">Wireless earbuds</span><span className="block text-[10px] text-ink-faint">Qty 1</span></span>
            <span className="num text-xs font-semibold">₹1,499</span>
          </div>
          <div className="mt-2.5 flex items-center gap-2 rounded-xl border border-dashed border-emerald-300 bg-emerald-50 px-2.5 py-2 text-[11px] font-semibold text-emerald-800">
            <Icon name="coupons" className="h-3.5 w-3.5" />SAVE10 applied · ₹150 off
          </div>
          <p className="mt-3 text-[10px] font-semibold uppercase tracking-wider text-ink-faint">Payment</p>
          <div className="mt-1.5 space-y-1.5">
            <div className="flex items-center justify-between rounded-xl border-2 border-pine bg-white px-2.5 py-2 text-[11px]">
              <span className="flex items-center gap-2 font-semibold"><span className="h-3.5 w-3.5 rounded-full border-4 border-pine" />Pay online · UPI, cards</span>
              <span className="rounded-full bg-emerald-50 px-1.5 py-0.5 text-[9px] font-bold text-emerald-700">₹50 OFF</span>
            </div>
            <div className="flex items-center justify-between rounded-xl border border-rule bg-white px-2.5 py-2 text-[11px] text-ink-soft">
              <span className="flex items-center gap-2"><span className="h-3.5 w-3.5 rounded-full border border-rule-strong" />Pay ₹99 now, rest on delivery</span>
            </div>
            <div className="flex items-center justify-between rounded-xl border border-rule bg-white px-2.5 py-2 text-[11px] text-ink-soft">
              <span className="flex items-center gap-2"><span className="h-3.5 w-3.5 rounded-full border border-rule-strong" />Cash on Delivery</span>
            </div>
          </div>
          <div className="mt-3 rounded-xl bg-pine py-2.5 text-center text-[13px] font-semibold text-white">Pay ₹1,299</div>
        </div>
      </div>

      {/* panel 1: payments & offers */}
      <div className="seq absolute -left-2 top-16 hidden w-[188px] rounded-2xl border border-rule bg-white/95 p-3 shadow-lift backdrop-blur sm:block lg:-left-12" style={{ "--d": "380ms" } as React.CSSProperties}>
        <p className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-pine"><Icon name="rupee" className="h-3 w-3" />Payments & offers</p>
        <ul className="mt-2 space-y-1.5 text-[11px]">
          {[["Primary", "Gateway A", true], ["Backup 1", "Gateway B", true], ["Prepaid discount", "₹50 off", true]].map(([l, v, on]) => (
            <li key={l as string} className="flex items-center justify-between gap-2"><span className="text-ink-soft">{l}</span><span className="flex items-center gap-1 font-semibold">{v}{on && <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />}</span></li>
          ))}
        </ul>
      </div>

      {/* panel 2: COD rule */}
      <div className="seq absolute -right-1 top-[44%] hidden w-[200px] rounded-2xl border border-emerald-200 bg-white/95 p-3 shadow-lift backdrop-blur sm:block lg:-right-14" style={{ "--d": "620ms" } as React.CSSProperties}>
        <p className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-700"><Icon name="shield" className="h-3 w-3" />COD risk rule</p>
        <p className="mt-1.5 text-[11px] leading-snug"><span className="font-semibold">2+ past RTOs</span> → hide COD</p>
        <div className="mt-2 flex items-center gap-2 rounded-lg bg-emerald-50 px-2 py-1.5 text-[10px] font-medium text-emerald-800"><Icon name="check" className="h-3 w-3" strokeWidth={2.4} />OTP verified before COD</div>
      </div>

      {/* panel 3: recovery & analytics */}
      <div className="seq absolute -left-1 bottom-0 hidden w-[210px] rounded-2xl border border-rule bg-white/95 p-3 shadow-lift backdrop-blur sm:block lg:-left-10" style={{ "--d": "860ms" } as React.CSSProperties}>
        <p className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-teal-700"><Icon name="trend" className="h-3 w-3" />Recovery & analytics</p>
        <div className="mt-2 flex items-end gap-1" >
          {[38, 52, 44, 66, 58, 74, 82].map((h, i) => <span key={i} className="w-full rounded-sm bg-gradient-to-t from-pine to-emerald-400" style={{ height: `${h * 0.42}px`, opacity: 0.45 + i * 0.08 }} />)}
        </div>
        <p className="mt-2 flex items-center gap-1.5 text-[10px] text-ink-soft"><Icon name="chat" className="h-3 w-3 text-emerald-600" />Abandoned cart reminder sent</p>
      </div>
      <p className="mt-3 text-center text-[11px] text-ink-faint sm:hidden">Sample checkout for illustration</p>
    </div>
  );
}

// ---------------- 02 Proof strip ----------------

function ProofStrip() {
  return (
    <section className="border-y border-rule bg-paper/60">
      <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6">
        <p className="text-center text-xs font-semibold uppercase tracking-[.14em] text-ink-faint" {...rv()}>Works with the tools you already use</p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-x-8 gap-y-4" {...rv(1)}>
          <span className="logo-mute"><BrandLogo id="meta" h={22} /></span>
          <span className="logo-mute"><BrandLogo id="google" h={26} /></span>
          {GATEWAY_TILES.filter((g) => g.logo).map((g) => <img key={g.id} src={g.logo} alt={g.name} loading="lazy" className="logo-mute h-6 w-auto" />)}
          {API_COURIERS.slice(0, 3).map((c) => <span key={c.id} className="logo-mute flex items-center gap-2 text-sm font-semibold"><CourierLogo c={c} size={26} />{c.name}</span>)}
          <span className="logo-mute flex items-center gap-2 text-sm font-semibold text-[#128C7E]"><Icon name="chat" className="h-5 w-5" />WhatsApp</span>
        </div>
      </div>
    </section>
  );
}

// ---------------- 03 Problem ----------------

function Problem() {
  const items: [IconName, string, string][] = [
    ["design", "A storefront that feels like you", "Choose a ready-made starting point and shape your pages around your brand and products."],
    ["box", "Products in their place", "Organise your catalog, collections, pricing and inventory from a workspace built for daily work."],
    ["orders", "Orders with a clear next step", "Keep payment, fulfilment and delivery details together, so teams know what needs attention."],
    ["trend", "A view of the whole journey", "Bring store activity, customer interactions and growth signals into a connected picture."],
  ];
  return (
    <section>
      <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6 sm:py-24">
        <SectionHead eyebrow="Built for the full journey" title="The everyday work behind every sale" text="A storefront is just the beginning. Your catalog, customer experience and fulfilment all need to work together as your business grows." />
        <div className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {items.map(([icon, t, x], i) => (
            <div key={t} className="spot group rounded-2xl border border-rule bg-white p-6" {...rv(i)}>
              <IconTile icon={icon} tone={i === 1 ? "rose" : "blue"} />
              <h3 className="mt-5 text-[17px] font-semibold">{t}</h3>
              <p className="mt-2 text-sm leading-relaxed text-ink-soft">{x}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

// ---------------- 04 Three pillars ----------------

function Pillars() {
  const pillars: { icon: IconName; tone: "blue" | "mint" | "violet"; name: string; title: string; text: string; points: string[]; visual: React.ReactNode }[] = [
    {
      icon: "design", tone: "blue", name: "Storefront studio", title: "Build a storefront around your brand",
      text: "Start with Growpefy themes, shape your pages and publish a store that feels distinctly yours.",
      points: ["Theme and page editing", "Desktop and mobile layouts", "Products, collections and content", "Your storefront, ready to publish"],
      visual: <MiniCheckout />,
    },
    {
      icon: "orders", tone: "mint", name: "Store operations", title: "Keep every order moving",
      text: "Bring the work around each sale into one practical place, from payment to fulfilment.",
      points: ["Orders, customers and inventory", "Payment and fulfilment status", "Shipping integrations and tracking", "Customer accounts and order history"],
      visual: <MiniRule />,
    },
    {
      icon: "trend", tone: "violet", name: "Growth & insight", title: "Make decisions with more context",
      text: "Understand activity across your storefront and operations, then connect the tools that help you grow.",
      points: ["Store traffic and sales analytics", "Discounts, coupons and customer reviews", "Meta and Google Ads connections", "WhatsApp and recovery workflows"],
      visual: <MiniChart />,
    },
  ];
  return (
    <section id="platform" className="scroll-mt-20 border-t border-rule bg-gradient-to-b from-paper/70 to-white">
      <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6 sm:py-24">
        <SectionHead eyebrow="One connected workspace" title="From storefront to fulfilled order" text="A flexible commerce platform for the work around your business: publish your site, manage your catalog, serve customers and keep orders moving." />
        <div className="mt-12 grid gap-5 lg:grid-cols-3">
          {pillars.map((p, i) => (
            <article key={p.name} className="spot group flex flex-col overflow-hidden rounded-2xl border border-rule bg-white" {...rv(i)}>
              <div className="relative h-44 overflow-hidden border-b border-rule bg-paper/80">{p.visual}</div>
              <div className="flex flex-1 flex-col p-6">
                <div className="flex items-center gap-3"><IconTile icon={p.icon} tone={p.tone} className="h-9 w-9" /><p className="text-sm font-semibold text-ink-soft">{p.name}</p></div>
                <h3 className="mt-4 text-xl font-semibold tracking-tight">{p.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-ink-soft">{p.text}</p>
                <ul className="mt-4 space-y-2 text-sm">
                  {p.points.map((t) => <li key={t} className="flex gap-2.5"><Icon name="check" className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" strokeWidth={2.2} />{t}</li>)}
                </ul>
              </div>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}

function MiniCheckout() {
  return (
    <div aria-hidden className="absolute left-1/2 top-6 w-[220px] -translate-x-1/2 rounded-2xl border border-rule bg-white p-3 shadow-lift transition-transform duration-500 group-hover:-translate-y-1.5">
      <div className="flex items-center gap-2 rounded-lg border-2 border-pine px-2 py-1.5"><Icon name="phone" className="h-3.5 w-3.5 text-ink-faint" /><span className="num text-xs font-semibold">+91 98••• •••21</span><Icon name="check" className="ml-auto h-3.5 w-3.5 text-emerald-600" strokeWidth={2.4} /></div>
      <div className="mt-2 rounded-lg bg-paper px-2 py-1.5 text-[10px] text-ink-soft"><span className="font-semibold text-ink">Featured collection</span> · New season</div>
      <div className="mt-2 rounded-lg bg-pine py-1.5 text-center text-[11px] font-semibold text-white">Explore products</div>
    </div>
  );
}
function MiniRule() {
  return (
    <div aria-hidden className="absolute left-1/2 top-6 w-[230px] -translate-x-1/2 space-y-2 transition-transform duration-500 group-hover:-translate-y-1.5">
      {[["2 RTOs", "Hide COD", "bg-amber-50 text-amber-800"], ["5 RTOs", "Block orders", "bg-rose-50 text-rose-700"], ["New buyer", "OTP first", "bg-emerald-50 text-emerald-700"]].map(([a, b, c]) => (
        <div key={a} className="flex items-center justify-between rounded-xl border border-rule bg-white px-3 py-2 text-[11px] shadow-sm"><span className="font-semibold">{a}</span><Icon name="arrow" className="h-3 w-3 text-ink-faint" /><span className={`rounded-full px-2 py-0.5 font-semibold ${c}`}>{b}</span></div>
      ))}
    </div>
  );
}
function MiniChart() {
  return (
    <div aria-hidden className="absolute inset-x-6 top-6 rounded-2xl border border-rule bg-white p-3 shadow-lift transition-transform duration-500 group-hover:-translate-y-1.5">
      <div className="flex justify-between text-[10px] text-ink-faint"><span>Store activity</span><span className="font-semibold text-emerald-600">Illustrative</span></div>
      <svg viewBox="0 0 200 60" className="mt-2 h-20 w-full">
        <defs><linearGradient id="mc" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor="#0B5D4B" stopOpacity=".25" /><stop offset="1" stopColor="#0B5D4B" stopOpacity="0" /></linearGradient></defs>
        <path d="M0 50 L30 42 L60 46 L90 30 L120 34 L150 18 L200 10 L200 60 L0 60Z" fill="url(#mc)" />
        <path d="M0 50 L30 42 L60 46 L90 30 L120 34 L150 18 L200 10" fill="none" stroke="#0B5D4B" strokeWidth="2" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

// ---------------- 05 Walkthrough ----------------

const TOUR: { icon: IconName; title: string; text: string; pane: () => JSX.Element }[] = [
  { icon: "design", title: "Shape your storefront", text: "Choose a theme and create a store experience that carries your brand across every page.", pane: PaneConnect },
  { icon: "box", title: "Bring in your products", text: "Build your catalog and collections so shoppers can find what they came for.", pane: PaneGateways },
  { icon: "settings", title: "Set up how you sell", text: "Connect payments, shipping and customer workflows to fit your operating needs.", pane: PaneRules },
  { icon: "zap", title: "Publish and keep moving", text: "Launch your storefront, then manage new orders and customers from one workspace.", pane: PaneLive },
];
function PlatformSteps() {
  const steps: [IconName, string, string, string][] = [
    ["design", "Create your storefront", "Choose a theme, shape your pages and bring your brand online.", "Theme studio"],
    ["box", "Build your catalog", "Add products, organize collections and keep inventory in view.", "Products · Collections"],
    ["orders", "Run the day-to-day", "Manage orders, payments, fulfilment and customer updates together.", "Orders · Shipping · Customers"],
  ];
  return <section id="how" className="scroll-mt-20 overflow-hidden bg-[#101820] text-white">
    <div className="relative mx-auto max-w-7xl px-4 py-20 sm:px-6 sm:py-24">
      <div aria-hidden className="pointer-events-none absolute -right-24 top-0 h-96 w-96 rounded-full bg-sky-400/10 blur-3xl" />
      <SectionHead dark eyebrow="A clear path to launch" title="Start with a store. Grow into a system." text="Move from the first storefront draft to the daily work of running a growing commerce business." />
      <div className="relative mt-12 grid gap-4 md:grid-cols-3">
        {steps.map(([icon, title, text, label], i) => <article key={title} className="seq group relative overflow-hidden rounded-2xl border border-white/10 bg-white/[.045] p-6 transition duration-300 hover:-translate-y-1 hover:border-white/20 hover:bg-white/[.075]" style={{ "--d": `${i * 120}ms` } as React.CSSProperties}>
          <div className="flex items-center justify-between"><span className="flex h-11 w-11 items-center justify-center rounded-xl bg-white/10 text-emerald-200"><Icon name={icon} className="h-5 w-5" /></span><span className="text-[10px] font-semibold uppercase tracking-[.14em] text-slate-500">0{i + 1}</span></div>
          <h3 className="mt-8 text-lg font-semibold tracking-tight">{title}</h3><p className="mt-2 min-h-12 text-sm leading-relaxed text-slate-300">{text}</p>
          <div className="mt-6 flex items-center gap-2 rounded-lg border border-white/10 bg-black/10 px-3 py-2 text-[10px] font-medium text-slate-300"><span className="h-1.5 w-1.5 rounded-full bg-emerald-300" />{label}<Icon name="arrow" className="ml-auto h-3.5 w-3.5" /></div>
          {i < steps.length - 1 && <span aria-hidden className="absolute -right-3 top-1/2 z-10 hidden h-px w-6 bg-gradient-to-r from-emerald-300/60 to-transparent md:block" />}
        </article>)}
      </div>
    </div>
  </section>;
}

const STEP_MS = 6000;

function Tour() {
  const [i, setI] = useState(0);
  const [paused, setPaused] = useState(false);
  const [seen, setSeen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = box.current;
    if (!el || !("IntersectionObserver" in window)) return;
    const io = new IntersectionObserver(([e]) => setSeen(e.isIntersecting), { threshold: 0.35 });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  const reduce = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const auto = seen && !paused && !reduce;
  useEffect(() => {
    if (!auto) return;
    const t = setTimeout(() => setI((n) => (n + 1) % TOUR.length), STEP_MS);
    return () => clearTimeout(t);
  }, [i, auto]);
  const Pane = TOUR[i].pane;
  return (
    <section id="how" className="scroll-mt-20 bg-[#0B1A16] text-white">
      <div className="relative mx-auto max-w-6xl overflow-hidden px-4 py-20 sm:px-6 sm:py-24">
        <div aria-hidden className="pointer-events-none absolute right-0 top-0 h-80 w-80 rounded-full bg-pine-tint0/20 blur-3xl" />
        <SectionHead dark eyebrow="A clear path to launch" title="Set up your store, step by step" text="Create your storefront, add your catalog, connect the tools you need and publish when you are ready." />
        <div ref={box} className="relative mt-12 grid gap-6 lg:grid-cols-[minmax(0,.9fr)_minmax(0,1.1fr)]" onMouseEnter={() => setPaused(true)} onMouseLeave={() => setPaused(false)} onFocus={() => setPaused(true)} onBlur={() => setPaused(false)}>
          <div role="tablist" aria-label="Setup steps" className="space-y-2">
            {TOUR.map((s, n) => {
              const on = n === i;
              return (
                <button key={s.title} type="button" role="tab" aria-selected={on} aria-controls="tour-pane" onClick={() => setI(n)}
                  className={`group relative w-full overflow-hidden rounded-2xl border p-4 text-left transition duration-300 ${on ? "border-white/20 bg-white/[.07]" : "border-transparent hover:bg-white/[.04]"}`} {...rv(n)}>
                  <div className="flex items-start gap-4">
                    <span className={`num flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-sm font-semibold transition ${on ? "bg-emerald-400 text-[#0B1A16]" : "bg-white/10 text-slate-300 group-hover:bg-white/15"}`}>{n + 1}</span>
                    <div className="min-w-0">
                      <p className={`font-semibold ${on ? "text-white" : "text-slate-300"}`}>{s.title}</p>
                      <p className={`mt-1 text-sm leading-relaxed transition-colors ${on ? "text-slate-300" : "text-slate-500"}`}>{s.text}</p>
                    </div>
                  </div>
                  {on && <span key={`${i}-${auto}`} aria-hidden className={`absolute inset-x-0 bottom-0 h-0.5 bg-emerald-400 ${auto ? "tour-bar" : ""}`} style={{ "--t": `${STEP_MS}ms` } as React.CSSProperties} />}
                </button>
              );
            })}
          </div>
          <div id="tour-pane" role="tabpanel" className="relative min-h-[320px] rounded-2xl border border-white/10 bg-gradient-to-br from-white/[.07] to-white/[.02] p-4 sm:p-6" {...rv(1)}>
            <div key={i} className="pop h-full"><Pane /></div>
          </div>
        </div>
      </div>
    </section>
  );
}

function Browser({ children, title }: { children: React.ReactNode; title: string }) {
  return (
    <div className="overflow-hidden rounded-xl border border-white/10 bg-white text-ink shadow-2xl">
      <div className="flex items-center gap-1.5 border-b border-rule bg-paper px-3 py-2">
        {["bg-rose-300", "bg-amber-300", "bg-emerald-300"].map((c) => <span key={c} className={`h-2.5 w-2.5 rounded-full ${c}`} />)}
        <span className="ml-2 truncate text-[11px] text-ink-faint">{title}</span>
      </div>
      <div className="p-4">{children}</div>
    </div>
  );
}
function PaneConnect() {
  return (
    <Browser title="Growpefy · Store setup">
      <p className="text-sm font-semibold">Create your storefront</p>
      <div className="mt-3 grid grid-cols-3 gap-2 text-center text-xs">
        <div className="rounded-xl border border-pine bg-pine-tint p-3 text-pine"><Icon name="design" className="mx-auto h-5 w-5" /><p className="mt-1 font-semibold">Choose a theme</p><p className="text-[10px] font-semibold">Your brand</p></div>
        <div className="rounded-xl border border-rule p-3 text-ink-faint"><Icon name="box" className="mx-auto h-5 w-5" /><p className="mt-1 font-semibold">Add products</p><p className="text-[10px]">Your catalog</p></div>
        <div className="rounded-xl border border-rule p-3 text-ink-faint"><Icon name="globe" className="mx-auto h-5 w-5" /><p className="mt-1 font-semibold">Connect domain</p><p className="text-[10px]">When ready</p></div>
      </div>
      <div className="mt-3 rounded-lg border border-rule px-3 py-2 text-xs text-ink-soft">yourbrand.growpefy.com</div>
      <div className="mt-3 flex items-center gap-2 rounded-lg bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-800"><Icon name="check" className="h-3.5 w-3.5" strokeWidth={2.4} />A storefront you can make your own</div>
    </Browser>
  );
}
function PaneGateways() {
  return (
    <Browser title="Settings · Payment gateways">
      <p className="text-sm font-semibold">Payment gateways <span className="font-normal text-ink-faint">· up to 3</span></p>
      <div className="mt-3 space-y-2">
        {[["Primary", GATEWAY_TILES[0]], ["Backup 1", GATEWAY_TILES[1]], ["Backup 2", GATEWAY_TILES[2]]].map(([l, g]) => {
          const gw = g as (typeof GATEWAY_TILES)[number];
          return (
            <div key={l as string} className="flex items-center gap-3 rounded-xl border border-rule px-3 py-2">
              <span className="w-16 text-[11px] font-semibold text-ink-faint">{l as string}</span>
              <span className="flex h-7 flex-1 items-center">{gw.logo ? <img src={gw.logo} alt={gw.name} className="h-5 w-auto" /> : <span className="text-sm font-bold">{gw.name}</span>}</span>
              <span className="h-5 w-9 rounded-full bg-pine p-0.5"><span className="ml-auto block h-4 w-4 rounded-full bg-white" /></span>
            </div>
          );
        })}
      </div>
      <p className="mt-3 text-[11px] text-ink-faint">If the primary can't take a payment, checkout moves to the next one.</p>
    </Browser>
  );
}
function PaneRules() {
  return (
    <Browser title="RTO Suite · COD rules">
      <div className="space-y-2.5 text-xs">
        {[["Ask for OTP before COD", true], ["Wait 24 hours between COD orders", true], ["Hide COD after 2 RTOs (courier data)", true], ["Block listed pincodes", false]].map(([t, on]) => (
          <div key={t as string} className="flex items-center justify-between gap-3 rounded-xl border border-rule px-3 py-2.5">
            <span className="font-medium">{t as string}</span>
            <span className={`h-5 w-9 shrink-0 rounded-full p-0.5 transition ${on ? "bg-pine" : "bg-rule-strong"}`}><span className={`block h-4 w-4 rounded-full bg-white ${on ? "ml-auto" : ""}`} /></span>
          </div>
        ))}
      </div>
    </Browser>
  );
}
function PaneLive() {
  return (
    <Browser title="Your website">
      <pre className="overflow-x-auto rounded-lg bg-[#0B1A16] p-3 text-[11px] leading-relaxed text-slate-300"><span className="text-slate-500">{"<!-- Growpefy checkout -->"}</span>{"\n"}<span className="text-emerald-300">{"<script"}</span> <span className="text-sky-300">src</span>=<span className="text-amber-200">"https://growpefy.com/embed.js"</span><span className="text-emerald-300">{"></script>"}</span></pre>
      <div className="mt-3 flex items-center gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2.5">
        <span className="pulse flex h-7 w-7 items-center justify-center rounded-full bg-emerald-500 text-white"><Icon name="check" className="h-4 w-4" strokeWidth={2.4} /></span>
        <div className="text-xs"><p className="font-semibold text-emerald-900">Checkout is live</p><p className="text-emerald-800">New orders appear in your store and dashboard as usual</p></div>
      </div>
    </Browser>
  );
}

// ---------------- 06 Use cases ----------------

function UseCases() {
  const items: [IconName, string, string][] = [
    ["sparkle", "Launching a new brand", "Create a polished storefront, add your first products and get the basics of selling in one place."],
    ["box", "Growing product range", "Organise products and collections, update your catalog and shape the shopping experience around them."],
    ["stores", "A team running daily orders", "Keep orders, customers, fulfilment and shipping activity visible to the people who need it."],
    ["trend", "A brand ready to scale", "Connect sales channels and growth tools as your business and operating needs expand."],
  ];
  return (
    <section>
      <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6 sm:py-24">
        <SectionHead eyebrow="Who it is for" title="A workspace for every stage of commerce" text="Bring together the tools and daily workflows your business needs, with room to grow as your operations evolve." />
        <div className="mt-12 grid gap-4 sm:grid-cols-2">
          {items.map(([icon, t, x], i) => (
            <div key={t} className="spot group flex gap-5 rounded-2xl border border-rule bg-white p-6" {...rv(i)}>
              <IconTile icon={icon} tone={(["blue", "mint", "violet", "amber"] as const)[i]} />
              <div>
                <h3 className="text-[17px] font-semibold">{t}</h3>
                <p className="mt-1.5 text-sm leading-relaxed text-ink-soft">{x}</p>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

// ---------------- 07 Integrations ----------------

function Integrations() {
  return (
    <section id="integrations" className="scroll-mt-20 border-t border-rule">
      <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6 sm:py-24">
        <SectionHead eyebrow="Integrations" title="Connect what you already use" text="Your own payment gateways, the couriers you ship with, and the platforms you sell and advertise on. Status shown honestly." />

        {/* gateways + fallback USP */}
        <div className="relative mt-12 overflow-hidden rounded-3xl bg-[#0B1A16] p-6 text-white sm:p-10" {...rv()}>
          <div aria-hidden className="pointer-events-none absolute -right-24 -top-24 h-80 w-80 rounded-full bg-emerald-400/15 blur-3xl" />
          <div className="relative grid items-center gap-10 lg:grid-cols-[1.1fr_1fr]">
            <div>
              <p className="inline-flex items-center gap-2 rounded-full bg-white/10 px-3 py-1 text-xs font-semibold text-emerald-300"><Icon name="refresh" className="h-3.5 w-3.5" />Multi-gateway with automatic backup</p>
              <h3 className="mt-4 text-2xl font-semibold tracking-tight sm:text-3xl">Payments that keep going when a gateway doesn't.</h3>
              <p className="mt-3 text-slate-300">Connect up to three payment gateways on your own merchant accounts and choose the order. If the primary can't start a payment, or a payment fails, checkout moves to the next gateway, so the customer still pays.</p>
              <div className="mt-6 grid grid-cols-2 gap-2 sm:grid-cols-4">
                {GATEWAY_TILES.map((g) => <GatewayTile key={g.id} g={g} />)}
              </div>
              <p className="mt-4 text-xs text-slate-400">Money settles directly from your gateway to your bank. Growpefy never holds your customers' payments.</p>
            </div>
            <GatewayFallback />
          </div>
        </div>

        <div className="mt-5 grid gap-5 lg:grid-cols-[1.2fr_1fr]">
          <div className="spot group min-w-0 rounded-2xl border border-rule bg-white p-6" {...rv(1)}>
            <div className="flex items-center gap-3"><IconTile icon="shipping" tone="mint" /><div><h3 className="font-semibold">Couriers</h3><p className="text-sm text-ink-soft">Live API tracking, or read from your store orders with no API</p></div></div>
            <div className="mt-5"><CourierRow /></div>
            <p className="mt-4 text-xs text-ink-faint">Delivered and RTO rates per courier, shipment filters, and delivery history feeding RTO Shield.</p>
          </div>
          <div className="spot group min-w-0 rounded-2xl border border-rule bg-white p-6" {...rv(2)}>
            <div className="flex items-center gap-3"><IconTile icon="plug" tone="violet" /><div><h3 className="font-semibold">Marketing & messaging</h3><p className="text-sm text-ink-soft">Where you advertise and talk to customers</p></div></div>
            <ul className="mt-5 divide-y divide-rule text-sm">
              {([["meta", "Ads, Pixel & Conversions API", 18], ["google", "Ads & conversion uploads", 22]] as const).map(([id, what, h]) => (
                <li key={id} className="flex items-center justify-between gap-3 py-2.5"><span className="flex min-w-0 items-center gap-3"><span className="flex w-[104px] shrink-0 items-center"><BrandLogo id={id} h={h} /></span><span className="truncate text-xs text-ink-soft">{what}</span></span><StatusPill live /></li>
              ))}
              {([["WhatsApp messages, Wai AI & recovery", true], ["Growpefy Store (your own website)", true]] as const).map(([n, live]) => (
                <li key={n} className="flex items-center justify-between gap-3 py-2.5"><span className="font-medium">{n}</span><StatusPill live={live} /></li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}

// ---------------- 08 Ads ----------------

/** Meta + Google Ads in one place: spend, cost per order, which one works better. */
function AdsBand() {
  const points: [IconName, string, string][] = [
    ["ads", "Both ad accounts, one view", "Spend, ROAS and cost per order from Meta and Google Ads next to your real checkout orders."],
    ["trend", "See which one works", "Growpefy compares cost per order and tells you whether Meta or Google is doing better."],
    ["send", "Purchases sent back", "Orders go to Meta (Pixel + Conversions API) and Google Ads, including COD, so both optimise for buyers."],
  ];
  return (
    <section className="border-t border-rule bg-gradient-to-b from-paper/70 to-white">
      <div className="mx-auto grid max-w-6xl items-center gap-12 px-4 py-20 sm:px-6 sm:py-24 lg:grid-cols-[1fr_1.05fr]">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[.14em] text-pine" {...rv()}>Ads analytics</p>
          <h2 className="mt-3 text-3xl font-semibold tracking-tight sm:text-[40px] sm:leading-[1.1]" {...rv(1)}>Know which ads actually bring orders.</h2>
          <div className="mt-6 flex flex-wrap items-center gap-x-6 gap-y-3" {...rv(1)}><BrandLogo id="meta" h={26} /><BrandLogo id="google" h={32} /></div>
          <ul className="mt-8 space-y-5">
            {points.map(([icon, t, x], i) => (
              <li key={t} className="flex gap-4" {...rv(i + 2)}>
                <IconTile icon={icon} tone={(["blue", "mint", "violet"] as const)[i]} />
                <div><p className="font-semibold">{t}</p><p className="mt-1 text-sm leading-relaxed text-ink-soft">{x}</p></div>
              </li>
            ))}
          </ul>
        </div>
        <div className="spot rounded-3xl border border-rule bg-white p-5 shadow-lift sm:p-7" {...rv(2)}>
          <div className="flex items-center justify-between gap-3">
            <p className="text-sm font-semibold">Meta vs Google · Last 30 days</p>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-good"><Icon name="trend" className="h-3.5 w-3.5" />Google is 22% cheaper per order</span>
          </div>
          <div className="mt-4 flex h-2.5 overflow-hidden rounded-full bg-paper-sunk"><div className="w-[58%] bg-[#0866FF]" /><div className="w-[42%] bg-[#F2A900]" /></div>
          <p className="mt-1.5 flex justify-between text-[11px] text-ink-faint"><span>Meta 58% of spend</span><span>Google 42% of spend</span></p>
          <div className="mt-5 grid gap-3 sm:grid-cols-2">
            {([["meta", 22, "₹58,400", "412", "₹142", "3.4x", false], ["google", 28, "₹42,300", "382", "₹111", "4.1x", true]] as const).map(([id, h, spend, orders, cpo, roas, better]) => (
              <div key={id} className={`rounded-2xl border p-4 ${better ? "border-emerald-200 bg-emerald-50/40" : "border-rule"}`}>
                <div className="flex h-8 items-center justify-between gap-2"><BrandLogo id={id} h={h} />{better && <span className="rounded-full bg-emerald-500 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white">Better</span>}</div>
                <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2.5 text-sm">
                  <div><dt className="text-[11px] text-ink-soft">Spend</dt><dd className="num font-semibold">{spend}</dd></div>
                  <div><dt className="text-[11px] text-ink-soft">Orders</dt><dd className="num font-semibold">{orders}</dd></div>
                  <div><dt className="text-[11px] text-ink-soft">Cost / order</dt><dd className="num font-semibold">{cpo}</dd></div>
                  <div><dt className="text-[11px] text-ink-soft">ROAS</dt><dd className="num font-semibold">{roas}</dd></div>
                </dl>
              </div>
            ))}
          </div>
          <p className="mt-4 text-[11px] text-ink-faint">Sample numbers for illustration.</p>
        </div>
      </div>
    </section>
  );
}

// ---------------- 09 Security ----------------

function Security() {
  const items: [IconName, string, string][] = [
    ["rupee", "Your money, your gateway", "Customers pay into your own gateway account. Settlements go straight to your bank."],
    ["lock", "Keys stay on the server", "Gateway and courier keys are stored server-side and never sent to the browser."],
    ["check", "Payments verified server-side", "Every payment is confirmed with the gateway before an order is marked paid."],
    ["layers", "No duplicate orders", "Each paid checkout creates exactly one order in your store, even if confirmations arrive twice."],
    ["shield", "Saved addresses behind OTP", "Returning customers see their saved address only after verifying their mobile number."],
    ["help", "People you can reach", "Request a callback or raise a complaint from your dashboard and track every reply."],
  ];
  return (
    <section>
      <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6 sm:py-24">
        <SectionHead eyebrow="Security & reliability" title="Built to be trusted with your orders" />
        <div className="mt-12 grid gap-x-8 gap-y-8 sm:grid-cols-2 lg:grid-cols-3">
          {items.map(([icon, t, x], i) => (
            <div key={t} className="group flex gap-4" {...rv(i)}>
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-rule bg-white text-pine shadow-sm transition duration-300 group-hover:-translate-y-0.5 group-hover:border-emerald-200 group-hover:bg-pine-tint"><Icon name={icon} className="h-[18px] w-[18px]" /></span>
              <div><h3 className="font-semibold">{t}</h3><p className="mt-1 text-sm leading-relaxed text-ink-soft">{x}</p></div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

// ---------------- Feature index ----------------

const INDEX: [IconName, string, string, string][] = [
  ["stores", "Store builder", "Themes, pages, catalog and reviews on your own domain.", "store"],
  ["cart", "Smart Checkout", "One page, 3 gateways with backup, prepaid offers, partial COD.", "checkout"],
  ["shield", "RTO Shield", "OTP, delivery history, block lists and repeat-order flags.", "rto"],
  ["phone", "Calling team", "Auto-assigned call board, call logs, OFD and NDR calls.", "team"],
  ["shipping", "Shipping", "Courier booking, auto-ship, labels and branded tracking.", "shipping"],
  ["sparkle", "Wai AI & WhatsApp", "AI replies in Hindi or English, confirms orders, handles complaints.", "wai"],
  ["ads", "Ads & tracking", "Meta and Google side by side, Conversions API, catalog.", "ads"],
  ["chart", "Profit & team pay", "Live P&L, salaries, incentives, attendance and stock.", "money"],
];

function FeatureIndex() {
  return (
    <section className="border-t border-rule bg-[#101820] text-white">
      <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6 sm:py-24">
        <SectionHead dark eyebrow="Everything included" title="Eight tools you'd otherwise pay for separately." text="Every plan includes all of it. No add-ons, no app store." />
        <div className="mt-12 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {INDEX.map(([icon, t, s, id], i) => (
            <Link key={id} to={`/features#${id}`} className="group rounded-2xl border border-white/10 bg-white/[.04] p-5 transition duration-300 hover:-translate-y-1 hover:border-emerald-300/40 hover:bg-white/[.07]" {...rv(i)}>
              <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-300/10 text-emerald-200"><Icon name={icon} className="h-5 w-5" /></span>
              <h3 className="mt-4 font-semibold">{t}</h3>
              <p className="mt-1.5 text-sm leading-relaxed text-slate-300">{s}</p>
              <span className="mt-4 inline-flex items-center gap-1 text-xs font-semibold text-emerald-200">Learn more<Icon name="arrow" className="nudge h-3.5 w-3.5" /></span>
            </Link>
          ))}
        </div>
      </div>
    </section>
  );
}
