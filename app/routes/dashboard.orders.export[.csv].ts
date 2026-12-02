import type { LoaderFunctionArgs } from "@remix-run/node";
import { orderValuePaise } from "~/lib/payment-methods";
import { desc } from "drizzle-orm";
import { db, orders } from "~/db.server";
import { requireViewer, viewerStores } from "~/lib/auth.server";
import { orderFilters } from "~/lib/orders-list.server";
import { dashboardScope } from "~/lib/selection.server";
import { stateName } from "~/lib/states";
import { orderSource } from "~/lib/order-source";
import { shortPlace } from "~/lib/geo";
import { exportResponse, formatOf, type Col } from "~/lib/export.server";

const SHIP: Record<string, string> = { delivered: "Delivered", rto: "RTO", rto_transit: "RTO in transit", returned: "Returned", out_for_delivery: "Out for delivery", ndr: "NDR", in_transit: "In transit", pickup_pending: "Ready for pickup", cancelled: "Cancelled" };

/** Orders matching the current filters (up to 20,000 rows) as Excel, PDF or CSV. */
export async function loader({ request }: LoaderFunctionArgs) {
  const all = await viewerStores(await requireViewer(request));
  const { scope } = await dashboardScope(request, all);
  const url = new URL(request.url);
  const { where } = await orderFilters(scope, url.searchParams);
  const rows = await db.select().from(orders).where(where).orderBy(desc(orders.createdAt)).limit(20_000);
  const names = new Map(scope.map((s) => [s.id, s.name]));
  const rs = (p: number | null) => (p == null ? null : p / 100);
  const columns: Col[] = [
    { key: "date", label: "Date (IST)", width: 18 }, { key: "id", label: "Order ID", width: 14, pdf: false }, { key: "name", label: "Order", width: 10 }, { key: "store", label: "Store", width: 12, pdf: scope.length > 1 },
    { key: "status", label: "Status", width: 10 }, { key: "ship", label: "Shipment", width: 12 }, { key: "awb", label: "AWB", width: 15, pdf: false }, { key: "payment", label: "Payment", width: 10 },
    { key: "customer", label: "Customer", width: 16 }, { key: "phone", label: "Phone", width: 12 }, { key: "email", label: "Email", width: 20, pdf: false },
    { key: "city", label: "City", width: 12 }, { key: "state", label: "State", width: 12, pdf: false }, { key: "pin", label: "Pincode", width: 8, pdf: false },
    { key: "items", label: "Items", width: 34 }, { key: "subtotal", label: "Item total", kind: "money", total: true, pdf: false }, { key: "payDisc", label: "Payment discount", kind: "money", total: true, pdf: false },
    { key: "coupon", label: "Coupon", width: 10, pdf: false }, { key: "couponDisc", label: "Coupon discount", kind: "money", total: true, pdf: false }, { key: "bankDisc", label: "Bank discount", kind: "money", total: true, pdf: false },
    { key: "offerDisc", label: "Mix & Match discount", kind: "money", total: true, pdf: false }, { key: "shipping", label: "Shipping", kind: "money", total: true, pdf: false },
    { key: "amount", label: "Amount", kind: "money", total: true }, { key: "refunded", label: "Refunded", kind: "money", total: true, pdf: false },
    { key: "source", label: "Source", width: 12, pdf: false }, { key: "campaign", label: "Campaign", width: 16, pdf: false }, { key: "ip", label: "IP address", width: 14, pdf: false }, { key: "place", label: "IP location", width: 16, pdf: false },
  ];
  const data = rows.map((o) => {
    const src = orderSource(o.tracking, o.checkoutChannel);
    return {
      date: o.createdAt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }), id: o.id, name: o.shopifyOrderName ?? "", store: names.get(o.storeId) ?? "",
      status: o.status, ship: o.shipStatus ? SHIP[o.shipStatus] ?? o.shipStatus : "", awb: o.awb ?? "",
      payment: o.paymentMethod === "cod" ? "COD" : o.paymentMethod === "partial" ? `Partial COD (advance ${((o.amountPaid ?? o.advance ?? 0) / 100).toFixed(2)})` : "Prepaid",
      customer: `${o.customer.firstName} ${o.customer.lastName}`.trim(), phone: o.customer.phone, email: o.customer.email, city: o.customer.city, state: stateName(o.customer.state), pin: o.customer.pincode,
      items: o.items.map((l) => `${l.title}${l.variantTitle ? ` (${l.variantTitle})` : ""} x${l.quantity}`).join("; "),
      subtotal: rs(o.subtotal), payDisc: rs(o.paymentDiscount), coupon: o.couponCode ?? "", couponDisc: rs(o.couponDiscount), bankDisc: rs(o.bankDiscount), offerDisc: rs(o.offerDiscount),
      shipping: rs(o.shipping), amount: rs(orderValuePaise(o)), refunded: rs(o.refunded), source: src.label, campaign: src.campaign ?? "", ip: o.tracking?.ip ?? "", place: shortPlace(o.tracking?.geo),
    };
  });
  const total = rows.reduce((a, o) => a + orderValuePaise(o), 0);
  return exportResponse(formatOf(url), {
    file: `orders-${new Date().toISOString().slice(0, 10)}`, title: "Orders", subtitle: `${scope.length === 1 ? scope[0].name : `${scope.length} stores`} · downloaded ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}`,
    summary: [["Orders", rows.length], ["COD", rows.filter((o) => o.paymentMethod !== "prepaid").length], ["Prepaid", rows.filter((o) => o.paymentMethod === "prepaid").length], ["Order value", `₹${Math.round(total / 100).toLocaleString("en-IN")}`]],
    sheets: [{ name: "Orders", columns, rows: data }],
  });
}
