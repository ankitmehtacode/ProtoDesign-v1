-- 023_orders_delete_grant.sql
-- The app role could read, insert and update orders but not delete them, so the
-- admin "Delete order" button (order.service.js deleteOrder) failed with
-- "permission denied for table orders". The code only deletes orders that never
-- became a sale; this grants the one privilege it needs.
--
-- Apply as the table owner (neondb_owner in the Neon SQL editor). Takes effect
-- at once, no deploy needed. Rows that reference an order (order_items, message
-- links) are removed by their ON DELETE CASCADE, which runs with their owner's
-- rights, so they need no grant.
--
-- Rollback:
--   REVOKE DELETE ON orders FROM protodesign_user;

-- The app role exists in production only; skip quietly elsewhere (tests, local).
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'protodesign_user') THEN
        GRANT DELETE ON orders TO protodesign_user;
    END IF;
END $$;
