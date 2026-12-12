// Stock for an owner's own products, shared by all their stores.
//
// • Item = the owner's name for a product ("CiberModa Watch"); models = the manufacturer's models behind it (T500,
//   S8 Pro…). Store products are linked to an item: every shipped order line of a linked product takes pieces.
// • A purchase brings lots (model × qty × rate). Its courier charge is shared equally per piece of that purchase.
// • Pieces go out in this order: RTO pieces back at the warehouse and checked by the stock manager (oldest first),
//   then new stock, oldest purchase first. RTO in transit is not back yet.
// • Packing: new pieces are packed in the style of the day (box or panni) at the material rates of the day. An RTO
//   piece sent again costs only what is replaced: box ok → label; box with a damaged outer box → outer box + label;
//   panni ok → Meesho panni + label; panni with a damaged inner box → goes in an outer box (outer box + label).
// • A damaged product or a stolen RTO is a loss of that piece's cost, on the day the stock manager marks it.
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import {
  catalogItems, db, orders, stockItems, stockLinks, stockLots, stockModels, stockMoves, stockPackRates, stockPackStyles, stockPurchases, stockReturns, stores,
  type LotState, type PackKey, type PackStyle, type ReturnCondition,
} from "~/db.server";
import { istDay, productCosts } from "./costs.server";
import { NEW_PACK, PACK_KEYS, conditionsFor, lotPack, lotRank, repackFor } from "./stock";
export { CONDITION_LABEL, NEW_PACK, PACK_KEYS, STYLE_LABEL, conditionsFor, repackFor } from "./stock";

const RETURNED: ("rto" | "returned")[] = ["rto", "returned"]; // back at the warehouse (RTO in transit is not)

// ---------- rates ----------
async function packBook(ownerId: number) {
  const [rates, styles] = await Promise.all([
    db.select().from(stockPackRates).where(eq(stockPackRates.ownerId, ownerId)).orderBy(asc(stockPackRates.fromDate), asc(stockPackRates.id)),
    db.select().from(stockPackStyles).where(eq(stockPackStyles.ownerId, ownerId)).orderBy(asc(stockPackStyles.fromDate), asc(stockPackStyles.id)),
  ]);
  const rate = (key: PackKey, day: string) => {
    let v: number | null = null;
    for (const r of rates) if (r.key === key) { if (r.fromDate <= day || v == null) v = r.paise; if (r.fromDate > day) break; }
    return v ?? 0;
  };
  const styleOn = (day: string): PackStyle => {
    let s: PackStyle = styles[0]?.style ?? "box";
    for (const x of styles) if (x.fromDate <= day) s = x.style;
    return s;
  };
  const sum = (keys: PackKey[], day: string) => keys.reduce((a, k) => a + rate(k, day), 0);
  return { rates, styles, rate, styleOn, sum };
}

// ---------- allocation ----------
const lastRun = new Map<number, number>();

/** Gives every shipped order (since the first purchase) its pieces. Cheap to call: runs at most every 30 s per owner. */
export async function allocate(ownerId: number, force = false) {
  const now = Date.now();
  if (!force && now - (lastRun.get(ownerId) ?? 0) < 30_000) return 0;
  lastRun.set(ownerId, now);
  const [first] = await db.select({ d: sql<string | null>`min(${stockPurchases.receivedOn})::text` }).from(stockPurchases).where(eq(stockPurchases.ownerId, ownerId));
  if (!first?.d) return 0;
  const links = await db.select({ itemId: stockLinks.itemId, storeId: stockLinks.storeId, cat: stockLinks.catalogItemId })
    .from(stockLinks).innerJoin(stockItems, eq(stockItems.id, stockLinks.itemId)).where(eq(stockItems.ownerId, ownerId));
  if (!links.length) return 0;
  const linkOf = new Map(links.map((l) => [`${l.storeId}:${l.cat}`, l.itemId]));
  const storeIds = [...new Set(links.map((l) => l.storeId))];
  const start = new Date(`${first.d}T00:00:00+05:30`);

  return db.transaction(async (tx) => {
    const [lock] = await tx.execute<{ ok: boolean }>(sql`select pg_try_advisory_xact_lock(${7_340_000 + ownerId}) as ok`) as unknown as { ok: boolean }[];
    if (lock && lock.ok === false) return 0;

    // Pieces taken by orders cancelled before pickup come back on the shelf as they are (still packed)
    const cancelled = await tx.select({ m: stockMoves }).from(stockMoves).innerJoin(orders, eq(orders.id, stockMoves.orderId))
      .where(and(eq(stockMoves.ownerId, ownerId), inArray(stockMoves.source, ["lot", "return", "short"]), eq(orders.shipStatus, "cancelled"),
        sql`not exists (select 1 from stock_returns r where r.move_id = ${stockMoves.id})`)).limit(500);
    for (const { m } of cancelled) {
      await tx.insert(stockReturns).values({
        ownerId, moveId: m.id, orderId: m.orderId, storeId: m.storeId, itemId: m.itemId, modelId: m.modelId, productPaise: m.productPaise,
        packStyle: m.packStyle, condition: "ok", repackStyle: m.packStyle ?? "box", repackPaise: 0, receivedBy: "Cancelled before pickup",
      }).onConflictDoNothing();
    }

    const books = new Map<number, Awaited<ReturnType<typeof productCosts>>>();
    for (const s of storeIds) books.set(s, await productCosts(s));
    const piecesOf = (o: { storeId: number; items: (typeof orders.$inferSelect)["items"] }) => {
      const book = books.get(o.storeId)!;
      const want: number[] = [];
      for (const l of o.items) {
        if (l.free) continue;
        const v = book.resolve(l);
        const cat = v != null ? book.itemOf(v) : null;
        const item = cat != null ? linkOf.get(`${o.storeId}:${cat}`) : undefined;
        if (item) for (let i = 0; i < Math.max(1, l.quantity); i++) want.push(item);
      }
      return want;
    };

    // Parcels already with the courier when stock began: tracked (cost of the oldest stock of that item) so that if
    // they come back RTO, the stock manager checks them in like any other. Not counted again in the P&L.
    const before = await tx.select({ id: orders.id, storeId: orders.storeId, items: orders.items, shippedAt: orders.shippedAt, createdAt: orders.createdAt })
      .from(orders).where(and(inArray(orders.storeId, storeIds), isNotNull(orders.awb), lt(orders.shippedAt, start), gte(orders.shippedAt, new Date(start.getTime() - 60 * 86400_000)),
        isNull(orders.deliveredAt), sql`coalesce(${orders.shipStatus}, '') not in ('delivered', 'rto', 'returned', 'cancelled')`,
        sql`not exists (select 1 from stock_moves m where m.order_id = ${orders.id})`)).limit(2000);
    if (before.length) {
      const firstLot = await tx.select({ itemId: stockLots.itemId, modelId: stockLots.modelId, cost: sql<number>`${stockLots.unitPaise} + ${stockLots.courierEachPaise}` })
        .from(stockLots).innerJoin(stockPurchases, eq(stockPurchases.id, stockLots.purchaseId)).where(eq(stockLots.ownerId, ownerId)).orderBy(asc(stockPurchases.receivedOn), asc(stockLots.id));
      for (const o of before) {
        const want = piecesOf(o);
        if (!want.length) { await tx.insert(stockMoves).values({ ownerId, orderId: o.id, storeId: o.storeId, itemId: 0, source: "skip", at: o.shippedAt ?? o.createdAt }); continue; }
        for (const item of want) {
          const f = firstLot.find((x) => x.itemId === item);
          await tx.insert(stockMoves).values({ ownerId, orderId: o.id, storeId: o.storeId, itemId: item, modelId: f?.modelId ?? null, source: "legacy", productPaise: f?.cost ?? null, packPaise: 0, packStyle: null, at: o.shippedAt ?? o.createdAt });
        }
      }
      console.log(`[stock] owner ${ownerId}: ${before.length} order(s) already with the courier are now tracked`);
    }

    const todo = await tx.select({ id: orders.id, storeId: orders.storeId, items: orders.items, shippedAt: orders.shippedAt, createdAt: orders.createdAt })
      .from(orders).where(and(inArray(orders.storeId, storeIds), isNotNull(orders.awb), gte(orders.shippedAt, start), sql`coalesce(${orders.shipStatus}, '') <> 'cancelled'`,
        sql`not exists (select 1 from stock_moves m where m.order_id = ${orders.id})`)).orderBy(asc(orders.shippedAt)).limit(3000);
    if (!todo.length) return before.length;
    const pack = await packBook(ownerId);

    // Supply: checked RTO pieces first, then lots oldest first
    const shelf = await tx.select().from(stockReturns)
      .where(and(eq(stockReturns.ownerId, ownerId), isNull(stockReturns.usedMoveId), inArray(stockReturns.condition, ["ok", "outer_damaged", "inner_damaged"])))
      .orderBy(asc(stockReturns.receivedAt), asc(stockReturns.id));
    const lots = await tx.select({ l: stockLots, on: stockPurchases.receivedOn, used: sql<number>`(select count(*) from stock_moves m where m.lot_id = ${stockLots.id})::int` })
      .from(stockLots).innerJoin(stockPurchases, eq(stockPurchases.id, stockLots.purchaseId))
      .where(eq(stockLots.ownerId, ownerId)).orderBy(asc(stockPurchases.receivedOn), asc(stockLots.id));
    lots.sort((a, b) => lotRank(a.l.state) - lotRank(b.l.state)); // stable: RTO first, then packed, then not packed
    const left = new Map(lots.map((x) => [x.l.id, x.l.qty - x.used]));

    let n = 0;
    for (const o of todo) {
      const day = istDay(o.shippedAt ?? o.createdAt);
      const want = piecesOf(o);
      if (!want.length) { await tx.insert(stockMoves).values({ ownerId, orderId: o.id, storeId: o.storeId, itemId: 0, source: "skip", at: o.shippedAt ?? o.createdAt }); continue; }
      for (const item of want) {
        const r = shelf.find((x) => x.itemId === item && x.usedMoveId == null);
        if (r) {
          const [m] = await tx.insert(stockMoves).values({
            ownerId, orderId: o.id, storeId: o.storeId, itemId: item, modelId: r.modelId, source: "return", returnId: r.id,
            productPaise: r.productPaise, packPaise: r.repackPaise, packStyle: r.repackStyle ?? "box", at: o.shippedAt ?? o.createdAt,
          }).returning({ id: stockMoves.id });
          r.usedMoveId = m.id;
          await tx.update(stockReturns).set({ usedMoveId: m.id }).where(eq(stockReturns.id, r.id));
          n++; continue;
        }
        const lot = lots.find((x) => x.l.itemId === item && (left.get(x.l.id) ?? 0) > 0);
        const style = pack.styleOn(day);
        if (lot) {
          left.set(lot.l.id, (left.get(lot.l.id) ?? 0) - 1);
          const lp = lotPack(lot.l.state, style);
          await tx.insert(stockMoves).values({
            ownerId, orderId: o.id, storeId: o.storeId, itemId: item, modelId: lot.l.modelId, source: "lot", lotId: lot.l.id,
            productPaise: lot.l.unitPaise + lot.l.courierEachPaise, packPaise: pack.sum(lp.keys, day), packStyle: lp.style, at: o.shippedAt ?? o.createdAt,
          });
        } else {
          // No stock entered for it: shipped anyway. Product cost falls back to the store's product cost.
          await tx.insert(stockMoves).values({
            ownerId, orderId: o.id, storeId: o.storeId, itemId: item, source: "short", productPaise: null,
            packPaise: pack.sum(NEW_PACK[style], day), packStyle: style, at: o.shippedAt ?? o.createdAt,
          });
        }
        n++;
      }
    }
    if (n) console.log(`[stock] owner ${ownerId}: ${n} piece(s) given to shipped orders`);
    return n;
  });
}

/** Undo every allocation from a date on (after a purchase or rate was entered late) so it is worked out again. */
export async function reallocateFrom(ownerId: number, day: string) {
  const from = new Date(`${day}T00:00:00+05:30`);
  await db.transaction(async (tx) => {
    const moves = await tx.select({ id: stockMoves.id }).from(stockMoves).where(and(eq(stockMoves.ownerId, ownerId), gte(stockMoves.at, from)));
    const ids = moves.map((m) => m.id);
    if (!ids.length) return;
    // RTO pieces they had used go back on the shelf; returns of these very pieces keep their check but lose the link
    await tx.update(stockReturns).set({ usedMoveId: null }).where(and(eq(stockReturns.ownerId, ownerId), inArray(stockReturns.usedMoveId, ids)));
    const checked = await tx.select({ moveId: stockReturns.moveId }).from(stockReturns).where(and(eq(stockReturns.ownerId, ownerId), inArray(stockReturns.moveId, ids)));
    const keep = new Set(checked.map((c) => c.moveId)); // a piece already checked back in stays as it is
    const drop = ids.filter((i) => !keep.has(i));
    if (drop.length) await tx.delete(stockMoves).where(inArray(stockMoves.id, drop));
  });
  await allocate(ownerId, true);
}

// ---------- RTO check-in ----------
/** RTO parcels back at the warehouse whose pieces the stock manager hasn't checked yet. */
export async function pendingReturns(ownerId: number) {
  const rows = await db.select({ m: stockMoves, name: orders.shopifyOrderName, customer: orders.customer, awb: orders.awb, courier: orders.courier, status: orders.shipStatus, at: orders.shipStatusAt, store: stores.name })
    .from(stockMoves).innerJoin(orders, eq(orders.id, stockMoves.orderId)).innerJoin(stores, eq(stores.id, stockMoves.storeId))
    .where(and(eq(stockMoves.ownerId, ownerId), inArray(stockMoves.source, ["lot", "return", "short", "legacy"]), inArray(orders.shipStatus, RETURNED),
      sql`not exists (select 1 from stock_returns r where r.move_id = ${stockMoves.id})`))
    .orderBy(asc(orders.shipStatusAt)).limit(400);
  const byOrder = new Map<string, { orderId: string; name: string; store: string; customer: string; city: string; awb: string | null; courier: string | null; at: string | null; pieces: { moveId: number; itemId: number; modelId: number | null; style: PackStyle | null }[] }>();
  for (const r of rows) {
    const o = byOrder.get(r.m.orderId) ?? {
      orderId: r.m.orderId, name: r.name ?? `#${r.m.orderId.slice(-6).toUpperCase()}`, store: r.store, customer: [r.customer.firstName, r.customer.lastName].filter(Boolean).join(" "),
      city: r.customer.city ?? "", awb: r.awb, courier: r.courier, at: r.at?.toISOString() ?? null, pieces: [],
    };
    o.pieces.push({ moveId: r.m.id, itemId: r.m.itemId, modelId: r.m.modelId, style: r.m.packStyle }); // null: sent before stock began, packing not known
    byOrder.set(r.m.orderId, o);
  }
  return [...byOrder.values()];
}

/** The stock manager's check of RTO pieces: condition per piece. */
export async function checkInReturns(ownerId: number, marks: { moveId: number; condition: ReturnCondition; style?: PackStyle }[], by: string) {
  if (!marks.length) return 0;
  const moves = await db.select().from(stockMoves).where(and(eq(stockMoves.ownerId, ownerId), inArray(stockMoves.id, marks.map((m) => m.moveId))));
  const pack = await packBook(ownerId);
  const day = istDay(new Date());
  let n = 0;
  for (const mk of marks) {
    const m = moves.find((x) => x.id === mk.moveId);
    if (!m) continue;
    const style: PackStyle = m.packStyle ?? (mk.style === "panni" ? "panni" : "box"); // sent before stock began: the stock manager says how it was packed
    if (!conditionsFor(style).includes(mk.condition)) continue;
    const re = repackFor(style, mk.condition);
    const res = await db.insert(stockReturns).values({
      ownerId, moveId: m.id, orderId: m.orderId, storeId: m.storeId, itemId: m.itemId, modelId: m.modelId, productPaise: m.productPaise, packStyle: style,
      condition: mk.condition, repackStyle: re?.style ?? null, repackPaise: re ? pack.sum(re.keys, day) : 0, receivedBy: by,
    }).onConflictDoNothing().returning({ id: stockReturns.id });
    n += res.length;
  }
  return n;
}

/** Change a check (e.g. a "stolen" piece was found). Only while the piece hasn't gone out again. */
export async function recheckReturn(ownerId: number, returnId: number, condition: ReturnCondition, by: string) {
  const [r] = await db.select().from(stockReturns).where(and(eq(stockReturns.ownerId, ownerId), eq(stockReturns.id, returnId))).limit(1);
  if (!r || r.usedMoveId != null) return false;
  const style = r.packStyle ?? "box";
  if (!conditionsFor(style).includes(condition)) return false;
  const re = repackFor(style, condition);
  const pack = await packBook(ownerId);
  await db.update(stockReturns).set({ condition, repackStyle: re?.style ?? null, repackPaise: re ? pack.sum(re.keys, istDay(new Date())) : 0, receivedBy: by, receivedAt: new Date() })
    .where(eq(stockReturns.id, r.id));
  return true;
}

// ---------- setup ----------
export async function addItem(ownerId: number, name: string, models: string[]) {
  const [it] = await db.insert(stockItems).values({ ownerId, name: name.trim().slice(0, 80) }).returning();
  for (const m of models.map((x) => x.trim()).filter(Boolean)) await db.insert(stockModels).values({ itemId: it.id, name: m.slice(0, 60) });
  return it.id;
}
export async function addModel(ownerId: number, itemId: number, name: string) {
  const [it] = await db.select().from(stockItems).where(and(eq(stockItems.id, itemId), eq(stockItems.ownerId, ownerId))).limit(1);
  if (!it || !name.trim()) return null;
  const [m] = await db.insert(stockModels).values({ itemId, name: name.trim().slice(0, 60) }).returning();
  return m.id;
}
/** Remove a product added by mistake: only while no stock was entered for it and no order took a piece of it. */
export async function deleteItem(ownerId: number, itemId: number) {
  const [it] = await db.select().from(stockItems).where(and(eq(stockItems.id, itemId), eq(stockItems.ownerId, ownerId))).limit(1);
  if (!it) return { error: "Product not found." };
  const [l] = await db.select({ n: sql<number>`count(*)::int` }).from(stockLots).where(eq(stockLots.itemId, itemId));
  const [m] = await db.select({ n: sql<number>`count(*)::int` }).from(stockMoves).where(and(eq(stockMoves.itemId, itemId), sql`${stockMoves.source} <> 'skip'`));
  if ((l?.n ?? 0) > 0 || (m?.n ?? 0) > 0) return { error: `"${it.name}" already has stock entries or orders, so it can't be deleted. Remove its stock entries in New stock first.` };
  await db.delete(stockItems).where(eq(stockItems.id, itemId)); // models and links go with it
  return { ok: `"${it.name}" deleted.` };
}
/** Remove a model added by mistake: only while no stock of it was entered. */
export async function deleteModel(ownerId: number, modelId: number) {
  const [m] = await db.select({ m: stockModels }).from(stockModels).innerJoin(stockItems, eq(stockItems.id, stockModels.itemId))
    .where(and(eq(stockModels.id, modelId), eq(stockItems.ownerId, ownerId))).limit(1);
  if (!m) return { error: "Model not found." };
  const [l] = await db.select({ n: sql<number>`count(*)::int` }).from(stockLots).where(eq(stockLots.modelId, modelId));
  if ((l?.n ?? 0) > 0) return { error: `${m.m.name} already has stock entries, so it can't be deleted.` };
  await db.delete(stockModels).where(eq(stockModels.id, modelId));
  return { ok: `${m.m.name} deleted.` };
}
export async function renameItem(ownerId: number, itemId: number, name: string) {
  if (!name.trim()) return;
  await db.update(stockItems).set({ name: name.trim().slice(0, 80) }).where(and(eq(stockItems.id, itemId), eq(stockItems.ownerId, ownerId)));
}
export async function setLinks(ownerId: number, itemId: number, picks: { storeId: number; catalogItemId: number }[]) {
  const [it] = await db.select().from(stockItems).where(and(eq(stockItems.id, itemId), eq(stockItems.ownerId, ownerId))).limit(1);
  if (!it) return;
  const own = new Set((await db.select({ id: stores.id }).from(stores).where(eq(stores.ownerId, ownerId))).map((s) => s.id));
  await db.delete(stockLinks).where(eq(stockLinks.itemId, itemId));
  for (const p of picks.filter((p) => own.has(p.storeId))) {
    await db.insert(stockLinks).values({ itemId, storeId: p.storeId, catalogItemId: p.catalogItemId })
      .onConflictDoUpdate({ target: [stockLinks.storeId, stockLinks.catalogItemId], set: { itemId } });
  }
}

/** A purchase: lots of models with their rate; the courier charge is shared equally per piece. */
export async function addPurchase(ownerId: number, p: { receivedOn: string; courierPaise: number; note?: string; lines: { itemId: number; modelId: number; qty: number; unitPaise: number; state?: LotState }[] }, by: string) {
  const lines = p.lines.filter((l) => l.qty > 0 && l.unitPaise >= 0);
  if (!lines.length) return { error: "Add at least one model with a quantity." };
  const models = await db.select({ id: stockModels.id, itemId: stockModels.itemId }).from(stockModels).innerJoin(stockItems, eq(stockItems.id, stockModels.itemId)).where(eq(stockItems.ownerId, ownerId));
  for (const l of lines) if (!models.some((m) => m.id === l.modelId && m.itemId === l.itemId)) return { error: "Pick a model for every line." };
  const pieces = lines.reduce((a, l) => a + l.qty, 0);
  const each = pieces ? Math.round(Math.max(0, p.courierPaise) / pieces) : 0;
  const [pu] = await db.insert(stockPurchases).values({ ownerId, receivedOn: p.receivedOn, courierPaise: Math.max(0, p.courierPaise), note: p.note?.trim().slice(0, 200) || null, createdBy: by }).returning();
  const STATES: LotState[] = ["raw", "box", "panni", "rto_box", "rto_panni", "rto_label"];
  for (const l of lines) await db.insert(stockLots).values({ purchaseId: pu.id, ownerId, itemId: l.itemId, modelId: l.modelId, qty: l.qty, unitPaise: l.unitPaise, courierEachPaise: each, state: STATES.includes(l.state as LotState) ? l.state : "raw" });
  // Orders shipped since this purchase's date may have gone out with "no stock": work them out again
  await reallocateFrom(ownerId, p.receivedOn);
  return { ok: true, id: pu.id, each };
}

export async function deletePurchase(ownerId: number, id: number) {
  const [pu] = await db.select().from(stockPurchases).where(and(eq(stockPurchases.id, id), eq(stockPurchases.ownerId, ownerId))).limit(1);
  if (!pu) return;
  const lotIds = (await db.select({ id: stockLots.id }).from(stockLots).where(eq(stockLots.purchaseId, id))).map((l) => l.id);
  const firstUse = lotIds.length ? await db.select({ at: sql<string | null>`min(${stockMoves.at})::text` }).from(stockMoves).where(inArray(stockMoves.lotId, lotIds)) : [];
  await db.delete(stockPurchases).where(eq(stockPurchases.id, id));
  const from = firstUse[0]?.at ? istDay(new Date(firstUse[0].at)) : pu.receivedOn;
  await reallocateFrom(ownerId, from < pu.receivedOn ? from : pu.receivedOn);
}

export async function setRate(ownerId: number, key: PackKey, paise: number, fromDate: string, by: string) {
  if (!PACK_KEYS.some((k) => k.key === key) || paise < 0) return;
  await db.insert(stockPackRates).values({ ownerId, key, paise, fromDate, createdBy: by });
}
export async function setStyle(ownerId: number, style: PackStyle, fromDate: string, by: string) {
  if (style !== "box" && style !== "panni") return;
  await db.insert(stockPackStyles).values({ ownerId, style, fromDate, createdBy: by });
}

// ---------- the page ----------
export async function stockPage(ownerId: number) {
  await allocate(ownerId).catch((e) => console.error("[stock] allocate", e));
  const [items, models, links, purchases, lots, used, shelf, moves, pending, pack, courier, ownStores] = await Promise.all([
    db.select().from(stockItems).where(eq(stockItems.ownerId, ownerId)).orderBy(asc(stockItems.id)),
    db.select({ m: stockModels }).from(stockModels).innerJoin(stockItems, eq(stockItems.id, stockModels.itemId)).where(eq(stockItems.ownerId, ownerId)).orderBy(asc(stockModels.id)),
    db.select({ l: stockLinks, title: catalogItems.title, store: stores.name }).from(stockLinks).innerJoin(stockItems, eq(stockItems.id, stockLinks.itemId))
      .innerJoin(catalogItems, eq(catalogItems.id, stockLinks.catalogItemId)).innerJoin(stores, eq(stores.id, stockLinks.storeId)).where(eq(stockItems.ownerId, ownerId)),
    db.select().from(stockPurchases).where(eq(stockPurchases.ownerId, ownerId)).orderBy(desc(stockPurchases.receivedOn), desc(stockPurchases.id)).limit(200),
    db.select().from(stockLots).where(eq(stockLots.ownerId, ownerId)),
    db.select({ lot: stockMoves.lotId, n: sql<number>`count(*)::int` }).from(stockMoves).where(and(eq(stockMoves.ownerId, ownerId), isNotNull(stockMoves.lotId))).groupBy(stockMoves.lotId),
    db.select().from(stockReturns).where(eq(stockReturns.ownerId, ownerId)).orderBy(desc(stockReturns.receivedAt)).limit(3000),
    db.select({ source: stockMoves.source, itemId: stockMoves.itemId, n: sql<number>`count(*)::int`, last: sql<string>`max(${stockMoves.at})::text` })
      .from(stockMoves).where(and(eq(stockMoves.ownerId, ownerId), sql`${stockMoves.source} <> 'skip'`)).groupBy(stockMoves.source, stockMoves.itemId),
    pendingReturns(ownerId),
    packBook(ownerId),
    // Pieces with the courier right now (not delivered, not back, not cancelled)
    db.select({ itemId: stockMoves.itemId, n: sql<number>`count(*)::int` }).from(stockMoves).innerJoin(orders, eq(orders.id, stockMoves.orderId))
      .where(and(eq(stockMoves.ownerId, ownerId), inArray(stockMoves.source, ["lot", "return", "short", "legacy"]), isNull(orders.deliveredAt),
        sql`coalesce(${orders.shipStatus}, '') not in ('delivered', 'rto', 'returned', 'cancelled')`)).groupBy(stockMoves.itemId),
    db.select({ id: stores.id, name: stores.name }).from(stores).where(and(eq(stores.ownerId, ownerId), eq(stores.active, true))).orderBy(asc(stores.id)),
  ]);
  const usedOf = new Map(used.map((u) => [u.lot, u.n]));
  const today = istDay(new Date());
  const modelName = new Map(models.map(({ m }) => [m.id, m.name]));
  const lotRows = lots.map((l) => ({ ...l, used: usedOf.get(l.id) ?? 0, left: l.qty - (usedOf.get(l.id) ?? 0), model: modelName.get(l.modelId) ?? "?" }));

  const summary = items.map((it) => {
    const mine = lotRows.filter((l) => l.itemId === it.id);
    const byModel = models.filter(({ m }) => m.itemId === it.id).map(({ m }) => {
      const ls = mine.filter((l) => l.modelId === m.id);
      const left = ls.reduce((a, l) => a + Math.max(0, l.left), 0);
      const value = ls.reduce((a, l) => a + Math.max(0, l.left) * (l.unitPaise + l.courierEachPaise), 0);
      return { id: m.id, name: m.name, bought: ls.reduce((a, l) => a + l.qty, 0), left, value };
    });
    const sh = shelf.filter((r) => r.itemId === it.id);
    const ready = sh.filter((r) => r.usedMoveId == null && (r.condition === "ok" || r.condition === "outer_damaged" || r.condition === "inner_damaged"));
    const mv = moves.filter((x) => x.itemId === it.id);
    return {
      id: it.id, name: it.name, models: byModel,
      newLeft: byModel.reduce((a, m) => a + m.left, 0), newValue: byModel.reduce((a, m) => a + m.value, 0),
      newBox: mine.filter((l) => l.state === "box").reduce((a, l) => a + Math.max(0, l.left), 0),
      newPanni: mine.filter((l) => l.state === "panni").reduce((a, l) => a + Math.max(0, l.left), 0),
      newRaw: mine.filter((l) => l.state === "raw").reduce((a, l) => a + Math.max(0, l.left), 0),
      startRto: mine.filter((l) => l.state.startsWith("rto")).reduce((a, l) => a + Math.max(0, l.left), 0),
      withCourier: courier.find((c) => c.itemId === it.id)?.n ?? 0,
      readyBox: ready.filter((r) => r.repackStyle === "box").length, readyPanni: ready.filter((r) => r.repackStyle === "panni").length,
      readyValue: ready.reduce((a, r) => a + (r.productPaise ?? 0), 0),
      damaged: sh.filter((r) => r.condition === "product_damaged").length, damagedValue: sh.filter((r) => r.condition === "product_damaged").reduce((a, r) => a + (r.productPaise ?? 0), 0),
      stolen: sh.filter((r) => r.condition === "stolen").length, stolenValue: sh.filter((r) => r.condition === "stolen").reduce((a, r) => a + (r.productPaise ?? 0), 0),
      shipped: mv.filter((x) => x.source !== "short" && x.source !== "legacy").reduce((a, x) => a + x.n, 0), short: mv.filter((x) => x.source === "short").reduce((a, x) => a + x.n, 0),
      waiting: pending.reduce((a, p) => a + p.pieces.filter((x) => x.itemId === it.id).length, 0),
      links: links.filter((l) => l.l.itemId === it.id).map((l) => ({ storeId: l.l.storeId, catalogItemId: l.l.catalogItemId, title: l.title, store: l.store })),
    };
  });

  const purchaseRows = purchases.map((p) => {
    const ls = lotRows.filter((l) => l.purchaseId === p.id);
    return {
      id: p.id, receivedOn: p.receivedOn, courierPaise: p.courierPaise, note: p.note, by: p.createdBy,
      lines: ls.map((l) => ({ item: items.find((i) => i.id === l.itemId)?.name ?? "?", model: l.model, state: l.state, qty: l.qty, unitPaise: l.unitPaise, courierEachPaise: l.courierEachPaise, left: l.left })),
      pieces: ls.reduce((a, l) => a + l.qty, 0), value: ls.reduce((a, l) => a + l.qty * l.unitPaise, 0) + p.courierPaise,
    };
  });

  const recent = shelf.slice(0, 200).map((r) => ({
    id: r.id, orderId: r.orderId, item: items.find((i) => i.id === r.itemId)?.name ?? "?", model: r.modelId ? modelName.get(r.modelId) ?? null : null,
    style: r.packStyle, condition: r.condition, repackStyle: r.repackStyle, repackPaise: r.repackPaise, productPaise: r.productPaise,
    at: r.receivedAt.toISOString(), by: r.receivedBy, used: r.usedMoveId != null,
  }));

  return {
    today, items: summary, models: models.map(({ m }) => ({ id: m.id, itemId: m.itemId, name: m.name })),
    purchases: purchaseRows, pending, recent, stores: ownStores,
    pack: {
      style: pack.styleOn(today),
      styles: pack.styles.map((s) => ({ style: s.style, from: s.fromDate, by: s.createdBy })).reverse(),
      rates: PACK_KEYS.map((k) => ({ ...k, now: pack.rate(k.key, today), history: pack.rates.filter((r) => r.key === k.key).map((r) => ({ paise: r.paise, from: r.fromDate })).reverse() })),
      newCost: { box: pack.sum(NEW_PACK.box, today), panni: pack.sum(NEW_PACK.panni, today) },
      repack: {
        box_ok: pack.sum(["label"], today), box_outer: pack.sum(["outer_box", "label"], today),
        panni_ok: pack.sum(["meesho_panni", "label"], today), panni_inner: pack.sum(["outer_box", "label"], today),
      },
    },
  };
}

/** Store products to link (all the owner's stores). */
export async function linkableProducts(ownerId: number) {
  const own = await db.select({ id: stores.id, name: stores.name }).from(stores).where(eq(stores.ownerId, ownerId));
  if (!own.length) return [];
  const rows = await db.select({ id: catalogItems.id, storeId: catalogItems.storeId, title: catalogItems.title, status: catalogItems.status })
    .from(catalogItems).where(and(inArray(catalogItems.storeId, own.map((s) => s.id)), sql`${catalogItems.status} <> 'archived'`)).orderBy(asc(catalogItems.title)).limit(3000);
  const name = new Map(own.map((s) => [s.id, s.name]));
  return rows.map((r) => ({ ...r, store: name.get(r.storeId) ?? "" }));
}

// ---------- P&L ----------
/** Per order: product cost of its pieces (null if any piece had no stock) and their packing; plus losses in a range. */
export async function stockCostsFor(storeId: number, ownerId: number | null, orderIds: string[], from: Date, to: Date) {
  const per = new Map<string, { product: number | null; pack: number }>();
  if (!ownerId) return { per, loss: 0, lossPieces: 0 };
  await allocate(ownerId).catch(() => 0);
  for (let i = 0; i < orderIds.length; i += 1000) {
    const rows = await db.select({ o: stockMoves.orderId, p: stockMoves.productPaise, k: stockMoves.packPaise, s: stockMoves.source })
      .from(stockMoves).where(and(inArray(stockMoves.orderId, orderIds.slice(i, i + 1000)), sql`${stockMoves.source} not in ('skip', 'legacy')`));
    for (const r of rows) {
      const x = per.get(r.o) ?? { product: 0, pack: 0 };
      x.product = x.product == null || r.p == null ? null : x.product + r.p;
      x.pack += r.k;
      per.set(r.o, x);
    }
  }
  const [l] = await db.select({ v: sql<number>`coalesce(sum(${stockReturns.productPaise}), 0)::int`, n: sql<number>`count(*)::int` }).from(stockReturns)
    .where(and(eq(stockReturns.storeId, storeId), inArray(stockReturns.condition, ["stolen", "product_damaged"]), gte(stockReturns.receivedAt, from), lt(stockReturns.receivedAt, to)));
  return { per, loss: l?.v ?? 0, lossPieces: l?.n ?? 0 };
}
