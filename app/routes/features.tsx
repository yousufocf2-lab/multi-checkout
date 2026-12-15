import type { LoaderFunctionArgs, MetaFunction } from "@remix-run/node";
import { json } from "@remix-run/node";
import { Link, useLoaderData } from "@remix-run/react";
import { Icon, type IconName } from "~/components/Icons";
import { CtaBand, IconTile } from "~/components/site/Blocks";
import { CaseStudy } from "~/components/site/CaseStudy";
import { SiteLayout, crumbLd, productLd, rv, siteMeta } from "~/components/site/SiteLayout";
import { siteData } from "~/lib/site.server";
import { TRIAL_DAYS } from "~/lib/plans";

export const meta: MetaFunction = () => siteMeta(
  "Every feature · Growpefy",
  "Store builder, Smart Checkout, RTO Shield, calling team, couriers, WhatsApp, Wai AI, ads, P&L, team pay and stock — everything a D2C brand needs, in one workspace.",
  "/features", { ld: [productLd, crumbLd("Features", "/features")] },
);

export const loader = async ({ request }: LoaderFunctionArgs) => json(await siteData(request));

type Tone = "blue" | "mint" | "amber" | "rose" | "violet" | "navy";
type Group = { id: string; icon: IconName; tone: Tone; eyebrow: string; title: string; text: string; items: [string, string][]; demo: () => JSX.Element };

const GROUPS: Group[] = [
  {
    id: "store", icon: "stores", tone: "blue", eyebrow: "Store", title: "Your own website, built and hosted for you.",
    text: "Launch a fast, mobile-first storefront on your own domain. Pick a theme, shape every page, and sell without plugins or developers.",
    items: [
      ["Themes & design editor", "Colours, fonts, banners, sections and menus — change them and publish in minutes."],
      ["Products, collections & catalog", "Variants, photos, prices, MRP and stock in one catalog. Group them into collections."],
      ["Custom pages", "About, policies, contact, landing pages for each ad — no code needed."],
      ["Reviews & widgets", "Show real customer reviews and add trust badges, WhatsApp buttons and more."],
      ["Customer accounts", "Customers log in to see their past orders and track new ones."],
      ["Restaurant mode", "Menus, kitchen view and table or delivery orders for food businesses."],
    ],
    demo: DemoStore,
  },
  {
    id: "checkout", icon: "cart", tone: "mint", eyebrow: "Smart Checkout", title: "A one-page checkout that turns visits into orders.",
    text: "Address, payment and offers on one screen. Push customers to pay online without losing the ones who want COD.",
    items: [
      ["Up to 3 payment gateways", "PayU, Razorpay, Cashfree, PhonePe, Paytm, Easebuzz, CCAvenue — on your own accounts. If one fails, the next takes over."],
      ["Prepaid discount & partial COD", "Offer ₹ off for paying online, or take a small advance and the rest on delivery."],
      ["Coupons, offers & free gifts", "Bank offers, buy-more-save-more, auto-applied gifts and promotions with your rules."],
      ["Payment rules", "Show or hide COD by product, price, pincode or customer history."],
      ["Abandoned checkout recovery", "Customers who leave get a WhatsApp reminder with their cart, ready to pay."],
      ["Funnel view", "See where buyers drop: product page, checkout, payment or OTP."],
    ],
    demo: DemoCheckout,
  },
  {
    id: "rto", icon: "shield", tone: "rose", eyebrow: "RTO Shield", title: "Stop bad COD orders before they cost you shipping.",
    text: "RTO is where COD profit disappears. Growpefy checks each order before it ships, so fewer parcels come back.",
    items: [
      ["OTP before COD", "Only verified mobile numbers can place a cash-on-delivery order."],
      ["Customer delivery history", "Customers who refused parcels before can be blocked from COD automatically."],
      ["Block lists & wait time", "Block numbers, pincodes, cities or states, and stop rapid repeat orders."],
      ["Repeat-order flag", "Same phone or same device ordering twice? The calling team sees a warning on the card."],
      ["Address request", "Incomplete address? The customer gets a WhatsApp link to fill it in properly."],
      ["RTO tracker", "Every returned order with reason, courier and loss — so you learn what to fix."],
    ],
    demo: DemoRto,
  },
  {
    id: "team", icon: "phone", tone: "amber", eyebrow: "Calling team", title: "Your calling team, organised and measured.",
    text: "New orders are shared among your callers automatically. Every call, confirmation and cancellation is recorded.",
    items: [
      ["Auto-assigned call board", "Orders go to the callers who are on duty, evenly. Reassign with one tap."],
      ["Call logs", "Who called, when, how long, and what the customer said."],
      ["Out-for-delivery & NDR calls", "Parcels out for delivery or failed delivery land with your delivery manager to save the order."],
      ["Courier emails written for you", "One tap writes a clear, professional email to the courier with the ticket number."],
      ["Team report", "Confirmations, delivered %, RTO % and calls for every team member."],
      ["Live celebrations", "When an order is delivered, the team that worked on it sees it live."],
    ],
    demo: DemoCalls,
  },
  {
    id: "shipping", icon: "shipping", tone: "navy", eyebrow: "Shipping", title: "Book, label and track — without leaving Growpefy.",
    text: "Connect your courier accounts and ship confirmed orders in bulk, or let rules ship them for you.",
    items: [
      ["Courier connections", "Delhivery and other couriers on your own account, with live tracking."],
      ["Auto-ship rules", "Confirmed orders get booked on the courier you choose, automatically."],
      ["Labels & label designer", "Print shipping labels in bulk, with your logo and layout."],
      ["Branded tracking page", "Customers track their parcel on your website, not a courier page."],
      ["Ship-failed queue", "Orders that couldn't be booked are kept in one list with the reason."],
      ["COD remittance", "See what the courier owes you and what has been paid."],
    ],
    demo: DemoShip,
  },
  {
    id: "wai", icon: "sparkle", tone: "violet", eyebrow: "WhatsApp & Wai AI", title: "Wai — an AI teammate that knows your orders.",
    text: "Wai answers customers on WhatsApp and on your website, and answers your team inside the dashboard. It works from your real order data.",
    items: [
      ["Replies in the customer's language", "Hindi in Hindi script, English in English — whatever the customer writes in."],
      ["Confirms orders on WhatsApp", "Customers can confirm a COD order by replying, before a caller even reaches them."],
      ["Handles complaints after delivery", "Asks for photos, assures the customer, and alerts your team with a summary."],
      ["Website chat bot", "Shows product photos, answers questions and takes orders — with OTP for COD."],
      ["Ask Wai about any order", "“Who confirmed 1234?” “What did the customer say?” Your team gets the answer instantly."],
      ["Shared WhatsApp inbox", "Every chat in one inbox, with order details beside it. Train Wai on your own answers."],
    ],
    demo: DemoWai,
  },
  {
    id: "ads", icon: "ads", tone: "blue", eyebrow: "Ads & tracking", title: "Know which ads bring orders that actually deliver.",
    text: "Meta and Google Ads side by side with your real orders — not just clicks.",
    items: [
      ["Meta & Google Ads in one view", "Spend, ROAS and cost per order next to your checkout orders."],
      ["Conversions API", "Purchases are sent server-side to Meta and Google so their algorithms learn from real buyers."],
      ["Meta catalog", "Keep your product catalog in sync for catalog and dynamic ads."],
      ["Compare stores", "Running more than one brand? Compare them side by side."],
    ],
    demo: DemoAds,
  },
  {
    id: "money", icon: "chart", tone: "mint", eyebrow: "Profit & team pay", title: "Real profit — after ads, shipping, RTO and salaries.",
    text: "Revenue is not profit. Growpefy counts every cost against every order so you see what you actually earned.",
    items: [
      ["Live P&L", "Product cost, ad spend, shipping, RTO loss, platform fees and team pay — day by day."],
      ["Product costs", "Enter purchase prices once; profit is worked out on every order."],
      ["Salary & incentives", "Set salaries and delivered-order incentives. Each person sees their own pay."],
      ["Attendance", "Team members mark attendance from the app; leave is counted in pay."],
      ["Stock", "Track stock in and out, by product, with who changed it."],
      ["Roles & permissions", "Owner, manager, caller, delivery manager — each sees only what they need."],
    ],
    demo: DemoPnl,
  },
];

export default function Features() {
  const d = useLoaderData<typeof loader>();
  return (
    <SiteLayout loggedIn={d.loggedIn} company={d.company}>
      <section className="relative isolate overflow-hidden bg-[#101820] text-white">
        <div aria-hidden className="pointer-events-none absolute inset-0 bg-[radial-gradient(45%_60%_at_85%_10%,rgba(74,222,183,.2),transparent_70%),radial-gradient(40%_55%_at_10%_95%,rgba(70,112,195,.22),transparent_72%)]" />
        <div className="relative mx-auto max-w-5xl px-4 pb-16 pt-16 text-center sm:px-6 sm:pt-24">
          <p className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/[.06] px-3 py-1.5 text-[11px] font-semibold uppercase tracking-[.14em] text-emerald-200"><span className="h-1.5 w-1.5 rounded-full bg-emerald-300" />Everything in one workspace</p>
          <h1 className="mx-auto mt-6 max-w-3xl text-4xl font-semibold leading-[1.05] tracking-[-.04em] sm:text-6xl">From the first click to the <span className="bg-gradient-to-r from-emerald-200 via-teal-200 to-sky-200 bg-clip-text text-transparent">delivered parcel.</span></h1>
          <p className="mx-auto mt-6 max-w-2xl text-base leading-7 text-slate-300 sm:text-lg">Most brands juggle a website builder, a checkout app, a courier panel, a WhatsApp tool, spreadsheets for calls and another for salaries. Growpefy is all of it — connected, so every order carries its whole story.</p>
          <div className="mt-8 flex flex-wrap justify-center gap-3">
            <Link to={d.loggedIn ? "/dashboard" : "/signup"} className="inline-flex items-center gap-2 rounded-xl bg-white px-5 py-3.5 text-sm font-semibold text-[#101820] transition hover:-translate-y-0.5 hover:bg-emerald-50">{d.loggedIn ? "Open your workspace" : `Start ${TRIAL_DAYS}-day free trial`}<Icon name="arrow" className="nudge h-4 w-4" /></Link>
            <a href="#case-study" className="inline-flex items-center gap-2 rounded-xl border border-white/20 bg-white/[.04] px-5 py-3.5 text-sm font-semibold transition hover:border-white/40">See real results</a>
          </div>
          <p className="mt-4 text-xs text-slate-400">Free setup, always · {TRIAL_DAYS} days with no plan fee and no order fee</p>
        </div>
        <nav aria-label="Feature sections" className="relative border-t border-white/10 bg-white/[.03]">
          <div className="mx-auto flex max-w-6xl gap-2 overflow-x-auto px-4 py-3 sm:justify-center sm:px-6">
            {GROUPS.map((g) => <a key={g.id} href={`#${g.id}`} className="flex shrink-0 items-center gap-1.5 rounded-full border border-white/15 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-emerald-300/60 hover:text-white"><Icon name={g.icon} className="h-3.5 w-3.5" />{g.eyebrow}</a>)}
          </div>
        </nav>
      </section>

      {GROUPS.map((g, i) => (
        <section key={g.id} id={g.id} className={`scroll-mt-20 border-b border-rule ${i % 2 ? "bg-paper/60" : "bg-white"}`}>
          <div className={`mx-auto grid max-w-6xl items-center gap-12 px-4 py-20 sm:px-6 lg:grid-cols-2 ${i % 2 ? "lg:[&>*:first-child]:order-2" : ""}`}>
            <div>
              <div className="flex items-center gap-3" {...rv()}><IconTile icon={g.icon} tone={g.tone} /><p className="text-xs font-semibold uppercase tracking-[.14em] text-pine">{g.eyebrow}</p></div>
              <h2 className="mt-5 text-3xl font-semibold tracking-tight sm:text-4xl" {...rv(1)}>{g.title}</h2>
              <p className="mt-4 text-ink-soft sm:text-lg" {...rv(2)}>{g.text}</p>
              <ul className="mt-8 grid gap-x-6 gap-y-5 sm:grid-cols-2">
                {g.items.map(([t, s], k) => (
                  <li key={t} className="flex gap-3" {...rv(k + 2)}>
                    <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-pine-tint text-pine"><Icon name="check" className="h-3 w-3" strokeWidth={2.6} /></span>
                    <span><span className="block text-sm font-semibold">{t}</span><span className="mt-1 block text-sm leading-relaxed text-ink-soft">{s}</span></span>
                  </li>
                ))}
              </ul>
            </div>
            <div {...rv(2)}><g.demo /></div>
          </div>
        </section>
      ))}

      <section className="border-b border-rule bg-white">
        <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6">
          <div className="grid gap-4 md:grid-cols-3">
            {([
              ["phone", "Mobile app for your team", "Callers, delivery managers and owners work from the Growpefy app with live notifications."],
              ["layers", "Many brands, one login", "Run several stores from one account and switch with a tap."],
              ["mail", "Courier mail inbox", "Courier replies land inside Growpefy, with photos and attachments, next to the order they belong to."],
            ] as [IconName, string, string][]).map(([icon, t, s], i) => (
              <div key={t} className="spot rounded-2xl border border-rule p-6" {...rv(i)}><IconTile icon={icon} tone={i === 1 ? "mint" : "blue"} /><h3 className="mt-4 font-semibold">{t}</h3><p className="mt-2 text-sm leading-relaxed text-ink-soft">{s}</p></div>
            ))}
          </div>
        </div>
      </section>

      <CaseStudy />

      <CtaBand loggedIn={d.loggedIn} title={`Try all of it free for ${TRIAL_DAYS} days.`} text="Setup is always free. Our team sets up your store, checkout, couriers and WhatsApp with you on a call." />
    </SiteLayout>
  );
}

// ---------------- small product mockups (illustrations, sample data) ----------------

function Frame({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="relative">
      <div aria-hidden className="absolute -inset-6 rounded-[36px] bg-gradient-to-br from-emerald-200/40 via-sky-200/20 to-violet-200/30 blur-2xl" />
      <div className="relative overflow-hidden rounded-2xl border border-rule bg-white shadow-[0_30px_70px_-30px_rgba(11,22,48,.35)]">
        <div className="flex items-center gap-1.5 border-b border-rule bg-paper/80 px-4 py-2.5"><span className="h-2.5 w-2.5 rounded-full bg-rose-300" /><span className="h-2.5 w-2.5 rounded-full bg-amber-300" /><span className="h-2.5 w-2.5 rounded-full bg-emerald-300" /><span className="ml-3 text-[11px] font-medium text-ink-faint">{title}</span></div>
        <div className="p-5">{children}</div>
      </div>
      <p className="mt-3 text-center text-[11px] text-ink-faint">Sample screen for illustration</p>
    </div>
  );
}

const Pill = ({ c, children }: { c: string; children: React.ReactNode }) => <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${c}`}>{children}</span>;

function DemoStore() {
  return <Frame title="yourbrand.in">
    <div className="rounded-xl bg-gradient-to-br from-sky-100 via-white to-emerald-100 p-5"><p className="text-[10px] font-semibold uppercase tracking-wider text-pine">New arrival</p><p className="mt-1 text-xl font-semibold tracking-tight">Built for every day.</p><span className="mt-3 inline-block rounded-lg bg-ink px-3 py-1.5 text-[11px] font-semibold text-white">Shop now</span></div>
    <div className="mt-4 grid grid-cols-3 gap-3">{["from-amber-100 to-rose-100", "from-sky-100 to-indigo-100", "from-emerald-100 to-teal-100"].map((g, i) => <div key={g}><div className={`aspect-square rounded-lg bg-gradient-to-br ${g}`} /><p className="mt-1.5 text-[11px] font-medium">Product {i + 1}</p><p className="num text-[11px] text-ink-soft">₹{[1299, 899, 2499][i]}</p></div>)}</div>
  </Frame>;
}

function DemoCheckout() {
  return <Frame title="Checkout">
    <div className="space-y-2 text-[12px]">
      <div className="flex items-center justify-between rounded-xl border-2 border-pine px-3 py-2.5"><span className="font-semibold">Pay online · UPI, cards</span><Pill c="bg-emerald-50 text-emerald-700">₹50 OFF</Pill></div>
      <div className="rounded-xl border border-rule px-3 py-2.5 text-ink-soft">Pay ₹99 now, rest on delivery</div>
      <div className="rounded-xl border border-rule px-3 py-2.5 text-ink-soft">Cash on Delivery · OTP verified</div>
      <div className="flex items-center gap-2 rounded-xl border border-dashed border-amber-300 bg-amber-50 px-3 py-2 text-amber-800"><Icon name="gift" className="h-3.5 w-3.5" />Free gift added to your order</div>
      <div className="rounded-xl bg-pine py-2.5 text-center font-semibold text-white">Pay ₹1,249</div>
      <p className="flex items-center justify-center gap-1.5 pt-1 text-[10px] text-ink-faint"><Icon name="refresh" className="h-3 w-3" />Gateway A busy → switched to Gateway B</p>
    </div>
  </Frame>;
}

function DemoRto() {
  const rows: [string, string, string][] = [["OTP verified", "Passed", "bg-emerald-50 text-emerald-700"], ["Past deliveries", "2 refused", "bg-rose-50 text-rose-700"], ["Same device", "Ordered 2h ago", "bg-amber-50 text-amber-800"], ["Pincode", "Allowed", "bg-emerald-50 text-emerald-700"]];
  return <Frame title="RTO Shield · order check">
    <ul className="divide-y divide-rule text-[12px]">{rows.map(([l, v, c]) => <li key={l} className="flex items-center justify-between py-2.5"><span className="text-ink-soft">{l}</span><Pill c={c}>{v}</Pill></li>)}</ul>
    <div className="mt-3 flex items-center gap-2 rounded-xl bg-rose-50 px-3 py-2.5 text-[12px] font-semibold text-rose-800"><Icon name="shield" className="h-4 w-4" />COD hidden · prepaid only for this customer</div>
  </Frame>;
}

function DemoCalls() {
  const rows: [string, string, string, string][] = [["#1048", "Rahul K.", "Confirmed", "bg-emerald-50 text-emerald-700"], ["#1047", "Neha S.", "Call back 4 pm", "bg-amber-50 text-amber-800"], ["#1046", "Amit P.", "Not reachable", "bg-slate-100 text-slate-600"], ["#1045", "Priya M.", "Cancelled", "bg-rose-50 text-rose-700"]];
  return <Frame title="Call board · today">
    <ul className="space-y-2 text-[12px]">{rows.map(([id, n, s, c]) => <li key={id} className="flex items-center justify-between rounded-xl border border-rule px-3 py-2.5"><span><span className="num font-semibold">{id}</span><span className="ml-2 text-ink-soft">{n}</span></span><Pill c={c}>{s}</Pill></li>)}</ul>
    <p className="mt-3 flex items-center gap-1.5 rounded-lg bg-amber-50 px-3 py-2 text-[11px] font-medium text-amber-800"><Icon name="alert" className="h-3.5 w-3.5" />Same phone also ordered #1044 today</p>
  </Frame>;
}

function DemoShip() {
  return <Frame title="Shipping">
    <div className="grid grid-cols-3 gap-2 text-center text-[11px]">{[["To ship", "42"], ["In transit", "318"], ["Delivered today", "57"]].map(([l, v]) => <div key={l} className="rounded-xl bg-paper px-2 py-3"><p className="num text-xl font-semibold">{v}</p><p className="mt-0.5 text-ink-faint">{l}</p></div>)}</div>
    <div className="mt-4 rounded-xl border border-rule p-3 text-[12px]">
      <div className="flex items-center justify-between"><span className="font-semibold">AWB 1234 5678 90</span><Pill c="bg-sky-50 text-sky-700">Out for delivery</Pill></div>
      <div className="mt-3 flex items-center gap-1">{[1, 1, 1, 1, 0].map((on, i) => <span key={i} className={`h-1.5 flex-1 rounded-full ${on ? "bg-pine" : "bg-rule"}`} />)}</div>
      <p className="mt-2 text-[11px] text-ink-faint">Booked → Picked up → In transit → Out for delivery → Delivered</p>
    </div>
  </Frame>;
}

function DemoWai() {
  return <Frame title="WhatsApp · Wai">
    <div className="space-y-2 text-[12px]">
      <p className="ml-auto w-fit max-w-[80%] rounded-2xl rounded-br-md bg-emerald-100 px-3 py-2">mera order kab tak aayega?</p>
      <p className="w-fit max-w-[85%] rounded-2xl rounded-bl-md border border-rule bg-white px-3 py-2">नमस्ते! आपका ऑर्डर #1048 रास्ते में है और कल तक डिलीवर होने की उम्मीद है। 😊</p>
      <p className="ml-auto w-fit max-w-[80%] rounded-2xl rounded-br-md bg-emerald-100 px-3 py-2">where is my order?</p>
      <p className="w-fit max-w-[85%] rounded-2xl rounded-bl-md border border-rule bg-white px-3 py-2">Hi! Your order #1052 is out for delivery today.</p>
      <p className="flex items-center gap-1.5 pt-1 text-[10px] text-ink-faint"><Icon name="sparkle" className="h-3 w-3 text-violet-500" />Answered by Wai from live order data</p>
    </div>
  </Frame>;
}

function DemoAds() {
  const rows: [string, string, string, string][] = [["Meta Ads", "₹12,400", "₹186", "3.4x"], ["Google Ads", "₹6,100", "₹244", "2.6x"]];
  return <Frame title="Ads · last 7 days">
    <div className="grid grid-cols-4 gap-2 border-b border-rule pb-2 text-[10px] font-semibold uppercase tracking-wider text-ink-faint"><span>Platform</span><span>Spend</span><span>Per order</span><span>ROAS</span></div>
    {rows.map((r) => <div key={r[0]} className="grid grid-cols-4 gap-2 border-b border-rule py-2.5 text-[12px] last:border-0"><span className="font-semibold">{r[0]}</span>{r.slice(1).map((v) => <span key={v} className="num">{v}</span>)}</div>)}
    <div className="mt-3 flex items-end gap-1">{[30, 42, 38, 55, 48, 62, 70].map((h, i) => <span key={i} className="w-full rounded-sm bg-gradient-to-t from-sky-500 to-sky-300" style={{ height: h * 0.8 }} />)}</div>
  </Frame>;
}

function DemoPnl() {
  const rows: [string, string, boolean?][] = [["Delivered revenue", "₹1,84,200"], ["Product cost", "− ₹62,300"], ["Ad spend", "− ₹48,900"], ["Shipping & RTO", "− ₹21,700"], ["Team pay", "− ₹18,000"], ["Net profit", "₹33,300", true]];
  return <Frame title="Profit & loss · this month">
    <ul className="text-[12px]">{rows.map(([l, v, strong]) => <li key={l} className={`flex justify-between py-2 ${strong ? "mt-1 border-t-2 border-ink pt-3 text-sm font-semibold text-pine" : "border-b border-rule text-ink-soft"}`}><span>{l}</span><span className="num">{v}</span></li>)}</ul>
  </Frame>;
}
