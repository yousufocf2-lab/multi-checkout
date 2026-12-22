// Wai for the store OWNER only (never team members, platform staff or customers): profit, product cost price,
// stock purchase rates and packing costs. Everyone else still gets "I can't share that".
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { catalogItems, catalogVariants, costHistory, db, stockLots, stockModels, stockPackRates, stockPurchases, stockItems, type Store } from "~/db.server";
import { pnl } from "./pnl.server";
import { PACK_KEYS } from "./stock";

const r = (p: number | null | undefined) => (p == null ? null : Math.round(p) / 100);
const today = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
const isDay = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);

export const OWNER_TOOLS = [
  {
    name: "profit_and_costs",
    description: "OWNER ONLY. Profit & loss for a date range exactly as the P&L page shows it (orders by the day they were placed): shipped, delivered, RTO, revenue from delivered orders, ad spend, shipping, RTO loss, Growpefy fees, packing, salaries, incentives, product cost of delivered orders, stock lost (stolen / damaged RTO), profit and profit % (profit ÷ money put in). Also each product's cost price, the stock purchase rates per model and the packing material rates.",
    input_schema: { type: "object", properties: {
      since: { type: "string", description: "First day, YYYY-MM-DD (India time). Default: 1st of this month." },
      until: { type: "string", description: "Last day, YYYY-MM-DD, inclusive. Default: today." },
    } },
  },
] as const;

export async function profitAndCosts(store: Store, input: Record<string, unknown>) {
  const t = today();
  const until = isDay(input.until) ? input.until : t;
  const since = isDay(input.since) ? input.since : `${t.slice(0, 8)}01`;
  const p = await pnl(store, { preset: "custom", since, until });
  const putIn = p.revenue - p.profit;

  // Product cost prices (the store's cost book; the latest value of each product / variant)
  const [rows, vars] = await Promise.all([
    db.select({ ref: costHistory.ref, v: costHistory.valuePaise, from: costHistory.fromDate }).from(costHistory)
      .where(and(eq(costHistory.storeId, store.id), eq(costHistory.kind, "product"))).orderBy(desc(costHistory.fromDate), desc(costHistory.id)),
    db.select({ id: catalogVariants.id, itemId: catalogVariants.itemId, v: catalogVariants.title, item: catalogItems.title }).from(catalogVariants)
      .innerJoin(catalogItems, eq(catalogItems.id, catalogVariants.itemId)).where(eq(catalogVariants.storeId, store.id)),
  ]);
  const seen = new Set<string>();
  const productCosts: { product: string; costRupees: number | null; since: string }[] = [];
  for (const c of rows) {
    if (seen.has(c.ref)) continue;
    seen.add(c.ref);
    const [kind, idS] = c.ref.split(":");
    const id = Number(idS);
    const name = kind === "v" ? (() => { const v = vars.find((x) => x.id === id); return v ? `${v.item.split("|")[0].trim()}${v.v && v.v !== "Default" ? ` (${v.v})` : ""}` : null; })()
      : kind === "gp" ? vars.find((x) => x.itemId === id)?.item.split("|")[0].trim() ?? null : null;
    if (name) productCosts.push({ product: name, costRupees: r(c.v), since: c.from });
  }

  // Stock purchases (owner level): what each model cost, latest first
  const owner = store.ownerId ?? 0;
  const lots = owner ? await db.select({ item: stockItems.name, model: stockModels.name, qty: stockLots.qty, unit: stockLots.unitPaise, courier: stockLots.courierEachPaise, on: stockPurchases.receivedOn, note: stockPurchases.note })
    .from(stockLots).innerJoin(stockPurchases, eq(stockPurchases.id, stockLots.purchaseId)).innerJoin(stockItems, eq(stockItems.id, stockLots.itemId))
    .innerJoin(stockModels, eq(stockModels.id, stockLots.modelId)).where(eq(stockLots.ownerId, owner)).orderBy(desc(stockPurchases.receivedOn)).limit(30) : [];
  const rates = owner ? await db.select().from(stockPackRates).where(and(eq(stockPackRates.ownerId, owner), inArray(stockPackRates.key, PACK_KEYS.map((k) => k.key))))
    .orderBy(asc(stockPackRates.fromDate)) : [];
  const packing = PACK_KEYS.map((k) => { const last = rates.filter((x) => x.key === k.key && x.fromDate <= t).pop(); return { material: k.label, rupees: last ? r(last.paise) : null }; });

  return {
    range: { since, until, note: "Orders placed in this range; product cost counts only delivered orders; RTO cost and in-transit orders as the P&L page." },
    orders: { shipped: p.shipped, delivered: p.delivered, rto: p.rto, stillMoving: p.inTransit },
    rupees: {
      revenueDelivered: r(p.revenue), adSpend: r(p.ads), shipping: r(p.shipping), rtoLossInShipping: r(p.rtoLoss), growpefyFees: r(p.growpefy.total), packing: r(p.packing),
      salaries: r(p.salaries), incentives: r(p.incentives), productCost: r(p.product), stockLost: r(p.stockLoss), otherExpenses: r(p.other), moneyPutIn: r(putIn), profit: r(p.profit),
    },
    profitPct: putIn > 0 ? Math.round((p.profit / putIn) * 1000) / 10 : null,
    perShippedOrder: { ads: r(p.perShipped.ads), salary: r(p.perShipped.salary), packing: r(p.perShipped.packing), shipping: r(p.perShipped.shipping) },
    warnings: [p.adsError, p.noProductCost ? `${p.noProductCost} delivered orders have no product cost set` : null, p.missingCosts ? `${p.missingCosts} orders without a shipping cost yet` : null].filter(Boolean),
    productCosts: productCosts.slice(0, 40),
    stockPurchases: lots.map((l) => ({ product: l.item, model: l.model, qty: l.qty, rateRupees: r(l.unit), courierPerPieceRupees: r(l.courier), costPerPieceRupees: r(l.unit + l.courier), received: l.on, note: l.note })),
    packingRates: packing,
  };
}
