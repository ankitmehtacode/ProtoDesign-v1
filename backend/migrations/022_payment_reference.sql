-- 022_payment_reference.sql
-- The IMPS / bank-transfer reference (UTR) a customer enters after paying, so
-- an admin can find that exact credit in the bank statement. Set by
-- order.service.js recordPaymentReference; one reference can back one order.
--
-- Apply as the table owner (neondb_owner in the Neon SQL editor) BEFORE
-- deploying the code that writes these columns.
--
-- Additive only. Rollback (deploy the previous code first):
--   DROP INDEX IF EXISTS uq_orders_payment_reference;
--   ALTER TABLE orders DROP COLUMN IF EXISTS payment_reference, DROP COLUMN IF EXISTS payment_reference_at;

ALTER TABLE orders
    ADD COLUMN IF NOT EXISTS payment_reference VARCHAR(30),
    ADD COLUMN IF NOT EXISTS payment_reference_at TIMESTAMPTZ;

-- The same bank credit cannot pay two orders.
CREATE UNIQUE INDEX IF NOT EXISTS uq_orders_payment_reference ON orders (payment_reference) WHERE payment_reference IS NOT NULL;
