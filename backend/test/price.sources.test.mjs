// Trusted-source allowlist and adapters (services/pricing/sources.js). The
// fixtures mirror real responses captured 2026-12-01 from each storefront.
//
//   tsx --test test/price.sources.test.mjs

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ListingError, fetchOffer, fetchWooBatch, parseJsonLd, parseListingUrl, parseShopify, parseWoo, SOURCES, WOO_BATCH_SIZE } from '../src/services/pricing/sources.js';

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
            { price: 21499, regularPrice: null, inStock: false, title: 'Bambu Lab A1 Mini 3D Printer' });
        // compare_at_price is set freely by Shopify stores, so it never becomes our "was" price.
        assert.equal(parseShopify(product([{ id: 1, price: 2149900, compare_at_price: 7899900, available: true }]), null).regularPrice, null);
    });

    it('counts a page titled as a pre-order as out of stock, on every platform', () => {
        const pre = { title: 'Bambu Lab P3CC 3D Printer (PRE ORDER)', variants: [{ id: 1, price: 9999900, available: true }] };
        assert.equal(parseShopify(pre, null).inStock, false);
        assert.equal(parseJsonLd(`<script type="application/ld+json">{"@type":"Product","name":"X Pre-Order","offers":{"price":"1","priceCurrency":"INR","availability":"https://schema.org/InStock"}}</script>`).inStock, false);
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
        assert.deepEqual(parseWoo([item()], 'bambu-x'), { price: 23499, regularPrice: null, inStock: true, title: 'Bambu X' });
    });

    it('reports the pre-sale price only when the product is on sale', () => {
        const onSale = item({ prices: { price: '33299', regular_price: '39999', currency_code: 'INR', currency_minor_unit: 0 } });
        assert.equal(parseWoo([onSale], 'bambu-x').regularPrice, 39999);
        const notOnSale = item({ prices: { price: '33299', regular_price: '33299', currency_code: 'INR', currency_minor_unit: 0 } });
        assert.equal(parseWoo([notOnSale], 'bambu-x').regularPrice, null);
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

describe('fetchWooBatch', () => {
    const product = (slug, price, inStock = true) => ({ slug, name: slug, type: 'simple', is_in_stock: inStock, is_purchasable: true,
        prices: { price: String(price), currency_code: 'INR', currency_minor_unit: 0 } });
    const listing = (id, slug, host = 'wol3d.com') => ({ id, url: `https://${host}/product/${slug}/` });

    it('reads every listing in one request, and reports a missing one per listing', async () => {
        const urls = [];
        const fetchImpl = async (url) => { urls.push(String(url)); return new Response(JSON.stringify([product('a', 100), product('b', 200, false)])); };
        const res = await fetchWooBatch('wol3d', [listing('1', 'a'), listing('2', 'b'), listing('3', 'gone')], fetchImpl);
        assert.deepEqual(urls, ['https://wol3d.com/wp-json/wc/store/v1/products?slug=a,b,gone&per_page=100']);
        assert.deepEqual([res.get('1').price, res.get('2').inStock, res.get('3').ok], [100, false, false]);
        assert.match(res.get('3').error, /not found/);
    });

    it('splits into requests of at most 100, per host, and never asks an untrusted host', async () => {
        const urls = [];
        const fetchImpl = async (url) => { urls.push(String(url)); return new Response('[]'); };
        const many = Array.from({ length: WOO_BATCH_SIZE + 1 }, (_, i) => listing(String(i), `p${i}`));
        const res = await fetchWooBatch('wol3d', [...many, listing('w', 'x', 'www.wol3d.com'), listing('evil', 'x', 'evil.example')], fetchImpl);
        assert.equal(urls.length, 3);
        assert.ok(urls.every((u) => u.startsWith('https://wol3d.com/') || u.startsWith('https://www.wol3d.com/')));
        assert.equal(res.get('evil').ok, false);
    });

    it('marks every listing of a failed request as failed', async () => {
        const res = await fetchWooBatch('wol3d', [listing('1', 'a'), listing('2', 'b')], async () => new Response('x', { status: 403 }));
        assert.deepEqual([...res.values()].map((r) => r.ok), [false, false]);
        assert.match(res.get('1').error, /403/);
    });
});

describe('parseJsonLd (3Idea)', () => {
    // Shape and quirks of www.3idea.in product pages, 2026-12-03: a raw line
    // break inside a JSON string, and a second LocalBusiness record.
    const page = ({ price = '204999.00', availability = 'https://schema.org/InStock', currency = 'INR', extra = '' } = {}) => `<html><head>
<script type="application/ld+json">{
  "@context": "https://schema.org/", "@type": "Product", "name": "Bambu Lab H2D 3D Printer",
  "description": "Dual nozzle
  printer",
  "offers": { "@type": "Offer", "priceCurrency": "${currency}", "price": "${price}", "availability": "${availability}" }
}</script>
<script type="application/ld+json">{ "@context": "https://schema.org", "@type": "LocalBusiness", "name": "3Idea" }</script>${extra}
</head><body>MRP : ₹299,999.00</body></html>`;

    it('reads the selling price and availability, tolerating raw line breaks', () => {
        assert.deepEqual(parseJsonLd(page()), { price: 204999, regularPrice: null, inStock: true, title: 'Bambu Lab H2D 3D Printer' });
        assert.equal(parseJsonLd(page({ availability: 'https://schema.org/OutOfStock' })).inStock, false);
        assert.equal(parseJsonLd(page({ availability: 'https://schema.org/PreOrder' })).inStock, false);
    });

    it('refuses pages it cannot read unambiguously', () => {
        assert.throws(() => parseJsonLd('<html></html>'), /no product data/);
        assert.throws(() => parseJsonLd(page({ currency: 'USD' })), /INR/);
        assert.throws(() => parseJsonLd(page({ price: '0' })), /usable price/);
        const two = page({ extra: '<script type="application/ld+json">{"@type":"Product","name":"x","offers":{"price":"1","priceCurrency":"INR"}}</script>' });
        assert.throws(() => parseJsonLd(two), /several products/);
    });

    it('accepts only 3Idea product-detail links', () => {
        assert.deepEqual(parseListingUrl('https://www.3idea.in/product-detail/bambu-lab-h2d-3d-printer'), {
            sourceKey: 'threeidea', handle: 'bambu-lab-h2d-3d-printer', variantId: null, url: 'https://www.3idea.in/product-detail/bambu-lab-h2d-3d-printer' });
        assert.throws(() => parseListingUrl('https://www.3idea.in/brand/bambulab'), /product-detail/);
    });

    it('fetches the page itself, without following redirects', async () => {
        let asked;
        const res = await fetchOffer({ source_key: 'threeidea', url: 'https://www.3idea.in/product-detail/bambu-lab-h2d-3d-printer' },
            async (url, init) => { asked = [String(url), init.redirect]; return new Response(page()); });
        assert.deepEqual(asked, ['https://www.3idea.in/product-detail/bambu-lab-h2d-3d-printer', 'manual']);
        assert.equal(res.price, 204999);
    });
});

describe('migration 024 seller links', () => {
    const sql = readFileSync(new URL('../migrations/024_follow_sellers.sql', import.meta.url), 'utf8');
    const links = [...sql.matchAll(/^\s+\('([0-9a-f-]{36})', '([a-z0-9]+)', '([^']+)', (NULL|'\d+'), '((?:[^']|'')+)'\)/gm)];

    it('every link passes the allowlist check the job applies, under its own source', () => {
        assert.equal(links.length, 144);
        for (const [, , sourceKey, url, variant] of links) {
            const parsed = parseListingUrl(url);
            assert.equal(parsed.sourceKey, sourceKey, url);
            assert.equal(parsed.url, url, 'stored in canonical form');
            assert.ok(SOURCES[sourceKey]);
            if (variant !== 'NULL') assert.equal(SOURCES[sourceKey].adapter, 'shopify');
        }
    });

    it('seeds every link with the product name it was checked under', () => {
        for (const m of links) assert.ok(m[5].length > 3, m[3]);
    });

    it('links each product to a seller at most once', () => {
        const pairs = links.map(([, id, source]) => `${id} ${source}`);
        assert.equal(new Set(pairs).size, pairs.length);
    });
});
