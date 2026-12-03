-- 025_pricing_grants.sql
-- The price sync (price.sync.js) and Admin → Pricing run as the app role, but
-- the pricing tables were created by neondb_owner (021, 024) with no grant, so
-- the first live run failed with "permission denied for table price_changes".
-- This grants exactly what the code does with each table:
--   price_rules     read, create (admin sets a rule), update
--   price_listings  read, create, update, delete (admin removes a link)
--   price_changes   read, create, update (approve/reject/revert), delete (180-day prune)
-- The 024 backup tables get nothing: only the owner needs them, for rollback.
--
-- Apply as the table owner (neondb_owner in the Neon SQL editor). Takes effect
-- at once, no deploy needed.
--
-- Rollback:
--   REVOKE ALL ON price_rules, price_listings, price_changes FROM protodesign_user;

-- The app role exists in production only; skip quietly elsewhere (tests, local).
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'protodesign_user') THEN
        GRANT SELECT, INSERT, UPDATE ON price_rules TO protodesign_user;
        GRANT SELECT, INSERT, UPDATE, DELETE ON price_listings TO protodesign_user;
        GRANT SELECT, INSERT, UPDATE, DELETE ON price_changes TO protodesign_user;
    END IF;
END
$$;
