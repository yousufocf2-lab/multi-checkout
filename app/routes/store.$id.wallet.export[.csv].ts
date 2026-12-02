import type { LoaderFunctionArgs } from "@remix-run/node";
import { and, desc, eq, gte, lt, type SQL } from "drizzle-orm";
import { db, walletTransactions } from "~/db.server";
import { requireStore, requireViewer } from "~/lib/auth.server";
import { addDays, rangeLabel, resolveRange } from "~/lib/dates";
import { exportResponse, formatOf } from "~/lib/export.server";
import { TX_LABELS, type TxType } from "~/lib/wallet";
import { getWallet } from "~/lib/wallet.server";

/** Wallet ledger as Excel, PDF or CSV, same filters as the page. */
export async function loader({ request, params }: LoaderFunctionArgs) {
  const store = await requireStore(await requireViewer(request), params.id);
  const w = await getWallet(store.id);
  const url = new URL(request.url);
  const sp = new URLSearchParams(url.searchParams);
  if (!sp.get("range")) sp.set("range", "today");
  const range = resolveRange(sp);
  const where: SQL[] = [
    eq(walletTransactions.walletId, w.id),
    gte(walletTransactions.createdAt, new Date(`${range.since}T00:00:00+05:30`)),
    lt(walletTransactions.createdAt, new Date(`${addDays(range.until, 1)}T00:00:00+05:30`)),
  ];
  const type = url.searchParams.get("type");
  if (type && type in TX_LABELS) where.push(eq(walletTransactions.type, type));
  const rows = await db.select().from(walletTransactions).where(and(...where)).orderBy(desc(walletTransactions.createdAt)).limit(50_000);
  const credit = rows.filter((t) => t.amountPaise > 0).reduce((a, t) => a + t.amountPaise, 0), debit = rows.filter((t) => t.amountPaise < 0).reduce((a, t) => a + t.amountPaise, 0);
  const inr = (p: number) => `${p < 0 ? "-" : ""}₹${Math.abs(p / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
  return exportResponse(formatOf(url), {
    file: `wallet-${store.slug}-${range.since}-to-${range.until}`, title: `Wallet · ${store.name}`, subtitle: `${rangeLabel(range)} (${range.since} to ${range.until})`,
    summary: [["Entries", rows.length], ["Added", inr(credit)], ["Spent", inr(debit)], ["Balance now", inr(w.balancePaise)]],
    sheets: [{
      name: "Wallet",
      columns: [{ key: "date", label: "Date (IST)", width: 18 }, { key: "type", label: "Type", width: 16 }, { key: "amount", label: "Amount", kind: "money", total: true },
        { key: "balance", label: "Balance after", kind: "money" }, { key: "ref", label: "Reference", width: 22, pdf: false }, { key: "note", label: "Note", width: 34 }, { key: "by", label: "By", width: 12 }],
      rows: rows.map((t) => ({ date: t.createdAt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }), type: TX_LABELS[t.type as TxType] ?? t.type, amount: t.amountPaise / 100,
        balance: t.balanceAfterPaise / 100, ref: `${t.refType}:${t.refId}`, note: t.note ?? "", by: t.createdBy ?? "" })),
    }],
  });
}
