// P&L Analytics download for the chosen range: summary, every shipped order with its costs, and team pay.
import type { LoaderFunctionArgs } from "@remix-run/node";
import { requireStore, requireViewer } from "~/lib/auth.server";
import { rangeLabel, resolveRange } from "~/lib/dates";
import { exportResponse, formatOf } from "~/lib/export.server";
import { pnl } from "~/lib/pnl.server";

const STATUS: Record<string, string> = { delivered: "Delivered", rto: "RTO", rto_transit: "RTO in transit", returned: "Returned", out_for_delivery: "Out for delivery", ndr: "NDR", in_transit: "In transit", pickup_pending: "Ready for pickup" };
const r = (p: number | null | undefined) => (p == null ? null : Math.round(p) / 100);
const ist = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" }) : "");

export async function loader({ request, params }: LoaderFunctionArgs) {
  const store = await requireStore(await requireViewer(request), params.id);
  const url = new URL(request.url);
  if (!url.searchParams.get("range")) url.searchParams.set("range", "today");
  const range = resolveRange(url.searchParams, store.createdAt.toISOString().slice(0, 10));
  const p = await pnl(store, range, { all: true });
  const rs = (v: number) => (v < 0 ? "-₹" : "₹") + Math.abs(Math.round(v / 100)).toLocaleString("en-IN");
  return exportResponse(formatOf(url), {
    file: `pnl-${store.slug}-${range.since}-to-${range.until}`,
    title: `P&L Analytics · ${store.name}`,
    subtitle: `Orders shipped ${rangeLabel(range)} (${range.since} to ${range.until})`,
    summary: [
      ["Shipped", p.shipped], ["Delivered", p.delivered], ["RTO", p.rto], ["In transit", p.inTransit],
      ["Delivered value", rs(p.revenue)], ["Product cost", rs(p.product)], ["Ads", rs(p.ads)], ["Shipping (incl. RTO)", rs(p.shipping)],
      ["RTO cost", rs(p.rtoLoss)], ["Packing", rs(p.packing)], ["Salaries", rs(p.salaries)], ["Incentives", rs(p.incentives)], ["Growpefy", rs(p.growpefy.total)], ["Other expenses", rs(p.other)],
      [p.profit >= 0 ? "Profit" : "Loss", rs(p.profit)], ["Ads per shipped order", rs(p.perShipped.ads)], ["Shipping per order", rs(p.perShipped.shipping)], ["Team pay per shipped order", rs(p.perShipped.salary)],
    ],
    note: "Ad spend is shared across orders that shipped. Shipping is the courier's rate per parcel; RTO parcels count the trip out and back. Product cost counts on delivered orders, at the cost on the order's date.",
    sheets: [
      {
        name: "Orders",
        columns: [
          { key: "name", label: "Order", width: 10 }, { key: "shipped", label: "Shipped on", width: 15 }, { key: "status", label: "Status", width: 11 },
          { key: "delivered", label: "Delivered on", width: 15, pdf: false }, { key: "method", label: "Payment", width: 8 }, { key: "customer", label: "Customer", width: 16 },
          { key: "city", label: "City", width: 12 }, { key: "pin", label: "Pincode", width: 8, pdf: false }, { key: "courier", label: "Courier", width: 10, pdf: false },
          { key: "awb", label: "AWB", width: 15 }, { key: "items", label: "Items", width: 30, pdf: false },
          { key: "revenue", label: "Revenue", kind: "money", total: true }, { key: "product", label: "Product cost", kind: "money", total: true },
          { key: "ads", label: "Ads", kind: "money", total: true }, { key: "shipping", label: "Shipping", kind: "money", total: true },
          { key: "packing", label: "Packing", kind: "money", total: true }, { key: "salary", label: "Team pay", kind: "money", total: true },
          { key: "net", label: "Net", kind: "money", total: true },
        ],
        rows: p.list.map((o) => ({
          name: o.name, shipped: ist(o.at), status: STATUS[o.status ?? ""] ?? o.status ?? "", delivered: ist(o.deliveredAt), method: o.method, customer: o.customer, city: o.city,
          pin: o.pin, courier: o.courier ?? "", awb: o.awb ?? "", items: o.items,
          revenue: r(o.revenue), product: r(o.product), ads: r(o.ads), shipping: r(o.shipping), packing: r(o.packing), salary: r(o.salary), net: r(o.net),
        })),
      },
      {
        name: "Team pay",
        columns: [{ key: "name", label: "Member", width: 18 }, { key: "share", label: "Share on this store", kind: "pct" }, { key: "salary", label: "Monthly salary now", kind: "money" },
          { key: "incentive", label: "Incentive in range", kind: "money", total: true }, { key: "rules", label: "Incentive rules", width: 40 }],
        rows: p.team.map((m) => ({ name: m.name, share: m.share, salary: r(m.salary), incentive: r(m.earned?.paise ?? 0),
          rules: (m.earned?.lines ?? []).map((l) => `${l.rule}: ${l.orders} orders`).join("; ") })),
      },
    ],
  });
}
