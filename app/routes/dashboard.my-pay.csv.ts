// Download a month's batch (orders and their costs, the P&L and the incentive) as a CSV for Excel.
import type { LoaderFunctionArgs } from "@remix-run/node";
import { requireViewer } from "~/lib/auth.server";
import { payAccess } from "~/lib/my-pay.server";
import { memberBatch } from "~/lib/payroll.server";

const cell = (v: unknown) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const rs = (p: number) => (p / 100).toFixed(2);

export async function loader({ request }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const sp = new URL(request.url).searchParams;
  const { memberId, members } = await payAccess(viewer, Number(sp.get("member")) || null, Number(sp.get("owner")) || null);
  const month = /^\d{4}-\d{2}$/.test(sp.get("month") ?? "") ? sp.get("month")! : new Date().toISOString().slice(0, 7);
  const b = await memberBatch(memberId, month, new Date(), false, undefined, members ? "owner" : "self");
  if (!b) throw new Response("Not found", { status: 404 });
  const t = b.totals;
  const rows: unknown[][] = [
    [`${b.member.name} - ${b.month.label}`], [],
    ["Money received", rs(t.revenue)], ["Product cost", rs(-t.product)], ["Ads", rs(-t.ads)], ["Shipping", rs(-t.shipping)], ["Packing", rs(-t.packing)],
    ["OTP, WhatsApp, Wai, server", rs(-t.growpefy)], ["Salary", rs(-t.salary)], ["Profit", rs(t.profit)], [],
    ...(b.parts.length ? [
      ["Batch by batch", ...b.parts.map((p) => p.label), "Total"],
      ["Orders", ...b.parts.map((p) => p.counts.sent), b.counts.sent], ["Delivered", ...b.parts.map((p) => p.counts.delivered), b.counts.delivered], ["RTO", ...b.parts.map((p) => p.counts.rto), b.counts.rto],
      ["Money received", ...b.parts.map((p) => rs(p.totals.revenue)), rs(t.revenue)], ["Costs", ...b.parts.map((p) => rs(-p.totals.costs)), rs(-t.costs)],
      ["Profit", ...b.parts.map((p) => rs(p.totals.profit)), rs(t.profit)], ["Incentive", ...b.parts.map((p) => rs(p.incentive)), rs(b.incentive)], [],
    ] : []),
    ...b.lines.map((l) => [`Incentive${l.batch ? ` ${l.batch.label}` : ""}: ${l.rule} (${l.store}, ${l.basis})`, rs(l.paise)]), ["Incentive total", rs(b.incentive)], [],
    ["Order", "Store", "Confirmed on", "Status", "Customer", "Items", "Received", "Product", "Ads", "Shipping", "Packing", "Growpefy"],
    ...b.orders.map((o) => [o.name, o.store, o.confirmedOn, o.status, o.customer, o.items, rs(o.revenue), rs(o.product), rs(o.ads), rs(o.shipping), rs(o.packing), rs(o.growpefy)]),
  ];
  const csv = "﻿" + rows.map((r) => r.map(cell).join(",")).join("\n");
  const name = `${b.member.name.replace(/[^\w]+/g, "-")}-${month}-pay.csv`;
  return new Response(csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"` } });
}
