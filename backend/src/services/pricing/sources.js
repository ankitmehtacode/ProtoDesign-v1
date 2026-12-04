/**
 * Trusted price sources and the adapters that read them.
 *
 * "Trusted" is an allowlist in code, not data: adding a source is a reviewed
 * change, and no admin account (or leaked token) can make the server fetch an
 * arbitrary host. Each source is read through its storefront's own public,
 * structured product data -- a JSON feed, or the schema.org Product record a
 * page publishes for search engines -- never by scraping visible page text,
 * which breaks silently and can return a struck-through MRP as the price.
 *
 * What is deliberately NOT here, and why:
 *  - Amazon / Flipkart: marketplaces whose terms forbid automated price reads,
 *    and whose "price" is a rotating third-party seller.
 *  - robu.in: answers automated clients with a 403 bot wall. We do not route
 *    around a site's refusal; its prices can still be entered by hand.
 * The one exception is a source marked `relay`: the seller agreed to be read
 * and only their firewall refuses our server, so a refused request is retried
 * through relay.js.
 * Adding a source: one entry below + an adapter if its platform is new, then a
 * fixture test in test/price.sources.test.mjs.
 *
 * Every listed price is rupees INCLUDING GST, the same basis as products.price.
 */

import { RelayError, relayConfigured, relayGetText } from './relay.js';

const REQUEST_TIMEOUT_MS = 8000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
// Identifies us as a bot without naming the business; no contact details.
const USER_AGENT = 'Mozilla/5.0 (compatible; PriceCheck/1.0)';

export const SOURCES = {
    robocraze: {
        name: 'Robocraze',
        hosts: ['robocraze.com', 'www.robocraze.com'],
        adapter: 'shopify',
        note: 'Indian electronics retailer (Shopify feed).',
    },
    wol3d: {
        name: 'WOL3D',
        hosts: ['wol3d.com', 'www.wol3d.com'],
        adapter: 'woocommerce',
        // Cloudflare refuses AWS addresses (403); WOL3D let us read their prices
        // whichever way works (owner, 2026-12-04). See relay.js.
        relay: true,
        note: 'Bambu Lab reseller in India (WooCommerce Store API).',
    },
    ideal3d: {
        name: 'Ideal3D',
        hosts: ['ideal3d.in', 'www.ideal3d.in'],
        adapter: 'shopify',
        note: 'Bambu Lab authorised dealer in India (Shopify feed).',
    },
    threeidea: {
        name: '3Idea',
        hosts: ['www.3idea.in', '3idea.in'],
        adapter: 'jsonld',
        // Checked 2026-12-03 on 30 printer pages: the schema.org price is the
        // selling price (not the MRP) and its availability matched the page's
        // own "Out of stock" label every time.
        note: 'Mumbai 3D printer retailer (schema.org product data on each page).',
    },
};

export class ListingError extends Error {
    /** @param {string} message @param {{ blocked?: boolean }} [opts] blocked: the site refused us (403/429), so a `relay` source may retry. */
    constructor(message, { blocked = false } = {}) { super(message); this.blocked = blocked; }
}

/**
 * Validates an admin-supplied product URL against the allowlist.
 * @returns {{ sourceKey: string, handle: string, variantId: string|null, url: string }}
 */
export function parseListingUrl(raw) {
    let u;
    try { u = new URL(String(raw).trim()); } catch { throw new ListingError('That is not a valid URL'); }
    if (u.protocol !== 'https:') throw new ListingError('Only https links are allowed');
    if (u.username || u.password || u.port) throw new ListingError('Links with credentials or ports are not allowed');

    const host = u.hostname.toLowerCase();
    const sourceKey = Object.keys(SOURCES).find((k) => SOURCES[k].hosts.includes(host));
    if (!sourceKey) {
        throw new ListingError(`${host} is not a trusted source. Trusted: ${Object.values(SOURCES).map((s) => s.name).join(', ')}`);
    }

    const { adapter } = SOURCES[sourceKey];
    const path = u.pathname.replace(/\/+$/, '');
    if (adapter === 'shopify') {
        const m = path.match(/^\/products\/([a-z0-9][a-z0-9-]*)$/i);
        if (!m) throw new ListingError('Use the product page link (…/products/<name>)');
        const variantId = /^\d{5,20}$/.test(u.searchParams.get('variant') ?? '') ? u.searchParams.get('variant') : null;
        return { sourceKey, handle: m[1].toLowerCase(), variantId, url: `https://${host}/products/${m[1].toLowerCase()}` };
    }
    if (adapter === 'jsonld') {
        const m = path.match(/^\/product-detail\/([a-z0-9][a-z0-9-]*)$/i);
        if (!m) throw new ListingError('Use the product page link (…/product-detail/<name>)');
        return { sourceKey, handle: m[1].toLowerCase(), variantId: null, url: `https://${host}/product-detail/${m[1].toLowerCase()}` };
    }
    const m = path.match(/^\/product\/([a-z0-9][a-z0-9-]*)$/i);
    if (!m) throw new ListingError('Use the product page link (…/product/<name>)');
    return { sourceKey, handle: m[1].toLowerCase(), variantId: null, url: `https://${host}/product/${m[1].toLowerCase()}/` };
}

/** GET a page's text, under the same rules as getJson. */
async function getText(fetchImpl, url) {
    const res = await fetchImpl(url, {
        headers: { 'user-agent': USER_AGENT, accept: 'text/html' },
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400) throw new ListingError('The page has moved; update its link');
    if (res.status === 404) throw new ListingError('The page no longer exists');
    if (res.status === 403 || res.status === 429) throw new ListingError(`Blocked by the site (HTTP ${res.status})`, { blocked: true });
    if (!res.ok) throw new ListingError(`The site answered HTTP ${res.status}`);
    const text = await res.text();
    if (text.length > MAX_BODY_BYTES) throw new ListingError('Response too large');
    return text;
}

const parseJsonBody = (text) => {
    if (text.length > MAX_BODY_BYTES) throw new ListingError('Response too large');
    try { return JSON.parse(text); } catch { throw new ListingError('The site did not return JSON'); }
};

/**
 * GET a JSON document; for a `relay` source, a refused request is retried
 * through relay.js. Redirects are errors either way.
 */
async function getJson(fetchImpl, url, source) {
    try {
        return await getJsonDirect(fetchImpl, url);
    } catch (err) {
        if (!(err instanceof ListingError) || !err.blocked || !source?.relay) throw err;
        if (!relayConfigured()) throw new ListingError(`${err.message}; relay not configured (FIRECRAWL_API_KEY)`);
        try {
            return parseJsonBody(await relayGetText(fetchImpl, url));
        } catch (relayErr) {
            if (relayErr instanceof RelayError) throw new ListingError(`${err.message}; ${relayErr.message}`);
            if (relayErr instanceof ListingError) throw relayErr;
            throw new ListingError(`${err.message}; relay unreachable (${relayErr.name})`);
        }
    }
}

/** GET a JSON document. Redirects are errors: a moved page must be re-linked, and a redirect must never leave the allowlist. */
async function getJsonDirect(fetchImpl, url) {
    const res = await fetchImpl(url, {
        headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400) throw new ListingError('The page has moved; update its link');
    if (res.status === 404) throw new ListingError('The page no longer exists');
    if (res.status === 403 || res.status === 429) throw new ListingError(`Blocked by the site (HTTP ${res.status})`, { blocked: true });
    if (!res.ok) throw new ListingError(`The site answered HTTP ${res.status}`);
    return parseJsonBody(await res.text());
}

/** @returns {{ price: number, inStock: boolean, title: string }} rupees incl. GST */
export function parseShopify(product, variantId) {
    const variants = Array.isArray(product?.variants) ? product.variants : [];
    let variant;
    if (variantId) variant = variants.find((v) => String(v.id) === String(variantId));
    else if (variants.length === 1) variant = variants[0];
    else throw new ListingError('This product has several options; paste the link with ?variant=… for the exact one');
    if (!variant) throw new ListingError('That option no longer exists on the page');

    // Shopify's .js feed prices are integer paise.
    const price = Number(variant.price) / 100;
    if (!Number.isFinite(price) || price <= 0) throw new ListingError('The page has no usable price');
    // compare_at_price is not used as a "was" price: Shopify stores set it
    // freely (Robocraze shows ₹78,999 struck over ₹50,999), and it is not a
    // price anyone charged.
    return preOrder({ price, regularPrice: null, inStock: variant.available === true, title: String(product.title ?? '').slice(0, 200) });
}

/**
 * A page titled as a pre-order can be bought but not shipped: it is not stock
 * we can resell. Shopify reports such pages as available.
 */
const PRE_ORDER = /\bpre[\s-]?order\b/i;
const preOrder = (offer) => (PRE_ORDER.test(offer.title) ? { ...offer, inStock: false } : offer);

const IN_STOCK = new Set(['InStock', 'LimitedAvailability', 'OnlineOnly']);
/**
 * Reads the schema.org Product record a page publishes (<script type="application/ld+json">).
 * Exactly one Product with exactly one INR offer, or it refuses: a page listing
 * several options would otherwise quote the wrong one.
 * @returns {{ price: number, regularPrice: null, inStock: boolean, title: string }} rupees incl. GST
 */
export function parseJsonLd(html) {
    const products = [];
    for (const m of String(html).matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
        let doc;
        // Some sites put raw line breaks inside JSON strings, which JSON.parse
        // rejects; as whitespace they change nothing a price depends on.
        try { doc = JSON.parse(m[1].replace(/[\u0000-\u001f]+/g, ' ')); } catch { continue; }
        const nodes = [doc].flat().flatMap((n) => (Array.isArray(n?.['@graph']) ? n['@graph'] : [n]));
        for (const n of nodes) if ([n?.['@type']].flat().includes('Product')) products.push(n);
    }
    if (products.length !== 1) throw new ListingError(products.length ? 'The page describes several products' : 'The page has no product data');
    const [product] = products;
    const offers = [product.offers].flat().filter(Boolean);
    if (offers.length !== 1) throw new ListingError('The page has several offers (options); pick a single-option page');
    const [offer] = offers;
    if (offer.priceCurrency !== 'INR') throw new ListingError('The page is not priced in INR');
    const price = Number(offer.price);
    if (!Number.isFinite(price) || price <= 0) throw new ListingError('The page has no usable price');
    const availability = String(offer.availability ?? '').split('/').pop();
    return preOrder({ price, regularPrice: null, inStock: IN_STOCK.has(availability), title: decodeEntities(String(product.name ?? '')).slice(0, 200) });
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** WooCommerce returns names HTML-encoded ("&#8211;"). The result is only ever rendered as text, never as HTML. */
const decodeEntities = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
        const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
});

/** @returns {{ price: number, inStock: boolean, title: string }} rupees incl. GST */
export function parseWoo(products, slug) {
    const product = Array.isArray(products) ? products.find((p) => p?.slug === slug) : null;
    if (!product) throw new ListingError('Product not found on the site');
    // A variable product's top-level price is one variation's; picking it would
    // quote the wrong model. Refuse rather than guess.
    if (product.type !== 'simple') throw new ListingError('This product has options (variable); pick a single-option page');
    const prices = product.prices ?? {};
    if (prices.currency_code !== 'INR') throw new ListingError('The page is not priced in INR');
    const unit = 10 ** Number(prices.currency_minor_unit ?? 0);
    const price = Number(prices.price) / unit;
    if (!Number.isFinite(price) || price <= 0) throw new ListingError('The page has no usable price');
    // The price before the seller's own sale; null when it is not on sale.
    const regular = Number(prices.regular_price) / unit;
    const regularPrice = Number.isFinite(regular) && regular > price ? regular : null;
    return preOrder({
        price, regularPrice,
        inStock: product.is_in_stock === true && product.is_purchasable === true,
        title: decodeEntities(String(product.name ?? '')).slice(0, 200),
    });
}

// The Store API's own page-size limit.
export const WOO_BATCH_SIZE = 100;
// Only the fields parseWoo reads (WordPress REST `_fields`): 54 printers come
// back in ~23 KB instead of ~1.5 MB, far under MAX_BODY_BYTES at any batch size.
export const WOO_FIELDS = '_fields=slug,name,type,is_in_stock,is_purchasable,prices';

/**
 * Reads many WooCommerce listings of one source in one request per 100, which
 * is what lets every printer be checked every few minutes without hammering
 * the seller (one request instead of one per product).
 * @param {Array<{ id: string, url: string }>} listings all of the same source
 * @returns {Promise<Map<string, { ok: true, price: number, regularPrice: number|null, inStock: boolean, title: string } | { ok: false, error: string }>>}
 *   keyed by listing id. A product missing from the answer is reported per listing.
 */
export async function fetchWooBatch(sourceKey, listings, fetchImpl = globalThis.fetch) {
    const source = SOURCES[sourceKey];
    if (!source || source.adapter !== 'woocommerce') throw new ListingError('Not a WooCommerce source');
    const results = new Map();
    const parsed = [];
    for (const l of listings) {
        try {
            const p = parseListingUrl(l.url);
            if (p.sourceKey !== sourceKey) throw new ListingError('Link is for another source');
            parsed.push({ id: l.id, slug: p.handle, origin: new URL(p.url).origin });
        } catch (err) {
            results.set(l.id, { ok: false, error: err.message });
        }
    }
    const chunks = [];
    for (const origin of new Set(parsed.map((c) => c.origin))) {
        const same = parsed.filter((c) => c.origin === origin);
        for (let i = 0; i < same.length; i += WOO_BATCH_SIZE) chunks.push({ origin, chunk: same.slice(i, i + WOO_BATCH_SIZE) });
    }
    for (const { origin, chunk } of chunks) {
        const slugs = chunk.map((c) => encodeURIComponent(c.slug)).join(',');
        let products;
        try {
            products = await getJson(fetchImpl, `${origin}/wp-json/wc/store/v1/products?slug=${slugs}&per_page=${WOO_BATCH_SIZE}&${WOO_FIELDS}`, source);
            if (!Array.isArray(products)) throw new ListingError('The site did not return a product list');
        } catch (err) {
            for (const c of chunk) results.set(c.id, { ok: false, error: err.message });
            continue;
        }
        for (const c of chunk) {
            try { results.set(c.id, { ok: true, ...parseWoo(products, c.slug) }); } catch (err) { results.set(c.id, { ok: false, error: err.message }); }
        }
    }
    return results;
}

/**
 * Reads one listing live.
 * @param {{ source_key: string, url: string, variant_id?: string|null }} listing
 */
export async function fetchOffer(listing, fetchImpl = globalThis.fetch) {
    const source = SOURCES[listing.source_key];
    if (!source) throw new ListingError('Source is no longer trusted');
    // Re-validated on every fetch: the stored URL is data, not a permission.
    const { handle, variantId, url } = parseListingUrl(listing.url);
    const origin = new URL(url).origin;

    if (source.adapter === 'shopify') {
        return parseShopify(await getJson(fetchImpl, `${origin}/products/${handle}.js`, source), listing.variant_id ?? variantId);
    }
    if (source.adapter === 'jsonld') return parseJsonLd(await getText(fetchImpl, url));
    return parseWoo(await getJson(fetchImpl, `${origin}/wp-json/wc/store/v1/products?slug=${encodeURIComponent(handle)}&${WOO_FIELDS}`, source), handle);
}
