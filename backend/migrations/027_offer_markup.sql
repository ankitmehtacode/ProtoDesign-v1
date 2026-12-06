-- 027_offer_markup.sql
-- Printers on a seller's offer cannot be resold at the offer price: the seller
-- gives resellers no vendor discount on offer products, so the offer price is
-- our cost. price_rules.offer adds a flat margin on top of the cheapest seller
-- (engine.js offerMarkup and offerExtra: +3,000 under 60,000, +4,250 to 70,000, +5,500 and
-- +1,000 per further 10,000 above that (at most 8%), plus 500 or 1,000 for a deep offer), capped at
-- the regular price the sellers show, so it disappears when the offer ends.
-- Every other printer keeps following the cheapest in-stock seller unchanged.
--
-- Additive. Apply as the table owner BEFORE deploying the code.
-- Rollback (deploy the previous code first):  ALTER TABLE price_rules DROP COLUMN offer;
-- (the follow job then prices them at the seller's price again within 15 minutes).

ALTER TABLE price_rules ADD COLUMN IF NOT EXISTS offer boolean NOT NULL DEFAULT false;

-- The printers on offer on 2026-12-06 (owner-confirmed list); by exact name, follow rules only.
UPDATE price_rules r SET offer = true
  FROM products p
 WHERE p.id = r.product_id AND r.mode = 'follow'
   AND p.name IN (
     'Creality SPARKX i7 Combo 3D Printer with CFS Lite',
     'Creality Hi Combo 3D Printer',
     'Creality K2 SE 3D Printer',
     'Creality K2 SE Combo 3D Printer',
     'Creality Ender-3 V3 KE 3D Printer',
     'Creality Ender-3 V4 Combo 3D Printer with CFS',
     'Creality Ender 6 3D Printer',
     'ELEGOO Saturn 3 Ultra 12K Resin 3D Printer',
     'Snapmaker U1 3D Printer with 5 Free Filaments',
     'Bambu Lab A1 Mini Combo 3D Printer with 7 Free Filament Rolls',
     'Bambu Lab X1E 3D Printer'
   );

-- A name that does not match must fail loudly, not leave a printer on the offer price
-- (skipped on an empty database, such as the test one, where there is nothing to flag).
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM price_rules WHERE mode = 'follow') AND (SELECT count(*) FROM price_rules WHERE offer) <> 11 THEN
        RAISE EXCEPTION 'Expected 11 offer printers, flagged %', (SELECT count(*) FROM price_rules WHERE offer);
    END IF;
END $$;
