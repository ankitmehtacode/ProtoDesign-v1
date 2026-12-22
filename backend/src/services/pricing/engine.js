/**
 * The pricing decision, as a pure function: what to do with one product's
 * price given what trusted sources currently quote. No I/O, so every rule
 * below is covered by test/price.engine.test.mjs.
 *
 * Policy, in the order it is applied:
 *  1. Only FRESH quotes count (<= MAX_AGE). A page that stopped answering must
 *     not keep steering the price with a stale number.
 *  2. Only IN-STOCK quotes count. A price nobody can buy at is not a market
 *     price (Robocraze listed the A1 Mini at 21,499 while it was sold out).
 *  3. The reference is the cheapest in-stock quote -- unless, with 3+ quotes,
 *     it is under OUTLIER_RATIO of the median of the others, which looks like
 *     a mis-priced listing or a flash sale: it is skipped and flagged.
 *  4. target = reference x (1 + offset%), rounded to a rupee, clamped to the
 *     product's [min_price, max_price]. max_price is the MRP (selling above it
 *     is illegal in India).
 *  5. A change under DEADBAND is ignored: no churn, no rebuilds, no alert spam.
 *  6. A change over MAX_STEP is never automatic: an admin must approve it.
 *  7. Automatic changes need the same target on two runs within 24 h, so a
 *     one-off glitch or flash sale cannot move the price.
 *  8. If no trusted source has it in stock, we hold the price; optionally, when
 *     WE have stock, raise the last market price by scarcity_uplift_pct up to
 *     the MRP.
 *
 * 'follow' mode is for a printer we resell (decideFollow below): the trusted
 * sellers' pages are the truth for both price and availability.
 */

export const MAX_AGE_MS = 36 * 3600 * 1000;
export const DEADBAND_PCT = 1;
export const MAX_STEP_PCT = 10;
export const OUTLIER_RATIO = 0.7;
// A first matching reading only confirms a second one taken within this window.
export const CONFIRM_WINDOW_MS = 24 * 3600 * 1000;

const median = (nums) => {
    const s = [...nums].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

const pct = (from, to) => ((to - from) / from) * 100;
const close = (a, b) => Math.abs(a - b) <= Math.max(a, b) * (DEADBAND_PCT / 100);

/**
 * @typedef {{ listingId: string, source: string, url: string, price: number, inStock: boolean, checkedAt: Date|null }} Offer
 * @typedef {{ mode: 'auto'|'review'|'off', offsetPct: number, minPrice: number|null, maxPrice: number|null,
 *             scarcityUpliftPct: number, lastRefPrice: number|null }} Rule
 * @param {{ current: number, ourStock: number, rule: Rule, offers: Offer[], pending: { target: number, since: Date }|null, now: Date }} input
 * @returns {{ action: 'noop'|'apply'|'review'|'hold'|'wait', target: number|null, reference: Offer|null,
 *             reason: string, flags: string[], lastRefPrice: number|null }}
 */
export function decide({ current, ourStock, rule, offers, pending, now }) {
    if (rule.mode === 'follow') return decideFollow({ current, rule, offers, pending, now });
    const flags = [];
    const out = (action, reason, extra = {}) => ({
        action, reason, flags, target: null, reference: null, lastRefPrice: rule.lastRefPrice, ...extra,
    });

    if (rule.mode === 'off') return out('hold', 'rule_off');
    if (!(current > 0)) return out('hold', 'no_current_price');

    const fresh = offers.filter((o) => o.checkedAt && now - o.checkedAt <= MAX_AGE_MS && o.price > 0);
    if (fresh.length === 0) return out('hold', 'no_fresh_data');

    const available = fresh.filter((o) => o.inStock).sort((a, b) => a.price - b.price);
    let reference = null;
    let basis;

    if (available.length === 0) {
        if (ourStock > 0) flags.push('only_we_have_stock');
        const canUplift = rule.scarcityUpliftPct > 0 && ourStock > 0 && rule.maxPrice > 0 && rule.lastRefPrice > 0;
        if (!canUplift) return out('hold', 'market_out_of_stock');
        basis = rule.lastRefPrice * (1 + rule.scarcityUpliftPct / 100);
        flags.push('scarcity_uplift');
    } else {
        reference = available[0];
        if (available.length >= 3) {
            const others = median(available.slice(1).map((o) => o.price));
            if (reference.price < OUTLIER_RATIO * others) {
                flags.push('outlier_ignored');
                reference = available[1];
            }
        }
        basis = reference.price * (1 + rule.offsetPct / 100);
    }

    let target = Math.round(basis);
    // Limits round INWARD: rounding an MRP of 999.50 up to 1000 would break the law.
    if (rule.minPrice > 0 && target < rule.minPrice) { target = Math.ceil(rule.minPrice); flags.push('clamped_to_min'); }
    if (rule.maxPrice > 0 && target > rule.maxPrice) { target = Math.floor(rule.maxPrice); flags.push('clamped_to_max'); }

    const lastRefPrice = reference ? reference.price : rule.lastRefPrice;
    const result = (action, reason) => out(action, reason, { target, reference, lastRefPrice });

    // A price above the MRP is illegal: fix it now, past the deadband and the step limit.
    if (rule.maxPrice > 0 && current > rule.maxPrice) return result(rule.mode === 'review' ? 'review' : 'apply', 'above_mrp');

    const change = pct(current, target);
    // Below the minimum is a margin leak: skip the deadband so it is corrected.
    if (rule.minPrice > 0 && current < rule.minPrice && target > current) return result(rule.mode === 'review' || change > MAX_STEP_PCT ? 'review' : 'apply', 'below_minimum');
    if (Math.abs(change) < DEADBAND_PCT) return result('noop', 'within_deadband');
    if (Math.abs(change) > MAX_STEP_PCT) return result('review', 'exceeds_step');
    if (rule.mode === 'review') return result('review', 'review_mode');
    if (pending && now - pending.since <= CONFIRM_WINDOW_MS && close(pending.target, target)) return result('apply', 'confirmed');
    return result('wait', 'awaiting_confirmation');
}

// A seller's "in stock" older than this no longer counts, so we never sell on stock
// nobody has confirmed recently. Three 15-minute checks (45 min) when the sync runs every
// 15 minutes; the stack raises it (FOLLOW_MAX_AGE_MIN, template.yaml PriceSyncMaxAgeMin)
// to the cadence plus an hour when the sync runs less often, so ONE failed read does not
// pull a printer from sale for the whole gap. A bad value stops the function at start-up
// rather than quietly using another one.
export function followMaxAgeMs(raw) {
    if (raw === undefined || raw === '') return 45 * 60 * 1000;
    const minutes = Number(raw);
    if (!Number.isFinite(minutes) || minutes < 15 || minutes > 24 * 60) {
        throw new Error(`FOLLOW_MAX_AGE_MIN must be 15 to 1440 minutes, got "${raw}"`);
    }
    return minutes * 60 * 1000;
}
export const FOLLOW_MAX_AGE_MS = followMaxAgeMs(process.env.FOLLOW_MAX_AGE_MIN);

/**
 * 'follow': we resell what trusted sellers sell, at the cheapest in-stock
 * seller's price (one seller or several: WOL3D, Ideal3D, 3Idea, Robocraze).
 *  - No seller with it in stock means we cannot get it either: 'out_of_stock'.
 *  - A RISE applies on the next run, with no confirmation: an offer that ended
 *    must stop being sold at the offer price (an order taken at a price the
 *    supplier no longer charges is a loss or a broken promise).
 *  - A DROP up to MAX_STEP_PCT needs the same target on two runs, like 'auto';
 *    a bigger drop needs it for FOLLOW_BIG_DROP_SEEN_MS (three runs). No admin:
 *    the owner chose every change to apply on its own (2026-12-03).
 *  - rule.offer adds the offer markup on top (an offer is always below the MRP);
 *    a seller's price jumping 10% or more means the offer ended: no markup, and
 *    clearOffer asks the caller to switch the flag off.
 *  - min_price / max_price still bound the target when an admin sets them.
 * The offset applies as in 'auto' (0 = the supplier's price exactly).
 */
// A drop over MAX_STEP_PCT applies with no admin, but only once the same price
// has been read for this long: three 15-minute checks in a row, so a typo or a
// page glitch at the seller is corrected before it reaches our price.
export const FOLLOW_BIG_DROP_SEEN_MS = 25 * 60 * 1000;

// Offer printers (rule.offer): the seller's offer price is a promotion the
// seller's own supplier funds and we cannot buy below, so we add a flat margin
// on top of the cheapest seller. The owner's tiers (2026-12-18), by the seller's
// price: the margin steps up with the price and falls off as a share of it.
//  - Over 250,000 the owner gave no tier: it stays at the top one (+8,000).
//  - Plus 500 or 1,000 by how deep the offer is, measured against the regular
//    price the sellers show (offerExtra): a deep offer is the one most likely
//    to end, and leaves the most room under the regular price.
export const OFFER_MARKUP_TIERS = Object.freeze([
    { below: 30_000, rupees: 1_500 },
    { below: 50_000, rupees: 2_500 },
    { below: 80_000, rupees: 3_000 },
    { below: 125_000, rupees: 4_000 },
    { below: 200_000, rupees: 6_000 },
]);
export const OFFER_MARKUP_TOP_RUPEES = 8_000;
// The cheapest seller's price jumping this much (or more) above the last one we read means
// the offer is over (or the offer seller is sold out and the next one is at the regular price).
export const OFFER_ENDED_RISE_PCT = 10;
export const OFFER_EXTRA = [{ discount: 0.15, rupees: 1_000 }, { discount: 0.08, rupees: 500 }];

/** The base markup for an offer printer at this seller price. */
export function offerMarkup(price) {
    return OFFER_MARKUP_TIERS.find((t) => price < t.below)?.rupees ?? OFFER_MARKUP_TOP_RUPEES;
}

/** 500 or 1,000 more for an offer 8% or 15% (or more) below the regular price; 0 for a shallow one. */
export function offerExtra(discount) {
    return OFFER_EXTRA.find((t) => discount >= t.discount)?.rupees ?? 0;
}

export function decideFollow({ current, rule, offers, pending, now }) {
    const flags = [];
    const out = (action, reason, extra = {}) => ({
        action, reason, flags, target: null, reference: null, lastRefPrice: rule.lastRefPrice, ...extra,
    });
    if (!(current > 0)) return out('hold', 'no_current_price');

    if (offers.length === 0) return out('hold', 'no_listing');
    const fresh = offers.filter((o) => o.checkedAt && now - o.checkedAt <= FOLLOW_MAX_AGE_MS && o.price > 0);
    if (fresh.length === 0) {
        // Never read yet: wait for the first reading rather than pull the product.
        if (offers.every((o) => !o.checkedAt)) return out('hold', 'no_fresh_data');
        return out('out_of_stock', 'supplier_unreadable');
    }
    // Ties broken by seller name, so the same data always picks the same seller.
    const inStock = fresh.filter((o) => o.inStock)
        .sort((a, b) => a.price - b.price || String(a.source).localeCompare(String(b.source)) || String(a.listingId).localeCompare(String(b.listingId)));
    const reference = inStock[0];
    if (!reference) return out('out_of_stock', 'supplier_out_of_stock');
    // The struck "was" price: the cheapest sellers' own pre-sale price, only when
    // every seller at that price states the same one. Otherwise none.
    const tied = inStock.filter((o) => o.price === reference.price);
    const was = tied.every((o) => o.regularPrice > 0 && o.regularPrice === tied[0].regularPrice) ? tied[0].regularPrice : null;

    let target = Math.round(reference.price * (1 + rule.offsetPct / 100));
    let clearOffer = false;
    if (rule.offer) {
        // An offer price is always below the MRP, so a flagged printer needs no other evidence
        // to take its markup. What ends it is the offer ending: the seller's price jumps back
        // towards the regular price. Then no markup is added (it could pass the MRP, which is
        // illegal) and the flag is cleared, visibly, for the owner to set again on the next offer.
        const jumped = rule.lastRefPrice > 0 && reference.price >= rule.lastRefPrice * (1 + OFFER_ENDED_RISE_PCT / 100);
        if (jumped) {
            flags.push('offer_ended');
            clearOffer = true;
        } else {
            // Evidence of the regular price tightens the result; it is not required.
            //  - regular: a price a seller states as its own pre-sale price: the markup never passes it.
            //  - depth: how far below the best evidence (that, or the dearest in-stock seller) we are.
            const regular = Math.max(was ?? 0, ...fresh.map((o) => o.regularPrice ?? 0));
            const best = Math.max(regular, ...inStock.map((o) => o.price));
            const discount = best > reference.price ? (best - reference.price) / best : 0;
            let marked = target + offerMarkup(reference.price) + offerExtra(discount);
            if (regular > reference.price) marked = Math.min(marked, regular);
            if (marked > target) { target = marked; flags.push('offer_markup'); } else flags.push('offer_over');
        }
    }
    if (rule.minPrice > 0 && target < rule.minPrice) { target = Math.ceil(rule.minPrice); flags.push('clamped_to_min'); }
    if (rule.maxPrice > 0 && target > rule.maxPrice) { target = Math.floor(rule.maxPrice); flags.push('clamped_to_max'); }
    const result = (action, reason) => out(action, reason, { target, reference, wasPrice: was, lastRefPrice: reference.price, clearOffer });

    if (target === current) return result('noop', 'matches_supplier');
    const change = pct(current, target);
    // Every rise applies at once: selling below the seller's price is the loss this mode prevents.
    if (change > 0) return result('apply', 'supplier_rise');
    const seen = pending && pending.target === target && now - pending.since <= CONFIRM_WINDOW_MS ? now - pending.since : null;
    if (-change > MAX_STEP_PCT) {
        return seen !== null && seen >= FOLLOW_BIG_DROP_SEEN_MS ? result('apply', 'confirmed_large_drop') : result('wait', 'awaiting_confirmation');
    }
    if (seen !== null) return result('apply', 'confirmed');
    return result('wait', 'awaiting_confirmation');
}
