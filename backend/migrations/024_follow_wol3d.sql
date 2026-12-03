-- 024_follow_wol3d.sql
-- Printers follow WOL3D: price and stock every 5 minutes (price.sync.js, 'follow'
-- rules in services/pricing/engine.js). Why: printers are resold, and a price
-- typed in during a seller's offer stayed on the site after the offer ended, so
-- customers paid offer prices the shop could no longer buy at.
--
--  1. price_rules.mode gains 'follow'; held_stock remembers our stock while the
--     seller is sold out (we show 0, and put it back when they restock).
--  2. price_listings.last_regular_price: the seller's pre-sale price, which
--     becomes our struck "was" price (or none when the seller has no discount).
--  3. Links the 54 printers WOL3D sells to their WOL3D pages, in 'follow' mode.
--     Each pairing was checked by model, including Combo / AMS / bundle; the
--     5 printers WOL3D does not sell keep their manual prices.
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
--   DELETE FROM price_listings WHERE source_key = 'wol3d';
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

CREATE TEMP TABLE wol3d_links (product_id UUID PRIMARY KEY, url TEXT NOT NULL) ON COMMIT DROP;
INSERT INTO wol3d_links (product_id, url) VALUES
    ('bb9e29c9-af0b-4836-ac9a-b9be525ee9c1', 'https://wol3d.com/product/creality-k1-max-3d-printer/'), -- Creality K1 Max 3D Printer <- WOL3D: Creality K1 Max 3D Printer
    ('8ca94eeb-ec0a-4a54-91d2-b014c12b1b62', 'https://wol3d.com/product/creality-hi-combo-3d-printer/'), -- Creality Hi Combo 3D Printer <- WOL3D: Creality Hi Combo 3D Printer
    ('8ac90401-6e6f-486b-8bbe-e12554d13ec3', 'https://wol3d.com/product/creality-k2-se-combo/'), -- Creality K2 SE Combo 3D Printer <- WOL3D: Creality K2 SE Combo 3D Printer
    ('0ef7830b-bc28-4713-beb5-c2d8ed399bca', 'https://wol3d.com/product/creality-k2-se-3d-printer/'), -- Creality K2 SE 3D Printer <- WOL3D: Creality K2 SE 3D Printer
    ('1673176a-3fe0-40ef-b6ef-a2d85de3cb89', 'https://wol3d.com/product/creality-ender-3-v3-se-3d-printer/'), -- Creality Ender-3 V3 SE 3D Printer <- WOL3D: Creality Ender 3 V3 SE 3D Printer
    ('46e8f394-fa48-46d3-aeb2-92f037b8aaea', 'https://wol3d.com/product/mercury-plus-v3-0/'), -- ELEGOO Mercury Plus 3.0 Wash and Cure Station <- WOL3D: Mercury Plus V3.0
    ('6506f594-d110-467e-9801-ef43eb2d5398', 'https://wol3d.com/product/bambu-lab-h2d-ams-combo/'), -- Bambu Lab H2D Combo 3D Printer with AMS 2 Pro <- WOL3D: Bambu Lab H2D AMS Combo Dual Extruder 3D Printer
    ('5fe14e9f-13bf-4d94-b632-39bf4b2c91ed', 'https://wol3d.com/product/bambu-lab-h2s-3d-printer/'), -- Bambu Lab H2S 3D Printer (Without AMS) <- WOL3D: Bambu Lab H2S 3D Printer
    ('95b1b400-8e94-4602-8ba9-3367b7b5353b', 'https://wol3d.com/product/bambu-lab-p2s-combo/'), -- Bambu Lab P2S Combo 3D Printer with AMS 2 Pro <- WOL3D: Bambu Lab P2S-Combo 3D Printer
    ('2f1e8908-5bf4-47eb-a3b5-f6f622746613', 'https://wol3d.com/product/bambu-lab-a1-mini-pre-order-delievery-date-20-july-non-refundable/'), -- Bambu Lab A1 Mini 3D Printer <- WOL3D: Bambu Lab A1 Mini
    ('223bd93d-0d73-493b-a705-3163f5e70f88', 'https://wol3d.com/product/elegoo-saturn-3-ultra-12k/'), -- ELEGOO Saturn 3 Ultra 12K Resin 3D Printer <- WOL3D: Elegoo Saturn 3 Ultra 12K
    ('4621092f-3ac1-4e51-8912-57ebbe568983', 'https://wol3d.com/product/bambu-lab-a1-desktop-3d-printer/'), -- Bambu Lab A1 Combo 3D Printer with AMS lite <- WOL3D: Bambu Lab A1 Combo – With AMS
    ('591c9f6a-2bd6-4ef2-8203-de47848c5ecb', 'https://wol3d.com/product/bambu-lab-x1e-3d-printer/'), -- Bambu Lab X1E 3D Printer <- WOL3D: Bambu Lab X1E 3D Printer
    ('edec599a-2068-418a-9ff5-89a577068354', 'https://wol3d.com/product/creality-k1c-3d-printer/'), -- Creality K1C 3D Printer <- WOL3D: Creality K1C 3D Printer
    ('0c96cb3b-463f-4ca7-856e-b287c943195a', 'https://wol3d.com/product/creality-ender-6-fdm-3d-printer-build-volume-of-250-x-250-x-400-mm/'), -- Creality Ender 6 3D Printer <- WOL3D: Creality Ender 6 FDM 3D Printer
    ('8f1c7d24-e287-4ab8-bb6e-3a0d4fb7e814', 'https://wol3d.com/product/snapmaker-u1-3d-printer-with-5-free-filaments/'), -- Snapmaker U1 3D Printer with 5 Free Filaments <- WOL3D: Snapmaker U1 3D Printer with 5 Free Filaments
    ('6469786c-ff94-4a68-9c53-2bc9b23bab8c', 'https://wol3d.com/product/bambu-lab-a1-mini-combo-3d-printer-with-7-free-filament-rolls/'), -- Bambu Lab A1 Mini Combo 3D Printer with 7 Free Filament Rolls <- WOL3D: Bambu Lab A1 Mini Combo 3D Printer with 7 Free Filament Rolls
    ('de65b3e9-10dd-42ed-86d3-d0728b316c3d', 'https://wol3d.com/product/elegoo-neptune-4-pro-fdm-3d-printer/'), -- ELEGOO Neptune 4 Pro 3D Printer <- WOL3D: ELEGOO Neptune 4 Pro FDM 3D Printer
    ('bd5ae4c2-d508-4534-a39b-7b31df89c4a5', 'https://wol3d.com/product/creality-ender-3-v4-combo-3d-printer/'), -- Creality Ender-3 V4 Combo 3D Printer with CFS <- WOL3D: Creality Ender 3 V4 Combo 3D Printer
    ('46c52d83-52c2-4e9b-8fa7-22a1d688b9d6', 'https://wol3d.com/product/elegoo-jupiter-2-large-format-resin-3d-printer/'), -- ELEGOO Jupiter 2 Large-Format Resin 3D Printer <- WOL3D: Elegoo Jupiter 2 Large-Format Resin 3D Printer
    ('82279cb2-3e74-47c3-8a42-db7337728571', 'https://wol3d.com/product/creality-sparkx-i7-3d-printer/'), -- Creality SPARKX i7 Combo 3D Printer with CFS Lite <- WOL3D: Creality SPARKX i7 Combo 3D Printer
    ('acfea98e-424e-418d-8a24-f1aa22b66e7d', 'https://wol3d.com/product/anycubic-photon-mono-m7-max-3d-printer/'), -- Anycubic Photon Mono M7 Max Resin 3D Printer <- WOL3D: Anycubic Photon Mono M7 Max 3D Printer
    ('f4e6be5a-397e-4b18-9ad4-f75b61515c9a', 'https://wol3d.com/product/snapmaker-u1-3d-printer/'), -- Snapmaker U1 3D Printer <- WOL3D: Snapmaker U1 3D Printer
    ('475b84d1-f493-42cd-bcdd-512b488b28dd', 'https://wol3d.com/product/anycubic-photon-mono-4-3d-printer/'), -- Anycubic Photon Mono 4 Resin 3D Printer <- WOL3D: Anycubic Photon Mono 4 3D Printer
    ('5623696d-2236-4db2-ba75-271129c0baef', 'https://wol3d.com/product/anycubic-kobra-3-max-3d-printer/'), -- Anycubic Kobra 3 Max 3D Printer <- WOL3D: Anycubic Kobra 3 Max 3D Printer
    ('f15f5238-a685-404f-a8c1-b0afc4873570', 'https://wol3d.com/product/anycubic-photon-mono-m7-pro-3d-printer/'), -- Anycubic Photon Mono M7 Pro Resin 3D Printer <- WOL3D: Anycubic Photon Mono M7 Pro 3D Printer
    ('331f8102-c2e1-48b3-a5bc-2b120fb08ad1', 'https://wol3d.com/product/bambu-lab-a2l-combo-3d-printer/'), -- Bambu Lab A2L Combo 3D Printer with AMS lite <- WOL3D: Bambu Lab A2L Combo 3D Printer
    ('37c28fae-6435-4c71-bd0b-49df35d30888', 'https://wol3d.com/product/bambu-lab-a2l-3d-printer/'), -- Bambu Lab A2L 3D Printer <- WOL3D: Bambu Lab A2L 3D Printer
    ('555cf98f-9511-4e92-beaf-611f85208d9f', 'https://wol3d.com/product/creality-sparkx-i7-3d-printers/'), -- Creality SPARKX i7 3D Printer <- WOL3D: Creality SPARKX i7 3D Printer
    ('6aa18438-6df2-48cd-9be5-1c24d9cc8af7', 'https://wol3d.com/product/anycubic-kobra-x-3d-printer/'), -- Anycubic Kobra X 3D Printer <- WOL3D: Anycubic Kobra X 3D Printer
    ('a4cf6b29-982d-4c79-976d-9787726fd6bd', 'https://wol3d.com/product/bambu-lab-x2d-combo-3d-printer/'), -- Bambu Lab X2D Combo 3D Printer with AMS 2 Pro <- WOL3D: Bambu Lab X2D Combo 3D Printer
    ('47b66700-5d85-44cd-8fc8-cd246937a8da', 'https://wol3d.com/product/bambu-lab-x2d-3d-printer/'), -- Bambu Lab X2D 3D Printer <- WOL3D: Bambu Lab X2D 3D Printer
    ('5ecfe231-fb97-466d-8026-97b52cfb211d', 'https://wol3d.com/product/creality-sparkx-i7-cfs-nano-kit/'), -- Creality SPARKX i7 3D Printer with CFS Nano <- WOL3D: Creality SPARKX i7 + CFS Nano 3D Printer
    ('5a68bdb8-a8f2-47e3-8471-811df8bfba23', 'https://wol3d.com/product/creality-k2-pro-3d-printer-combo/'), -- Creality K2 Pro Combo 3D Printer <- WOL3D: Creality K2 Pro 3D Printer Combo
    ('838572e0-4aab-47b3-ba3b-2dbd08c0d94f', 'https://wol3d.com/product/elegoo-centauri-carbon-2-combo-3d-printer/'), -- ELEGOO Centauri Carbon 2 Combo 3D Printer <- WOL3D: ELEGOO Centauri Carbon 2 Combo 3D Printer
    ('6ac35214-cc92-403e-ab4d-0ab69349c99a', 'https://wol3d.com/product/bambu-lab-h2c-3d-printer/'), -- Bambu Lab H2C-AMS-Combo 3D Printer <- WOL3D: Bambu Lab H2C AMS Combo 3D Printer
    ('707fa3a9-6a87-4568-a719-195524e74766', 'https://wol3d.com/product/bambu-lab-h2s-combo-with-ams/'), -- Bambu lab H2S AMS combo 3D printer <- WOL3D: Bambu Lab H2S Combo with AMS Multi-Color 3D Printer
    ('7173380f-c5b6-445e-8055-dbe03478dd7e', 'https://wol3d.com/product/bambu-lab-p2s-3d-printer/'), -- Bambu Lab P2S 3D Printer <- WOL3D: Bambu Lab P2S 3D Printer
    ('5e6277a7-fb43-4c21-8000-93f7698f2f36', 'https://wol3d.com/product/phrozen-sonic-mega-8k-s-15-lcd-3d-printer/'), -- Phrozen Sonic Mega 8K S 15″ Resin 3D Printer <- WOL3D: Phrozen Sonic Mega 8K S 15″ LCD 3D Printer
    ('3a186a2c-6e52-4e4d-b6d1-92c06e7dd987', 'https://wol3d.com/product/creality-sermoon-s1-3d-scanner/'), -- Creality Sermoon S1 3D Scanner <- WOL3D: Creality Sermoon S1 3D Scanner
    ('3413db41-f875-4f28-a591-50a6d621e98d', 'https://wol3d.com/product/creality-sermoon-x1-3d-scanner/'), -- Creality Sermoon X1 3D Scanner <- WOL3D: Creality Sermoon X1 3D Scanner
    ('0f728508-2d2e-4859-8994-6e030e8c7590', 'https://wol3d.com/product/cr-scan-raptor-3d-scanner/'), -- Creality CR-Scan Raptor 3D Scanner <- WOL3D: CR-Scan Raptor 3D Scanner
    ('827e0d94-46ee-414a-a104-110d1058f259', 'https://wol3d.com/product/phrozen-sonic-mega-8k-v2-resin-3d-printer/'), -- Phrozen Sonic Mega 8K V2 Resin 3D Printer <- WOL3D: Phrozen Sonic Mega 8K V2 Resin 3D Printer
    ('ce237110-f076-44a1-a4c8-68201ed7b54a', 'https://wol3d.com/product/orangestorm-giga/'), -- Elegoo – OrangeStorm Giga 3D Printer <- WOL3D: OrangeStorm Giga
    ('e54f1d25-dadc-41d4-a38d-e4c949450aa4', 'https://wol3d.com/product/bambu-lab-h2d-pro-3d-printer/'), -- Bambu Lab H2D Pro EU 3D Printer With AMS 2 Pro and AMS HT <- WOL3D: Bambu Lab H2D Pro Combo 3D Printer
    ('fbe1cfba-2b41-4f18-a22c-be59307c95b8', 'https://wol3d.com/product/saturn-4-ultra-16k-resin-3d-printer/'), -- ELEGOO Saturn 4 Ultra 16k 3D Printer <- WOL3D: Saturn 4 Ultra 16K Resin 3D Printer
    ('a7bcc7be-7743-4027-804d-c7a00d9e2c18', 'https://wol3d.com/product/mars-5-ultra/'), -- ELEGOO Mars 5 Ultra 3D Printer <- WOL3D: Mars 5 Ultra
    ('d03d078b-2a76-464d-8c0f-c8e11cf512bf', 'https://wol3d.com/product/creality-falcon2-22w-laser-engraver/'), -- Creality Falcon2 22W Laser Engraver <- WOL3D: Creality Falcon2 22W Laser Engraver
    ('2eeaa906-2c3a-4142-872b-d0d5150ba694', 'https://wol3d.com/product/creality-raptor-pro-3d-scanner/'), -- Creality Raptor Pro 3D Scanner <- WOL3D: Creality Raptor Pro 3D Scanner
    ('cccc54c1-2074-4a9b-b376-11500cfe6d4e', 'https://wol3d.com/product/elegoo-centauri-carbon-3d-printer/'), -- ELEGOO Centauri carbon 3D Printer <- WOL3D: Elegoo Centauri Carbon 3D Printer
    ('f109b298-623f-4723-b82f-ab085de0611d', 'https://wol3d.com/product/bambu-lab-p1s-3d-printer/'), -- Bambu Lab P1S 3D Printer <- WOL3D: Bambu Lab P1S 3D Printer
    ('3e80ba86-3318-437e-895b-11f4bdef9b48', 'https://wol3d.com/product/bambu-lab-a1-mini-3d-printer/'), -- Bambu Lab A1 Mini Combo 3D Printer <- WOL3D: Bambu Lab A1 Mini Combo 3D Printer with AMS Lite
    ('0c43822c-c9ee-4a7f-91bf-23285f9e2ad5', 'https://wol3d.com/product/bambu-lab-a1-3d-printer-pre-order-delievery-date-20-july-non-refundable/'), -- Bambu Lab A1 3D Printer <- WOL3D: Bambu Lab A1 3D Printer
    ('cbc693da-3ad6-46cd-873a-de17f85f62d5', 'https://wol3d.com/product/bambu-lab-p1s-combo-3d-printer/')  -- Bambu Lab P1S Combo 3d Printer <- WOL3D: Bambu Lab P1S Combo 3D Printer
;

CREATE TABLE IF NOT EXISTS price_follow_backup_024 AS
SELECT p.id AS product_id, p.price, p.stock, p.compare_at_price,
       r.mode AS rule_mode, r.offset_pct AS rule_offset_pct, r.min_price AS rule_min_price, r.max_price AS rule_max_price,
       NOW() AS saved_at
  FROM wol3d_links w JOIN products p ON p.id = w.product_id
  LEFT JOIN price_rules r ON r.product_id = p.id;

-- Only products that exist here (a test or local database may have none of them).
INSERT INTO price_listings (product_id, source_key, url)
SELECT w.product_id, 'wol3d', w.url FROM wol3d_links w JOIN products p ON p.id = w.product_id
ON CONFLICT (product_id, url) DO NOTHING;

INSERT INTO price_rules (product_id, mode, offset_pct)
SELECT w.product_id, 'follow', 0 FROM wol3d_links w JOIN products p ON p.id = w.product_id
-- Old min/max prices are cleared: they would hold our price under the seller's.
ON CONFLICT (product_id) DO UPDATE SET mode = 'follow', offset_pct = 0, min_price = NULL, max_price = NULL,
    pending_target = NULL, pending_since = NULL, updated_at = NOW();

COMMIT;
