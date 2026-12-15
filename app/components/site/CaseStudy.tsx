import { Icon, type IconName } from "~/components/Icons";
import { SectionHead, IconTile } from "~/components/site/Blocks";
import { rv } from "~/components/site/SiteLayout";

/** Real numbers from two D2C brands running on Growpefy (16 Nov – 15 Dec 2026). Brand names are hidden at their request. */
const BRANDS = [
  { label: "D2C brand A", orders: 1018, cancelled: 435, shipped: 375, chats: 309, waiConfirmed: 29, aov: 1874 },
  { label: "D2C brand B", orders: 659, cancelled: 307, shipped: 258, chats: 105, waiConfirmed: 12, aov: 1887 },
];
const sum = (k: "orders" | "cancelled" | "shipped" | "chats" | "waiConfirmed") => BRANDS.reduce((s, b) => s + b[k], 0);
const n = (v: number) => v.toLocaleString("en-IN");

/** A hidden brand name: blurred shapes, never the real name (it isn't in the page at all). */
function Hidden({ w = 120 }: { w?: number }) {
  return <span aria-label="Brand name hidden" className="inline-block select-none rounded bg-current/0 align-middle"><span className="block h-4 rounded-md bg-gradient-to-r from-slate-400/70 via-slate-300/70 to-slate-400/70 blur-[3px]" style={{ width: w }} /></span>;
}

export function CaseStudy() {
  const stats: [IconName, string, string, string][] = [
    ["orders", n(sum("orders")), "orders handled", "Every one called, confirmed or cancelled by the team inside Growpefy"],
    ["shield", n(sum("cancelled")), "stopped before shipping", "Fake, duplicate or unreachable orders cancelled at confirmation — no courier charge spent on them"],
    ["chat", n(sum("chats")), "WhatsApp chats answered by Wai", "Order status, delivery dates and complaints, in the customer's own language"],
    ["check", n(sum("waiConfirmed")), "orders confirmed by Wai", "Customers who replied on WhatsApp got confirmed without waiting for a call"],
  ];
  return (
    <section id="case-study" className="scroll-mt-20 border-t border-rule bg-gradient-to-b from-white to-paper/70">
      <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6 sm:py-24">
        <SectionHead eyebrow="Case study · real numbers" title="Two COD-heavy brands. 30 days. One workspace." text="Two D2C brands selling cash-on-delivery across India run their calling team, couriers, WhatsApp and ads on Growpefy. These are their actual numbers from 16 Nov to 15 Dec 2026 — brand names hidden." />
        <div className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {stats.map(([icon, v, l, t], i) => (
            <div key={l} className="spot rounded-2xl border border-rule bg-white p-6" {...rv(i)}>
              <IconTile icon={icon} tone={i === 1 ? "mint" : i === 2 ? "violet" : "blue"} />
              <p className="num mt-5 text-4xl font-semibold tracking-tight">{v}</p>
              <p className="mt-1 font-semibold">{l}</p>
              <p className="mt-2 text-sm leading-relaxed text-ink-soft">{t}</p>
            </div>
          ))}
        </div>
        <div className="mt-6 overflow-hidden rounded-2xl border border-rule bg-white" {...rv(2)}>
          <div className="grid grid-cols-[1.4fr_repeat(5,1fr)] gap-2 border-b border-rule bg-paper/70 px-5 py-3 text-[11px] font-semibold uppercase tracking-wider text-ink-faint max-md:hidden">
            <span>Brand</span><span>Orders</span><span>Stopped before shipping</span><span>Shipped</span><span>Wai chats</span><span>Avg. order</span>
          </div>
          {BRANDS.map((b, i) => (
            <div key={b.label} className={`grid gap-2 px-5 py-4 text-sm md:grid-cols-[1.4fr_repeat(5,1fr)] md:items-center ${i ? "border-t border-rule" : ""}`}>
              <span className="flex items-center gap-3 font-medium"><Hidden w={i ? 70 : 110} /><span className="text-xs text-ink-faint">{b.label}</span></span>
              <Cell l="Orders" v={n(b.orders)} /><Cell l="Stopped before shipping" v={`${n(b.cancelled)} (${Math.round((b.cancelled / b.orders) * 100)}%)`} /><Cell l="Shipped" v={n(b.shipped)} /><Cell l="Wai chats" v={n(b.chats)} /><Cell l="Avg. order" v={`₹${n(b.aov)}`} />
            </div>
          ))}
        </div>
        <p className="mt-4 flex items-start gap-2 text-xs leading-relaxed text-ink-faint" {...rv(3)}><Icon name="alert" className="mt-0.5 h-3.5 w-3.5 shrink-0" />Numbers are taken straight from the brands' Growpefy dashboards. Results depend on your products, prices and ads; we don't promise the same numbers for every store.</p>
      </div>
    </section>
  );
}

function Cell({ l, v }: { l: string; v: string }) {
  return <span className="flex justify-between md:block"><span className="text-xs text-ink-faint md:hidden">{l}</span><span className="num font-semibold">{v}</span></span>;
}
