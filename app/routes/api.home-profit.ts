// Profit for the store home's metrics (same stores and dates as the page): P&L profit on the orders shipped in the
// range, with the previous period and the profit per hour / day / month for the chart. Owners and managers only.
import { json, type LoaderFunctionArgs } from "@remix-run/node";
import { can, isPrincipal, requireViewer, viewerStores } from "~/lib/auth.server";
import { addDays, bucketKeys, granularityFor, resolveRange, type Range } from "~/lib/dates";
import { pnl } from "~/lib/pnl.server";
import { dashboardScope } from "~/lib/selection.server";
import { earliestDate } from "~/lib/stats.server";

const keyOf = (iso: string, g: "hour" | "day" | "month") => {
  const ist = new Date(Date.parse(iso) + 330 * 60_000).toISOString();
  return g === "hour" ? `${ist.slice(0, 10)} ${ist.slice(11, 13)}` : g === "day" ? ist.slice(0, 10) : ist.slice(0, 7);
};

export async function loader({ request }: LoaderFunctionArgs) {
  const viewer = await requireViewer(request);
  if (!isPrincipal(viewer) && !can(viewer, "rto")) return json({ profit: null }, { headers: { "Cache-Control": "no-store" } });
  const all = await viewerStores(viewer);
  const { scope } = await dashboardScope(request, all);
  if (!scope.length || scope.length > 12) return json({ profit: null });
  const range = resolveRange(new URL(request.url).searchParams, await earliestDate(scope));
  const g = granularityFor(range);
  const days = Math.round((Date.parse(`${range.until}T00:00:00Z`) - Date.parse(`${range.since}T00:00:00Z`)) / 86400_000) + 1;
  const prevRange: Range = { preset: "custom" as Range["preset"], since: addDays(range.since, -days), until: addDays(range.since, -1) };
  const [now, prev] = await Promise.all([
    Promise.all(scope.map((s) => pnl(s, range, { all: true }).catch(() => null))),
    range.preset === "max" ? Promise.resolve([]) : Promise.all(scope.map((s) => pnl(s, prevRange, { all: true }).catch(() => null))),
  ]);
  const series: Record<string, number> = {};
  for (const p of now) for (const o of p?.list ?? []) if (o.at) { const k = keyOf(o.at, g); series[k] = (series[k] ?? 0) + o.net; }
  // The previous period, by its own hour / day / month (the chart lines it up with this period)
  const prevBy: Record<string, number> = {};
  for (const p of prev) for (const o of p?.list ?? []) if (o.at) { const k = keyOf(o.at, g); prevBy[k] = (prevBy[k] ?? 0) + o.net; }
  const sum = (l: typeof now) => l.reduce((a, p) => a + (p?.profit ?? 0), 0);
  // Costs not tied to an order shipped in the range (ads, team pay, Growpefy when nothing shipped…): spread evenly
  // over the hours / days so far, so the chart adds up to the total
  const spread = (by: Record<string, number>, total: number, keys: string[]) => {
    const left = total - Object.values(by).reduce((a, v) => a + v, 0);
    const nowKey = keyOf(new Date().toISOString(), g);
    const upto = keys.filter((k) => k <= nowKey);
    if (Math.abs(left) >= 1 && upto.length) for (const k of upto) by[k] = (by[k] ?? 0) + left / upto.length;
  };
  spread(series, sum(now), bucketKeys(range, g));
  if (range.preset !== "max") spread(prevBy, sum(prev), bucketKeys(prevRange, g));
  return json({
    profit: sum(now) / 100,
    previous: range.preset === "max" ? null : sum(prev) / 100,
    series: Object.fromEntries(Object.entries(series).map(([k, v]) => [k, v / 100])),
    prevBy: Object.fromEntries(Object.entries(prevBy).map(([k, v]) => [k, v / 100])),
    shipped: now.reduce((a, p) => a + (p?.shipped ?? 0), 0),
  }, { headers: { "Cache-Control": "no-store" } });
}
