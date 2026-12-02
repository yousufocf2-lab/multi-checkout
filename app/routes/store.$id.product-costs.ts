// Purchase cost per variant, each from a date (owner only). Used by the product page and P&L Analytics.
import type { ActionFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { and, eq, inArray } from "drizzle-orm";
import { catalogVariants, costHistory, db } from "~/db.server";
import { isPrincipal, requireStore, requireViewer } from "~/lib/auth.server";
import { addCost } from "~/lib/costs.server";

export async function action({ request, params }: ActionFunctionArgs) {
  const viewer = await requireViewer(request);
  const store = await requireStore(viewer, params.id);
  if (!isPrincipal(viewer)) return json({ ok: null, error: "Only the store owner can change costs." }, { status: 403 });
  const fd = await request.formData();
  const by = (viewer.role === "owner" ? viewer.member?.name : viewer.staff?.name) ?? viewer.name;
  const ids = String(fd.get("variantIds") ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 200);
  const mine = ids.length ? await db.select({ id: catalogVariants.id }).from(catalogVariants).where(and(eq(catalogVariants.storeId, store.id), inArray(catalogVariants.id, ids))) : [];
  if (!mine.length) return json({ ok: null, error: "Pick a variant." }, { status: 400 });
  if (fd.get("intent") === "delete") {
    const from = String(fd.get("from") ?? "");
    await db.delete(costHistory).where(and(eq(costHistory.storeId, store.id), eq(costHistory.kind, "product"), eq(costHistory.fromDate, from),
      inArray(costHistory.ref, mine.map((v) => `v:${v.id}`))));
    return json({ ok: "Removed.", error: null });
  }
  const raw = String(fd.get("cost") ?? "").replace(/[,₹\s]/g, "");
  const cost = Number(raw);
  const from = String(fd.get("from") ?? "");
  if (!raw || !Number.isFinite(cost) || cost < 0 || cost > 10_000_000) return json({ ok: null, error: "Enter the cost." }, { status: 400 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return json({ ok: null, error: "Pick the date it applies from." }, { status: 400 });
  for (const v of mine) await addCost(store.id, "product", `v:${v.id}`, Math.round(cost * 100), from, by, String(fd.get("label") ?? "").slice(0, 120) || null);
  return json({ ok: "Cost saved.", error: null });
}
