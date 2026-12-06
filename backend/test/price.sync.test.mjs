// Market pricing end to end against a real Postgres: the hourly job
// (services/price.sync.js) and the admin API (routes/pricing.routes.js) through
// the real Lambda entrypoint, with the storefronts stubbed.
//
//   tsx --test test/price.sync.test.mjs

import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { startTempPostgres } from './helpers/temp-postgres.mjs';

const pg = await startTempPostgres();
process.env.DATABASE_URL = pg.url;
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.AWS_LAMBDA_FUNCTION_NAME = 'price-test';

const { handler } = await import('../app.ts');
const { runPriceSync } = await import('../src/services/price.sync.js');
const { cancelOrder } = await import('../src/services/order.service.js');
const { default: db, pgp } = await import('../src/config/database.js');
const { WOO_FIELDS } = await import('../src/services/pricing/sources.js');

const realConsole = { log: console.log, warn: console.warn, error: console.error };
for (const level of ['log', 'warn', 'error']) console[level] = () => {};
const realFetch = globalThis.fetch;

after(async () => {
    Object.assign(console, realConsole);
    globalThis.fetch = realFetch;
    await pgp.end();
    pg.stop();
});

// ── storefront stubs ────────────────────────────────────────────────────────
let market;      // url -> { status, body }
let fetched;     // urls requested
const shopify = (rupees, available) => ({ status: 200, body: { title: 'Bambu Lab A1 Mini', variants: [{ id: 1, price: rupees * 100, available }] } });
const woo = (slug, rupees, inStock) => ({ status: 200, body: [{ slug, name: 'A1 Mini', type: 'simple', is_in_stock: inStock, is_purchasable: true,
    prices: { price: String(rupees), currency_code: 'INR', currency_minor_unit: 0 } }] });

const ROBO = 'https://robocraze.com/products/a1-mini';
const WOL = 'https://wol3d.com/product/a1-mini/';
const ROBO_FEED = 'https://robocraze.com/products/a1-mini.js';
const WOL_FEED = 'https://wol3d.com/wp-json/wc/store/v1/products?slug=a1-mini&per_page=100&' + WOO_FIELDS;

beforeEach(async () => {
    await db.none('TRUNCATE products, users CASCADE');
    market = {};
    fetched = [];
    globalThis.fetch = async (url) => {
        fetched.push(String(url));
        const hit = market[String(url)];
        if (!hit) return new Response('not found', { status: 404 });
        return new Response(JSON.stringify(hit.body), { status: hit.status });
    };
});

// ── helpers ─────────────────────────────────────────────────────────────────
let n = 0;
const seedUser = async (admin) => {
    const id = (await db.one(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'U') RETURNING id`, [`u${++n}@test.local`])).id;
    if (admin) await db.none(`INSERT INTO user_roles (user_id, role) VALUES ($1, 'admin')`, [id]);
    return id;
};
const seedPrinter = async ({ price = 25000, stock = 3, archived = false, mode = 'review', min = null, max = null } = {}) => {
    const id = (await db.one(
        `INSERT INTO products (name, slug, price, category, stock, is_archived) VALUES ('A1 Mini', $1, $2, '3d_printer', $3, $4) RETURNING id`,
        [`a1-mini-${++n}`, price, stock, archived])).id;
    await db.none(`INSERT INTO price_rules (product_id, mode, min_price, max_price) VALUES ($1, $2, $3, $4)`, [id, mode, min, max]);
    return id;
};
const attach = (productId, source_key, url) => db.none(
    `INSERT INTO price_listings (product_id, source_key, url) VALUES ($1, $2, $3)`, [productId, source_key, url]);
const priceOf = async (id) => Number((await db.one('SELECT price FROM products WHERE id = $1', [id])).price);
const changes = (id) => db.any('SELECT * FROM price_changes WHERE product_id = $1 ORDER BY created_at', [id]);
const sync = (o = {}) => runPriceSync({ hostSpacingMs: 0, ...o });

const call = async (method, path, { userId, body } = {}) => {
    const headers = { 'content-type': 'application/json', host: 'example.lambda-url.ap-southeast-1.on.aws' };
    if (userId) headers.authorization = `Bearer ${jwt.sign({ userId }, process.env.JWT_SECRET)}`;
    const res = await handler({
        version: '2.0', routeKey: '$default', rawPath: path, rawQueryString: '', headers,
        requestContext: { http: { method, path, sourceIp: '203.0.113.7' }, domainName: 'example' },
        body: body === undefined ? undefined : JSON.stringify(body), isBase64Encoded: false,
    }, {});
    return { status: res.statusCode, body: JSON.parse(res.body) };
};

const wooSale = (slug, rupees, inStock, regular = null) => ({ status: 200, body: [{ slug, name: 'SPARKX i7', type: 'simple', is_in_stock: inStock, is_purchasable: true,
    prices: { price: String(rupees), regular_price: String(regular ?? rupees), currency_code: 'INR', currency_minor_unit: 0 } }] });
const productRow = (id) => db.one('SELECT price, stock, compare_at_price FROM products WHERE id = $1', [id]);

// ── the job ─────────────────────────────────────────────────────────────────
describe('runPriceSync', () => {
    it('queues a proposal naming where to buy, and leaves the price alone (review mode)', async () => {
        const id = await seedPrinter();
        await attach(id, 'robocraze', ROBO);
        market[ROBO_FEED] = shopify(24000, true);

        const res = await sync();
        assert.equal(res.queued, 1);
        assert.equal(await priceOf(id), 25000);
        const [c] = await changes(id);
        assert.deepEqual([c.status, Number(c.old_price), Number(c.new_price), c.reference_source, c.reference_url], ['pending', 25000, 24000, 'Robocraze', ROBO]);

        await sync();
        assert.equal((await changes(id)).length, 1, 'a second run must not duplicate the proposal');
    });

    it('takes the cheapest IN-STOCK source across stores', async () => {
        const id = await seedPrinter();
        await attach(id, 'robocraze', ROBO);
        await attach(id, 'wol3d', WOL);
        market[ROBO_FEED] = shopify(21499, false);   // cheaper but sold out
        market[WOL_FEED] = woo('a1-mini', 24200, true);

        await sync();
        const [c] = await changes(id);
        assert.deepEqual([Number(c.new_price), c.reference_source], [24200, 'WOL3D']);
    });

    it('auto mode confirms on a second run, then applies and records the old price', async () => {
        const id = await seedPrinter({ mode: 'auto' });
        await attach(id, 'robocraze', ROBO);
        market[ROBO_FEED] = shopify(24000, true);

        let res = await sync({ autoApply: true });
        assert.equal(res.waiting, 1);
        assert.equal(await priceOf(id), 25000);

        res = await sync({ autoApply: true });
        assert.equal(res.applied, 1);
        assert.equal(await priceOf(id), 24000);
        const [c] = await changes(id);
        assert.deepEqual([c.status, Number(c.old_price), Number(c.new_price)], ['applied', 25000, 24000]);
    });

    it('never applies by itself while the global switch is off, even for an auto rule', async () => {
        const id = await seedPrinter({ mode: 'auto' });
        await attach(id, 'robocraze', ROBO);
        market[ROBO_FEED] = shopify(24000, true);
        await sync({ autoApply: false });
        await sync({ autoApply: false });
        assert.equal(await priceOf(id), 25000);
        const [c] = await changes(id);
        assert.equal(c.status, 'pending');
        assert.match(c.reason, /dry_run/);
    });

    it('holds when every trusted source is out of stock', async () => {
        const id = await seedPrinter();
        await attach(id, 'robocraze', ROBO);
        market[ROBO_FEED] = shopify(20000, false);
        const res = await sync();
        assert.equal(res.held, 1);
        assert.equal((await changes(id)).length, 0);
    });

    it('records a failing page on the listing without touching the price, and does not let it starve others', async () => {
        const bad = await seedPrinter();
        const good = await seedPrinter();
        await attach(bad, 'robocraze', 'https://robocraze.com/products/gone');
        await attach(good, 'robocraze', ROBO);
        market[ROBO_FEED] = shopify(24000, true);

        await sync();
        const failing = await db.one(`SELECT failures, last_error, last_attempt_at FROM price_listings WHERE product_id = $1`, [bad]);
        assert.equal(failing.failures, 1);
        assert.match(failing.last_error, /no longer exists/);
        assert.equal(await priceOf(bad), 25000);
        assert.equal((await changes(good)).length, 1);
    });

    it('ignores archived products and rules that are off', async () => {
        const archived = await seedPrinter({ archived: true });
        const off = await seedPrinter({ mode: 'off' });
        await attach(archived, 'robocraze', ROBO);
        await attach(off, 'wol3d', WOL);
        await sync();
        assert.deepEqual(fetched, []);
    });

    it('sends a big move to an admin even in auto mode', async () => {
        const id = await seedPrinter({ mode: 'auto' });
        await attach(id, 'robocraze', ROBO);
        market[ROBO_FEED] = shopify(18499, true);
        await sync({ autoApply: true });
        await sync({ autoApply: true });
        assert.equal(await priceOf(id), 25000);
        assert.equal((await changes(id))[0].status, 'pending');
    });
});

// ── the admin API ───────────────────────────────────────────────────────────
describe('/api/pricing', () => {
    it('is admin only', async () => {
        assert.equal((await call('GET', '/api/pricing/overview')).status, 401);
        assert.equal((await call('GET', '/api/pricing/overview', { userId: await seedUser(false) })).status, 403);
    });

    it('attaches a trusted link, reads it at once, and refuses untrusted ones', async () => {
        const admin = await seedUser(true);
        const id = (await db.one(`INSERT INTO products (name, slug, price, category) VALUES ('P', 'p', 25000, '3d_printer') RETURNING id`)).id;
        market[ROBO_FEED] = shopify(24000, true);

        const ok = await call('POST', '/api/pricing/listings', { userId: admin, body: { product_id: id, url: ROBO } });
        assert.equal(ok.status, 201);
        assert.equal(ok.body.read.price, 24000);
        assert.equal((await db.one('SELECT mode FROM price_rules WHERE product_id = $1', [id])).mode, 'review');

        const dup = await call('POST', '/api/pricing/listings', { userId: admin, body: { product_id: id, url: ROBO } });
        assert.equal(dup.status, 409);
        const evil = await call('POST', '/api/pricing/listings', { userId: admin, body: { product_id: id, url: 'https://169.254.169.254/products/x' } });
        assert.equal(evil.status, 422);
    });

    it('overview shows the best in-stock source and what the algorithm would do', async () => {
        const admin = await seedUser(true);
        const id = await seedPrinter();
        await attach(id, 'robocraze', ROBO);
        market[ROBO_FEED] = shopify(24000, true);
        await sync();

        const { body } = await call('GET', '/api/pricing/overview', { userId: admin });
        const row = body.products.find((p) => p.id === id);
        assert.equal(row.preview.target, 24000);
        assert.equal(row.preview.reference.url, ROBO);
        assert.equal(body.pending.length, 1);
        assert.equal(body.auto_apply, false);
    });

    it('approve applies the queued price once; a stale or edited price is refused', async () => {
        const admin = await seedUser(true);
        const id = await seedPrinter();
        await attach(id, 'robocraze', ROBO);
        market[ROBO_FEED] = shopify(24000, true);
        await sync();
        const [c] = await changes(id);

        assert.equal((await call('POST', `/api/pricing/changes/${c.id}/approve`, { userId: admin })).status, 200);
        assert.equal(await priceOf(id), 24000);
        assert.equal((await call('POST', `/api/pricing/changes/${c.id}/approve`, { userId: admin })).status, 409);

        // An admin edit made after the proposal wins over it.
        const other = await seedPrinter();
        await attach(other, 'robocraze', ROBO);
        await sync();
        const [c2] = await changes(other);
        await db.none('UPDATE products SET price = 25500 WHERE id = $1', [other]);
        const res = await call('POST', `/api/pricing/changes/${c2.id}/approve`, { userId: admin });
        assert.equal(res.status, 409);
        assert.equal(await priceOf(other), 25500);
    });

    it('reject is remembered: the same price is not proposed again', async () => {
        const admin = await seedUser(true);
        const id = await seedPrinter();
        await attach(id, 'robocraze', ROBO);
        market[ROBO_FEED] = shopify(24000, true);
        await sync();
        const [c] = await changes(id);
        await call('POST', `/api/pricing/changes/${c.id}/reject`, { userId: admin });
        await sync();
        assert.deepEqual((await changes(id)).map((x) => x.status), ['rejected']);
    });

    it('revert restores the old price and drops the rule to review', async () => {
        const admin = await seedUser(true);
        const id = await seedPrinter({ mode: 'auto' });
        await attach(id, 'robocraze', ROBO);
        market[ROBO_FEED] = shopify(24000, true);
        await sync({ autoApply: true });
        await sync({ autoApply: true });
        const [c] = await changes(id);

        assert.equal((await call('POST', `/api/pricing/changes/${c.id}/revert`, { userId: admin })).status, 200);
        assert.equal(await priceOf(id), 25000);
        assert.equal((await db.one('SELECT mode FROM price_rules WHERE product_id = $1', [id])).mode, 'review');
    });

    it('auto mode needs both limits; saving a rule retires open proposals; approve re-checks the MRP', async () => {
        const admin = await seedUser(true);
        const id = await seedPrinter();
        await attach(id, 'robocraze', ROBO);
        market[ROBO_FEED] = shopify(24000, true);
        await sync();
        const put = (body) => call('PUT', `/api/pricing/rules/${id}`, { userId: admin, body });
        assert.equal((await put({ mode: 'auto', max_price: 30000 })).status, 400);

        // Tighten the MRP below the queued 24,000 by writing it directly, as an older proposal would see it.
        const [c] = await changes(id);
        await db.none('UPDATE price_rules SET max_price = 23000 WHERE product_id = $1', [id]);
        assert.equal((await call('POST', `/api/pricing/changes/${c.id}/approve`, { userId: admin })).status, 409);
        assert.equal(await priceOf(id), 25000);

        assert.equal((await put({ mode: 'review', max_price: 30000 })).status, 200);
        assert.equal((await changes(id))[0].status, 'superseded');
    });

    it('only one open proposal per product, enforced by the database', async () => {
        const id = await seedPrinter();
        const ins = () => db.none(`INSERT INTO price_changes (product_id, old_price, new_price, status, reason) VALUES ($1, 1, 2, 'pending', 'x')`, [id]);
        await ins();
        await assert.rejects(ins(), /uq_price_changes_one_pending/);
    });

    it('validates rules: the uplift needs an MRP ceiling, and min cannot exceed max', async () => {
        const admin = await seedUser(true);
        const id = await seedPrinter();
        const put = (body) => call('PUT', `/api/pricing/rules/${id}`, { userId: admin, body });
        assert.equal((await put({ mode: 'review', scarcity_uplift_pct: 5 })).status, 400);
        assert.equal((await put({ mode: 'review', min_price: 30000, max_price: 20000 })).status, 400);
        assert.equal((await put({ mode: 'bogus' })).status, 400);
        assert.equal((await put({ mode: 'auto', offset_pct: -1, min_price: 20000, max_price: 30000, scarcity_uplift_pct: 5 })).status, 200);
    });
});

describe("runPriceSync: 'follow' rules (printers resold from WOL3D)", () => {
    const live = (o = {}) => sync({ autoApply: true, ...o });

    it('raises an ended offer at once and takes the seller\'s pre-sale price as "was"', async () => {
        const id = await seedPrinter({ price: 26133, stock: 1, mode: 'follow' });
        await attach(id, 'wol3d', WOL);
        market[WOL_FEED] = wooSale('a1-mini', 30899, true, 34999);
        const summary = await live();
        assert.equal(summary.applied, 1);
        assert.deepEqual(await productRow(id), { price: '30899.00', stock: 1, compare_at_price: '34999.00' });
        const [c] = await changes(id);
        assert.deepEqual([c.status, Number(c.old_price), c.reference_source], ['applied', 26133, 'WOL3D']);
    });

    it('shows out of stock while the seller is sold out, then restores our stock at the new price', async () => {
        const id = await seedPrinter({ price: 30899, stock: 2, mode: 'follow' });
        await attach(id, 'wol3d', WOL);
        market[WOL_FEED] = wooSale('a1-mini', 30899, false);
        await live();
        assert.equal((await productRow(id)).stock, 0);
        assert.equal(Number((await db.one('SELECT held_stock FROM price_rules WHERE product_id = $1', [id])).held_stock), 2);
        await live(); // still sold out: nothing more happens
        assert.equal((await productRow(id)).stock, 0);

        market[WOL_FEED] = wooSale('a1-mini', 31999, true);
        await live();
        assert.deepEqual(await productRow(id), { price: '31999.00', stock: 2, compare_at_price: null });
    });

    it('takes an admin\'s stock edit during a hold as the new figure', async () => {
        const id = await seedPrinter({ price: 30899, stock: 2, mode: 'follow' });
        await attach(id, 'wol3d', WOL);
        market[WOL_FEED] = wooSale('a1-mini', 30899, false);
        await live();
        const admin = await seedUser(true);
        const res = await call('PUT', `/api/products/${id}`, { userId: admin, body: {
            name: 'A1 Mini', price: 30899, category: '3d_printer', stock: 7, stock_was: 0 } });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        await live(); // still sold out: the admin's 7 is what gets held
        assert.equal((await productRow(id)).stock, 0);
        market[WOL_FEED] = wooSale('a1-mini', 30899, true);
        await live();
        assert.equal((await productRow(id)).stock, 7);
    });

    it('changes nothing, stock included, while the global switch is off', async () => {
        const id = await seedPrinter({ price: 26133, stock: 1, mode: 'follow' });
        await attach(id, 'wol3d', WOL);
        market[WOL_FEED] = wooSale('a1-mini', 30899, false);
        await sync({ autoApply: false });
        assert.deepEqual(await productRow(id), { price: '26133.00', stock: 1, compare_at_price: null });
    });

    it('reads every WOL3D printer in a single request per run', async () => {
        const ids = [];
        for (let i = 0; i < 3; i++) {
            const id = await seedPrinter({ price: 1000, mode: 'follow' });
            await attach(id, 'wol3d', `https://wol3d.com/product/p${i}/`);
            ids.push(id);
        }
        const feed = 'https://wol3d.com/wp-json/wc/store/v1/products?slug=p0,p1,p2&per_page=100&' + WOO_FIELDS;
        market[feed] = { status: 200, body: [0, 1, 2].map((i) => wooSale(`p${i}`, 1100, true).body[0]) };
        await live();
        assert.deepEqual(fetched.filter((u) => u.startsWith('https://wol3d.com/')), [feed]);
        for (const id of ids) assert.equal(await priceOf(id), 1100);
    });

    it('keeps a cancelled order\'s units off sale while the seller is sold out, then restores them all', async () => {
        const id = await seedPrinter({ price: 30899, stock: 2, mode: 'follow' });
        await attach(id, 'wol3d', WOL);
        const user = await seedUser(false);
        const orderId = (await db.one(
            `INSERT INTO orders (user_id, subtotal_amount, tax_amount, shipping_amount, total_amount, status)
             VALUES ($1, 30899, 0, 0, 30899, 'pending') RETURNING id`, [user])).id;
        await db.none(`INSERT INTO order_items (order_id, product_id, quantity, price, line_total) VALUES ($1, $2, 1, 30899, 30899)`, [orderId, id]);
        market[WOL_FEED] = wooSale('a1-mini', 30899, false);
        await live();
        assert.equal((await productRow(id)).stock, 0);

        await cancelOrder(orderId);
        assert.equal((await productRow(id)).stock, 0, 'a cancelled unit must not go on sale while the seller is sold out');

        market[WOL_FEED] = wooSale('a1-mini', 30899, true);
        await live();
        assert.equal((await productRow(id)).stock, 3);
    });

    it('folds stock that reappears during a hold into the hold', async () => {
        const id = await seedPrinter({ price: 30899, stock: 2, mode: 'follow' });
        await attach(id, 'wol3d', WOL);
        market[WOL_FEED] = wooSale('a1-mini', 30899, false);
        await live();
        await db.none('UPDATE products SET stock = 1 WHERE id = $1', [id]); // any other writer
        await live();
        assert.equal((await productRow(id)).stock, 0);
        assert.equal((await db.one('SELECT held_stock FROM price_rules WHERE product_id = $1', [id])).held_stock, 3);
    });

    it('gives held stock back when the printer stops following', async () => {
        const id = await seedPrinter({ price: 30899, stock: 4, mode: 'follow' });
        await attach(id, 'wol3d', WOL);
        market[WOL_FEED] = wooSale('a1-mini', 30899, false);
        await live();
        await db.none(`UPDATE price_rules SET mode = 'review' WHERE product_id = $1`, [id]);
        await live();
        assert.equal((await productRow(id)).stock, 4);
        assert.equal((await db.one('SELECT held_stock FROM price_rules WHERE product_id = $1', [id])).held_stock, null);
    });

    it('puts a printer back on sale only with the seller\'s higher price', async () => {
        const id = await seedPrinter({ price: 26133, stock: 2, mode: 'follow' });
        await attach(id, 'wol3d', WOL);
        market[WOL_FEED] = wooSale('a1-mini', 26133, false);
        await live();
        market[WOL_FEED] = wooSale('a1-mini', 30899, true);
        await sync({ autoApply: true, remainingMs: () => 0 }); // read, but no time left to evaluate
        assert.deepEqual(await productRow(id), { price: '26133.00', stock: 0, compare_at_price: null });
        await live();
        assert.deepEqual(await productRow(id), { price: '30899.00', stock: 2, compare_at_price: null });
    });

    it('prices an offer printer at the seller plus the offer markup, saved through the admin API', async () => {
        const admin = await seedUser(true);
        const id = await seedPrinter({ price: 30000, stock: 2, mode: 'review' });
        await attach(id, 'wol3d', WOL);
        await attach(id, 'robocraze', ROBO);
        const bad = await call('PUT', `/api/pricing/rules/${id}`, { userId: admin, body: { mode: 'review', offer: true } });
        assert.equal(bad.status, 400); // the markup is a follow-mode rule
        const put = await call('PUT', `/api/pricing/rules/${id}`, { userId: admin, body: { mode: 'follow', offer: true } });
        assert.equal(put.status, 200);
        assert.equal((await db.one('SELECT offer FROM price_rules WHERE product_id = $1', [id])).offer, true);
        // A caller that does not mention offer (older admin page, a script) must not clear it.
        await call('PUT', `/api/pricing/rules/${id}`, { userId: admin, body: { mode: 'follow' } });
        assert.equal((await db.one('SELECT offer FROM price_rules WHERE product_id = $1', [id])).offer, true);

        market[WOL_FEED] = wooSale('a1-mini', 38999, true);
        market[ROBO_FEED] = shopify(46989, true);
        await live();
        assert.equal(await priceOf(id), 42999); // 38,999 + 3,000 + 1,000 (17% offer), still under Robocraze
        // The offer ends: sellers converge, and the markup goes with it.
        market[WOL_FEED] = wooSale('a1-mini', 46989, true);
        await live();
        assert.equal(await priceOf(id), 46989);
        assert.equal((await db.one('SELECT offer FROM price_rules WHERE product_id = $1', [id])).offer, false); // switched off
    });

    it('takes the cheapest seller with stock, and stays on sale while any seller has it', async () => {
        const id = await seedPrinter({ price: 30000, stock: 2, mode: 'follow' });
        await attach(id, 'wol3d', WOL);
        await attach(id, 'robocraze', ROBO);
        market[WOL_FEED] = wooSale('a1-mini', 29000, false);       // cheapest, but sold out
        market[ROBO_FEED] = shopify(31000, true);
        await live();
        assert.deepEqual(await productRow(id), { price: '31000.00', stock: 2, compare_at_price: null });

        market[WOL_FEED] = wooSale('a1-mini', 30500, true);        // back, and now cheapest: a 1.6% drop
        await live();
        await live();                                               // drops apply on the second matching run
        assert.equal(await priceOf(id), 30500);

        market[WOL_FEED] = wooSale('a1-mini', 30500, false);
        market[ROBO_FEED] = shopify(31000, false);                  // nobody has it
        await live();
        assert.equal((await productRow(id)).stock, 0);
    });

    it('stops using a link whose product name changes, instead of repricing from another product', async () => {
        const id = await seedPrinter({ price: 30000, stock: 2, mode: 'follow' });
        await attach(id, 'wol3d', WOL);
        await db.none(`UPDATE price_listings SET last_title = 'A1 Mini' WHERE product_id = $1`, [id]);
        market[WOL_FEED] = { status: 200, body: [{ ...wooSale('a1-mini', 9999, true).body[0], name: 'Spool holder' }] };
        await live();
        assert.equal(await priceOf(id), 30000);
        const l = await db.one('SELECT last_error, last_title FROM price_listings WHERE product_id = $1', [id]);
        assert.match(l.last_error, /name changed/);
        assert.equal(l.last_title, 'A1 Mini');
    });

    it('applies a drop over 10% with no admin, only after three checks 15 minutes apart agree', async () => {
        const id = await seedPrinter({ price: 30899, stock: 2, mode: 'follow' });
        await attach(id, 'wol3d', WOL);
        market[WOL_FEED] = wooSale('a1-mini', 26133, true);
        const t0 = Date.now();
        const at = (min) => live({ now: new Date(t0 + min * 60_000) });
        await at(0);
        await at(15);
        assert.equal(await priceOf(id), 30899, 'not after two checks');
        await at(30);
        assert.equal(await priceOf(id), 26133);
        const [c] = await changes(id);
        assert.deepEqual([c.status, c.reason], ['applied', 'confirmed_large_drop']);
    });

    it('accepts follow as a rule without limits from the admin API', async () => {
        const admin = await seedUser(true);
        const id = await seedPrinter({ mode: 'review' });
        const res = await call('PUT', `/api/pricing/rules/${id}`, { userId: admin, body: { mode: 'follow', offset_pct: 0 } });
        assert.equal(res.status, 200);
        assert.equal((await db.one('SELECT mode FROM price_rules WHERE product_id = $1', [id])).mode, 'follow');
    });
});
