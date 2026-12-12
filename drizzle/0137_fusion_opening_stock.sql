-- Fusion Prime (owner of store #8): set up CiberModa Watch stock from Yusuf's count on 12 Dec 2026 (night).
-- Runs only if this owner has no stock entered yet. The count is the stock left after today's dispatch, so it is dated
-- 13 Dec: orders shipped up to 12 Dec count as "with the courier" (tracked for RTO), from 13 Dec they take this stock.
DO $$
DECLARE own integer; it integer; m500 integer; m10 integer; pu integer;
BEGIN
  SELECT owner_id INTO own FROM stores WHERE id = 8;
  IF own IS NULL OR EXISTS (SELECT 1 FROM stock_purchases WHERE owner_id = own) THEN RETURN; END IF;

  SELECT id INTO it FROM stock_items WHERE owner_id = own AND name ILIKE 'CiberModa Watch' ORDER BY id LIMIT 1;
  IF it IS NULL THEN INSERT INTO stock_items (owner_id, name) VALUES (own, 'CiberModa Watch') RETURNING id INTO it; END IF;
  -- The extra CiberModa products added by mistake (no stock, no orders)
  DELETE FROM stock_items i WHERE i.owner_id = own AND i.id <> it AND i.name ILIKE 'CiberModa%'
    AND NOT EXISTS (SELECT 1 FROM stock_lots l WHERE l.item_id = i.id)
    AND NOT EXISTS (SELECT 1 FROM stock_moves m WHERE m.item_id = i.id AND m.source <> 'skip');

  SELECT id INTO m500 FROM stock_models WHERE item_id = it AND upper(replace(name, ' ', '')) = 'T500' ORDER BY id LIMIT 1;
  IF m500 IS NULL THEN INSERT INTO stock_models (item_id, name) VALUES (it, 'T500') RETURNING id INTO m500; END IF;
  SELECT id INTO m10 FROM stock_models WHERE item_id = it AND upper(replace(name, ' ', '')) = 'T10' ORDER BY id LIMIT 1;
  IF m10 IS NULL THEN INSERT INTO stock_models (item_id, name) VALUES (it, 'T10') RETURNING id INTO m10; END IF;

  -- Every CiberModa product of this owner's stores (all variants: 8 GB and 4 GB go out as the same watch)
  INSERT INTO stock_links (item_id, store_id, catalog_item_id)
    SELECT it, c.store_id, c.id FROM catalog_items c JOIN stores s ON s.id = c.store_id
    WHERE s.owner_id = own AND c.title ILIKE '%cibermoda%' AND c.status <> 'archived'
  ON CONFLICT (store_id, catalog_item_id) DO UPDATE SET item_id = EXCLUDED.item_id;

  -- Known packing rates (the rest are entered in Packing)
  IF NOT EXISTS (SELECT 1 FROM stock_pack_rates WHERE owner_id = own AND key = 'label') THEN
    INSERT INTO stock_pack_rates (owner_id, key, paise, from_date, created_by) VALUES (own, 'label', 40, '2026-11-01', 'Setup'); END IF;
  IF NOT EXISTS (SELECT 1 FROM stock_pack_rates WHERE owner_id = own AND key = 'outer_box') THEN
    INSERT INTO stock_pack_rates (owner_id, key, paise, from_date, created_by) VALUES (own, 'outer_box', 1250, '2026-11-01', 'Setup'); END IF;
  IF NOT EXISTS (SELECT 1 FROM stock_pack_styles WHERE owner_id = own) THEN
    INSERT INTO stock_pack_styles (owner_id, style, from_date, created_by) VALUES (own, 'box', '2026-11-01', 'Setup'); END IF;

  INSERT INTO stock_purchases (owner_id, received_on, courier_paise, note, created_by)
    VALUES (own, '2026-12-13', 0, 'Opening stock (count of 12 Dec night)', 'Setup') RETURNING id INTO pu;
  INSERT INTO stock_lots (purchase_id, owner_id, item_id, model_id, qty, unit_paise, courier_each_paise, state) VALUES
    (pu, own, it, m500, 3, 20000, 0, 'rto_box'),   -- RTO, courier panni spoilt: go out in a box first
    (pu, own, it, m500, 23, 20000, 0, 'box'),      -- packed in box
    (pu, own, it, m500, 23, 20000, 0, 'panni'),    -- packed in Meesho panni
    (pu, own, it, m500, 26, 20000, 0, 'raw'),      -- not packed yet
    (pu, own, it, m10, 22, 23000, 0, 'raw');       -- T10, not packed yet
END $$;
