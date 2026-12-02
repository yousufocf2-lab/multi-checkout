// OTP usage report as a PDF for the dates picked on Messages & OTP (same ?range= / ?from= / ?to=).
import type { LoaderFunctionArgs } from "@remix-run/node";
import { requireStore, requireViewer } from "~/lib/auth.server";
import { rangeLabel, resolveRange } from "~/lib/dates";
import { otpReport, waReport } from "~/lib/message-usage.server";
import { otpReportPdf } from "~/lib/otp-report-pdf.server";
import { exportResponse, formatOf } from "~/lib/export.server";
import { getWallet, ratesFor } from "~/lib/wallet.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  const url = new URL(request.url);
  if (!url.searchParams.get("range")) url.searchParams.set("range", "today");
  const range = resolveRange(url.searchParams, store.createdAt.toISOString().slice(0, 10));
  const [rows, wa, rates] = await Promise.all([otpReport(store.id, range), waReport(store.id, range), getWallet(store.id).then(ratesFor)]);
  const format = formatOf(url);
  if (format !== "pdf") {
    const rs = (p: number) => p / 100;
    return exportResponse(format, {
      file: `messages-otp-${range.since}${range.until !== range.since ? `-to-${range.until}` : ""}`, title: `Messages & OTP · ${store.name}`, subtitle: rangeLabel(range),
      summary: [["OTP numbers", rows.length], ["OTP sends", rows.reduce((a, r) => a + r.sends, 0)], ["OTP cost", `₹${(rows.reduce((a, r) => a + r.paise, 0) / 100).toLocaleString("en-IN")}`],
        ["WhatsApp messages", wa.length], ["WhatsApp cost", `₹${(wa.reduce((a, r) => a + r.paise, 0) / 100).toLocaleString("en-IN")}`]],
      sheets: [
        { name: "OTP", columns: [{ key: "phone", label: "Number", width: 14 }, { key: "place", label: "Where", width: 10 }, { key: "sends", label: "Sends", kind: "int", total: true },
          { key: "cost", label: "Cost", kind: "money", total: true }, { key: "verified", label: "Verified", width: 8 }, { key: "orders", label: "Orders", width: 24 },
          { key: "first", label: "First (IST)", width: 18 }, { key: "last", label: "Last (IST)", width: 18 }],
          rows: rows.map((r) => ({ phone: r.phone, place: r.place, sends: r.sends, cost: rs(r.paise), verified: r.verified ? "Yes" : "No",
            orders: r.orders.map((o) => `${o.name}${o.cancelled ? " (cancelled)" : ""}`).join(", "),
            first: new Date(r.firstAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }), last: new Date(r.lastAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) })) },
        { name: "WhatsApp", columns: [{ key: "at", label: "Date (IST)", width: 18 }, { key: "order", label: "Order", width: 12 }, { key: "customer", label: "Customer", width: 16 },
          { key: "note", label: "Message", width: 34 }, { key: "cost", label: "Cost", kind: "money", total: true }],
          rows: wa.map((r) => ({ at: new Date(r.at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }), order: r.order ? `${r.order.name}${r.order.cancelled ? " (cancelled)" : ""}` : "",
            customer: r.customer ?? "", note: r.note, cost: rs(r.paise) })) },
      ],
    });
  }
  const pdf = await otpReportPdf({ store: store.name, label: rangeLabel(range), rows, wa, ratePaise: (rates as unknown as Record<string, number>).otp ?? null });
  const file = `messages-otp-${range.since}${range.until !== range.since ? `-to-${range.until}` : ""}.pdf`;
  return new Response(new Uint8Array(pdf), { headers: { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${file}"`, "Cache-Control": "no-store" } });
}
