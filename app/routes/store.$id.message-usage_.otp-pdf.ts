// OTP usage report as a PDF for the dates picked on Messages & OTP (same ?range= / ?from= / ?to=).
import type { LoaderFunctionArgs } from "@remix-run/node";
import { requireStore, requireViewer } from "~/lib/auth.server";
import { rangeLabel, resolveRange } from "~/lib/dates";
import { otpReport } from "~/lib/message-usage.server";
import { otpReportPdf } from "~/lib/otp-report-pdf.server";
import { getWallet, ratesFor } from "~/lib/wallet.server";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  const url = new URL(request.url);
  if (!url.searchParams.get("range")) url.searchParams.set("range", "today");
  const range = resolveRange(url.searchParams, store.createdAt.toISOString().slice(0, 10));
  const [rows, rates] = await Promise.all([otpReport(store.id, range), getWallet(store.id).then(ratesFor)]);
  const pdf = await otpReportPdf({ store: store.name, label: rangeLabel(range), rows, ratePaise: (rates as unknown as Record<string, number>).otp ?? null });
  const file = `otp-usage-${range.since}${range.until !== range.since ? `-to-${range.until}` : ""}.pdf`;
  return new Response(new Uint8Array(pdf), { headers: { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${file}"`, "Cache-Control": "no-store" } });
}
