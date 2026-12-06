/**
 * Admin API for market-linked pricing (services/price.sync.js). Every route is
 * admin-only. The admin dashboard's Pricing section is its only client.
 */

import express from 'express';
import db from '../config/database.js';
import authMiddleware from '../middleware/auth.js';
import isAdmin from '../middleware/isAdmin.js';
import { isUuid } from '../services/order.service.js';
import { requestSiteRebuild } from '../services/site.rebuild.js';
import { SOURCES, ListingError, parseListingUrl } from '../services/pricing/sources.js';
import { decide } from '../services/pricing/engine.js';
import { applyPrice, refreshListing, runPriceSync, PENDING_MAX_AGE_MS } from '../services/price.sync.js';

const router = express.Router();
router.use(authMiddleware, isAdmin);

const num = (v) => (v === null || v === undefined ? null : Number(v));
const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const handle = (fn) => async (req, res, next) => {
    try { await fn(req, res); } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        if (err instanceof ListingError) return res.status(422).json({ error: err.message });
        next(err);
    }
};
const needUuid = (value, what) => { if (!isUuid(value)) throw bad(`${what} not found`, 404); };

/** A bounded optional number: null when blank, a 400 when present but out of range. */
const bounded = (value, name, { min, max, allowNull = true }) => {
    if (value === null || value === undefined || value === '') {
        if (allowNull) return null;
        throw bad(`${name} is required`);
    }
    const n = Number(value);
    if (!Number.isFinite(n) || n < min || n > max) throw bad(`${name} must be between ${min} and ${max}`);
    return n;
};

const CATEGORY = '3d_printer';

router.get('/overview', handle(async (req, res) => {
    const now = new Date();
    const [products, listings, pending, recent] = await Promise.all([
        db.any(`SELECT p.id, p.name, p.slug, p.price, p.compare_at_price, p.stock,
                       r.mode, r.offset_pct, r.min_price, r.max_price, r.scarcity_uplift_pct, r.offer, r.last_ref_price, r.pending_target, r.pending_since
                  FROM products p LEFT JOIN price_rules r ON r.product_id = p.id
                 WHERE p.category = $1 AND NOT COALESCE(p.is_archived, false) ORDER BY p.name`, [CATEGORY]),
        db.any(`SELECT l.* FROM price_listings l JOIN products p ON p.id = l.product_id WHERE p.category = $1`, [CATEGORY]),
        db.any(`SELECT * FROM price_changes WHERE status = 'pending' ORDER BY created_at DESC`),
        db.any(`SELECT * FROM price_changes WHERE status <> 'pending' ORDER BY created_at DESC LIMIT 40`),
    ]);

    const rows = products.map((p) => {
        const mine = listings.filter((l) => l.product_id === p.id).map((l) => ({
            id: l.id, source_key: l.source_key, source: SOURCES[l.source_key]?.name ?? l.source_key, url: l.url,
            enabled: l.enabled, price: num(l.last_price), in_stock: l.last_in_stock, title: l.last_title,
            checked_at: l.last_checked_at, error: l.last_error, failures: l.failures,
        }));
        const rule = p.mode ? {
            mode: p.mode, offset_pct: num(p.offset_pct), min_price: num(p.min_price), max_price: num(p.max_price),
            scarcity_uplift_pct: num(p.scarcity_uplift_pct), offer: p.offer === true,
        } : null;

        // What the algorithm would do right now, so the admin sees the reasoning, not just a number.
        let preview = null;
        if (rule) {
            const d = decide({
                current: num(p.price), ourStock: p.stock ?? 0, now,
                rule: { mode: rule.mode, offsetPct: rule.offset_pct, minPrice: rule.min_price, maxPrice: rule.max_price,
                        scarcityUpliftPct: rule.scarcity_uplift_pct, offer: rule.offer, lastRefPrice: num(p.last_ref_price) },
                offers: mine.filter((l) => l.enabled && l.price).map((l) => ({
                    listingId: l.id, source: l.source, url: l.url, price: l.price, inStock: l.in_stock === true, checkedAt: l.checked_at,
                })),
                pending: p.pending_target ? { target: num(p.pending_target), since: p.pending_since ?? new Date(0) } : null,
            });
            preview = { action: d.action, target: d.target, reason: d.reason, flags: d.flags,
                        reference: d.reference && { source: d.reference.source, url: d.reference.url, price: d.reference.price } };
        }
        return { id: p.id, name: p.name, slug: p.slug, price: num(p.price), compare_at_price: num(p.compare_at_price), stock: p.stock,
                 rule, listings: mine, preview };
    });

    res.json({
        auto_apply: process.env.PRICE_SYNC_AUTO_APPLY === 'true',
        sources: Object.entries(SOURCES).map(([key, s]) => ({ key, name: s.name, note: s.note, hosts: s.hosts })),
        products: rows,
        pending,
        recent,
    });
}));

router.put('/rules/:productId', handle(async (req, res) => {
    needUuid(req.params.productId, 'Product');
    const b = req.body ?? {};
    if (!['follow', 'auto', 'review', 'off'].includes(b.mode)) throw bad('mode must be follow, auto, review or off');
    const offset = bounded(b.offset_pct ?? 0, 'Offset %', { min: -20, max: 50, allowNull: false });
    const min = bounded(b.min_price, 'Minimum price', { min: 1, max: 99_999_999 });
    const max = bounded(b.max_price, 'Maximum price (MRP)', { min: 1, max: 99_999_999 });
    if (min !== null && max !== null && min > max) throw bad('Minimum price cannot exceed the maximum');
    if (b.offer !== undefined && typeof b.offer !== 'boolean') throw bad('offer must be true or false');
    if (b.offer === true && b.mode !== 'follow') throw bad('The offer markup only applies in follow mode');
    const uplift = bounded(b.scarcity_uplift_pct ?? 0, 'Scarcity uplift %', { min: 0, max: 25, allowNull: false });
    // Unattended repricing must be fenced on both sides: the MRP is legal, the minimum is margin.
    if (b.mode === 'auto' && (max === null || min === null)) throw bad('Auto mode needs both a minimum price and a maximum price (MRP)');
    if (uplift > 0 && max === null) throw bad('Scarcity uplift needs a maximum price (the MRP) as its ceiling');

    const product = await db.oneOrNone('SELECT id FROM products WHERE id = $1 AND category = $2', [req.params.productId, CATEGORY]);
    if (!product) throw bad('Printer not found', 404);
    await db.tx(async (t) => {
    // Rules changed: open proposals were computed under the old ones.
    await t.none(`UPDATE price_changes SET status = 'superseded', decided_at = NOW() WHERE product_id = $1 AND status = 'pending'`, [req.params.productId]);
    await t.none(
        `INSERT INTO price_rules (product_id, mode, offset_pct, min_price, max_price, scarcity_uplift_pct, offer)
         VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, false))
         ON CONFLICT (product_id) DO UPDATE SET mode = $2, offset_pct = $3, min_price = $4, max_price = $5,
             scarcity_uplift_pct = $6, offer = COALESCE($7, price_rules.offer), pending_target = NULL, pending_since = NULL, updated_at = NOW()`,
        [req.params.productId, b.mode, offset, min, max, uplift, b.offer ?? null]);
    });
    res.json({ ok: true });
}));

router.post('/listings', handle(async (req, res) => {
    const { product_id: productId, url } = req.body ?? {};
    needUuid(productId, 'Product');
    const parsed = parseListingUrl(url);
    const product = await db.oneOrNone('SELECT id FROM products WHERE id = $1 AND category = $2', [productId, CATEGORY]);
    if (!product) throw bad('Printer not found', 404);

    const listing = await db.tx(async (t) => {
        // New products start in review mode: nothing changes a price until an admin opts in.
        await t.none(`INSERT INTO price_rules (product_id) VALUES ($1) ON CONFLICT DO NOTHING`, [productId]);
        return t.oneOrNone(
            `INSERT INTO price_listings (product_id, source_key, url, variant_id) VALUES ($1, $2, $3, $4)
             ON CONFLICT (product_id, url) DO NOTHING RETURNING *`,
            [productId, parsed.sourceKey, parsed.url, parsed.variantId]);
    });
    if (!listing) throw bad('That link is already attached to this product', 409);

    // Read it now so the admin sees the title and price the link resolves to and can catch a wrong mapping.
    const read = await refreshListing(listing);
    res.status(201).json({ id: listing.id, read });
}));

router.post('/listings/:id/refresh', handle(async (req, res) => {
    needUuid(req.params.id, 'Listing');
    const listing = await db.oneOrNone('SELECT * FROM price_listings WHERE id = $1', [req.params.id]);
    if (!listing) throw bad('Listing not found', 404);
    res.json(await refreshListing(listing));
}));

router.patch('/listings/:id', handle(async (req, res) => {
    needUuid(req.params.id, 'Listing');
    if (typeof req.body?.enabled !== 'boolean') throw bad('enabled must be true or false');
    const r = await db.result('UPDATE price_listings SET enabled = $2 WHERE id = $1', [req.params.id, req.body.enabled]);
    if (r.rowCount === 0) throw bad('Listing not found', 404);
    res.json({ ok: true });
}));

router.delete('/listings/:id', handle(async (req, res) => {
    needUuid(req.params.id, 'Listing');
    const r = await db.result('DELETE FROM price_listings WHERE id = $1', [req.params.id]);
    if (r.rowCount === 0) throw bad('Listing not found', 404);
    res.json({ ok: true });
}));

const loadChange = async (id, status) => {
    needUuid(id, 'Change');
    const change = await db.oneOrNone(
        `SELECT c.*, p.slug FROM price_changes c JOIN products p ON p.id = c.product_id WHERE c.id = $1`, [id]);
    if (!change) throw bad('Change not found', 404);
    if (change.status !== status) throw bad(`This change is already ${change.status}`, 409);
    return change;
};

router.post('/changes/:id/approve', handle(async (req, res) => {
    const change = await loadChange(req.params.id, 'pending');
    if (Date.now() - new Date(change.created_at).getTime() > PENDING_MAX_AGE_MS) {
        throw bad('This proposal is more than 3 days old and the market has likely moved. Run a price check for a fresh one.', 409);
    }
    // The rule may have been tightened since this was proposed; the MRP is a legal limit.
    const rule = await db.oneOrNone('SELECT mode, min_price, max_price FROM price_rules WHERE product_id = $1', [change.product_id]);
    const to = Number(change.new_price);
    if (!rule || rule.mode === 'off') throw bad('This printer\'s rule is off. Turn it on, or set the price in Products.', 409);
    if ((rule.max_price !== null && to > Number(rule.max_price)) || (rule.min_price !== null && to < Number(rule.min_price))) {
        throw bad('This price is outside the rule\'s minimum/maximum. Reject it and run a price check.', 409);
    }
    const ok = await db.tx((t) => applyPrice(t, {
        productId: change.product_id, expectedOld: change.old_price, newPrice: change.new_price,
        changeId: change.id, decidedBy: req.userId,
    }));
    if (!ok) throw bad('The price was changed after this was proposed. Run a price check for a fresh proposal.', 409);
    await requestSiteRebuild('price_approved', { paths: [`/product/${change.slug}`] });
    res.json({ ok: true });
}));

router.post('/changes/:id/reject', handle(async (req, res) => {
    const change = await loadChange(req.params.id, 'pending');
    await db.none(`UPDATE price_changes SET status = 'rejected', decided_at = NOW(), decided_by = $2 WHERE id = $1`, [change.id, req.userId]);
    res.json({ ok: true });
}));

// Undo an applied change. The rule drops to review mode: an admin who reverts the
// algorithm disagrees with it, so it must ask before moving this price again.
router.post('/changes/:id/revert', handle(async (req, res) => {
    const change = await loadChange(req.params.id, 'applied');
    await db.tx(async (t) => {
        const row = await t.oneOrNone(
            `UPDATE products SET price = $1, updated_at = NOW() WHERE id = $2 AND price = $3 RETURNING id`,
            [change.old_price, change.product_id, change.new_price]);
        if (!row) throw bad('The price has been changed since; edit it in Products instead.', 409);
        await t.none(`UPDATE price_changes SET status = 'reverted', decided_at = NOW(), decided_by = $2 WHERE id = $1`, [change.id, req.userId]);
        await t.none(`UPDATE price_rules SET mode = 'review', pending_target = NULL, pending_since = NULL, updated_at = NOW() WHERE product_id = $1`, [change.product_id]);
    });
    await requestSiteRebuild('price_reverted', { paths: [`/product/${change.slug}`] });
    res.json({ ok: true, mode: 'review' });
}));

// One check at a time: each run reads a slice of listings at one request a second per site.
let running = false;
router.post('/run', handle(async (req, res) => {
    if (running) throw bad('A price check is already running', 409);
    running = true;
    const deadline = Date.now() + 20_000;
    try {
        res.json(await runPriceSync({ remainingMs: () => deadline - Date.now() }));
    } finally {
        running = false;
    }
}));

export default router;
