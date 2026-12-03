-- 024_follow_sellers.sql
-- Printers follow trusted sellers: the cheapest in-stock seller's price, and
-- out of stock when no seller has it, checked every 15 minutes (price.sync.js,
-- 'follow' rules in services/pricing/engine.js). Why: printers are resold, and a
-- price typed in during a seller's offer stayed on the site after the offer
-- ended, so customers paid offer prices the shop could no longer buy at.
--
--  1. price_rules.mode gains 'follow'; held_stock remembers our stock while the
--     seller is sold out (we show 0, and put it back when they restock).
--  2. price_listings.last_regular_price: the seller's pre-sale price, which
--     becomes our struck "was" price (or none when the seller has no discount).
--  3. Links 56 printers to the WOL3D, Ideal3D, Robocraze and 3Idea pages of the
--     same model (144 links), in 'follow' mode. Each pairing was checked on
--     2026-12-03 by name, Combo / AMS / bundle and price; bundles with free
--     filament follow only the seller of that bundle. The 3 printers no trusted
--     seller lists keep their manual prices.
--
-- Apply as the table owner (neondb_owner in the Neon SQL editor) BEFORE
-- deploying the code. Nothing changes a price until the stack runs with
-- PriceSyncAutoApply=true: until then the job only proposes changes.
--
-- Before changing anything it copies what it will change into
-- price_follow_backup_024: each linked printer's price, stock, "was" price and
-- its previous price rule (NULL columns = it had none).
--
-- Rollback (deploy the previous code first):
--   UPDATE products p SET stock = p.stock + r.held_stock FROM price_rules r
--    WHERE r.product_id = p.id AND r.held_stock IS NOT NULL;
--   DELETE FROM price_rules r USING price_follow_backup_024 b WHERE r.product_id = b.product_id AND b.rule_mode IS NULL;
--   UPDATE price_rules r SET mode = b.rule_mode, offset_pct = b.rule_offset_pct, min_price = b.rule_min_price,
--          max_price = b.rule_max_price, pending_target = NULL, pending_since = NULL
--     FROM price_follow_backup_024 b WHERE r.product_id = b.product_id AND b.rule_mode IS NOT NULL;
--   DELETE FROM price_listings l USING price_follow_backup_024 b
--    WHERE l.product_id = b.product_id AND l.source_key IN ('wol3d', 'ideal3d', 'robocraze', 'threeidea')
--      AND l.created_at >= b.saved_at;
--   ALTER TABLE price_rules DROP CONSTRAINT price_rules_mode_check;
--   ALTER TABLE price_rules ADD CONSTRAINT price_rules_mode_check CHECK (mode IN ('auto', 'review', 'off'));
--   ALTER TABLE price_rules DROP COLUMN held_stock;
--   ALTER TABLE price_listings DROP COLUMN last_regular_price;
-- Prices and "was" prices are NOT put back by the above, on purpose: the old
-- ones are the stale offer prices this replaces. To restore them anyway:
--   UPDATE products p SET price = b.price, compare_at_price = b.compare_at_price
--     FROM price_follow_backup_024 b WHERE p.id = b.product_id;
-- Then: DROP TABLE price_follow_backup_024;

BEGIN;

ALTER TABLE price_rules DROP CONSTRAINT IF EXISTS price_rules_mode_check;
ALTER TABLE price_rules ADD CONSTRAINT price_rules_mode_check CHECK (mode IN ('follow', 'auto', 'review', 'off'));
ALTER TABLE price_rules ADD COLUMN IF NOT EXISTS held_stock INTEGER CHECK (held_stock IS NULL OR held_stock > 0);
ALTER TABLE price_listings ADD COLUMN IF NOT EXISTS last_regular_price NUMERIC(10,2);

CREATE TEMP TABLE seller_links (
    product_id UUID NOT NULL, source_key TEXT NOT NULL, url TEXT NOT NULL, variant_id TEXT,
    PRIMARY KEY (product_id, url)
) ON COMMIT DROP;
INSERT INTO seller_links (product_id, source_key, url, variant_id) VALUES
    ('5623696d-2236-4db2-ba75-271129c0baef', 'wol3d', 'https://wol3d.com/product/anycubic-kobra-3-max-3d-printer/', NULL), -- Anycubic Kobra 3 Max 3D Printer <- wol3d: Anycubic Kobra 3 Max 3D Printer
    ('5623696d-2236-4db2-ba75-271129c0baef', 'threeidea', 'https://www.3idea.in/product-detail/anycubic-kobra-3-max-3d-printer', NULL), -- Anycubic Kobra 3 Max 3D Printer <- threeidea: Anycubic Kobra 3 Max 3D Printer
    ('6aa18438-6df2-48cd-9be5-1c24d9cc8af7', 'wol3d', 'https://wol3d.com/product/anycubic-kobra-x-3d-printer/', NULL), -- Anycubic Kobra X 3D Printer <- wol3d: Anycubic Kobra X 3D Printer
    ('6aa18438-6df2-48cd-9be5-1c24d9cc8af7', 'threeidea', 'https://www.3idea.in/product-detail/anycubic-kobra-x-3d-printer', NULL), -- Anycubic Kobra X 3D Printer <- threeidea: Anycubic Kobra X 3D Printer
    ('475b84d1-f493-42cd-bcdd-512b488b28dd', 'wol3d', 'https://wol3d.com/product/anycubic-photon-mono-4-3d-printer/', NULL), -- Anycubic Photon Mono 4 Resin 3D Printer <- wol3d: Anycubic Photon Mono 4 3D Printer
    ('475b84d1-f493-42cd-bcdd-512b488b28dd', 'robocraze', 'https://robocraze.com/products/anycubic-photon-mono-4-resin-3d-printer', NULL), -- Anycubic Photon Mono 4 Resin 3D Printer <- robocraze: Anycubic Photon Mono 4 Resin 3D Printer
    ('475b84d1-f493-42cd-bcdd-512b488b28dd', 'threeidea', 'https://www.3idea.in/product-detail/anycubic-photon-mono-4-3d-printer', NULL), -- Anycubic Photon Mono 4 Resin 3D Printer <- threeidea: Anycubic Photon Mono 4 3D Printer
    ('acfea98e-424e-418d-8a24-f1aa22b66e7d', 'wol3d', 'https://wol3d.com/product/anycubic-photon-mono-m7-max-3d-printer/', NULL), -- Anycubic Photon Mono M7 Max Resin 3D Printer <- wol3d: Anycubic Photon Mono M7 Max 3D Printer
    ('acfea98e-424e-418d-8a24-f1aa22b66e7d', 'robocraze', 'https://robocraze.com/products/anycubic-photon-mono-m7-max-resin-3d-printer', NULL), -- Anycubic Photon Mono M7 Max Resin 3D Printer <- robocraze: Anycubic Photon Mono M7 Max Resin 3D Printer
    ('acfea98e-424e-418d-8a24-f1aa22b66e7d', 'threeidea', 'https://www.3idea.in/product-detail/anycubic-photon-mono-m7-max-3d-printer', NULL), -- Anycubic Photon Mono M7 Max Resin 3D Printer <- threeidea: Anycubic Photon Mono M7 Max 3D Printer
    ('f15f5238-a685-404f-a8c1-b0afc4873570', 'wol3d', 'https://wol3d.com/product/anycubic-photon-mono-m7-pro-3d-printer/', NULL), -- Anycubic Photon Mono M7 Pro Resin 3D Printer <- wol3d: Anycubic Photon Mono M7 Pro 3D Printer
    ('f15f5238-a685-404f-a8c1-b0afc4873570', 'robocraze', 'https://robocraze.com/products/anycubic-photon-mono-m7-pro-resin-3d-printer', NULL), -- Anycubic Photon Mono M7 Pro Resin 3D Printer <- robocraze: Anycubic Photon Mono M7 Pro Resin 3D Printer
    ('f15f5238-a685-404f-a8c1-b0afc4873570', 'threeidea', 'https://www.3idea.in/product-detail/anycubic-photon-mono-m7-pro-3d-printer', NULL), -- Anycubic Photon Mono M7 Pro Resin 3D Printer <- threeidea: Anycubic Photon Mono M7 Pro 3D Printer
    ('0c43822c-c9ee-4a7f-91bf-23285f9e2ad5', 'wol3d', 'https://wol3d.com/product/bambu-lab-a1-3d-printer-pre-order-delievery-date-20-july-non-refundable/', NULL), -- Bambu Lab A1 3D Printer <- wol3d: Bambu Lab A1 3D Printer
    ('0c43822c-c9ee-4a7f-91bf-23285f9e2ad5', 'ideal3d', 'https://ideal3d.in/products/bambu-lab-a1-3d-printer-1', NULL), -- Bambu Lab A1 3D Printer <- ideal3d: Bambu Lab A1 3D Printer
    ('0c43822c-c9ee-4a7f-91bf-23285f9e2ad5', 'robocraze', 'https://robocraze.com/products/bambu-lab-a1-3d-printer', NULL), -- Bambu Lab A1 3D Printer <- robocraze: Bambu Lab A1 3D Printer
    ('0c43822c-c9ee-4a7f-91bf-23285f9e2ad5', 'threeidea', 'https://www.3idea.in/product-detail/bambu-lab-a1-3d-printer', NULL), -- Bambu Lab A1 3D Printer <- threeidea: Bambu Lab A1 3D Printer
    ('4621092f-3ac1-4e51-8912-57ebbe568983', 'wol3d', 'https://wol3d.com/product/bambu-lab-a1-desktop-3d-printer/', NULL), -- Bambu Lab A1 Combo 3D Printer with AMS lite <- wol3d: Bambu Lab A1 Combo – With AMS
    ('4621092f-3ac1-4e51-8912-57ebbe568983', 'ideal3d', 'https://ideal3d.in/products/bambu-lab-a1-combo-3d-printer', NULL), -- Bambu Lab A1 Combo 3D Printer with AMS lite <- ideal3d: Bambu Lab A1 Combo 3D Printer
    ('4621092f-3ac1-4e51-8912-57ebbe568983', 'robocraze', 'https://robocraze.com/products/bambu-lab-a1-combo-3d-printer', NULL), -- Bambu Lab A1 Combo 3D Printer with AMS lite <- robocraze: Bambu Lab A1 Combo 3D Printer with AMS Lite
    ('4621092f-3ac1-4e51-8912-57ebbe568983', 'threeidea', 'https://www.3idea.in/product-detail/bambu-lab-a1-combo-3d-printer', NULL), -- Bambu Lab A1 Combo 3D Printer with AMS lite <- threeidea: Bambu Lab A1 Combo 3D Printer
    ('2f1e8908-5bf4-47eb-a3b5-f6f622746613', 'wol3d', 'https://wol3d.com/product/bambu-lab-a1-mini-pre-order-delievery-date-20-july-non-refundable/', NULL), -- Bambu Lab A1 Mini 3D Printer <- wol3d: Bambu Lab A1 Mini
    ('2f1e8908-5bf4-47eb-a3b5-f6f622746613', 'ideal3d', 'https://ideal3d.in/products/bambulab-a1-mini-3d-printer', NULL), -- Bambu Lab A1 Mini 3D Printer <- ideal3d: Bambu Lab A1 Mini 3D Printer
    ('2f1e8908-5bf4-47eb-a3b5-f6f622746613', 'robocraze', 'https://robocraze.com/products/bambu-lab-a1-mini-3d-printer', NULL), -- Bambu Lab A1 Mini 3D Printer <- robocraze: Bambu Lab A1 Mini 3D Printer
    ('2f1e8908-5bf4-47eb-a3b5-f6f622746613', 'threeidea', 'https://www.3idea.in/product-detail/bambu-lab-a1-mini-3d-printer', NULL), -- Bambu Lab A1 Mini 3D Printer <- threeidea: Bambu Lab A1 Mini 3D Printer
    ('3e80ba86-3318-437e-895b-11f4bdef9b48', 'wol3d', 'https://wol3d.com/product/bambu-lab-a1-mini-3d-printer/', NULL), -- Bambu Lab A1 Mini Combo 3D Printer <- wol3d: Bambu Lab A1 Mini Combo 3D Printer with AMS Lite
    ('3e80ba86-3318-437e-895b-11f4bdef9b48', 'ideal3d', 'https://ideal3d.in/products/bambu-lab-a1-mini-combo-3d-printer', NULL), -- Bambu Lab A1 Mini Combo 3D Printer <- ideal3d: Bambu Lab A1 Mini Combo 3D Printer
    ('3e80ba86-3318-437e-895b-11f4bdef9b48', 'robocraze', 'https://robocraze.com/products/bambu-lab-a1-mini-combo-3d-printer', NULL), -- Bambu Lab A1 Mini Combo 3D Printer <- robocraze: Bambu Lab A1 Mini Combo 3D Printer
    ('3e80ba86-3318-437e-895b-11f4bdef9b48', 'threeidea', 'https://www.3idea.in/product-detail/bambu-lab-a1-mini-combo-3d-printer', NULL), -- Bambu Lab A1 Mini Combo 3D Printer <- threeidea: Bambu Lab A1 Mini Combo 3D Printer
    ('6469786c-ff94-4a68-9c53-2bc9b23bab8c', 'wol3d', 'https://wol3d.com/product/bambu-lab-a1-mini-combo-3d-printer-with-7-free-filament-rolls/', NULL), -- Bambu Lab A1 Mini Combo 3D Printer with 7 Free Filament Rolls <- wol3d
    ('37c28fae-6435-4c71-bd0b-49df35d30888', 'wol3d', 'https://wol3d.com/product/bambu-lab-a2l-3d-printer/', NULL), -- Bambu Lab A2L 3D Printer <- wol3d: Bambu Lab A2L 3D Printer
    ('37c28fae-6435-4c71-bd0b-49df35d30888', 'ideal3d', 'https://ideal3d.in/products/bambu-lab-a2l-combo-3d-printer-pre-order-copy', NULL), -- Bambu Lab A2L 3D Printer <- ideal3d: Bambu Lab A2L 3D Printer
    ('37c28fae-6435-4c71-bd0b-49df35d30888', 'robocraze', 'https://robocraze.com/products/bambu-lab-a2l-high-speed-3d-printer', NULL), -- Bambu Lab A2L 3D Printer <- robocraze: Bambu Lab A2L High-Speed 3D Printer
    ('37c28fae-6435-4c71-bd0b-49df35d30888', 'threeidea', 'https://www.3idea.in/product-detail/bambu-lab-a2l-3d-printer', NULL), -- Bambu Lab A2L 3D Printer <- threeidea: Bambu Lab A2L 3D Printer
    ('331f8102-c2e1-48b3-a5bc-2b120fb08ad1', 'wol3d', 'https://wol3d.com/product/bambu-lab-a2l-combo-3d-printer/', NULL), -- Bambu Lab A2L Combo 3D Printer with AMS lite <- wol3d: Bambu Lab A2L Combo 3D Printer
    ('331f8102-c2e1-48b3-a5bc-2b120fb08ad1', 'ideal3d', 'https://ideal3d.in/products/bambu-lab-a2l-combo-3d-printer', NULL), -- Bambu Lab A2L Combo 3D Printer with AMS lite <- ideal3d: Bambu Lab A2L Combo 3D Printer
    ('331f8102-c2e1-48b3-a5bc-2b120fb08ad1', 'robocraze', 'https://robocraze.com/products/bambu-lab-a2l-combo-3d-printer', NULL), -- Bambu Lab A2L Combo 3D Printer with AMS lite <- robocraze: Bambu Lab A2L Combo 3D Printer
    ('331f8102-c2e1-48b3-a5bc-2b120fb08ad1', 'threeidea', 'https://www.3idea.in/product-detail/bambu-lab-a2l-combo-3d-printer', NULL), -- Bambu Lab A2L Combo 3D Printer with AMS lite <- threeidea: Bambu Lab A2L Combo 3D Printer
    ('6ac35214-cc92-403e-ab4d-0ab69349c99a', 'wol3d', 'https://wol3d.com/product/bambu-lab-h2c-3d-printer/', NULL), -- Bambu Lab H2C-AMS-Combo 3D Printer <- wol3d: Bambu Lab H2C AMS Combo 3D Printer
    ('6ac35214-cc92-403e-ab4d-0ab69349c99a', 'ideal3d', 'https://ideal3d.in/products/bambu-lab-h2c-with-ams-2pro-3d-printer', NULL), -- Bambu Lab H2C-AMS-Combo 3D Printer <- ideal3d: Bambu Lab H2C With AMS 2PRO 3D Printer
    ('6ac35214-cc92-403e-ab4d-0ab69349c99a', 'robocraze', 'https://robocraze.com/products/bambu-lab-h2c-combo-3d-printer', NULL), -- Bambu Lab H2C-AMS-Combo 3D Printer <- robocraze: Bambu Lab H2C Combo 3D Printer
    ('6ac35214-cc92-403e-ab4d-0ab69349c99a', 'threeidea', 'https://www.3idea.in/product-detail/bambu-lab-h2c-ams-combo-3d-printer', NULL), -- Bambu Lab H2C-AMS-Combo 3D Printer <- threeidea: Bambu Lab H2C AMS Combo 3D Printer
    ('0d7c36c0-2053-4a99-9893-5dc917d14634', 'ideal3d', 'https://ideal3d.in/products/bambu-lab-h2d-40w-laser-3d-printer-pre-order', '50555516584256'), -- Bambu Lab H2D 3D Printer (Without AMS) <- ideal3d: Bambu Lab H2D 3D Printer / H2D
    ('0d7c36c0-2053-4a99-9893-5dc917d14634', 'threeidea', 'https://www.3idea.in/product-detail/bambu-lab-h2d-3d-printer', NULL), -- Bambu Lab H2D 3D Printer (Without AMS) <- threeidea: Bambu Lab H2D 3D Printer
    ('6506f594-d110-467e-9801-ef43eb2d5398', 'wol3d', 'https://wol3d.com/product/bambu-lab-h2d-ams-combo/', NULL), -- Bambu Lab H2D Combo 3D Printer with AMS 2 Pro <- wol3d: Bambu Lab H2D AMS Combo Dual Extruder 3D Printer
    ('6506f594-d110-467e-9801-ef43eb2d5398', 'robocraze', 'https://robocraze.com/products/bambu-lab-h2d-ams-combo-3d-printer', NULL), -- Bambu Lab H2D Combo 3D Printer with AMS 2 Pro <- robocraze: Bambu Lab H2D AMS Combo 3D Printer
    ('6506f594-d110-467e-9801-ef43eb2d5398', 'threeidea', 'https://www.3idea.in/product-detail/bambu-lab-h2d-ams-combo-3d-printer', NULL), -- Bambu Lab H2D Combo 3D Printer with AMS 2 Pro <- threeidea: Bambu Lab H2D AMS Combo 3D Printer
    ('e54f1d25-dadc-41d4-a38d-e4c949450aa4', 'wol3d', 'https://wol3d.com/product/bambu-lab-h2d-pro-3d-printer/', NULL), -- Bambu Lab H2D Pro EU 3D Printer With AMS 2 Pro and AMS HT <- wol3d: Bambu Lab H2D Pro Combo 3D Printer
    ('e54f1d25-dadc-41d4-a38d-e4c949450aa4', 'ideal3d', 'https://ideal3d.in/products/bambu-lab-h2d-pro-3d-printer-with-ams-2-pro-and-ams-ht', NULL), -- Bambu Lab H2D Pro EU 3D Printer With AMS 2 Pro and AMS HT <- ideal3d: Bambu Lab H2D Pro  3D Printer With AMS 2 Pro and AMS HT
    ('e54f1d25-dadc-41d4-a38d-e4c949450aa4', 'robocraze', 'https://robocraze.com/products/bambu-lab-h2d-pro-eu-3d-printer-with-ams-2-pro-and-ams-ht', NULL), -- Bambu Lab H2D Pro EU 3D Printer With AMS 2 Pro and AMS HT <- robocraze: Bambu Lab H2D Pro EU 3D Printer with AMS 2 Pro and AMS HT
    ('e54f1d25-dadc-41d4-a38d-e4c949450aa4', 'threeidea', 'https://www.3idea.in/product-detail/bambu-lab-h2d-pro-ams-combo-3d-printer', NULL), -- Bambu Lab H2D Pro EU 3D Printer With AMS 2 Pro and AMS HT <- threeidea: Bambu Lab H2D Pro AMS Combo 3D Printer
    ('5fe14e9f-13bf-4d94-b632-39bf4b2c91ed', 'wol3d', 'https://wol3d.com/product/bambu-lab-h2s-3d-printer/', NULL), -- Bambu Lab H2S 3D Printer (Without AMS) <- wol3d: Bambu Lab H2S 3D Printer
    ('5fe14e9f-13bf-4d94-b632-39bf4b2c91ed', 'ideal3d', 'https://ideal3d.in/products/bambu-lab-h2s-3d-printer', '51826902303040'), -- Bambu Lab H2S 3D Printer (Without AMS) <- ideal3d: Bambu Lab H2S Combo 3D Printer / Bambu Lab H2S 3D Printer
    ('5fe14e9f-13bf-4d94-b632-39bf4b2c91ed', 'threeidea', 'https://www.3idea.in/product-detail/bambu-lab-h2s-3d-printer', NULL), -- Bambu Lab H2S 3D Printer (Without AMS) <- threeidea: Bambu Lab H2S 3D Printer
    ('707fa3a9-6a87-4568-a719-195524e74766', 'wol3d', 'https://wol3d.com/product/bambu-lab-h2s-combo-with-ams/', NULL), -- Bambu lab H2S AMS combo 3D printer <- wol3d: Bambu Lab H2S Combo with AMS Multi-Color 3D Printer
    ('707fa3a9-6a87-4568-a719-195524e74766', 'ideal3d', 'https://ideal3d.in/products/bambu-lab-h2s-3d-printer', '51053697925440'), -- Bambu lab H2S AMS combo 3D printer <- ideal3d: Bambu Lab H2S Combo 3D Printer / Bambu Lab H2S AMS Combo 3D Printer
    ('707fa3a9-6a87-4568-a719-195524e74766', 'robocraze', 'https://robocraze.com/products/bambu-lab-h2s-ams-combo-3d-printer', NULL), -- Bambu lab H2S AMS combo 3D printer <- robocraze: Bambu lab H2S AMS combo 3D printer
    ('707fa3a9-6a87-4568-a719-195524e74766', 'threeidea', 'https://www.3idea.in/product-detail/bambu-lab-h2s-ams-combo-3d-printer', NULL), -- Bambu lab H2S AMS combo 3D printer <- threeidea: Bambu Lab H2S AMS Combo 3D Printer
    ('f109b298-623f-4723-b82f-ab085de0611d', 'wol3d', 'https://wol3d.com/product/bambu-lab-p1s-3d-printer/', NULL), -- Bambu Lab P1S 3D Printer <- wol3d: Bambu Lab P1S 3D Printer
    ('f109b298-623f-4723-b82f-ab085de0611d', 'ideal3d', 'https://ideal3d.in/products/bambulab-p1s-3d-printer', NULL), -- Bambu Lab P1S 3D Printer <- ideal3d: Bambu Lab  P1S 3D Printer
    ('f109b298-623f-4723-b82f-ab085de0611d', 'robocraze', 'https://robocraze.com/products/bambu-lab-p1s-3d-printer', NULL), -- Bambu Lab P1S 3D Printer <- robocraze: Bambu Lab P1S 3D Printer
    ('f109b298-623f-4723-b82f-ab085de0611d', 'threeidea', 'https://www.3idea.in/product-detail/bambu-lab-p1s-3d-printer', NULL), -- Bambu Lab P1S 3D Printer <- threeidea: Bambu Lab P1S 3D Printer
    ('cbc693da-3ad6-46cd-873a-de17f85f62d5', 'wol3d', 'https://wol3d.com/product/bambu-lab-p1s-combo-3d-printer/', NULL), -- Bambu Lab P1S Combo 3d Printer <- wol3d: Bambu Lab P1S Combo 3D Printer
    ('cbc693da-3ad6-46cd-873a-de17f85f62d5', 'ideal3d', 'https://ideal3d.in/products/bambulab-p1s-combo-3d-printer', NULL), -- Bambu Lab P1S Combo 3d Printer <- ideal3d: Bambu Lab  P1S Combo 3D Printer
    ('cbc693da-3ad6-46cd-873a-de17f85f62d5', 'robocraze', 'https://robocraze.com/products/bambu-lab-p1s-3d-printer-combo', NULL), -- Bambu Lab P1S Combo 3d Printer <- robocraze: Bambu Lab P1S 3D Printer Combo
    ('cbc693da-3ad6-46cd-873a-de17f85f62d5', 'threeidea', 'https://www.3idea.in/product-detail/bambu-lab-p1s-combo-3d-printer', NULL), -- Bambu Lab P1S Combo 3d Printer <- threeidea: Bambu Lab P1S Combo 3D Printer
    ('7173380f-c5b6-445e-8055-dbe03478dd7e', 'wol3d', 'https://wol3d.com/product/bambu-lab-p2s-3d-printer/', NULL), -- Bambu Lab P2S 3D Printer <- wol3d: Bambu Lab P2S 3D Printer
    ('7173380f-c5b6-445e-8055-dbe03478dd7e', 'ideal3d', 'https://ideal3d.in/products/bambu-lab-p2s-3d-printer-pre-order', NULL), -- Bambu Lab P2S 3D Printer <- ideal3d: Bambu Lab P2S 3D Printer
    ('7173380f-c5b6-445e-8055-dbe03478dd7e', 'robocraze', 'https://robocraze.com/products/bambu-lab-p2s-3d-printer', NULL), -- Bambu Lab P2S 3D Printer <- robocraze: Bambu Lab P2S 3D Printer
    ('7173380f-c5b6-445e-8055-dbe03478dd7e', 'threeidea', 'https://www.3idea.in/product-detail/bambu-lab-p2s-3d-printer', NULL), -- Bambu Lab P2S 3D Printer <- threeidea: Bambu Lab P2S 3D Printer
    ('95b1b400-8e94-4602-8ba9-3367b7b5353b', 'wol3d', 'https://wol3d.com/product/bambu-lab-p2s-combo/', NULL), -- Bambu Lab P2S Combo 3D Printer with AMS 2 Pro <- wol3d: Bambu Lab P2S-Combo 3D Printer
    ('95b1b400-8e94-4602-8ba9-3367b7b5353b', 'ideal3d', 'https://ideal3d.in/products/bambu-lab-p2s-with-ams-2pro-3d-printer', NULL), -- Bambu Lab P2S Combo 3D Printer with AMS 2 Pro <- ideal3d: Bambu Lab P2S With AMS 2PRO 3D Printer
    ('95b1b400-8e94-4602-8ba9-3367b7b5353b', 'robocraze', 'https://robocraze.com/products/bambu-lab-p2s-combo-3d-printer', NULL), -- Bambu Lab P2S Combo 3D Printer with AMS 2 Pro <- robocraze: Bambu Lab P2S-Combo 3D Printer
    ('95b1b400-8e94-4602-8ba9-3367b7b5353b', 'threeidea', 'https://www.3idea.in/product-detail/bambu-lab-p2s-combo-3d-printer', NULL), -- Bambu Lab P2S Combo 3D Printer with AMS 2 Pro <- threeidea: Bambu Lab P2S Combo 3D Printer
    ('591c9f6a-2bd6-4ef2-8203-de47848c5ecb', 'wol3d', 'https://wol3d.com/product/bambu-lab-x1e-3d-printer/', NULL), -- Bambu Lab X1E 3D Printer <- wol3d
    ('47b66700-5d85-44cd-8fc8-cd246937a8da', 'wol3d', 'https://wol3d.com/product/bambu-lab-x2d-3d-printer/', NULL), -- Bambu Lab X2D 3D Printer <- wol3d: Bambu Lab X2D 3D Printer
    ('47b66700-5d85-44cd-8fc8-cd246937a8da', 'ideal3d', 'https://ideal3d.in/products/bambu-lab-x2d-combo-3d-printer-pre-order-copy', NULL), -- Bambu Lab X2D 3D Printer <- ideal3d: Bambu Lab X2D 3D Printer
    ('47b66700-5d85-44cd-8fc8-cd246937a8da', 'threeidea', 'https://www.3idea.in/product-detail/bambu-lab-x2d-3d-printer', NULL), -- Bambu Lab X2D 3D Printer <- threeidea: Bambu Lab X2D 3D Printer
    ('a4cf6b29-982d-4c79-976d-9787726fd6bd', 'wol3d', 'https://wol3d.com/product/bambu-lab-x2d-combo-3d-printer/', NULL), -- Bambu Lab X2D Combo 3D Printer with AMS 2 Pro <- wol3d: Bambu Lab X2D Combo 3D Printer
    ('a4cf6b29-982d-4c79-976d-9787726fd6bd', 'ideal3d', 'https://ideal3d.in/products/bambu-lab-x2d-printer', NULL), -- Bambu Lab X2D Combo 3D Printer with AMS 2 Pro <- ideal3d: Bambu Lab X2D Combo 3D Printer
    ('a4cf6b29-982d-4c79-976d-9787726fd6bd', 'threeidea', 'https://www.3idea.in/product-detail/bambu-lab-x2d-combo-3d-printer', NULL), -- Bambu Lab X2D Combo 3D Printer with AMS 2 Pro <- threeidea: Bambu Lab X2D Combo 3D Printer
    ('0f728508-2d2e-4859-8994-6e030e8c7590', 'wol3d', 'https://wol3d.com/product/cr-scan-raptor-3d-scanner/', NULL), -- Creality CR-Scan Raptor 3D Scanner <- wol3d: CR-Scan Raptor 3D Scanner
    ('0f728508-2d2e-4859-8994-6e030e8c7590', 'ideal3d', 'https://ideal3d.in/products/creality-cr-scan-raptor-3d-scanner', NULL), -- Creality CR-Scan Raptor 3D Scanner <- ideal3d: Creality CR-Scan Raptor 3D Scanner
    ('0f728508-2d2e-4859-8994-6e030e8c7590', 'threeidea', 'https://www.3idea.in/product-detail/creality-raptor-3d-scanner', NULL), -- Creality CR-Scan Raptor 3D Scanner <- threeidea: Creality Raptor 3D Scanner
    ('0c96cb3b-463f-4ca7-856e-b287c943195a', 'wol3d', 'https://wol3d.com/product/creality-ender-6-fdm-3d-printer-build-volume-of-250-x-250-x-400-mm/', NULL), -- Creality Ender 6 3D Printer <- wol3d
    ('1673176a-3fe0-40ef-b6ef-a2d85de3cb89', 'wol3d', 'https://wol3d.com/product/creality-ender-3-v3-se-3d-printer/', NULL), -- Creality Ender-3 V3 SE 3D Printer <- wol3d: Creality Ender 3 V3 SE 3D Printer
    ('1673176a-3fe0-40ef-b6ef-a2d85de3cb89', 'ideal3d', 'https://ideal3d.in/products/ender-3-v3-ke-3d-printer', NULL), -- Creality Ender-3 V3 SE 3D Printer <- ideal3d: Creality Ender 3 V3 SE 3D Printer
    ('1673176a-3fe0-40ef-b6ef-a2d85de3cb89', 'robocraze', 'https://robocraze.com/products/creality-ender-3-v3-se-fdm-3d-printer', NULL), -- Creality Ender-3 V3 SE 3D Printer <- robocraze: Creality Ender-3 V3 SE FDM 3D Printer
    ('1673176a-3fe0-40ef-b6ef-a2d85de3cb89', 'threeidea', 'https://www.3idea.in/product-detail/creality-ender-3-v3-se-3d-printer', NULL), -- Creality Ender-3 V3 SE 3D Printer <- threeidea: Creality Ender-3 V3 SE 3D Printer
    ('bd5ae4c2-d508-4534-a39b-7b31df89c4a5', 'wol3d', 'https://wol3d.com/product/creality-ender-3-v4-combo-3d-printer/', NULL), -- Creality Ender-3 V4 Combo 3D Printer with CFS <- wol3d
    ('d03d078b-2a76-464d-8c0f-c8e11cf512bf', 'wol3d', 'https://wol3d.com/product/creality-falcon2-22w-laser-engraver/', NULL), -- Creality Falcon2 22W Laser Engraver <- wol3d: Creality Falcon2 22W Laser Engraver
    ('d03d078b-2a76-464d-8c0f-c8e11cf512bf', 'threeidea', 'https://www.3idea.in/product-detail/creality-cr-falcon2-22w-laser-engraver-cutter', NULL), -- Creality Falcon2 22W Laser Engraver <- threeidea: Creality : CR- Falcon2 22W Laser Engraver & Cutter
    ('8ca94eeb-ec0a-4a54-91d2-b014c12b1b62', 'wol3d', 'https://wol3d.com/product/creality-hi-combo-3d-printer/', NULL), -- Creality Hi Combo 3D Printer <- wol3d: Creality Hi Combo 3D Printer
    ('8ca94eeb-ec0a-4a54-91d2-b014c12b1b62', 'threeidea', 'https://www.3idea.in/product-detail/creality-hi-combo-3d-printer', NULL), -- Creality Hi Combo 3D Printer <- threeidea: Creality Hi Combo 3D Printer
    ('bb9e29c9-af0b-4836-ac9a-b9be525ee9c1', 'wol3d', 'https://wol3d.com/product/creality-k1-max-3d-printer/', NULL), -- Creality K1 Max 3D Printer <- wol3d: Creality K1 Max 3D Printer
    ('bb9e29c9-af0b-4836-ac9a-b9be525ee9c1', 'threeidea', 'https://www.3idea.in/product-detail/creality-k1-max-3d-printer', NULL), -- Creality K1 Max 3D Printer <- threeidea: Creality K1 Max 3D Printer
    ('edec599a-2068-418a-9ff5-89a577068354', 'wol3d', 'https://wol3d.com/product/creality-k1c-3d-printer/', NULL), -- Creality K1C 3D Printer <- wol3d: Creality K1C 3D Printer
    ('edec599a-2068-418a-9ff5-89a577068354', 'threeidea', 'https://www.3idea.in/product-detail/creality-k1c-3d-printer', NULL), -- Creality K1C 3D Printer <- threeidea: Creality K1C 3D Printer
    ('5a68bdb8-a8f2-47e3-8471-811df8bfba23', 'wol3d', 'https://wol3d.com/product/creality-k2-pro-3d-printer-combo/', NULL), -- Creality K2 Pro Combo 3D Printer <- wol3d: Creality K2 Pro 3D Printer Combo
    ('5a68bdb8-a8f2-47e3-8471-811df8bfba23', 'ideal3d', 'https://ideal3d.in/products/creality-k2-pro-3d-printer', NULL), -- Creality K2 Pro Combo 3D Printer <- ideal3d: Creality K2 Pro Combo 3D Printer
    ('5a68bdb8-a8f2-47e3-8471-811df8bfba23', 'threeidea', 'https://www.3idea.in/product-detail/creality-k2-pro-combo-3d-printer', NULL), -- Creality K2 Pro Combo 3D Printer <- threeidea: Creality K2 Pro Combo 3D Printer
    ('0ef7830b-bc28-4713-beb5-c2d8ed399bca', 'wol3d', 'https://wol3d.com/product/creality-k2-se-3d-printer/', NULL), -- Creality K2 SE 3D Printer <- wol3d: Creality K2 SE 3D Printer
    ('0ef7830b-bc28-4713-beb5-c2d8ed399bca', 'threeidea', 'https://www.3idea.in/product-detail/creality-k2-se-3d-printer', NULL), -- Creality K2 SE 3D Printer <- threeidea: Creality K2 SE 3D Printer
    ('8ac90401-6e6f-486b-8bbe-e12554d13ec3', 'wol3d', 'https://wol3d.com/product/creality-k2-se-combo/', NULL), -- Creality K2 SE Combo 3D Printer <- wol3d: Creality K2 SE Combo 3D Printer
    ('8ac90401-6e6f-486b-8bbe-e12554d13ec3', 'robocraze', 'https://robocraze.com/products/creality-k2-se-combo-3d-printer', NULL), -- Creality K2 SE Combo 3D Printer <- robocraze: Creality K2 SE Combo 3D Printer | 500mm/s High-Speed FDM Printer with 4-Color CFS
    ('2eeaa906-2c3a-4142-872b-d0d5150ba694', 'wol3d', 'https://wol3d.com/product/creality-raptor-pro-3d-scanner/', NULL), -- Creality Raptor Pro 3D Scanner <- wol3d: Creality Raptor Pro 3D Scanner
    ('2eeaa906-2c3a-4142-872b-d0d5150ba694', 'threeidea', 'https://www.3idea.in/product-detail/creality-raptor-pro-3d-scanner', NULL), -- Creality Raptor Pro 3D Scanner <- threeidea: Creality Raptor pro 3D Scanner
    ('3a186a2c-6e52-4e4d-b6d1-92c06e7dd987', 'wol3d', 'https://wol3d.com/product/creality-sermoon-s1-3d-scanner/', NULL), -- Creality Sermoon S1 3D Scanner <- wol3d: Creality Sermoon S1 3D Scanner
    ('3a186a2c-6e52-4e4d-b6d1-92c06e7dd987', 'threeidea', 'https://www.3idea.in/product-detail/creality-sermoon-s1-3d-scanner', NULL), -- Creality Sermoon S1 3D Scanner <- threeidea: Creality Sermoon S1 3D Scanner
    ('3413db41-f875-4f28-a591-50a6d621e98d', 'wol3d', 'https://wol3d.com/product/creality-sermoon-x1-3d-scanner/', NULL), -- Creality Sermoon X1 3D Scanner <- wol3d: Creality Sermoon X1 3D Scanner
    ('3413db41-f875-4f28-a591-50a6d621e98d', 'threeidea', 'https://www.3idea.in/product-detail/creality-sermoon-x1-3d-scanner', NULL), -- Creality Sermoon X1 3D Scanner <- threeidea: Creality Sermoon X1 3D Scanner
    ('555cf98f-9511-4e92-beaf-611f85208d9f', 'wol3d', 'https://wol3d.com/product/creality-sparkx-i7-3d-printers/', NULL), -- Creality SPARKX i7 3D Printer <- wol3d: Creality SPARKX i7 3D Printer
    ('555cf98f-9511-4e92-beaf-611f85208d9f', 'threeidea', 'https://www.3idea.in/product-detail/creality-sparkx-i7-3d-printer', NULL), -- Creality SPARKX i7 3D Printer <- threeidea: Creality SPARKX i7 3D Printer
    ('5ecfe231-fb97-466d-8026-97b52cfb211d', 'wol3d', 'https://wol3d.com/product/creality-sparkx-i7-cfs-nano-kit/', NULL), -- Creality SPARKX i7 3D Printer with CFS Nano <- wol3d: Creality SPARKX i7 + CFS Nano 3D Printer
    ('5ecfe231-fb97-466d-8026-97b52cfb211d', 'threeidea', 'https://www.3idea.in/product-detail/creality-sparkx-i7-cfs-nano-3d-printer', NULL), -- Creality SPARKX i7 3D Printer with CFS Nano <- threeidea: Creality SparkX I7 + CFS Nano 3D Printer
    ('82279cb2-3e74-47c3-8a42-db7337728571', 'wol3d', 'https://wol3d.com/product/creality-sparkx-i7-3d-printer/', NULL), -- Creality SPARKX i7 Combo 3D Printer with CFS Lite <- wol3d: Creality SPARKX i7 Combo 3D Printer
    ('82279cb2-3e74-47c3-8a42-db7337728571', 'ideal3d', 'https://ideal3d.in/products/creality-sparkx-i7-combo-3d-printer', NULL), -- Creality SPARKX i7 Combo 3D Printer with CFS Lite <- ideal3d: Creality SPARKX i7 Combo 3D Printer
    ('82279cb2-3e74-47c3-8a42-db7337728571', 'robocraze', 'https://robocraze.com/products/creality-sparkx-i7-combo-3d-printer-with-cfs-lite', NULL), -- Creality SPARKX i7 Combo 3D Printer with CFS Lite <- robocraze: Creality SparkX I7 Combo 3D Printer with CFS Lite
    ('82279cb2-3e74-47c3-8a42-db7337728571', 'threeidea', 'https://www.3idea.in/product-detail/creality-sparkx-i7-combo-3d-printer', NULL), -- Creality SPARKX i7 Combo 3D Printer with CFS Lite <- threeidea: Creality SPARKX i7 Combo 3D Printer
    ('838572e0-4aab-47b3-ba3b-2dbd08c0d94f', 'wol3d', 'https://wol3d.com/product/elegoo-centauri-carbon-2-combo-3d-printer/', NULL), -- ELEGOO Centauri Carbon 2 Combo 3D Printer <- wol3d
    ('cccc54c1-2074-4a9b-b376-11500cfe6d4e', 'wol3d', 'https://wol3d.com/product/elegoo-centauri-carbon-3d-printer/', NULL), -- ELEGOO Centauri carbon 3D Printer <- wol3d: Elegoo Centauri Carbon 3D Printer
    ('cccc54c1-2074-4a9b-b376-11500cfe6d4e', 'ideal3d', 'https://ideal3d.in/products/elegoo-centurai-carbon', NULL), -- ELEGOO Centauri carbon 3D Printer <- ideal3d: Elegoo Centauri Carbon
    ('46c52d83-52c2-4e9b-8fa7-22a1d688b9d6', 'wol3d', 'https://wol3d.com/product/elegoo-jupiter-2-large-format-resin-3d-printer/', NULL), -- ELEGOO Jupiter 2 Large-Format Resin 3D Printer <- wol3d: Elegoo Jupiter 2 Large-Format Resin 3D Printer
    ('46c52d83-52c2-4e9b-8fa7-22a1d688b9d6', 'threeidea', 'https://www.3idea.in/product-detail/elegoo-jupiter-2-3d-printer', NULL), -- ELEGOO Jupiter 2 Large-Format Resin 3D Printer <- threeidea: Elegoo Jupiter 2 3D Printer
    ('a7bcc7be-7743-4027-804d-c7a00d9e2c18', 'wol3d', 'https://wol3d.com/product/mars-5-ultra/', NULL), -- ELEGOO Mars 5 Ultra 3D Printer <- wol3d: Mars 5 Ultra
    ('a7bcc7be-7743-4027-804d-c7a00d9e2c18', 'threeidea', 'https://www.3idea.in/product-detail/elegoo-mars-5-ultra-3d-printer', NULL), -- ELEGOO Mars 5 Ultra 3D Printer <- threeidea: Elegoo Mars 5 Ultra 3D Printer
    ('46e8f394-fa48-46d3-aeb2-92f037b8aaea', 'wol3d', 'https://wol3d.com/product/mercury-plus-v3-0/', NULL), -- ELEGOO Mercury Plus 3.0 Wash and Cure Station <- wol3d: Mercury Plus V3.0
    ('46e8f394-fa48-46d3-aeb2-92f037b8aaea', 'threeidea', 'https://www.3idea.in/product-detail/elegoo-mercury-plus-v3-0-wash-and-cure-station', NULL), -- ELEGOO Mercury Plus 3.0 Wash and Cure Station <- threeidea: Elegoo Mercury Plus V3.0 Wash and Cure Station
    ('de65b3e9-10dd-42ed-86d3-d0728b316c3d', 'wol3d', 'https://wol3d.com/product/elegoo-neptune-4-pro-fdm-3d-printer/', NULL), -- ELEGOO Neptune 4 Pro 3D Printer <- wol3d: ELEGOO Neptune 4 Pro FDM 3D Printer
    ('de65b3e9-10dd-42ed-86d3-d0728b316c3d', 'threeidea', 'https://www.3idea.in/product-detail/elegoo-neptune-4-pro-3d-printer', NULL), -- ELEGOO Neptune 4 Pro 3D Printer <- threeidea: Elegoo Neptune 4 Pro 3D Printer
    ('223bd93d-0d73-493b-a705-3163f5e70f88', 'wol3d', 'https://wol3d.com/product/elegoo-saturn-3-ultra-12k/', NULL), -- ELEGOO Saturn 3 Ultra 12K Resin 3D Printer <- wol3d: Elegoo Saturn 3 Ultra 12K
    ('223bd93d-0d73-493b-a705-3163f5e70f88', 'ideal3d', 'https://ideal3d.in/products/saturn-3-ultra', NULL), -- ELEGOO Saturn 3 Ultra 12K Resin 3D Printer <- ideal3d: Elegoo Saturn 3 Ultra
    ('fbe1cfba-2b41-4f18-a22c-be59307c95b8', 'wol3d', 'https://wol3d.com/product/saturn-4-ultra-16k-resin-3d-printer/', NULL), -- ELEGOO Saturn 4 Ultra 16k 3D Printer <- wol3d: Saturn 4 Ultra 16K Resin 3D Printer
    ('fbe1cfba-2b41-4f18-a22c-be59307c95b8', 'threeidea', 'https://www.3idea.in/product-detail/elegoo-saturn-4-ultra-16k-3d-printer', NULL), -- ELEGOO Saturn 4 Ultra 16k 3D Printer <- threeidea: Elegoo Saturn 4 Ultra 16K 3D Printer
    ('ce237110-f076-44a1-a4c8-68201ed7b54a', 'wol3d', 'https://wol3d.com/product/orangestorm-giga/', NULL), -- Elegoo – OrangeStorm Giga 3D Printer <- wol3d: OrangeStorm Giga
    ('ce237110-f076-44a1-a4c8-68201ed7b54a', 'ideal3d', 'https://ideal3d.in/products/elegoo-orangestorm-giga-3d-printer', NULL), -- Elegoo – OrangeStorm Giga 3D Printer <- ideal3d: Elegoo - OrangeStorm Giga 3D Printer
    ('5e6277a7-fb43-4c21-8000-93f7698f2f36', 'wol3d', 'https://wol3d.com/product/phrozen-sonic-mega-8k-s-15-lcd-3d-printer/', NULL), -- Phrozen Sonic Mega 8K S 15″ Resin 3D Printer <- wol3d: Phrozen Sonic Mega 8K S 15″ LCD 3D Printer
    ('5e6277a7-fb43-4c21-8000-93f7698f2f36', 'threeidea', 'https://www.3idea.in/product-detail/phrozen-sonic-mega-8k-s-15-lcd-3d-printer', NULL), -- Phrozen Sonic Mega 8K S 15″ Resin 3D Printer <- threeidea: Phrozen Sonic Mega 8K S 15" LCD 3D Printer
    ('827e0d94-46ee-414a-a104-110d1058f259', 'wol3d', 'https://wol3d.com/product/phrozen-sonic-mega-8k-v2-resin-3d-printer/', NULL), -- Phrozen Sonic Mega 8K V2 Resin 3D Printer <- wol3d: Phrozen Sonic Mega 8K V2 Resin 3D Printer
    ('827e0d94-46ee-414a-a104-110d1058f259', 'threeidea', 'https://www.3idea.in/product-detail/phrozen-sonic-mega-8k-v2-15', NULL), -- Phrozen Sonic Mega 8K V2 Resin 3D Printer <- threeidea: Phrozen Sonic Mega 8K V2 15
    ('b7bb7d8d-09d0-4972-a34f-58d8e0c771f6', 'threeidea', 'https://www.3idea.in/product-detail/phrozen-sonic-mini-8k-s-desktop-3d-printer', NULL), -- Phrozen Sonic Mini 8K S Resin 3D Printer <- threeidea: Phrozen Sonic Mini 8K S Desktop 3D Printer
    ('f4e6be5a-397e-4b18-9ad4-f75b61515c9a', 'wol3d', 'https://wol3d.com/product/snapmaker-u1-3d-printer/', NULL), -- Snapmaker U1 3D Printer <- wol3d: Snapmaker U1 3D Printer
    ('f4e6be5a-397e-4b18-9ad4-f75b61515c9a', 'threeidea', 'https://www.3idea.in/product-detail/snapmaker-u1-3d-printer', NULL), -- Snapmaker U1 3D Printer <- threeidea: Snapmaker U1 3D Printer
    ('8f1c7d24-e287-4ab8-bb6e-3a0d4fb7e814', 'wol3d', 'https://wol3d.com/product/snapmaker-u1-3d-printer-with-5-free-filaments/', NULL)  -- Snapmaker U1 3D Printer with 5 Free Filaments <- wol3d
;

CREATE TABLE IF NOT EXISTS price_follow_backup_024 AS
SELECT p.id AS product_id, p.price, p.stock, p.compare_at_price,
       r.mode AS rule_mode, r.offset_pct AS rule_offset_pct, r.min_price AS rule_min_price, r.max_price AS rule_max_price,
       NOW() AS saved_at
  FROM (SELECT DISTINCT product_id FROM seller_links) w JOIN products p ON p.id = w.product_id
  LEFT JOIN price_rules r ON r.product_id = p.id;

-- Only products that exist here (a test or local database may have none of them).
INSERT INTO price_listings (product_id, source_key, url, variant_id)
SELECT w.product_id, w.source_key, w.url, w.variant_id FROM seller_links w JOIN products p ON p.id = w.product_id
ON CONFLICT (product_id, url) DO NOTHING;

INSERT INTO price_rules (product_id, mode, offset_pct)
SELECT DISTINCT w.product_id, 'follow', 0 FROM seller_links w JOIN products p ON p.id = w.product_id
-- Old min/max prices are cleared: they would hold our price under the seller's.
ON CONFLICT (product_id) DO UPDATE SET mode = 'follow', offset_pct = 0, min_price = NULL, max_price = NULL,
    pending_target = NULL, pending_since = NULL, updated_at = NOW();

COMMIT;
