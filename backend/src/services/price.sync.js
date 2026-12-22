/**
 * Market-linked printer pricing. On PriceSyncCadence, an EventBridge-scheduled
 * invoke of the API function (infra/template.yaml, PriceSyncSchedule)
 * dispatched in app.ts on PRICE_SYNC_EVENT_SOURCE:
 *
 *   1. read the trusted-seller listings (WooCommerce sellers in one batched
 *      request; others a page a second per site, stalest first, within 90 s)
 *   2. for each product touched, decide() what its price should be
 *      (rules and reasoning: services/pricing/engine.js)
 *   3. apply it, or queue it for an admin, and record why in price_changes
 *
 * Safety properties, each enforced below:
 *  - Dry run by default: nothing changes a price unless PRICE_SYNC_AUTO_APPLY
 *    is 'true' AND the product's rule is 'auto' or 'follow'. Otherwise changes are queued.
 *  - A price is only written if it still equals what the decision was based on
 *    (an admin edit made meanwhile wins; the run skips and logs it).
 *  - Every applied change keeps old_price, so any change can be reverted.
 *  - The stored list price is what changes. Festival discounts are applied at
 *    read time (festival.js) and keep working untouched.
 *  - One host is never hit faster than once a second.
 */

import db from '../config/database.js';
import { requestSiteRebuild } from './site.rebuild.js';
import { refreshCatalogueSnapshot } from './catalogue.snapshot.js';
import { fetchOffer, fetchWooBatch, SOURCES } from './pricing/sources.js';
import { decide } from './pricing/engine.js';
import { notifyAdmin } from './telegram.service.js';

export const PRICE_SYNC_EVENT_SOURCE = 'protodesign.price-sync';

const HOST_SPACING_MS = 1000;
// Page-at-a-time reads stop here, leaving time for evaluation and the site
// rebuild (KEEP_FOR_REBUILD_MS); more than the 8 s request timeout.
const STOP_WHEN_REMAINING_MS = 25_000;
// Per page-at-a-time source per run: ~46 3Idea pages at one a second (from each
// request's start) is ~60 s of the price-sync Lambda's 120 s.
const MAX_LISTINGS_PER_RUN = 60;
// Consecutive failed reads before an admin is told (30 minutes at one run per 15, 12 hours
// at one per 6 h): before a seller's last reading expires (FOLLOW_MAX_AGE_MS).
const FAILURE_ALERT_AT = 2;
// The site rebuild request (site.rebuild.js) may take up to 12 s; it must fit
// in what is left of the Lambda's time, or the new prices never reach the prerendered pages.
const KEEP_FOR_REBUILD_MS = 13_000;
const HISTORY_KEEP_DAYS = 180;
// A queued change was computed from market data of that day; approving it long
// after would apply a stale number.
export const PENDING_MAX_AGE_MS = 72 * 3600 * 1000;

const log = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v) => (v === null || v === undefined ? null : Number(v));

/**
 * Sets a product's price if it still equals `expectedOld`, and records it.
 * @returns {Promise<boolean>} false when the price changed underneath us
 */
export async function applyPrice(t, { productId, expectedOld, newPrice, reference, reason, changeId = null, decidedBy = null }) {
    const row = await t.oneOrNone(
        `UPDATE products SET price = $1, updated_at = NOW() WHERE id = $2 AND price = $3 RETURNING slug`,
        [newPrice, productId, expectedOld]);
    if (!row) return false;
    await t.none(`UPDATE price_changes SET status = 'superseded', decided_at = NOW()
                  WHERE product_id = $1 AND status = 'pending' AND id IS DISTINCT FROM $2::uuid`, [productId, changeId]);
    if (changeId) {
        await t.none(`UPDATE price_changes SET status = 'applied', decided_at = NOW(), decided_by = $2 WHERE id = $1 AND status = 'pending'`, [changeId, decidedBy]);
    } else {
        await t.none(
            `INSERT INTO price_changes (product_id, old_price, new_price, reference_price, reference_source, reference_url, status, reason, decided_at)
             VALUES ($1, $2, $3, $4, $5, $6, 'applied', $7, NOW())`,
            [productId, expectedOld, newPrice, reference?.price ?? null, reference?.source ?? null, reference?.url ?? null, reason]);
    }
    await t.none(`UPDATE price_rules SET pending_target = NULL, pending_since = NULL, updated_at = NOW() WHERE product_id = $1`, [productId]);
    return true;
}

const titleWords = (t) => [...new Set(String(t ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean))].sort().join(' ');

/** Stores the outcome of reading one listing. Never throws past a database error. */
async function recordOutcome(listing, res) {
    // A seller reusing a page for another product (Ideal3D retitles copied pages)
    // must not reprice ours: the link stops counting until an admin re-adds it.
    if (res.ok && listing.last_title && titleWords(res.title) !== titleWords(listing.last_title)) {
        res = { ok: false, error: `Product name changed from "${listing.last_title}" to "${res.title}"; check the link, then remove and re-add it` };
    }
    if (res.ok) {
        await db.none(
            `UPDATE price_listings SET last_price = $2, last_in_stock = $3, last_title = $4, last_regular_price = $5,
                    last_checked_at = NOW(), last_attempt_at = NOW(), last_error = NULL, failures = 0 WHERE id = $1`,
            [listing.id, res.price, res.inStock, res.title, res.regularPrice ?? null]);
        return { res, failing: null };
    }
    const message = String(res.error ?? 'unknown error').slice(0, 300);
    const row = await db.oneOrNone(
        `UPDATE price_listings SET last_attempt_at = NOW(), last_error = $2, failures = failures + 1
         WHERE id = $1 RETURNING failures`, [listing.id, message]);
    const alerting = row?.failures === FAILURE_ALERT_AT;
    log(alerting ? 'price_listing_failing' : 'price_listing_failed',
        { listingId: listing.id, source: listing.source_key, error: message, failures: row?.failures });
    return { res, failing: alerting ? { url: listing.url, error: message } : null };
}

/** Reads one listing and stores the outcome. Never throws: failure is recorded on the row and logged. */
export async function refreshListing(listing, fetchImpl) {
    let res;
    try {
        res = { ok: true, ...(await fetchOffer(listing, fetchImpl)) };
    } catch (err) {
        res = { ok: false, error: String(err.message ?? err) };
    }
    const outcome = await recordOutcome(listing, res);
    return { ...outcome.res, failing: outcome.failing };
}

/**
 * Refreshes listings of active rules. A WooCommerce source is read in one
 * batched request per 100 listings, so all of them are fresh every run. Other
 * sources are read one page at a time, paced per host, stalest first, within
 * the time budget.
 */
async function refreshStale(fetchImpl, remainingMs, spacingMs) {
    const listings = await db.any(
        `SELECT l.* FROM price_listings l
           JOIN price_rules r ON r.product_id = l.product_id AND r.mode <> 'off'
           JOIN products p ON p.id = l.product_id AND NOT COALESCE(p.is_archived, false)
          WHERE l.enabled
          ORDER BY l.last_attempt_at ASC NULLS FIRST`);

    const bySource = new Map();
    for (const l of listings) bySource.set(l.source_key, [...(bySource.get(l.source_key) ?? []), l]);
    const touched = new Set();
    const stats = { read: 0, failed: 0, failing: [] };
    const count = (res, failing) => { if (res.ok) stats.read++; else stats.failed++; if (failing) stats.failing.push(failing); };

    await Promise.all([...bySource.entries()].map(async ([sourceKey, group]) => {
        const source = SOURCES[sourceKey];
        if (!source) return;
        if (source.adapter === 'woocommerce') {
            const results = await fetchWooBatch(sourceKey, group, fetchImpl);
            for (const listing of group) {
                const res = results.get(listing.id) ?? { ok: false, error: 'not read' };
                const outcome = await recordOutcome(listing, res);
                count(outcome.res, outcome.failing);
                touched.add(listing.product_id);
            }
            return;
        }
        for (const listing of group.slice(0, MAX_LISTINGS_PER_RUN)) {
            if (remainingMs() < STOP_WHEN_REMAINING_MS) return;
            const started = Date.now();
            const res = await refreshListing(listing, fetchImpl);
            count(res, res.failing);
            touched.add(listing.product_id);
            // One request a second, counted from each request's start.
            await sleep(Math.max(0, spacingMs - (Date.now() - started)));
        }
    }));
    // Shuffled, so a run cut short by the time budget does not starve the same printers every time.
    const order = [...touched].sort(() => Math.random() - 0.5);
    return { touched: order, ...stats };
}

/**
 * 'follow' rules: the supplier's availability is ours. Sold out there -> stock 0
 * here, with what we had kept in price_rules.held_stock; back in stock there ->
 * held_stock added back. Stock that reappears during a hold (a cancelled order
 * hands its units back) joins the hold instead of going on sale. An admin's
 * stock edit clears the hold (products.routes.js), so their figure is the one held next.
 * Locks products before price_rules, the order every other writer uses.
 * @returns {Promise<boolean>} whether the product's stock changed
 */
async function followStock(productId, supplierInStock) {
    return db.tx(async (t) => {
        const p = await t.oneOrNone(`SELECT stock FROM products WHERE id = $1 FOR UPDATE`, [productId]);
        const r = p && await t.oneOrNone(`SELECT held_stock FROM price_rules WHERE product_id = $1 FOR UPDATE`, [productId]);
        if (!r) return false;
        if (!supplierInStock) {
            if (!(p.stock > 0)) return false;
            const held = (r.held_stock ?? 0) + p.stock;
            await t.none(`UPDATE price_rules SET held_stock = $2, updated_at = NOW() WHERE product_id = $1`, [productId, held]);
            await t.none(`UPDATE products SET stock = 0, updated_at = NOW() WHERE id = $1`, [productId]);
            log('price_follow_out_of_stock', { productId, heldStock: held });
            return true;
        }
        return releaseHeld(t, productId, r.held_stock);
    });
}

/** Gives held stock back. The caller holds the products and price_rules row locks. */
async function releaseHeld(t, productId, heldStock) {
    if (heldStock === null) return false;
    await t.none(`UPDATE price_rules SET held_stock = NULL, updated_at = NOW() WHERE product_id = $1`, [productId]);
    await t.none(`UPDATE products SET stock = COALESCE(stock, 0) + $2, updated_at = NOW() WHERE id = $1`, [productId, heldStock]);
    log('price_follow_back_in_stock', { productId, restoredStock: heldStock });
    return true;
}

/**
 * A hold only makes sense while the product follows a seller. One left by a
 * rule changed to another mode, a revert, or an unlinked listing is given back here.
 * @returns {Promise<string[]>} slugs whose stock came back
 */
async function releaseOrphanedHolds() {
    const rows = await db.any(
        `SELECT r.product_id FROM price_rules r
          WHERE r.held_stock IS NOT NULL
            AND (r.mode <> 'follow'
                 OR NOT EXISTS (SELECT 1 FROM price_listings l WHERE l.product_id = r.product_id AND l.enabled))`);
    const slugs = [];
    for (const { product_id: productId } of rows) {
        const slug = await db.tx(async (t) => {
            const p = await t.oneOrNone(`SELECT slug FROM products WHERE id = $1 FOR UPDATE`, [productId]);
            const r = await t.oneOrNone(`SELECT held_stock, mode FROM price_rules WHERE product_id = $1 FOR UPDATE`, [productId]);
            return p && r && await releaseHeld(t, productId, r.held_stock) ? p.slug : null;
        });
        if (slug) slugs.push(slug);
    }
    return slugs;
}

/** 'follow' rules: the struck "was" price is the supplier's own pre-sale price, or none. */
async function followCompareAt(productId, regularPrice, target) {
    const was = regularPrice && target && regularPrice > target ? Math.round(regularPrice) : null;
    const row = await db.oneOrNone(
        `UPDATE products SET compare_at_price = $2, updated_at = NOW()
          WHERE id = $1 AND compare_at_price IS DISTINCT FROM $2::numeric RETURNING id`, [productId, was]);
    return Boolean(row);
}

async function evaluateProduct(productId, { autoApply, now }) {
    const product = await db.oneOrNone(
        `SELECT p.id, p.name, p.slug, p.price, p.stock, r.mode, r.offset_pct, r.min_price, r.max_price,
                r.scarcity_uplift_pct, r.offer, r.last_ref_price, r.pending_target, r.pending_since
           FROM products p JOIN price_rules r ON r.product_id = p.id
          WHERE p.id = $1 AND NOT COALESCE(p.is_archived, false)`, [productId]);
    if (!product || product.mode === 'off') return { action: 'skip' };

    const listings = await db.any(
        `SELECT l.id, l.source_key, l.url, l.last_price, l.last_regular_price, l.last_in_stock, l.last_checked_at
           FROM price_listings l WHERE l.product_id = $1 AND l.enabled ORDER BY l.source_key, l.id`, [productId]);

    const offers = listings.map((l) => ({
        listingId: l.id, source: SOURCES[l.source_key]?.name ?? l.source_key, url: l.url,
        price: num(l.last_price) ?? 0, regularPrice: num(l.last_regular_price), inStock: l.last_in_stock === true, checkedAt: l.last_checked_at,
    }));
    const rule = {
        mode: product.mode, offsetPct: num(product.offset_pct), minPrice: num(product.min_price), maxPrice: num(product.max_price),
        scarcityUpliftPct: num(product.scarcity_uplift_pct), offer: product.offer === true, lastRefPrice: num(product.last_ref_price),
    };
    const current = num(product.price);
    const d = decide({
        current, ourStock: product.stock ?? 0, rule, offers, now,
        pending: product.pending_target ? { target: num(product.pending_target), since: product.pending_since ?? new Date(0) } : null,
    });

    const detail = [d.reason, ...d.flags].join(', ');
    log('price_decision', { productId, name: product.name, current, target: d.target, action: d.action, detail });

    if (d.lastRefPrice !== rule.lastRefPrice) {
        await db.none(`UPDATE price_rules SET last_ref_price = $2, updated_at = NOW() WHERE product_id = $1`, [productId, d.lastRefPrice]);
    }

    if (d.clearOffer) {
        // The seller's price jumped back: the offer is over. Say so in the log and switch the markup off.
        await db.none(`UPDATE price_rules SET offer = false, updated_at = NOW() WHERE product_id = $1`, [productId]);
        log('price_offer_ended', { productId, name: product.name, reference: d.reference?.price, before: rule.lastRefPrice });
        await notifyAdmin(`Offer over: ${product.name} went from ${rule.lastRefPrice} to ${d.reference?.price} at the seller, so the offer markup is switched off. `
            + `Tick "On offer" again in Admin → Pricing for the next offer.`);
    }

    // 'follow': availability and the "was" price come from the supplier too.
    const follow = rule.mode === 'follow' && autoApply;
    let pageChanged = false;
    if (follow && d.action === 'out_of_stock') pageChanged = await followStock(productId, false);
    if (follow && d.reference && await followCompareAt(productId, d.wasPrice, d.target)) pageChanged = true;
    // Back on sale only once our price is no lower than the seller's: a rise is applied first, below.
    if (follow && d.reference && !(d.target > current) && await followStock(productId, true)) pageChanged = true;
    const slugIfChanged = pageChanged ? product.slug : null;

    if (d.action === 'out_of_stock') {
        await db.none(`UPDATE price_rules SET pending_target = NULL, pending_since = NULL WHERE product_id = $1 AND pending_target IS NOT NULL`, [productId]);
        return { action: 'hold', reason: d.reason, slug: slugIfChanged };
    }

    if (d.action === 'wait') {
        // pending_since is when this target was FIRST seen: kept while it holds,
        // so a confirmation can require it over several runs.
        await db.none(
            `UPDATE price_rules SET pending_target = $2,
                    pending_since = CASE WHEN pending_target IS DISTINCT FROM $2::numeric THEN $3 ELSE pending_since END,
                    updated_at = NOW() WHERE product_id = $1`,
            [productId, d.target, now]);
        return { action: 'wait', slug: slugIfChanged };
    }

    if (d.action === 'noop') {
        await db.tx(async (t) => {
            await t.none(`UPDATE price_rules SET pending_target = NULL, pending_since = NULL WHERE product_id = $1`, [productId]);
            // The market came back to our price: a queued change no longer applies.
            await t.none(`UPDATE price_changes SET status = 'superseded', decided_at = NOW() WHERE product_id = $1 AND status = 'pending'`, [productId]);
        });
        return { action: 'noop', slug: slugIfChanged };
    }

    if (d.action === 'hold') {
        // No usable market reading: an earlier "first sighting" must not confirm later.
        await db.none(`UPDATE price_rules SET pending_target = NULL, pending_since = NULL WHERE product_id = $1 AND pending_target IS NOT NULL`, [productId]);
        return { action: 'hold', reason: d.reason, slug: slugIfChanged };
    }

    const reference = d.reference;
    if (d.action === 'apply' && autoApply) {
        const ok = await db.tx((t) => applyPrice(t, { productId, expectedOld: current, newPrice: d.target, reference, reason: detail }));
        if (!ok) { log('price_changed_concurrently', { productId }); return { action: 'skip', slug: slugIfChanged }; }
        if (follow) await followStock(productId, true);
        return { action: 'applied', slug: product.slug };
    }

    // 'review', or an 'apply' while the global switch is still off (dry run).
    const why = d.action === 'apply' ? `${detail}, dry_run` : detail;
    const existing = await db.oneOrNone(
        `SELECT id, new_price FROM price_changes WHERE product_id = $1 AND status = 'pending'`, [productId]);
    if (existing && Number(existing.new_price) === d.target) return { action: 'queued', slug: slugIfChanged };
    // An admin said no to exactly this price: do not ask again for 3 days.
    const rejected = await db.oneOrNone(
        `SELECT 1 FROM price_changes WHERE product_id = $1 AND status = 'rejected' AND new_price = $2
            AND decided_at > NOW() - make_interval(secs => $3)`, [productId, d.target, PENDING_MAX_AGE_MS / 1000]);
    if (rejected) return { action: 'skip', slug: slugIfChanged };
    try {
        await db.tx(async (t) => {
            await t.none(`UPDATE price_changes SET status = 'superseded', decided_at = NOW() WHERE product_id = $1 AND status = 'pending'`, [productId]);
            await t.none(
                `INSERT INTO price_changes (product_id, old_price, new_price, reference_price, reference_source, reference_url, status, reason)
                 VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7)`,
                [productId, current, d.target, reference?.price ?? null, reference?.source ?? null, reference?.url ?? null, why]);
        });
    } catch (err) {
        // An overlapping run queued it first (one pending row per product is enforced by an index).
        if (err.code !== '23505') throw err;
    }
    return { action: 'queued', slug: slugIfChanged };
}

export async function runPriceSync({
    fetchImpl = globalThis.fetch,
    remainingMs = () => Infinity,
    now = new Date(),
    autoApply = process.env.PRICE_SYNC_AUTO_APPLY === 'true',
    hostSpacingMs = HOST_SPACING_MS,
} = {}) {
    const summary = { read: 0, failed: 0, applied: 0, queued: 0, waiting: 0, held: 0, unchanged: 0 };
    const appliedSlugs = [];
    try {
        const refreshed = await refreshStale(fetchImpl, remainingMs, hostSpacingMs);
        summary.read = refreshed.read;
        summary.failed = refreshed.failed;
        if (refreshed.failing.length > 0) {
            const [first] = refreshed.failing;
            await notifyAdmin(`Price sync: ${refreshed.failing.length} seller page(s) could not be read ${FAILURE_ALERT_AT} times in a row `
                + `(${first.url}: ${first.error}). A seller's stock stops counting 45 minutes after its last reading.`);
        }
        appliedSlugs.push(...await releaseOrphanedHolds());

        for (const productId of refreshed.touched) {
            if (remainingMs() < KEEP_FOR_REBUILD_MS) break;
            const res = await evaluateProduct(productId, { autoApply, now });
            if (res.slug) appliedSlugs.push(res.slug);
            if (res.action === 'applied') summary.applied++;
            else if (res.action === 'queued') summary.queued++;
            else if (res.action === 'wait') summary.waiting++;
            else if (res.action === 'hold') summary.held++;
            else summary.unchanged++;
        }

        // Keeps the audit log inside Neon's storage cap.
        await db.none(`DELETE FROM price_changes WHERE created_at < NOW() - make_interval(days => $1) AND status <> 'pending'`, [HISTORY_KEEP_DAYS]);

        log('price_sync_done', { ...summary, autoApply });
        return summary;
    } catch (err) {
        log('price_sync_failed', { error: err.message });
        throw err;
    } finally {
        // Prerendered pages and the Merchant Center feed must agree with the new prices.
        if (appliedSlugs.length > 0) {
            // Also rewrites the catalogue snapshot (site.rebuild.js).
            await requestSiteRebuild('price_sync', { fetchImpl, paths: appliedSlugs.map((s) => `/product/${s}`) });
        } else {
            // Nothing changed, but the snapshot must never be older than the sync interval:
            // this run keeps it current for the next several hours.
            await refreshCatalogueSnapshot(db, 'price_sync_tick');
        }
    }
}
