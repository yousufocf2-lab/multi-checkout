// Stock for an owner's own products, shared by all their stores.
//
// • Item = the owner's name for a product ("CiberModa Watch"); models = the manufacturer's models behind it (T500,
//   S8 Pro…). Store products are linked to an item: every shipped order line of a linked product takes pieces.
// • A purchase brings lots (model × qty × rate) and/or packing material. Its transport charge is shared by value
//   (a ₹1,000 watch takes more of it than a ₹1.5 panni). Purchases before this rule shared it equally per piece.
// • Packing material bought sets the packing rate from that day: (price + transport share) ÷ pieces, before GST
//   (the GST is claimed back as input tax credit). The bill's details are kept for the CA.
// • Pieces go out in this order: RTO pieces back at the warehouse and checked by the stock manager (oldest first),
//   then new stock, oldest purchase first. RTO in transit is not back yet.
// • Packing: new pieces are packed in the style of the day (box or panni) at the material rates of the day. An RTO
//   piece sent again costs only what is replaced: box ok → label; box with a damaged outer box → outer box + label;
//   panni ok → Meesho panni + label; panni with a damaged inner box → goes in an outer box (outer box + label).
// • A damaged product or a stolen RTO is a loss of that piece's cost, on the day the stock manager marks it.
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import {
  catalogItems, catalogVariants, db, orders, stockItems, stockLinks, stockLots, stockModels, stockMoves, stockPackBuys, stockPackRates, stockPackStyles, stockPurchases, stockReturns, stores,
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

  const done = await db.transaction(async (tx) => {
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

    // Booked but not picked up yet (ready for pickup): the piece is still on the shelf. A piece given earlier goes back.
    const waiting = await tx.select({ m: stockMoves }).from(stockMoves).innerJoin(orders, eq(orders.id, stockMoves.orderId))
      .where(and(eq(stockMoves.ownerId, ownerId), inArray(stockMoves.source, ["lot", "return", "short"]),
        sql`coalesce(${orders.shipStatus}, '') in ('', 'pickup_pending')`, isNull(orders.deliveredAt),
        sql`not exists (select 1 from stock_returns r where r.move_id = ${stockMoves.id})`)).limit(1000);
    for (const { m } of waiting) {
      if (m.returnId) await tx.update(stockReturns).set({ usedMoveId: null }).where(and(eq(stockReturns.id, m.returnId), eq(stockReturns.usedMoveId, m.id)));
      await tx.delete(stockMoves).where(eq(stockMoves.id, m.id));
    }
    if (waiting.length) console.log(`[stock] owner ${ownerId}: ${waiting.length} piece(s) back on the shelf (parcel not picked up yet)`);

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
      .from(orders).where(and(inArray(orders.storeId, storeIds), isNotNull(orders.awb), gte(orders.shippedAt, start),
        // Only once the courier has picked it up (ready for pickup still counts as in hand)
        sql`coalesce(${orders.shipStatus}, '') not in ('', 'cancelled', 'pickup_pending')`,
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
  await syncCatalogStock(ownerId).catch((e) => console.error("[stock] product quantity", e));
  return done;
}

/** Pieces in hand per stock item: new stock not sent yet + RTO pieces checked and ready to go again. */
export async function inHandByItem(ownerId: number) {
  const [lots, used, ready] = await Promise.all([
    db.select({ id: stockLots.id, itemId: stockLots.itemId, qty: stockLots.qty }).from(stockLots).where(eq(stockLots.ownerId, ownerId)),
    db.select({ lot: stockMoves.lotId, n: sql<number>`count(*)::int` }).from(stockMoves).where(and(eq(stockMoves.ownerId, ownerId), isNotNull(stockMoves.lotId))).groupBy(stockMoves.lotId),
    db.select({ itemId: stockReturns.itemId, n: sql<number>`count(*)::int` }).from(stockReturns)
      .where(and(eq(stockReturns.ownerId, ownerId), isNull(stockReturns.usedMoveId), inArray(stockReturns.condition, ["ok", "outer_damaged", "inner_damaged"]))).groupBy(stockReturns.itemId),
  ]);
  const usedOf = new Map(used.map((u) => [u.lot, u.n]));
  const hand = new Map<number, number>();
  for (const l of lots) hand.set(l.itemId, (hand.get(l.itemId) ?? 0) + Math.max(0, l.qty - (usedOf.get(l.id) ?? 0)));
  for (const r of ready) hand.set(r.itemId, (hand.get(r.itemId) ?? 0) + r.n);
  return hand;
}

/** Store products linked to a stock item show its exact pieces in hand (every variant: they are the same piece).
 *  The number goes down when a parcel ships and up when an RTO piece is checked in good; an order never takes it,
 *  and orders never stop at 0 (keep selling is on). */
export async function syncCatalogStock(ownerId: number) {
  const links = await db.select({ itemId: stockLinks.itemId, storeId: stockLinks.storeId, cat: stockLinks.catalogItemId })
    .from(stockLinks).innerJoin(stockItems, eq(stockItems.id, stockLinks.itemId)).where(eq(stockItems.ownerId, ownerId));
  if (!links.length) return;
  const hand = await inHandByItem(ownerId);
  const own = new Set((await db.select({ id: stores.id }).from(stores).where(eq(stores.ownerId, ownerId))).map((r) => r.id));
  for (const l of links) {
    if (!own.has(l.storeId)) continue; // a store this team serves (A One Market): its product page stays as its owner set it
    const n = hand.get(l.itemId) ?? 0;
    await db.update(catalogVariants).set({ stock: n }).where(and(eq(catalogVariants.storeId, l.storeId), eq(catalogVariants.itemId, l.cat), sql`${catalogVariants.stock} is distinct from ${n}`));
    await db.update(catalogItems).set({ extra: sql`coalesce(${catalogItems.extra}, '{}'::jsonb) || '{"continueSelling": true}'::jsonb` })
      .where(and(eq(catalogItems.id, l.cat), sql`coalesce((${catalogItems.extra}->>'continueSelling')::boolean, false) = false`));
  }
}

/** Which catalog products of a store take their quantity from Stock (an order must not lower it). */
export async function stockLinkedProducts(storeId: number) {
  // Only its own owner's stock: a served store's products keep their own quantity
  return new Set((await db.select({ cat: stockLinks.catalogItemId }).from(stockLinks).innerJoin(stockItems, eq(stockItems.id, stockLinks.itemId)).innerJoin(stores, eq(stores.id, stockLinks.storeId))
    .where(and(eq(stockLinks.storeId, storeId), eq(stores.ownerId, stockItems.ownerId)))).map((r) => r.cat));
}

const STOCK_EVERY_MS = 5 * 60_000;
declare global {
  // eslint-disable-next-line no-var
  var __stockWatcher: ReturnType<typeof setInterval> | undefined;
}
/** Every 10 minutes: shipped parcels take their pieces and product quantities follow, without anyone opening a page. */
/** One-time (21 Dec 2026, told on chat): CiberModa watches at home for Fusion Prime (#8), not packed:
 *  256 at ₹200 and 61 at ₹120. Added once, as a stock entry dated today. */
async function openingStockDec21() {
  const NOTE = "Stock at home, 21 Dec 2026 (told on chat)";
  const [s] = await db.select({ ownerId: stores.ownerId }).from(stores).where(eq(stores.id, 8)).limit(1);
  if (!s?.ownerId) return;
  const [had] = await db.select({ id: stockPurchases.id }).from(stockPurchases).where(and(eq(stockPurchases.ownerId, s.ownerId), eq(stockPurchases.note, NOTE))).limit(1);
  if (had) return;
  const items = await db.select().from(stockItems).where(and(eq(stockItems.ownerId, s.ownerId), sql`${stockItems.name} ilike '%ciber%'`));
  const item = items[0];
  if (!item) { console.error(`[stock] owner ${s.ownerId}: no CiberModa stock product, opening stock not added`); return; }
  const models = await db.select().from(stockModels).where(eq(stockModels.itemId, item.id)).orderBy(asc(stockModels.id));
  const model = models.find((m) => /t500/i.test(m.name)) ?? models[0];
  if (!model) { console.error(`[stock] ${item.name}: no model, opening stock not added`); return; }
  const r = await addPurchase(s.ownerId, { receivedOn: "2026-12-21", courierPaise: 0, note: NOTE, lines: [
    { itemId: item.id, modelId: model.id, qty: 256, unitPaise: 20000, state: "raw" },
    { itemId: item.id, modelId: model.id, qty: 61, unitPaise: 12000, state: "raw" },
  ] }, "Growpefy");
  console.log(`[stock] owner ${s.ownerId}: opening stock ${item.name} / ${model.name} (models: ${models.map((m) => m.name).join(", ")}) → ${"ok" in r ? "added 256 @ ₹200 + 61 @ ₹120" : r.error}`);
}

/** used_move_id of an RTO piece that was back before the owner's own count: it is one of the counted pieces, not one more. */
const COUNTED = -1;

/** One-time (31 Dec 2026, told on chat): Zavli's CiberModa stock is 110 pieces at ₹200 today. From today a parcel picked up
 *  takes one and an RTO delivered back adds one. RTO pieces already back before today are part of the 110. */
async function zavliStockDec31() {
  const NOTE = "Zavli stock, 31 Dec 2026 (told on chat)", OWNER = 2, DAY = "2026-12-31";
  const [had] = await db.select({ id: stockPurchases.id }).from(stockPurchases).where(and(eq(stockPurchases.ownerId, OWNER), eq(stockPurchases.note, NOTE))).limit(1);
  if (had) return;
  const own = await db.select({ id: stores.id, name: stores.name }).from(stores).where(eq(stores.ownerId, OWNER));
  if (!own.some((s) => /zavli/i.test(s.name))) return;
  const items = await db.select().from(stockItems).where(and(eq(stockItems.ownerId, OWNER), sql`${stockItems.name} ilike '%ciber%'`)).orderBy(asc(stockItems.id));
  const links = items.length ? await db.select().from(stockLinks).where(inArray(stockLinks.itemId, items.map((i) => i.id))) : [];
  const item = items.find((i) => links.some((l) => l.itemId === i.id)) ?? items[0];
  const [model] = item ? await db.select().from(stockModels).where(eq(stockModels.itemId, item.id)).orderBy(sql`${stockModels.name} !~* 't500'`, asc(stockModels.id)).limit(1) : [];
  const before = item ? (await inHandByItem(OWNER)).get(item.id) ?? 0 : 0;
  const lots = item ? await db.select({ qty: stockLots.qty, used: sql<number>`(select count(*) from stock_moves m where m.lot_id = ${stockLots.id})::int` }).from(stockLots).where(and(eq(stockLots.ownerId, OWNER), eq(stockLots.itemId, item.id))) : [];
  const oldLeft = lots.reduce((a, l) => a + Math.max(0, l.qty - l.used), 0);
  console.log(`[stock] Zavli: stores ${own.map((s) => `${s.id} ${s.name}`).join(", ")} · product ${item?.name ?? "none"} / ${model?.name ?? "no model"} · linked ${links.map((l) => `${l.storeId}:${l.catalogItemId}`).join(", ") || "nothing"} · in hand before ${before} (new stock left ${oldLeft})`);
  if (!item || !model || !links.length || oldLeft > 0) { console.error("[stock] Zavli: opening stock not added, needs a look"); return; }
  const old = await db.update(stockReturns).set({ usedMoveId: COUNTED }).where(and(eq(stockReturns.ownerId, OWNER), eq(stockReturns.itemId, item.id), isNull(stockReturns.usedMoveId),
    inArray(stockReturns.condition, ["ok", "outer_damaged", "inner_damaged"]), lt(stockReturns.receivedAt, new Date(`${DAY}T00:00:00+05:30`)))).returning({ id: stockReturns.id });
  const r = await addPurchase(OWNER, { receivedOn: DAY, courierPaise: 0, note: NOTE, lines: [{ itemId: item.id, modelId: model.id, qty: 110, unitPaise: 20000, state: "raw" }] }, "Growpefy");
  console.log(`[stock] Zavli: ${"ok" in r ? "added 110 @ ₹200" : r.error} · ${old.length} older RTO piece(s) counted inside it · in hand now ${(await inHandByItem(OWNER)).get(item.id) ?? 0}`);
}

/** One-time (21 Dec 2026, told on chat): the packing bought on 16–17 Dec, as the owner gave it (incl. GST), with how many
 *  orders each lot covers. Fusion ₹13,532 · Zavli ₹6,747 (Zavli also had 100 printed boxes from before, so 400 boxes). */
async function fixPackingDec17() {
  const plan: Record<number, { transport: number; lines: { key: PackKey | "other"; name: string; qty: number; perUnit: number; cost: number; parcels: number; box?: boolean }[] }> = {
    20: { transport: 109000, lines: [
      { key: "meesho_panni", name: "Meesho panni", qty: 300, perUnit: 1, cost: 67614, parcels: 400 },
      { key: "label", name: "Labels (roll of 400)", qty: 5, perUnit: 400, cost: 100300, parcels: 2000 },
      { key: "other", name: "Self adhesive tape", qty: 1, perUnit: 1, cost: 56286, parcels: 2000 },
      { key: "inner_box", name: "Printed inner box", qty: 850, perUnit: 1, cost: 1020000, parcels: 3400, box: true },
    ] },
    2: { transport: 50500, lines: [
      { key: "meesho_panni", name: "Meesho panni", qty: 300, perUnit: 1, cost: 67614, parcels: 300 },
      { key: "label", name: "Labels (roll of 400)", qty: 5, perUnit: 400, cost: 100300, parcels: 2000 },
      { key: "other", name: "Self adhesive tape", qty: 1, perUnit: 1, cost: 56286, parcels: 2000 },
      { key: "inner_box", name: "Printed inner box (300 new + 100 from before)", qty: 400, perUnit: 1, cost: 400000, parcels: 1600, box: true },
    ] },
  };
  for (const [oid, pl] of Object.entries(plan)) {
    const ownerId = Number(oid);
    const ps = await db.select().from(stockPurchases).where(and(eq(stockPurchases.ownerId, ownerId), eq(stockPurchases.receivedOn, "2026-12-17"))).orderBy(asc(stockPurchases.id));
    if (!ps.length) continue;
    const ids = ps.map((x) => x.id);
    const cur = await db.select().from(stockPackBuys).where(inArray(stockPackBuys.purchaseId, ids));
    if (cur.some((b) => b.parcels != null)) continue; // done already
    const bill = ps.find((x) => x.invoiceNo) ?? ps[0];
    const boxP = ps.find((x) => x.id !== bill.id && cur.some((b) => b.purchaseId === x.id && b.key === "inner_box")) ?? bill;
    const total = pl.lines.reduce((a, l) => a + l.cost, 0);
    let given = 0;
    const rows = pl.lines.map((l, i) => {
      const t = i === pl.lines.length - 1 ? pl.transport - given : Math.round((pl.transport * l.cost) / total);
      given += t;
      return { purchaseId: l.box ? boxP.id : bill.id, ownerId, key: l.key, name: l.name, qty: l.qty, perUnit: l.perUnit, costPaise: l.cost, transportPaise: t, parcels: l.parcels };
    });
    await db.transaction(async (tx) => {
      await tx.delete(stockPackBuys).where(inArray(stockPackBuys.purchaseId, ids));
      await tx.insert(stockPackBuys).values(rows);
      for (const p of ps) await tx.update(stockPurchases).set({ courierPaise: rows.filter((r) => r.purchaseId === p.id).reduce((a, r) => a + r.transportPaise, 0) }).where(eq(stockPurchases.id, p.id));
    });
    console.log(`[stock] owner ${ownerId}: packing of 17 Dec set as told (₹${(total + pl.transport) / 100})`);
  }
}

export function startStockWatcher() {
  if (globalThis.__stockWatcher) return;
  setTimeout(() => { void fixPackingDec17().catch((e) => console.error("[stock] packing fix", e)); }, 25_000);
  setTimeout(() => { void openingStockDec21().catch((e) => console.error("[stock] opening stock", e)); }, 20_000);
  setTimeout(() => { void import("./payroll.server").then(async (m) => { await m.auditAdShares("2026-11"); await m.auditAdShares("2026-12"); }).catch((e) => console.error("[ads-audit]", e)); }, 60_000);
  setTimeout(() => { void linkServedProducts().catch((e) => console.error("[stock] served products", e)); }, 45_000);
  setTimeout(() => { void zavliStockDec31().catch((e) => console.error("[stock] Zavli opening stock", e)); }, 30_000);
  const run = async () => {
    const owners = await db.selectDistinct({ id: stockItems.ownerId }).from(stockItems);
    for (const o of owners) {
      await allocate(o.id, true).catch((e) => console.error(`[stock] owner ${o.id}`, e));
      await autoCheckInReturns(o.id).catch((e) => console.error(`[stock] auto check-in ${o.id}`, e));
    }
  };
  globalThis.__stockWatcher = setInterval(() => { void run(); }, STOCK_EVERY_MS);
  setTimeout(() => { void run(); }, 60_000);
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

/**
 * RTO parcels the courier has delivered back count in stock at once, as good pieces (told on chat, 25 Dec 2026).
 * The stock manager can still change a piece to damaged / stolen in RTO check-in (recheck).
 */
const AUTO_BY = "Auto: RTO delivered by courier";
/** RTOs back before this day were already in the stock count the owner gave (Fusion: stock at home on 21 Dec; Zavli: 31 Dec) */
const AUTO_FROM: Record<number, string> = { 20: "2026-12-21", 2: "2026-12-31" };

export async function autoCheckInReturns(ownerId: number) {
  const fromDay = AUTO_FROM[ownerId];
  const from = fromDay ? new Date(`${fromDay}T00:00:00+05:30`).getTime() : 0;
  // Undo auto check-ins of parcels that came back before that day (they are in the opening count already)
  if (fromDay) {
    const old = await db.delete(stockReturns).where(and(eq(stockReturns.ownerId, ownerId), eq(stockReturns.receivedBy, AUTO_BY), isNull(stockReturns.usedMoveId),
      sql`exists (select 1 from orders o where o.id = ${stockReturns.orderId} and o.ship_status_at < ${new Date(from).toISOString()}::timestamptz)`)).returning({ id: stockReturns.id });
    if (old.length) await syncCatalogStock(ownerId).catch(() => {});
    if (old.length) console.log(`[stock] owner ${ownerId}: ${old.length} auto check-in(s) undone (back before ${fromDay}, already in the opening stock)`);
  }
  const datedAuto = async () => {
  // Received on the day the courier delivered it back (so "RTO received today" is today's)
    await db.execute(sql`update stock_returns r set received_at = o.ship_status_at from orders o
      where r.order_id = o.id and r.owner_id = ${ownerId} and r.received_by = ${AUTO_BY} and o.ship_status_at is not null and r.received_at > o.ship_status_at`);
  };
  await datedAuto();
  const list = (await pendingReturns(ownerId)).filter((o) => !from || (o.at && new Date(o.at).getTime() >= from));
  const marks = list.flatMap((o) => o.pieces.map((p) => ({ moveId: p.moveId, condition: "ok" as ReturnCondition, style: (p.style ?? "box") as PackStyle })));
  if (!marks.length) return 0;
  const n = await checkInReturns(ownerId, marks, AUTO_BY);
  await datedAuto();
  if (n) console.log(`[stock] owner ${ownerId}: ${n} RTO piece(s) back in stock (courier delivered them back)`);
  return n;
}

/** The stock manager's check of RTO pieces: condition per piece. */
export async function checkInReturns(ownerId: number, marks: { moveId: number; condition: ReturnCondition; style?: PackStyle }[], by: string) {
  if (!marks.length) return 0;
  const moves = await db.select().from(stockMoves).where(and(eq(stockMoves.ownerId, ownerId), inArray(stockMoves.id, marks.map((m) => m.moveId))));
  const pack = await packBook(ownerId);
  const day = istDay(new Date());
  // Sent before any stock was entered: its cost wasn't known then, so it comes back at the cost of the oldest stock
  const priced = moves.some((m) => m.productPaise == null) ? await db.select({ itemId: stockLots.itemId, modelId: stockLots.modelId, cost: sql<number>`${stockLots.unitPaise} + ${stockLots.courierEachPaise}` })
    .from(stockLots).innerJoin(stockPurchases, eq(stockPurchases.id, stockLots.purchaseId)).where(eq(stockLots.ownerId, ownerId)).orderBy(asc(stockPurchases.receivedOn), asc(stockLots.id)) : [];
  let n = 0;
  for (const mk of marks) {
    const m = moves.find((x) => x.id === mk.moveId);
    if (!m) continue;
    const style: PackStyle = m.packStyle ?? (mk.style === "panni" ? "panni" : "box"); // sent before stock began: the stock manager says how it was packed
    if (!conditionsFor(style).includes(mk.condition)) continue;
    const re = repackFor(style, mk.condition);
    const known = m.productPaise == null ? priced.find((x) => x.itemId === m.itemId) : null;
    const res = await db.insert(stockReturns).values({
      ownerId, moveId: m.id, orderId: m.orderId, storeId: m.storeId, itemId: m.itemId, modelId: m.modelId ?? known?.modelId ?? null, productPaise: m.productPaise ?? known?.cost ?? null, packStyle: style,
      condition: mk.condition, repackStyle: re?.style ?? null, repackPaise: re ? pack.sum(re.keys, day) : 0, receivedBy: by,
    }).onConflictDoNothing().returning({ id: stockReturns.id });
    n += res.length;
  }
  await syncCatalogStock(ownerId).catch((e) => console.error("[stock] product quantity", e));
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
  await syncCatalogStock(ownerId).catch((e) => console.error("[stock] product quantity", e));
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
  const { clientsOf } = await import("./served.server");
  for (const id of [...own]) for (const l of await clientsOf(id).catch(() => [])) own.add(l.client); // stores this team serves ship the same pieces
  await db.delete(stockLinks).where(eq(stockLinks.itemId, itemId));
  for (const p of picks.filter((p) => own.has(p.storeId))) {
    await db.insert(stockLinks).values({ itemId, storeId: p.storeId, catalogItemId: p.catalogItemId })
      .onConflictDoUpdate({ target: [stockLinks.storeId, stockLinks.catalogItemId], set: { itemId } });
  }
  await syncCatalogStock(ownerId).catch((e) => console.error("[stock] product quantity", e));
}

export type BillInput = { supplier?: string; gstin?: string; invoiceNo?: string; invoiceDate?: string; taxablePaise?: number | null; gstPaise?: number | null; billTotalPaise?: number | null; sharePct?: number; pending?: boolean };
export type PackLine = { key: PackKey | "other"; name: string; qty: number; perUnit: number; costPaise: number };

/** A purchase: lots of models with their rate, and packing material with its cost (this account's share, before GST).
 *  The transport charge is shared by value across every line. */
export async function addPurchase(ownerId: number, p: { receivedOn: string; courierPaise: number; note?: string; lines: { itemId: number; modelId: number; qty: number; unitPaise: number; state?: LotState }[]; packs?: PackLine[]; bill?: BillInput }, by: string) {
  const lines = p.lines.filter((l) => l.qty > 0 && l.unitPaise >= 0);
  const packs = (p.packs ?? []).filter((x) => x.qty > 0 && x.costPaise >= 0 && x.name.trim());
  if (!lines.length && !packs.length) return { error: "Add at least one model or packing item with a quantity." };
  const models = await db.select({ id: stockModels.id, itemId: stockModels.itemId }).from(stockModels).innerJoin(stockItems, eq(stockItems.id, stockModels.itemId)).where(eq(stockItems.ownerId, ownerId));
  for (const l of lines) if (!models.some((m) => m.id === l.modelId && m.itemId === l.itemId)) return { error: "Pick a model for every line." };
  const transport = Math.max(0, p.courierPaise);
  const value = lines.reduce((a, l) => a + l.qty * l.unitPaise, 0) + packs.reduce((a, x) => a + x.costPaise, 0);
  const pieces = lines.reduce((a, l) => a + l.qty, 0) + packs.reduce((a, x) => a + x.qty, 0);
  // Transport share of a line: by value (equally per piece if nothing has a price)
  const shareOf = (lineValue: number, lineQty: number) => value > 0 ? (transport * lineValue) / value : pieces ? (transport * lineQty) / pieces : 0;
  const b = p.bill ?? {};
  const clean = (v: string | undefined, n: number) => v?.trim().slice(0, n) || null;
  const [pu] = await db.insert(stockPurchases).values({
    ownerId, receivedOn: p.receivedOn, courierPaise: transport, note: p.note?.trim().slice(0, 200) || null, createdBy: by,
    supplier: clean(b.supplier, 120), supplierGstin: clean(b.gstin?.toUpperCase(), 20), invoiceNo: clean(b.invoiceNo, 60),
    invoiceDate: b.invoiceDate && /^\d{4}-\d{2}-\d{2}$/.test(b.invoiceDate) ? b.invoiceDate : null,
    taxablePaise: b.taxablePaise ?? null, gstPaise: b.gstPaise ?? null, billTotalPaise: b.billTotalPaise ?? null,
    sharePct: Math.min(100, Math.max(1, Math.round(b.sharePct ?? 100))), billPending: !!b.pending,
  }).returning();
  const STATES: LotState[] = ["raw", "box", "panni", "rto_box", "rto_panni", "rto_label"];
  for (const l of lines) {
    const each = l.qty ? Math.round(shareOf(l.qty * l.unitPaise, l.qty) / l.qty) : 0;
    await db.insert(stockLots).values({ purchaseId: pu.id, ownerId, itemId: l.itemId, modelId: l.modelId, qty: l.qty, unitPaise: l.unitPaise, courierEachPaise: each, state: STATES.includes(l.state as LotState) ? l.state : "raw" });
  }
  for (const x of packs) {
    const tr = Math.round(shareOf(x.costPaise, x.qty));
    const per = Math.max(1, Math.round(x.perUnit || 1));
    const isPack = PACK_KEYS.some((k) => k.key === x.key);
    // The packing rate from this day: landed cost of one piece
    const [rate] = isPack
      ? await db.insert(stockPackRates).values({ ownerId, key: x.key as PackKey, paise: Math.round((x.costPaise + tr) / (x.qty * per)), fromDate: p.receivedOn, createdBy: `${by} · purchase` }).returning({ id: stockPackRates.id })
      : [];
    await db.insert(stockPackBuys).values({ purchaseId: pu.id, ownerId, key: isPack ? x.key : "other", name: x.name.trim().slice(0, 80), qty: x.qty, perUnit: per, costPaise: x.costPaise, transportPaise: tr, rateId: rate?.id ?? null });
  }
  // Orders shipped since this purchase's date may have gone out with "no stock" or old packing rates: work them out again
  await reallocateFrom(ownerId, p.receivedOn);
  return { ok: true, id: pu.id };
}

const BILL_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"];
/** Attach the supplier's bill (PDF or photo) to a purchase. Kept private; downloaded through /dashboard/stock/bill/:id/:n. */
export async function addBillFile(ownerId: number, id: number, file: File) {
  const [p] = await db.select().from(stockPurchases).where(and(eq(stockPurchases.id, id), eq(stockPurchases.ownerId, ownerId))).limit(1);
  if (!p) return { error: "Purchase not found." };
  if (!file || !file.size) return { error: "Pick the bill file." };
  if (!BILL_TYPES.includes(file.type)) return { error: "The bill must be a PDF or a photo (JPG, PNG)." };
  const [s] = await db.select({ id: stores.id }).from(stores).where(eq(stores.ownerId, ownerId)).orderBy(asc(stores.id)).limit(1);
  if (!s) return { error: "No store." };
  const { uploadMedia } = await import("./media.server");
  const up = await uploadMedia(s.id, file.type, file.stream(), file.size, { private: true, documents: true });
  const files = [...(p.billFiles ?? []), { key: up.key, name: (file.name || "bill").slice(0, 120), type: file.type, at: new Date().toISOString() }];
  await db.update(stockPurchases).set({ billFiles: files }).where(eq(stockPurchases.id, id));
  return { ok: "Bill attached." };
}
export async function removeBillFile(ownerId: number, id: number, n: number) {
  const [p] = await db.select().from(stockPurchases).where(and(eq(stockPurchases.id, id), eq(stockPurchases.ownerId, ownerId))).limit(1);
  const f = p?.billFiles?.[n];
  if (!p || !f) return { error: "Bill not found." };
  await db.update(stockPurchases).set({ billFiles: p.billFiles.filter((_, i) => i !== n) }).where(eq(stockPurchases.id, id));
  const { deleteMedia } = await import("./media.server");
  await deleteMedia(f.key).catch(() => undefined);
  return { ok: "Bill removed." };
}
export async function billFileOf(id: number, n: number) {
  const [p] = await db.select({ ownerId: stockPurchases.ownerId, files: stockPurchases.billFiles, invoiceNo: stockPurchases.invoiceNo }).from(stockPurchases).where(eq(stockPurchases.id, id)).limit(1);
  const f = p?.files?.[n];
  return p && f ? { ownerId: p.ownerId, ...f } : null;
}

/** Fill in a bill that came later (invoice no., GST…), without touching the stock. */
export async function setBill(ownerId: number, id: number, b: BillInput) {
  const clean = (v: string | undefined, n: number) => v?.trim().slice(0, n) || null;
  await db.update(stockPurchases).set({
    supplier: clean(b.supplier, 120), supplierGstin: clean(b.gstin?.toUpperCase(), 20), invoiceNo: clean(b.invoiceNo, 60),
    invoiceDate: b.invoiceDate && /^\d{4}-\d{2}-\d{2}$/.test(b.invoiceDate) ? b.invoiceDate : null,
    taxablePaise: b.taxablePaise ?? null, gstPaise: b.gstPaise ?? null, billTotalPaise: b.billTotalPaise ?? null,
    sharePct: Math.min(100, Math.max(1, Math.round(b.sharePct ?? 100))), billPending: !!b.pending,
  }).where(and(eq(stockPurchases.id, id), eq(stockPurchases.ownerId, ownerId)));
}

export async function deletePurchase(ownerId: number, id: number) {
  const [pu] = await db.select().from(stockPurchases).where(and(eq(stockPurchases.id, id), eq(stockPurchases.ownerId, ownerId))).limit(1);
  if (!pu) return;
  const lotIds = (await db.select({ id: stockLots.id }).from(stockLots).where(eq(stockLots.purchaseId, id))).map((l) => l.id);
  const firstUse = lotIds.length ? await db.select({ at: sql<string | null>`min(${stockMoves.at})::text` }).from(stockMoves).where(inArray(stockMoves.lotId, lotIds)) : [];
  // The packing rates this purchase set go with it
  const rateIds = (await db.select({ id: stockPackBuys.rateId }).from(stockPackBuys).where(eq(stockPackBuys.purchaseId, id))).map((r) => r.id).filter((x): x is number => x != null);
  if (rateIds.length) await db.delete(stockPackRates).where(inArray(stockPackRates.id, rateIds));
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

// ---------- how long it lasts ----------
const DAYS_SEEN = 14; // daily use = the average of the last 14 days

/** Packing material bought vs. used (worked out from the parcels shipped, nobody counts), and how many days it lasts. */
export type PackRunway = { key: PackKey; label: string; bought: number; used: number; left: number; perDay: number; daysLeft: number | null; since: string };
async function packRunway(ownerId: number, pack: Awaited<ReturnType<typeof packBook>>): Promise<PackRunway[]> {
  const buys = await db.select({ b: stockPackBuys, on: stockPurchases.receivedOn }).from(stockPackBuys)
    .innerJoin(stockPurchases, eq(stockPurchases.id, stockPackBuys.purchaseId)).where(and(eq(stockPackBuys.ownerId, ownerId), sql`${stockPackBuys.key} <> 'other'`));
  if (!buys.length) return [];
  const today = istDay(new Date());
  const recent = istDay(new Date(Date.now() - DAYS_SEEN * 86400_000));
  const first = buys.reduce((a, x) => (x.on < a ? x.on : a), today);
  const from = first < recent ? first : recent;
  const own = (await db.select({ id: stores.id }).from(stores).where(eq(stores.ownerId, ownerId))).map((x) => x.id);
  const day = sql<string>`to_char(${orders.shippedAt} at time zone 'Asia/Kolkata', 'YYYY-MM-DD')`;
  const mday = sql<string>`to_char(${stockMoves.at} at time zone 'Asia/Kolkata', 'YYYY-MM-DD')`;
  const [parcels, moves] = await Promise.all([
    own.length ? db.select({ d: day, n: sql<number>`count(*)::int` }).from(orders)
      .where(and(inArray(orders.storeId, own), isNotNull(orders.awb), gte(orders.shippedAt, new Date(`${from}T00:00:00+05:30`)), sql`coalesce(${orders.shipStatus}, '') <> 'cancelled'`)).groupBy(day) : Promise.resolve([]),
    db.select({ d: mday, style: stockMoves.packStyle, source: stockMoves.source, n: sql<number>`count(*)::int` }).from(stockMoves)
      .where(and(eq(stockMoves.ownerId, ownerId), inArray(stockMoves.source, ["lot", "short", "return"]), gte(stockMoves.at, new Date(`${from}T00:00:00+05:30`)))).groupBy(mday, stockMoves.packStyle, stockMoves.source),
  ]);
  // Pieces of one material used on a day
  const usedOn = (key: PackKey, d: string) => {
    const all = parcels.find((x) => x.d === d)?.n ?? 0;
    const mv = moves.filter((x) => x.d === d);
    const fresh = mv.filter((x) => x.source !== "return");
    const n = (rows: typeof mv, style?: PackStyle) => rows.filter((x) => !style || x.style === style).reduce((a, x) => a + x.n, 0);
    if (key === "label") return all; // every parcel
    if (key === "inner_box" || key === "heat_panni") return n(fresh); // every new piece
    if (key === "meesho_panni") return pack.styleOn(d) === "panni" ? Math.max(all - n(mv, "box"), n(mv, "panni")) : n(mv, "panni");
    return n(mv, "box"); // outer box
  };
  const days = (a: string, b: string) => { const out: string[] = []; for (let t = new Date(`${a}T12:00:00Z`); istDay(t) <= b; t = new Date(t.getTime() + 86400_000)) out.push(istDay(t)); return out; };
  return PACK_KEYS.filter((k) => buys.some((x) => x.b.key === k.key)).map((k) => {
    const mine = buys.filter((x) => x.b.key === k.key);
    const since = mine.reduce((a, x) => (x.on < a ? x.on : a), today);
    const bought = mine.reduce((a, x) => a + x.b.qty * x.b.perUnit, 0);
    const used = days(since, today).reduce((a, d) => a + usedOn(k.key, d), 0);
    const perDay = days(recent, today).slice(1).reduce((a, d) => a + usedOn(k.key, d), 0) / DAYS_SEEN;
    const left = bought - used;
    return { key: k.key, label: k.label, bought, used, left, perDay: Math.round(perDay * 10) / 10, daysLeft: perDay > 0 ? Math.floor(Math.max(0, left) / perDay) : null, since };
  });
}

/** Products: new pieces in hand + checked RTO ready to go, and how many days that lasts at the last 14 days' pace. */
async function itemRunway(ownerId: number) {
  const since = new Date(Date.now() - DAYS_SEEN * 86400_000);
  const rows = await db.select({ itemId: stockMoves.itemId, n: sql<number>`count(*)::int` }).from(stockMoves)
    .where(and(eq(stockMoves.ownerId, ownerId), inArray(stockMoves.source, ["lot", "short", "return"]), gte(stockMoves.at, since))).groupBy(stockMoves.itemId);
  return new Map(rows.map((r) => [r.itemId, Math.round((r.n / DAYS_SEEN) * 10) / 10]));
}

/** Low-stock alerts for the home page: products and packing material running out (orders never stop for it). */
export async function stockAlerts(ownerId: number) {
  const out: { text: string; tone: "bad" | "warn" }[] = [];
  const [first] = await db.select({ n: sql<number>`count(*)::int` }).from(stockPurchases).where(eq(stockPurchases.ownerId, ownerId));
  if (!first?.n) return out;
  const page = await stockPage(ownerId);
  for (const it of page.items) {
    const left = it.newLeft + it.readyBox + it.readyPanni;
    if (it.perDay <= 0) continue;
    if (left <= 0) out.push({ text: `${it.name}: stock finished (orders keep coming; add the new stock when it arrives)`, tone: "bad" });
    else if (it.daysLeft != null && it.daysLeft <= 10) out.push({ text: `${it.name}: ${left} left, about ${it.daysLeft} day${it.daysLeft === 1 ? "" : "s"} at ${it.perDay}/day`, tone: it.daysLeft <= 4 ? "bad" : "warn" });
  }
  for (const m of page.pack.runway) {
    if (m.left <= 0) out.push({ text: `${m.label}: finished by the count (buy more)`, tone: "bad" });
    else if ((m.daysLeft != null && m.daysLeft <= 7) || m.left <= Math.max(30, m.bought * 0.15))
      out.push({ text: `${m.label}: only ${m.left} order${m.left === 1 ? "" : "s"} left${m.daysLeft != null ? `, ~${m.daysLeft} day${m.daysLeft === 1 ? "" : "s"}` : ""} (order more)`, tone: (m.daysLeft != null && m.daysLeft <= 3) || m.left <= Math.max(15, m.bought * 0.05) ? "bad" : "warn" });
  }
  return out;
}

// ---------- the page ----------
export async function stockPage(ownerId: number) {
  await allocate(ownerId).catch((e) => console.error("[stock] allocate", e));
  const [items, models, links, purchases, lots, used, shelf, moves, pending, pack, courier, ownStores, packBuys, pace] = await Promise.all([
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
    db.select().from(stockPackBuys).where(eq(stockPackBuys.ownerId, ownerId)),
    itemRunway(ownerId),
  ]);
  const ledgerNow = await packLedger(ownerId).catch((e) => { console.error("[stock] pack ledger", e); return null; });
  const runway: PackRunway[] = ledgerNow?.runway ?? [];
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
      perDay: pace.get(it.id) ?? 0,
      daysLeft: (() => { const r = pace.get(it.id) ?? 0; const left = byModel.reduce((a, m) => a + m.left, 0) + ready.length; return r > 0 ? Math.floor(left / r) : null; })(),
    };
  });

  const purchaseRows = purchases.map((p) => {
    const ls = lotRows.filter((l) => l.purchaseId === p.id);
    const pk = packBuys.filter((x) => x.purchaseId === p.id);
    return {
      id: p.id, receivedOn: p.receivedOn, courierPaise: p.courierPaise, note: p.note, by: p.createdBy,
      lines: ls.map((l) => ({ item: items.find((i) => i.id === l.itemId)?.name ?? "?", model: l.model, state: l.state, qty: l.qty, unitPaise: l.unitPaise, courierEachPaise: l.courierEachPaise, left: l.left })),
      packs: pk.map((x) => ({ key: x.key, name: x.name, qty: x.qty, perUnit: x.perUnit, costPaise: x.costPaise, transportPaise: x.transportPaise, eachPaise: Math.round((x.costPaise + x.transportPaise) / Math.max(1, x.qty * x.perUnit)) })),
      pieces: ls.reduce((a, l) => a + l.qty, 0), value: ls.reduce((a, l) => a + l.qty * l.unitPaise, 0) + pk.reduce((a, x) => a + x.costPaise, 0) + p.courierPaise,
      bill: { supplier: p.supplier, gstin: p.supplierGstin, invoiceNo: p.invoiceNo, invoiceDate: p.invoiceDate, taxable: p.taxablePaise, gst: p.gstPaise, total: p.billTotalPaise, share: p.sharePct, pending: p.billPending,
        files: (p.billFiles ?? []).map((f, n) => ({ n, name: f.name })) },
    };
  });

  // Whose parcel each RTO piece was: order number, customer, city, AWB (to find a piece by name)
  const recentRows = shelf.slice(0, 300);
  const rIds = [...new Set(recentRows.map((r) => r.orderId).filter((x): x is string => Boolean(x)))];
  const rOrd = new Map((rIds.length ? await db.select({ id: orders.id, name: orders.shopifyOrderName, customer: orders.customer, awb: orders.awb, storeId: orders.storeId })
    .from(orders).where(inArray(orders.id, rIds)) : []).map((o) => [o.id, o]));
  const recent = recentRows.map((r) => ({
    ...(() => { const o = r.orderId ? rOrd.get(r.orderId) : undefined; const c = (o?.customer ?? {}) as { firstName?: string; lastName?: string; city?: string; phone?: string };
      return { order: o?.name ?? null, customer: [c.firstName, c.lastName].filter(Boolean).join(" ") || null, city: c.city ?? null, phone4: (c.phone ?? "").replace(/\D/g, "").slice(-4) || null, awb: o?.awb ?? null }; })(),
    id: r.id, orderId: r.orderId, item: items.find((i) => i.id === r.itemId)?.name ?? "?", model: r.modelId ? modelName.get(r.modelId) ?? null : null,
    style: r.packStyle, condition: r.condition, repackStyle: r.repackStyle, repackPaise: r.repackPaise, productPaise: r.productPaise,
    at: r.receivedAt.toISOString(), by: r.receivedBy, used: r.usedMoveId != null, counted: r.usedMoveId === COUNTED,
  }));

  return {
    today, items: summary, models: models.map(({ m }) => ({ id: m.id, itemId: m.itemId, name: m.name })),
    purchases: purchaseRows, pending, recent, stores: ownStores,
    pack: {
      style: pack.styleOn(today),
      styles: pack.styles.map((s) => ({ style: s.style, from: s.fromDate, by: s.createdBy })).reverse(),
      rates: PACK_KEYS.map((k) => ({ ...k, now: pack.rate(k.key, today), history: pack.rates.filter((r) => r.key === k.key).map((r) => ({ paise: r.paise, from: r.fromDate })).reverse() })),
      newCost: { box: pack.sum(NEW_PACK.box, today), panni: pack.sum(NEW_PACK.panni, today) },
      runway,
      ledger: ledgerNow?.rows ?? [],
      repack: {
        box_ok: pack.sum(["label"], today), box_outer: pack.sum(["outer_box", "label"], today),
        panni_ok: pack.sum(["meesho_panni", "label"], today), panni_inner: pack.sum(["outer_box", "label"], today),
      },
    },
  };
}

/** One-time (31 Dec 2026, told on chat): A One Market ships Fusion's own stock, so its CiberModa product takes pieces from
 *  that stock (and its P&L gets their real cost). Safe to repeat: a product already linked is left alone. */
export async function linkServedProducts() {
  const { serveLinks } = await import("./served.server");
  for (const l of await serveLinks(true)) {
    const [host] = await db.select({ ownerId: stores.ownerId }).from(stores).where(eq(stores.id, l.host)).limit(1);
    if (!host?.ownerId) continue;
    const hostLinks = await db.select({ itemId: stockLinks.itemId, title: catalogItems.title }).from(stockLinks).innerJoin(stockItems, eq(stockItems.id, stockLinks.itemId))
      .innerJoin(catalogItems, eq(catalogItems.id, stockLinks.catalogItemId)).where(and(eq(stockItems.ownerId, host.ownerId), eq(stockLinks.storeId, l.host)));
    const already = await db.select({ cat: stockLinks.catalogItemId }).from(stockLinks).where(eq(stockLinks.storeId, l.client));
    if (!hostLinks.length || already.length) continue;
    const code = (t: string) => /\(([a-z0-9]+(?:-[a-z0-9]+)+)\)/i.exec(t)?.[1]?.toLowerCase() ?? null;
    const name = (t: string) => t.split("|")[0].toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const items = await db.select({ id: catalogItems.id, title: catalogItems.title }).from(catalogItems).where(eq(catalogItems.storeId, l.client)).limit(3000);
    // Same model code (HW-512) or same name; a CiberModa watch under another title counts too, when the host has one stock product
    const single = new Set(hostLinks.map((h) => h.itemId)).size === 1;
    for (const it of items) {
      const h = hostLinks.find((x) => (code(x.title) && code(x.title) === code(it.title)) || name(x.title) === name(it.title)) ?? (single && /ciber\s*moda/i.test(it.title) ? hostLinks[0] : undefined);
      if (!h) continue;
      await db.insert(stockLinks).values({ itemId: h.itemId, storeId: l.client, catalogItemId: it.id }).onConflictDoNothing();
      console.log(`[stock] store ${l.client} product ${it.id} "${it.title.slice(0, 60)}" now uses store ${l.host}'s stock`);
    }
    const before = [...(await inHandByItem(host.ownerId)).values()].reduce((a, n) => a + n, 0);
    await allocate(host.ownerId, true);
    await autoCheckInReturns(host.ownerId).catch((e) => console.error("[stock] served returns", e));
    const [mv] = await db.select({ n: sql<number>`count(*) filter (where ${stockMoves.source} in ('lot','return'))::int`, short: sql<number>`count(*) filter (where ${stockMoves.source} = 'short')::int`, old: sql<number>`count(*) filter (where ${stockMoves.source} = 'legacy')::int`, cost: sql<number>`round(avg(${stockMoves.productPaise}))::int` })
      .from(stockMoves).where(eq(stockMoves.storeId, l.client));
    console.log(`[stock] store ${l.client}: ${mv?.n ?? 0} piece(s) taken, ${mv?.short ?? 0} without stock, ${mv?.old ?? 0} sent before stock began, average cost ₹${Math.round((mv?.cost ?? 0) / 100)} · host in hand ${before} → ${[...(await inHandByItem(host.ownerId)).values()].reduce((a, n) => a + n, 0)}`);
  }
}

/** Store products to link (all the owner's stores, and the stores their team serves). */
export async function linkableProducts(ownerId: number) {
  const own = await db.select({ id: stores.id, name: stores.name }).from(stores).where(eq(stores.ownerId, ownerId));
  if (!own.length) return [];
  const { clientsOf } = await import("./served.server");
  const clients = (await Promise.all(own.map((s) => clientsOf(s.id).catch(() => [])))).flat().map((l) => l.client).filter((id) => !own.some((s) => s.id === id));
  if (clients.length) own.push(...await db.select({ id: stores.id, name: stores.name }).from(stores).where(inArray(stores.id, clients)));
  const rows = await db.select({ id: catalogItems.id, storeId: catalogItems.storeId, title: catalogItems.title, status: catalogItems.status })
    .from(catalogItems).where(and(inArray(catalogItems.storeId, own.map((s) => s.id)), sql`${catalogItems.status} <> 'archived'`)).orderBy(asc(catalogItems.title)).limit(3000);
  const name = new Map(own.map((s) => [s.id, s.name]));
  return rows.map((r) => ({ ...r, store: name.get(r.storeId) ?? "" }));
}

// ---------- packing, order by order ----------
export type PackLedgerRow = { id: number; key: string; label: string; on: string; covers: number; used: number; left: number; perOrder: number; spend: number };
/** Packing material is charged order by order: each lot (cost incl. GST + its transport share) ÷ the orders it covers
 *  (labels: one per parcel; 300 panni may cover 400 orders with RTO re-use; 850 printed boxes 3,400 orders). Parcels
 *  take the oldest lot of each material first, from the day it came; when a lot is used up the next takes over, and a
 *  material with no lot left costs nothing (and alerts). */
export async function packLedger(ownerId: number) {
  const buys = await db.select({ b: stockPackBuys, on: stockPurchases.receivedOn }).from(stockPackBuys)
    .innerJoin(stockPurchases, eq(stockPurchases.id, stockPackBuys.purchaseId)).where(eq(stockPackBuys.ownerId, ownerId))
    .orderBy(asc(stockPurchases.receivedOn), asc(stockPackBuys.id));
  const perOrder = new Map<string, number>();
  if (!buys.length) return { rows: [] as PackLedgerRow[], perOrder, runway: [] as PackRunway[] };
  const first = buys[0].on;
  const parcels = await db.select({ o: stockMoves.orderId, at: sql<string>`min(${stockMoves.at})` }).from(stockMoves)
    .where(and(eq(stockMoves.ownerId, ownerId), sql`${stockMoves.source} not in ('skip', 'legacy')`, gte(stockMoves.at, new Date(`${first}T00:00:00+05:30`))))
    .groupBy(stockMoves.orderId).orderBy(sql`min(${stockMoves.at})`);
  const groups = new Map<string, typeof buys>();
  for (const x of buys) { const g = x.b.key === "other" ? `other:${x.b.name.toLowerCase()}` : x.b.key; groups.set(g, [...(groups.get(g) ?? []), x]); }
  const rows: PackLedgerRow[] = [];
  const today = istDay(new Date());
  const recent = istDay(new Date(Date.now() - DAYS_SEEN * 86400_000));
  const runway: PackRunway[] = [];
  for (const [g, list] of groups) {
    const lots = list.map((x) => {
      const covers = Math.max(1, x.b.parcels ?? x.b.qty * x.b.perUnit);
      const spend = x.b.costPaise + x.b.transportPaise;
      return { x, covers, spend, rate: spend / covers, used: 0 };
    });
    let i = 0, recentUse = 0;
    for (const p of parcels) {
      const day = istDay(new Date(p.at));
      while (i < lots.length && lots[i].used >= lots[i].covers) i++;
      if (i >= lots.length) break;
      if (lots[i].x.on > day) continue; // that lot hadn't come yet
      lots[i].used++;
      perOrder.set(p.o, (perOrder.get(p.o) ?? 0) + lots[i].rate);
      if (day > recent) recentUse++;
    }
    for (const l of lots) rows.push({ id: l.x.b.id, key: g, label: l.x.b.name, on: l.x.on, covers: l.covers, used: l.used, left: l.covers - l.used, perOrder: Math.round(l.rate), spend: l.spend });
    const label = PACK_KEYS.find((k) => k.key === list[0].b.key)?.label ?? list[0].b.name;
    const covers = lots.reduce((a, l) => a + l.covers, 0), used = lots.reduce((a, l) => a + l.used, 0);
    const perDay = recentUse / DAYS_SEEN;
    if (list[0].b.key !== "other") runway.push({ key: list[0].b.key as PackKey, label, bought: covers, used, left: covers - used, perDay: Math.round(perDay * 10) / 10, daysLeft: perDay > 0 ? Math.floor(Math.max(0, covers - used) / perDay) : null, since: list[0].on });
  }
  void today;
  return { rows, perOrder, runway };
}

/** Packing paid before the stock book (one amount for a month), shared by that month's parcels. */
const PACK_LUMPS: { ownerId: number; month: string; paise: number }[] = [{ ownerId: 20, month: "2026-11", paise: 95600 }];
async function packLumps(ownerId: number, orderIds: string[]) {
  const out = new Map<string, number>();
  for (const l of PACK_LUMPS.filter((x) => x.ownerId === ownerId)) {
    const own = (await db.select({ id: stores.id }).from(stores).where(eq(stores.ownerId, ownerId))).map((x) => x.id);
    const { servedIds } = await import("./served.server");
    const served = (await Promise.all(own.map((id) => servedIds(id).catch(() => [id])))).flat();
    const ids = [...new Set([...own, ...served])];
    if (!ids.length) continue;
    const from = new Date(`${l.month}-01T00:00:00+05:30`);
    const [y, m] = l.month.split("-").map(Number);
    const to = new Date(`${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}-01T00:00:00+05:30`);
    const list = await db.select({ id: orders.id }).from(orders).where(and(inArray(orders.storeId, ids), isNotNull(orders.awb), gte(orders.shippedAt, from), lt(orders.shippedAt, to), sql`coalesce(${orders.shipStatus}, '') <> 'cancelled'`));
    if (!list.length) continue;
    const each = l.paise / list.length;
    const want = new Set(orderIds);
    for (const o of list) if (want.has(o.id)) out.set(o.id, (out.get(o.id) ?? 0) + each);
  }
  return out;
}

// ---------- P&L ----------
/** Per order: product cost of its pieces (null if any piece had no stock) and their packing; plus the pieces lost in a
 *  range (paise null = no cost known for it in the stock book). */
export async function stockCostsFor(storeId: number, ownerId: number | null, orderIds: string[], from: Date, to: Date) {
  const per = new Map<string, { product: number | null; pack: number }>();
  type Loss = { orderId: string; condition: string; paise: number | null };
  if (!ownerId) return { per, losses: [] as Loss[], packTracked: false, lumps: new Map<string, number>() };
  await allocate(ownerId).catch(() => 0);
  const ledger = await packLedger(ownerId).catch((e) => { console.error("[stock] pack ledger", e); return null; });
  const lumps = await packLumps(ownerId, orderIds).catch(() => new Map<string, number>());
  for (let i = 0; i < orderIds.length; i += 1000) {
    const rows = await db.select({ o: stockMoves.orderId, p: stockMoves.productPaise, k: stockMoves.packPaise, s: stockMoves.source, at: stockMoves.at })
      .from(stockMoves).where(and(inArray(stockMoves.orderId, orderIds.slice(i, i + 1000)), sql`${stockMoves.source} not in ('skip', 'legacy')`));
    const seen = new Set<string>();
    for (const r of rows) {
      const x = per.get(r.o) ?? { product: 0, pack: 0 };
      x.product = x.product == null || r.p == null ? null : x.product + r.p;
      // Packing: charged order by order from the packing lots (see packLedger), once per order
      if (!seen.has(r.o)) { x.pack += ledger ? ledger.perOrder.get(r.o) ?? 0 : r.k; seen.add(r.o); }
      per.set(r.o, x);
    }
  }
  const losses: Loss[] = await db.select({ orderId: stockReturns.orderId, condition: stockReturns.condition, paise: stockReturns.productPaise }).from(stockReturns)
    .where(and(eq(stockReturns.storeId, storeId), inArray(stockReturns.condition, ["stolen", "product_damaged"]), gte(stockReturns.receivedAt, from), lt(stockReturns.receivedAt, to)));
  // Owners whose packing is in the stock book: orders without stock moves pay only a stated lump (else nothing)
  return { per, losses, packTracked: !!ledger?.rows.length, lumps };
}
