-- 028_new_year_offer_flags.sql
-- The Christmas / New Year sales that started on 19 Dec 2026 (Hydrotech 3D Chennai and Ideal3D
-- from 12:00, WOL3D from 19-20 Dec) put these printers on the sellers' offer. The offer price
-- is our cost, so each is flagged `offer`: the follow job then prices it at the cheapest in-stock
-- seller plus the offer markup (engine.js offerMarkup, the owner's tiers of 2026-12-18), capped at
-- the regular price, and the flag switches itself off when the sellers' price jumps back.
--
-- Additive: sets a boolean on follow rules only, by exact name (as 027 did).
-- Apply as the table owner. Rollback:  UPDATE price_rules SET offer = false WHERE product_id IN
-- (SELECT id FROM products WHERE trim(name) IN (<the names below>));  the follow job then prices
-- them at the seller's price again within 15 minutes.

DO $$
DECLARE
    wanted text[] := ARRAY[
     'Bambu Lab A1 Mini 3D Printer',
     'Bambu Lab A1 Mini Combo 3D Printer',
     'Bambu Lab A1 3D Printer',
     'Bambu Lab A1 Combo 3D Printer with AMS lite',
     'Bambu Lab A2L 3D Printer',
     'Bambu Lab A2L Combo 3D Printer with AMS lite',
     'Bambu Lab P1S 3D Printer',
     'Bambu Lab P1S Combo 3d Printer',
     'Bambu Lab P2S 3D Printer',
     'Bambu Lab P2S Combo 3D Printer with AMS 2 Pro',
     'Bambu Lab X2D 3D Printer',
     'Bambu Lab X2D Combo 3D Printer with AMS 2 Pro',
     'Bambu Lab H2S 3D Printer (Without AMS)',
     'Bambu lab H2S AMS combo 3D printer',
     'Bambu Lab H2D 3D Printer (Without AMS)',
     'Bambu Lab H2D Combo 3D Printer with AMS 2 Pro',
     'Bambu Lab H2C-AMS-Combo 3D Printer',
     'Creality SPARKX i7 Combo 3D Printer with CFS Lite',
     'Creality SPARKX i7 3D Printer with CFS Nano',
     'Creality K2 SE 3D Printer',
     'Creality K2 SE Combo 3D Printer',
     'Creality K1 Max 3D Printer',
     'Creality K1C 3D Printer',
     'Creality Ender-3 V3 KE 3D Printer',
     'Creality Ender-3 V4 Combo 3D Printer with CFS',
     'Creality K2 Pro Combo 3D Printer',
     'Anycubic Photon Mono M7 Pro Resin 3D Printer',
     'Anycubic Photon Mono M7 Max Resin 3D Printer'
    ];
    missing text[];
BEGIN
    UPDATE price_rules r SET offer = true
      FROM products p
     WHERE p.id = r.product_id AND r.mode = 'follow' AND trim(p.name) = ANY (wanted);

    -- A name that is not a follow printer must fail loudly, not leave one on the offer price.
    SELECT array_agg(w) INTO missing FROM unnest(wanted) w
     WHERE NOT EXISTS (SELECT 1 FROM products p JOIN price_rules r ON r.product_id = p.id
                        WHERE trim(p.name) = w AND r.mode = 'follow' AND r.offer);
    IF missing IS NOT NULL THEN
        RAISE EXCEPTION 'Not flagged (missing, or not follow mode): %', missing;
    END IF;
END $$;
