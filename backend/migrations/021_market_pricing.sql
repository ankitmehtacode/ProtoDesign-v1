-- 021_market_pricing.sql
-- Market-linked printer pricing (backend/src/services/price.sync.js).
--
--   price_rules     one row per repriced product: how its price follows the market
--   price_listings  where to buy it: one row per trusted-source product page
--   price_changes   audit log of every proposed / applied price (one row per change,
--                   not per observation, so Neon's 0.5 GB cap is not eaten by history)
--
-- Additive only; nothing existing is altered. Apply as the table owner
-- (neondb_owner in the Neon SQL editor) BEFORE deploying the code that uses it.
--
-- Rollback (deploy the previous code first):
--   DROP TABLE price_changes, price_listings, price_rules;
-- Every applied price change records old_price, so before rolling back,
-- `SELECT product_id, old_price FROM price_changes WHERE status = 'applied'`
-- is the list of prices to restore by hand if that is wanted.

CREATE TABLE IF NOT EXISTS price_rules (
    product_id          UUID PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
    -- review: every change waits for an admin; auto: changes inside the step limit
    -- apply themselves (and only while PRICE_SYNC_AUTO_APPLY=true); off: ignored.
    mode                VARCHAR(10) NOT NULL DEFAULT 'review' CHECK (mode IN ('auto', 'review', 'off')),
    -- Our price vs the cheapest in-stock trusted price: 0 matches it, -1 undercuts by 1 %.
    offset_pct          NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (offset_pct BETWEEN -20 AND 50),
    -- Hard bounds on the price this job may set. max_price is the MRP: Indian
    -- law forbids selling above it. min_price protects margin (landed cost + margin).
    min_price           NUMERIC(10,2) CHECK (min_price IS NULL OR min_price > 0),
    max_price           NUMERIC(10,2) CHECK (max_price IS NULL OR max_price > 0),
    -- When NO trusted source has it in stock but we do, raise the last known market
    -- price by this much (never above max_price). 0 = never.
    scarcity_uplift_pct NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (scarcity_uplift_pct BETWEEN 0 AND 25),
    last_ref_price      NUMERIC(10,2),             -- last in-stock market reference
    pending_target      NUMERIC(10,2),             -- a change must be seen on two runs in a row
    pending_since       TIMESTAMPTZ,
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (min_price IS NULL OR max_price IS NULL OR min_price <= max_price)
);

CREATE TABLE IF NOT EXISTS price_listings (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    product_id      UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    source_key      VARCHAR(30) NOT NULL,          -- key in services/pricing/sources.js
    url             TEXT NOT NULL,
    variant_id      TEXT,                          -- Shopify variant when the page has several
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    last_price      NUMERIC(10,2),
    last_in_stock   BOOLEAN,
    last_title      TEXT,
    last_checked_at TIMESTAMPTZ,                   -- last SUCCESSFUL read; quotes expire from this
    last_attempt_at TIMESTAMPTZ,                   -- last try; orders the queue so a failing page cannot starve the rest
    last_error      TEXT,
    failures        INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (product_id, url)
);
CREATE INDEX IF NOT EXISTS idx_price_listings_product ON price_listings(product_id);

CREATE TABLE IF NOT EXISTS price_changes (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    product_id           UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    old_price            NUMERIC(10,2) NOT NULL,
    new_price            NUMERIC(10,2) NOT NULL,
    reference_price      NUMERIC(10,2),
    -- Denormalised: the history must still say where to buy after a listing is deleted.
    reference_source     TEXT,
    reference_url        TEXT,
    status               VARCHAR(12) NOT NULL CHECK (status IN ('applied', 'pending', 'rejected', 'reverted', 'superseded')),
    reason               TEXT NOT NULL,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    decided_at           TIMESTAMPTZ,
    decided_by           UUID
);
CREATE INDEX IF NOT EXISTS idx_price_changes_product ON price_changes(product_id, created_at DESC);
-- At most one open proposal per product, even if two runs overlap.
CREATE UNIQUE INDEX IF NOT EXISTS uq_price_changes_one_pending ON price_changes(product_id) WHERE status = 'pending';
