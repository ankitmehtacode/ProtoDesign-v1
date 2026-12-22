// The pricing decision rules (services/pricing/engine.js). Pure: no database, no network.
//
//   tsx --test test/price.engine.test.mjs

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decide, offerMarkup, offerExtra, MAX_AGE_MS, FOLLOW_MAX_AGE_MS, followMaxAgeMs } from '../src/services/pricing/engine.js';

const now = new Date('2026-12-01T10:00:00Z');
const ago = (ms) => new Date(now.getTime() - ms);

const offer = (price, o = {}) => ({
    listingId: `l-${price}`, source: o.source ?? 'Robocraze', url: `https://robocraze.com/products/x-${price}`,
    price, inStock: true, checkedAt: ago(60_000), ...o,
});
const rule = (o = {}) => ({ mode: 'auto', offsetPct: 0, minPrice: null, maxPrice: null, scarcityUpliftPct: 0, lastRefPrice: null, ...o });
const run = (o) => decide({ current: 25000, ourStock: 3, rule: rule(), offers: [], pending: null, now, ...o });

describe('market reference', () => {
    it('uses the cheapest IN-STOCK quote, ignoring a cheaper one nobody can buy', () => {
        const d = run({ offers: [offer(21499, { inStock: false }), offer(24000, { source: 'WOL3D' })], rule: rule({ mode: 'review' }) });
        assert.equal(d.target, 24000);
        assert.equal(d.reference.source, 'WOL3D');
    });

    it('ignores stale quotes entirely', () => {
        const d = run({ offers: [offer(20000, { checkedAt: ago(MAX_AGE_MS + 1000) })] });
        assert.deepEqual([d.action, d.reason], ['hold', 'no_fresh_data']);
    });

    it('holds when the market is out of stock, and flags that only we have it', () => {
        const d = run({ offers: [offer(20000, { inStock: false })] });
        assert.deepEqual([d.action, d.reason], ['hold', 'market_out_of_stock']);
        assert.ok(d.flags.includes('only_we_have_stock'));
    });

    it('skips a lone cheapest quote under 70% of the others\' median when there are 3+ quotes', () => {
        const d = run({
            current: 25000,
            offers: [offer(12000), offer(24000, { source: 'A' }), offer(24500, { source: 'B' })],
            rule: rule({ mode: 'review' }),
        });
        assert.ok(d.flags.includes('outlier_ignored'));
        assert.equal(d.target, 24000);
    });

    it('does not call it an outlier with only two quotes', () => {
        const d = run({ offers: [offer(12000), offer(24000, { source: 'A' })], rule: rule({ mode: 'review' }) });
        assert.ok(!d.flags.includes('outlier_ignored'));
        assert.equal(d.target, 12000);
    });
});

describe('target price', () => {
    it('applies the offset and rounds to a rupee', () => {
        const d = run({ offers: [offer(24999)], rule: rule({ mode: 'review', offsetPct: -1 }) });
        assert.equal(d.target, 24749); // 24999 * 0.99 = 24749.01
    });

    it('never goes below the minimum or above the MRP', () => {
        assert.equal(run({ offers: [offer(23000)], rule: rule({ mode: 'review', minPrice: 24000 }) }).target, 24000);
        const high = run({ current: 26000, offers: [offer(28000)], rule: rule({ mode: 'review', maxPrice: 26500 }) });
        assert.equal(high.target, 26500);
        assert.ok(high.flags.includes('clamped_to_max'));
    });
});

describe('when a change is allowed', () => {
    it('ignores moves under 1%', () => {
        assert.equal(run({ offers: [offer(25100)] }).action, 'noop');
    });

    it('sends a move over 10% to an admin even in auto mode', () => {
        const d = run({ offers: [offer(20000)] });
        assert.deepEqual([d.action, d.reason], ['review', 'exceeds_step']);
    });

    it('review mode queues every change', () => {
        assert.equal(run({ offers: [offer(24000)], rule: rule({ mode: 'review' }) }).action, 'review');
    });

    it('auto mode waits for the same target on a second run, then applies', () => {
        const offers = [offer(24000)];
        assert.equal(run({ offers }).action, 'wait');
        assert.equal(run({ offers, pending: { target: 24000, since: ago(3600_000) } }).action, 'apply');
        assert.equal(run({ offers, pending: { target: 24000, since: ago(3600_000) } }).reason, 'confirmed');
    });

    it('a different earlier target does not confirm', () => {
        assert.equal(run({ offers: [offer(24000)], pending: { target: 23000, since: ago(3600_000) } }).action, 'wait');
    });

    it('does nothing when the rule is off or the product has no price', () => {
        assert.equal(run({ offers: [offer(24000)], rule: rule({ mode: 'off' }) }).action, 'hold');
        assert.equal(run({ current: 0, offers: [offer(24000)] }).reason, 'no_current_price');
    });
});

describe('legal and margin fences', () => {
    it('rounds limits inward: an MRP of 999.50 never becomes 1000', () => {
        const d = run({ current: 990, offers: [offer(1200)], rule: rule({ mode: 'review', maxPrice: 999.5 }) });
        assert.equal(d.target, 999);
        assert.equal(run({ current: 990, offers: [offer(900)], rule: rule({ mode: 'review', minPrice: 950.2 }) }).target, 951);
    });

    it('fixes a price above a lowered MRP at once, past the deadband and step limit', () => {
        const d = run({ current: 26000, offers: [offer(25900)], rule: rule({ maxPrice: 20000 }) });
        assert.deepEqual([d.action, d.reason, d.target], ['apply', 'above_mrp', 20000]);
        assert.equal(run({ current: 26000, offers: [offer(25900)], rule: rule({ mode: 'review', maxPrice: 20000 }) }).action, 'review');
    });

    it('lifts a price that sits below the minimum even inside the deadband', () => {
        const d = run({ current: 24990, offers: [offer(24000)], rule: rule({ minPrice: 25000 }) });
        assert.deepEqual([d.action, d.target], ['apply', 25000]);
    });

    it('a first sighting older than 24 h cannot confirm', () => {
        const d = run({ offers: [offer(24000)], pending: { target: 24000, since: ago(25 * 3600_000) } });
        assert.equal(d.action, 'wait');
    });
});

describe('scarcity uplift', () => {
    const scarce = (o) => run({
        offers: [offer(24000, { inStock: false })], ourStock: 2,
        rule: rule({ mode: 'review', scarcityUpliftPct: 5, maxPrice: 27000, lastRefPrice: 24000 }), ...o,
    });

    it('raises the last market price when only we have stock, capped at the MRP', () => {
        const d = scarce({});
        assert.equal(d.target, 25200);
        assert.ok(d.flags.includes('scarcity_uplift'));
        assert.equal(scarce({ rule: rule({ mode: 'review', scarcityUpliftPct: 25, maxPrice: 25100, lastRefPrice: 24000 }) }).target, 25100);
    });

    it('does nothing without stock of our own, without an MRP, or with the uplift at 0', () => {
        assert.equal(scarce({ ourStock: 0 }).action, 'hold');
        assert.equal(scarce({ rule: rule({ mode: 'review', scarcityUpliftPct: 5, maxPrice: null, lastRefPrice: 24000 }) }).action, 'hold');
        assert.equal(scarce({ rule: rule({ mode: 'review', scarcityUpliftPct: 0, maxPrice: 27000, lastRefPrice: 24000 }) }).action, 'hold');
    });
});

describe("'follow' mode: resell at the supplier's price, only while they have it", () => {
    const follow = (o) => decide({ current: 26133, ourStock: 1, rule: rule({ mode: 'follow' }), offers: [], pending: null, now, ...o });
    const wol = (price, o = {}) => offer(price, { source: 'WOL3D', ...o });

    it('applies a rise on the first reading, however big: an ended offer must not keep selling', () => {
        const d = follow({ offers: [wol(30899)] });
        assert.deepEqual([d.action, d.reason, d.target], ['apply', 'supplier_rise', 30899]);
    });

    it('applies even a very large rise: the owner chose rises to apply on their own', () => {
        assert.deepEqual([follow({ offers: [wol(60000)] }).action], ['apply']);
    });

    it('needs two matching readings for a drop, and three for a drop over 10%, never an admin', () => {
        assert.equal(follow({ current: 30899, offers: [wol(29999)] }).action, 'wait');
        assert.equal(follow({ current: 30899, offers: [wol(29999)], pending: { target: 29999, since: ago(15 * 60_000) } }).action, 'apply');
        const big = (since) => follow({ current: 30899, offers: [wol(26133)], pending: since === null ? null : { target: 26133, since: ago(since) } });
        assert.deepEqual([big(null).action, big(15 * 60_000).action], ['wait', 'wait']);
        assert.deepEqual([big(30 * 60_000).action, big(30 * 60_000).reason], ['apply', 'confirmed_large_drop']);
        // A different price seen before does not count towards this one.
        assert.equal(follow({ current: 30899, offers: [wol(26133)], pending: { target: 25000, since: ago(60 * 60_000) } }).action, 'wait');
    });
    it('matches the supplier to the rupee: no deadband', () => {
        assert.equal(follow({ current: 30899, offers: [wol(30899)] }).action, 'noop');
        assert.equal(follow({ current: 30899, offers: [wol(30950)] }).action, 'apply');
    });

    it('goes out of stock with the supplier, and when no reading is younger than 45 minutes', () => {
        assert.deepEqual([follow({ offers: [wol(30899, { inStock: false })] }).action], ['out_of_stock']);
        const d = follow({ offers: [wol(30899, { checkedAt: ago(FOLLOW_MAX_AGE_MS + 1000) })] });
        assert.deepEqual([d.action, d.reason], ['out_of_stock', 'supplier_unreadable']);
    });

    it('waits for a first reading instead of pulling a newly linked printer', () => {
        assert.deepEqual([follow({ offers: [wol(30899, { checkedAt: null })] }).action], ['hold']);
        assert.deepEqual([follow({ offers: [] }).reason], ['no_listing']);
    });

    it('still respects an admin\'s minimum and MRP', () => {
        const d = decide({ current: 26133, ourStock: 1, rule: rule({ mode: 'follow', maxPrice: 29000 }), offers: [wol(30899)], pending: null, now });
        assert.deepEqual([d.target, d.flags], [29000, ['clamped_to_max']]);
    });

    it('picks the same seller among equal prices every time, and shows a "was" price only when they agree', () => {
        const a = { ...wol(50999), source: 'Ideal3D', listingId: 'b', regularPrice: 52999 };
        const b = { ...wol(50999), source: 'Robocraze', listingId: 'a', regularPrice: 78999 };
        const c = { ...wol(50999), source: '3Idea', listingId: 'c', regularPrice: null };
        const one = follow({ current: 50999, offers: [b, a, c] });
        const two = follow({ current: 50999, offers: [c, a, b] });
        assert.equal(one.reference.source, '3Idea');
        assert.equal(two.reference.source, '3Idea');
        assert.equal(one.wasPrice, null);
        assert.equal(follow({ current: 50999, offers: [a, { ...a, source: 'WOL3D', listingId: 'z' }] }).wasPrice, 52999);
        assert.equal(follow({ current: 50999, offers: [a, b] }).wasPrice, null);
    });

});

describe('offer printers (follow + offer)', () => {
    const f = (o = {}) => rule({ mode: 'follow', offer: true, ...o });
    const go = (offers, r = f(), current = 20000) => decide({ current, ourStock: 3, rule: r, offers, pending: null, now });
    const W = (price, o = {}) => offer(price, { source: 'WOL3D', ...o });

    it('uses the owner tiers by the seller price, boundaries going up', () => {
        const cases = [
            [21499, 1500], [29999, 1500], [30000, 2500], [49999, 2500], [50000, 3000], [79999, 3000],
            [80000, 4000], [124999, 4000], [125000, 6000], [199999, 6000], [200000, 8000], [249999, 8000],
            [250000, 8000], [737499, 8000], // no tier given above 250,000: the top one holds
        ];
        for (const [price, rupees] of cases) assert.equal(offerMarkup(price), rupees, `at ${price}`);
        const ladder = cases.map(([price]) => offerMarkup(price));
        assert.deepEqual(ladder, [...ladder].sort((x, y) => x - y)); // never falls as the price rises
    });

    it('adds 500 or 1,000 by how deep the offer is', () => {
        assert.equal(offerExtra(0), 0);
        assert.equal(offerExtra(0.0799), 0);
        assert.equal(offerExtra(0.08), 500);
        assert.equal(offerExtra(0.1499), 500);
        assert.equal(offerExtra(0.15), 1000);
        assert.equal(offerExtra(0.57), 1000);
    });

    it('adds the base and the deep-offer extra to the offer price, staying below the other sellers', () => {
        const d = go([W(38999), offer(38999, { source: '3Idea' }), offer(46989, { source: 'Robocraze' }), offer(46999, { source: 'Ideal3D' })]);
        assert.equal(d.target, 42499); // 38,999 + 2,500 + 1,000 (17% under the regular 46,999)
        assert.deepEqual(d.flags, ['offer_markup']);
        assert.equal(d.reference.price, 38999);
    });

    it('adds a shallow offer only the base', () => {
        const d = go([W(40000), offer(41000, { source: 'Ideal3D' })], f(), 40000);
        assert.equal(d.target, 42500); // only 2.4% under 41,000: the 2,500 base and no extra
    });

    it('scales over 80,000', () => {
        const d = go([W(101490, { regularPrice: 133000 })], f(), 101490);
        assert.equal(d.target, 106490); // 101,490 + 4,000 + 1,000 (24% under the regular 133,000)
    });

    it('never goes above the regular price a seller shows', () => {
        const d = go([W(34399, { regularPrice: 36000 })], f(), 34399);
        assert.equal(d.target, 36000);
    });

    it('needs no evidence of a regular price: an offer is below the MRP by definition', () => {
        const d = go([W(34399)], f({ lastRefPrice: 34399 }), 34399);
        assert.equal(d.target, 36899); // sole seller, no regular price shown: the 2,500 base, no deep-offer extra
        assert.deepEqual(d.flags, ['offer_markup']);
        assert.notEqual(d.clearOffer, true);
    });

    it('treats a 10% jump in the seller price as the offer ending: no markup, flag to be cleared', () => {
        const d = go([W(42999)], f({ lastRefPrice: 34399 }), 37399);
        assert.equal(d.target, 42999);
        assert.deepEqual(d.flags, ['offer_ended']);
        assert.equal(d.clearOffer, true);
        assert.equal(d.action, 'apply'); // a rise applies at once
        const small = go([W(36000)], f({ lastRefPrice: 34399 }), 37399); // +4.7%: still the offer
        assert.equal(small.target, 38500);
        assert.notEqual(small.clearOffer, true);
    });

    it('does not clear the flag when the offer printer is simply sold out', () => {
        const d = go([W(34399, { inStock: false })], f({ lastRefPrice: 34399 }), 37399);
        assert.equal(d.action, 'out_of_stock');
        assert.notEqual(d.clearOffer, true);
    });

    it('prices the 50,000 to 80,000 band too', () => {
        const d = go([W(65000), offer(80000, { source: 'Ideal3D' })], f(), 65000);
        assert.equal(d.target, 69000); // 65,000 + 3,000 + 1,000 (19% under 80,000)
    });

    it('leaves a printer without the offer flag at the cheapest seller, whatever the others show', () => {
        const d = go([W(38999), offer(46999, { source: 'Ideal3D' })], f({ offer: false }), 38999);
        assert.equal(d.target, 38999);
        assert.deepEqual(d.flags, []);
    });

    it('still honours the MRP ceiling and the sold-out rule', () => {
        const capped = go([W(38999), offer(46999, { source: 'Ideal3D' })], f({ maxPrice: 40000 }));
        assert.equal(capped.target, 40000);
        assert.ok(capped.flags.includes('clamped_to_max'));
        const out = go([W(38999, { inStock: false })]);
        assert.equal(out.action, 'out_of_stock');
    });
});

describe('followMaxAgeMs', () => {
    it('defaults to 45 minutes and reads the stack setting in minutes', () => {
        assert.equal(followMaxAgeMs(undefined), 45 * 60 * 1000);
        assert.equal(followMaxAgeMs(''), 45 * 60 * 1000);
        assert.equal(followMaxAgeMs('420'), 420 * 60 * 1000);
    });
    it('refuses a value that would silently change what counts as current', () => {
        for (const bad of ['abc', '5', '0', '-30', '99999', 'NaN']) assert.throws(() => followMaxAgeMs(bad), /FOLLOW_MAX_AGE_MIN/);
    });
});
