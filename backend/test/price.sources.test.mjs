// Trusted-source allowlist and adapters (services/pricing/sources.js). The
// fixtures mirror real responses captured 2026-12-01 from each storefront.
//
//   tsx --test test/price.sources.test.mjs

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ListingError, fetchOffer, parseListingUrl, parseShopify, parseWoo } from '../src/services/pricing/sources.js';

describe('parseListingUrl', () => {
    it('accepts product pages on trusted hosts and normalises them', () => {
        assert.deepEqual(parseListingUrl('https://www.robocraze.com/products/Bambu-Lab-A1-Mini-3D-Printer?utm=x&variant=47556843897056'),
            { sourceKey: 'robocraze', handle: 'bambu-lab-a1-mini-3d-printer', variantId: '47556843897056', url: 'https://www.robocraze.com/products/bambu-lab-a1-mini-3d-printer' });
        assert.equal(parseListingUrl('https://wol3d.com/product/a1-mini-with-4-pla-filaments/').url, 'https://wol3d.com/product/a1-mini-with-4-pla-filaments/');
    });

    for (const [why, url] of [
        ['plain http', 'http://robocraze.com/products/x'],
        ['an untrusted host', 'https://example.com/products/x'],
        ['a look-alike host', 'https://robocraze.com.evil.io/products/x'],
        ['a subdomain not on the list', 'https://evil.robocraze.com/products/x'],
        ['credentials in the URL', 'https://user:pw@robocraze.com/products/x'],
        ['a custom port', 'https://robocraze.com:8443/products/x'],
        ['a non-product path', 'https://robocraze.com/collections/printers'],
        ['path traversal', 'https://robocraze.com/products/../admin'],
        ['a private address', 'https://127.0.0.1/products/x'],
        ['junk', 'not a url'],
    ]) {
        it(`rejects ${why}`, () => assert.throws(() => parseListingUrl(url), ListingError));
    }
});

describe('parseShopify', () => {
    const product = (variants) => ({ title: 'Bambu Lab A1 Mini 3D Printer', variants });

    it('converts paise to rupees and reads availability', () => {
        assert.deepEqual(parseShopify(product([{ id: 1, price: 2149900, available: false }]), null),
            { price: 21499, inStock: false, title: 'Bambu Lab A1 Mini 3D Printer' });
    });

    it('needs an explicit variant when there are several', () => {
        const two = product([{ id: 1, price: 100000, available: true }, { id: 2, price: 200000, available: true }]);
        assert.throws(() => parseShopify(two, null), /several options/);
        assert.equal(parseShopify(two, '2').price, 2000);
        assert.throws(() => parseShopify(two, '3'), /no longer exists/);
    });

    it('refuses a zero or missing price', () => {
        assert.throws(() => parseShopify(product([{ id: 1, price: 0, available: true }]), null), /usable price/);
    });
});

describe('parseWoo', () => {
    const item = (o = {}) => ({
        slug: 'bambu-x', name: 'Bambu X', type: 'simple', is_in_stock: true, is_purchasable: true,
        prices: { price: '23499', currency_code: 'INR', currency_minor_unit: 0 }, ...o,
    });

    it('reads a simple product', () => {
        assert.deepEqual(parseWoo([item()], 'bambu-x'), { price: 23499, inStock: true, title: 'Bambu X' });
    });

    it('decodes the HTML entities WooCommerce puts in names', () => {
        assert.equal(parseWoo([item({ name: 'Fan &#8211; A1 &amp; A1 Mini &#x2013; 5&nbsp;V' })], 'bambu-x').title, 'Fan \u2013 A1 & A1 Mini \u2013 5 V');
    });

    it('honours the currency minor unit', () => {
        assert.equal(parseWoo([item({ prices: { price: '2349900', currency_code: 'INR', currency_minor_unit: 2 } })], 'bambu-x').price, 23499);
    });

    it('refuses variable products, whose top-level price is one variation\'s', () => {
        assert.throws(() => parseWoo([item({ type: 'variable' })], 'bambu-x'), /variable/);
    });

    it('refuses other currencies, a missing slug match, and out-of-stock reads as unavailable', () => {
        assert.throws(() => parseWoo([item({ prices: { price: '100', currency_code: 'USD', currency_minor_unit: 0 } })], 'bambu-x'), /INR/);
        assert.throws(() => parseWoo([item({ slug: 'other' })], 'bambu-x'), /not found/);
        assert.equal(parseWoo([item({ is_in_stock: false })], 'bambu-x').inStock, false);
    });
});

describe('fetchOffer', () => {
    const reply = (status, body, headers = {}) => async (url, init) => {
        reply.last = { url, init };
        return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
    };

    it('asks Shopify for the .js feed and never follows redirects', async () => {
        const f = reply(200, { title: 'T', variants: [{ id: 1, price: 2149900, available: true }] });
        const offer = await fetchOffer({ source_key: 'robocraze', url: 'https://robocraze.com/products/bambu-lab-a1-mini-3d-printer' }, f);
        assert.equal(offer.price, 21499);
        assert.equal(reply.last.url, 'https://robocraze.com/products/bambu-lab-a1-mini-3d-printer.js');
        assert.equal(reply.last.init.redirect, 'manual');
    });

    it('asks WooCommerce for the product by slug', async () => {
        const f = reply(200, [{ slug: 's', name: 'S', type: 'simple', is_in_stock: true, is_purchasable: true,
            prices: { price: '1000', currency_code: 'INR', currency_minor_unit: 0 } }]);
        await fetchOffer({ source_key: 'wol3d', url: 'https://wol3d.com/product/s/' }, f);
        assert.equal(reply.last.url, 'https://wol3d.com/wp-json/wc/store/v1/products?slug=s');
    });

    it('turns redirects, bot walls and non-JSON into readable errors', async () => {
        const listing = { source_key: 'robocraze', url: 'https://robocraze.com/products/x' };
        await assert.rejects(fetchOffer(listing, reply(302, '', { location: 'https://evil.io/' })), /moved/);
        await assert.rejects(fetchOffer(listing, reply(403, 'no')), /Blocked/);
        await assert.rejects(fetchOffer(listing, reply(404, 'no')), /no longer exists/);
        await assert.rejects(fetchOffer(listing, reply(200, '<html>')), /did not return JSON/);
    });

    it('re-checks the stored URL, so a poisoned row cannot reach an untrusted host', async () => {
        let called = false;
        await assert.rejects(fetchOffer({ source_key: 'robocraze', url: 'https://169.254.169.254/products/x' }, async () => { called = true; }), ListingError);
        await assert.rejects(fetchOffer({ source_key: 'gone', url: 'https://robocraze.com/products/x' }, async () => { called = true; }), /no longer trusted/);
        assert.equal(called, false);
    });
});
