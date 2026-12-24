// My pay: live earnings, next payouts (salary on the 10th, incentive on the 25th) and the P&L of each month's batch.
import type { LoaderFunctionArgs, MetaFunction } from "@remix-run/node";
import { json } from "@remix-run/node";
import { Link, useLoaderData, useNavigate, useSearchParams } from "@remix-run/react";
import { useState } from "react";
import { Icon } from "~/components/Icons";
import { requireViewer } from "~/lib/auth.server";
import { payAccess } from "~/lib/my-pay.server";
import { memberBatch, monthInfo, payOverview } from "~/lib/payroll.server";

export const meta: MetaFunction = () => [{ title: "My pay · Growpefy" }];

export async function loader({ request }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const sp = new URL(request.url).searchParams;
  const { memberId, members } = await payAccess(viewer, Number(sp.get("member")) || null, Number(sp.get("owner")) || null);
  const ov = await payOverview(memberId);
  if (!ov) throw new Response("Not found", { status: 404 });
  const month = /^\d{4}-\d{2}$/.test(sp.get("month") ?? "") ? sp.get("month")! : ov.batches[0].month.month;
  const known = ov.batches.find((b) => b.month.month === month);
  const batch = known ?? (await memberBatch(memberId, month));
  if (!batch) throw new Response("Not found", { status: 404 });
  const months = Array.from({ length: 6 }, (_, i) => { const d = new Date(`${ov.today.slice(0, 7)}-15T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - i); return d.toISOString().slice(0, 7); });
  return json({ ov, batch, members, memberId, month, months: months.map((m) => ({ m, label: monthInfo(m).label })), locked: ov.locked[month] ?? null });
}

const inr = (p: number) => (p < 0 ? "−" : "") + "₹" + Math.abs(Math.round(p / 100)).toLocaleString("en-IN");
const day = (d: string) => new Date(`${d}T12:00:00+05:30`).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });

export default function MyPay() {
  const { ov, batch: b, members, memberId, month, months, locked } = useLoaderData<typeof loader>();
  const [sp] = useSearchParams();
  const go = useNavigate();
  const [showOrders, setShowOrders] = useState(false);
  const qs = (patch: Record<string, string>) => { const n = new URLSearchParams(sp); for (const [k, v] of Object.entries(patch)) n.set(k, v); return `?${n}`; };
  const t = b.totals;
  const costLines: [string, number, string][] = [
    ["Product cost", t.product, "purchase cost of delivered orders"],
    ["Ads", t.ads, b.allOrders ? "the month's whole ad spend" : "that day's ad spend ÷ orders that day"],
    ["Shipping", t.shipping, "courier charges, RTO both ways"],
    ["Packing", t.packing, "boxes and labels"],
    ["OTP, WhatsApp, Wai, server", t.growpefy, b.allOrders ? "the month's Growpefy costs" : "the month's Growpefy costs ÷ orders"],
    b.allOrders ? ["Team pay", t.salary, `the team's salaries and the others' incentives for ${b.month.label}. ${b.member.name}'s own incentive is not in it (it comes from this profit)`] : ["Salary", t.salary, `${b.member.name}'s salary for ${b.month.label}`],
  ];
  const tiles: [string, number, string][] = b.allOrders
    ? [["Shipped", b.counts.sent, ""], ["Delivered", b.counts.delivered, "text-[#0a7a4b]"], ["On the way", b.counts.transit, "text-[#8a6100]"], ["RTO", b.counts.rto, "text-bad"]]
    : [["Sent", b.counts.sent, ""], ["Delivered", b.counts.delivered, "text-[#0a7a4b]"], ["On the way", b.counts.transit, "text-[#8a6100]"], ["RTO", b.counts.rto, "text-bad"], ["Cancelled", b.counts.cancelled, "text-ink-soft"]];
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-[22px] font-bold">{members ? `${b.member.name}'s pay` : "My pay"}</h1>
        {members && (
          <select value={memberId} onChange={(e) => go(qs({ member: e.target.value }))} className="input h-9 w-auto">
            {members.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
        )}
        <a href={`/dashboard/my-pay/csv${qs({ month, member: String(memberId) })}`} className="btn-secondary ml-auto h-9"><Icon name="download" className="h-4 w-4" /> Download {b.month.label}</a>
      </div>

      <div className="overflow-hidden rounded-2xl bg-[linear-gradient(120deg,#0b5d4b_0%,#0f7a62_55%,#139a7a_100%)] p-5 text-white">
        <p className="text-[12px] font-medium uppercase tracking-wide text-white/70">Earned in {ov.thisMonth.label} so far</p>
        <p className="num mt-1 text-[36px] font-bold leading-none">{inr(ov.thisMonth.total)}</p>
        <p className="mt-1.5 text-[13px] text-white/85">Salary {inr(ov.thisMonth.salary)} of {inr(ov.thisMonth.salaryMonthly)} · Incentive {inr(ov.thisMonth.incentive)} (live)</p>
        <div className="mt-4 grid gap-2 sm:grid-cols-2">
          {ov.upcoming.map((u) => (
            <div key={u.kind} className="rounded-xl bg-white/12 px-4 py-3 ring-1 ring-white/15">
              <p className="text-[12px] text-white/75">{u.kind === "salary" ? "Salary" : "Incentive"} for {u.month} · paid {day(u.day)}</p>
              <p className="num text-[22px] font-bold">{inr(u.paise)}</p>
              <p className="text-[12px] text-white/70">{u.note}</p>
            </div>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {months.map((m) => (
          <Link key={m.m} to={qs({ month: m.m })} className={`rounded-full px-3 py-1.5 text-[13px] font-medium ${m.m === month ? "bg-ink text-white" : "bg-white text-ink-soft ring-1 ring-rule hover:text-ink"}`}>{m.label}</Link>
        ))}
      </div>

      <div className="panel p-5">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="text-[16px] font-bold">{b.month.label} batch</h2>
          <p className="text-[13px] text-ink-soft">{b.allOrders ? <>The store's P&L: orders shipped 1 – {b.month.until.slice(8)} {b.month.label.split(" ")[0]} (same as the P&L page, before {members ? `${b.member.name}'s` : "your"} own incentive)</> : <>Orders {members ? `${b.member.name}` : "you"} confirmed on calls, 1 – {b.month.until.slice(8)} {b.month.label.split(" ")[0]}</>}</p>
        </div>
        <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-5">
          {tiles.map(([l, n, c]) => <div key={l} className="rounded-xl bg-paper px-3 py-2.5"><p className="text-[12px] text-ink-soft">{l}</p><p className={`num text-[20px] font-bold ${c}`}>{n}</p></div>)}
        </div>

        <div className="mt-5 grid gap-5 lg:grid-cols-2">
          <div>
            <p className="text-[12px] font-semibold uppercase tracking-wide text-ink-faint">Profit and loss</p>
            <table className="mt-2 w-full text-[13.5px]">
              <tbody className="divide-y divide-rule">
                <tr><td className="py-2 font-medium">Money received <span className="block text-[12px] font-normal text-ink-faint">{b.counts.delivered} delivered orders{t.claims > 0 ? ` + ${inr(t.claims)} lost-parcel claims` : ""}</span></td><td className="num py-2 text-right font-semibold text-[#0a7a4b]">{inr(t.revenue)}</td></tr>
                {costLines.map(([l, v, n]) => <tr key={l}><td className="py-2">{l}<span className="block text-[12px] text-ink-faint">{n}</span></td><td className="num py-2 text-right">−{inr(v).replace("−", "")}</td></tr>)}
                <tr className="border-t-2 border-ink/10"><td className="py-2.5 font-bold">Profit</td><td className={`num py-2.5 text-right text-[16px] font-bold ${t.profit >= 0 ? "text-[#0a7a4b]" : "text-bad"}`}>{inr(t.profit)}</td></tr>
                {b.allOrders && b.incentive > 0 && (
                  <tr><td className="py-2 text-[12.5px] text-ink-soft">On the P&L page this incentive ({inr(b.incentive)}) is in Team pay too, so there the profit is</td><td className="num py-2 text-right text-[13px] text-ink-soft">{inr(t.profit - b.incentive)}</td></tr>
                )}
              </tbody>
            </table>
          </div>
          <div>
            <p className="text-[12px] font-semibold uppercase tracking-wide text-ink-faint">Incentive</p>
            {b.lines.length === 0 ? (
              <p className="mt-2 rounded-xl bg-paper px-3 py-3 text-[13px] text-ink-soft">{b.hasRules ? "Nothing earned yet." : "No incentive is set for this month. The owner sets it on the P&L page (Team)."}</p>
            ) : (
              <ul className="mt-2 divide-y divide-rule text-[13.5px]">
                {b.lines.map((l, i) => (
                  <li key={i} className="py-2">
                    <div className="flex items-center gap-2"><span className="flex-1">{l.rule}<span className="block text-[12px] text-ink-faint">{l.store} · {l.basis}</span></span><b className="num">{inr(l.paise)}</b></div>
                    {l.target && (
                      <p className={`mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg px-2.5 py-1.5 text-[12.5px] ${l.target.crossed ? "bg-[#ecfdf3] text-[#067647]" : "bg-[#fffaeb] text-[#b54708]"}`}>
                        <b>{l.target.crossed ? "🎯 Target reached" : "🎯 Target not reached yet"}</b>
                        <span>Needed: {l.target.need}</span><span>·</span><span>Reached: {l.target.got}</span>
                      </p>
                    )}
                  </li>
                ))}
                <li className="flex items-center py-2.5 font-bold"><span className="flex-1">Total</span><span className="num text-[16px]">{inr(b.incentive)}</span></li>
              </ul>
            )}
            <div className="mt-3 space-y-1.5 rounded-xl bg-paper px-3.5 py-3 text-[12.5px] text-ink-soft">
              <p>Salary for {b.month.label}: <b className="text-ink">{inr(b.salary)}</b>, paid on {day(b.month.salaryDay)}.</p>
              <p>Incentive: paid on {day(b.month.incentiveDay)} for orders delivered by then{locked != null ? <> (locked at <b className="text-ink">{inr(locked)}</b>)</> : " (live until then)"}.</p>
              <p>Orders delivered after that are paid on {day(b.month.carryDay)}{locked != null ? <>: <b className="text-ink">{inr(Math.max(0, b.incentive - locked))}</b> so far</> : ""}.</p>
            </div>
          </div>
        </div>

        {b.stores.length > 1 && (
          <div className="mt-5">
            <p className="text-[12px] font-semibold uppercase tracking-wide text-ink-faint">Store by store</p>
            <p className="mt-0.5 text-[12px] text-ink-faint">The batch above adds these stores together. Each row matches that store's P&L page for {b.month.label} (1 – {b.month.until.slice(8)}), except Team pay, which leaves out {b.member.name}'s own incentive.</p>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full min-w-[820px] text-left text-[12.5px]">
                <thead className="border-b border-rule text-ink-faint"><tr>{["Store", "Shipped", "Delivered", "Received", "Product", "Ads", "Shipping", "Packing", "Growpefy", "Team pay", "Profit", "Incentive"].map((h) => <th key={h} className="px-2 py-2 font-medium">{h}</th>)}</tr></thead>
                <tbody className="divide-y divide-rule">
                  {b.stores.map((st) => (
                    <tr key={st.id}>
                      <td className="px-2 py-1.5 font-semibold">{st.name}</td>
                      <td className="num px-2 py-1.5">{st.shipped}</td>
                      <td className="num px-2 py-1.5">{st.delivered}</td>
                      <td className="num px-2 py-1.5 text-[#0a7a4b]">{inr(st.totals.revenue)}</td>
                      {[st.totals.product, st.totals.ads, st.totals.shipping, st.totals.packing, st.totals.growpefy, st.totals.salary].map((v, i) => <td key={i} className="num px-2 py-1.5">{inr(v)}</td>)}
                      <td className={`num px-2 py-1.5 font-semibold ${st.totals.profit >= 0 ? "text-[#0a7a4b]" : "text-bad"}`}>{inr(st.totals.profit)}</td>
                      <td className="num px-2 py-1.5 font-semibold">{inr(st.incentive)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        <button type="button" onClick={() => setShowOrders(!showOrders)} className="mt-5 text-[13px] font-semibold text-pine hover:underline">{showOrders ? "Hide" : "Show"} all {b.orders.length} orders</button>
        {showOrders && (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[900px] text-left text-[12.5px]">
              <thead className="border-b border-rule text-ink-faint"><tr>{["Order", "Confirmed", "Status", "Received", "Product", "Ads", "Shipping", "Packing", "Growpefy"].map((h) => <th key={h} className="px-2 py-2 font-medium">{h}</th>)}</tr></thead>
              <tbody className="divide-y divide-rule">
                {b.orders.map((o) => (
                  <tr key={o.id}>
                    <td className="px-2 py-1.5"><b>{o.name}</b><span className="block max-w-[220px] truncate text-ink-faint">{o.store} · {o.items}</span></td>
                    <td className="num px-2 py-1.5">{o.confirmedOn.slice(8)}/{o.confirmedOn.slice(5, 7)}</td>
                    <td className="px-2 py-1.5">{o.status}</td>
                    {[o.revenue, o.product, o.ads, o.shipping, o.packing, o.growpefy].map((v, i) => <td key={i} className="num px-2 py-1.5">{v ? inr(v) : "–"}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
