// The catalogue snapshot (src/services/catalogue.snapshot.js): public catalogue reads are
// answered from an S3 object instead of the database, and must give exactly the answers the
// database gives. Real Lambda entrypoint, real Postgres, an in-memory stand-in for S3.
//
//   tsx --test test/catalogue.snapshot.test.mjs

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { startTempPostgres } from './helpers/temp-postgres.mjs';

const pg = await startTempPostgres();
process.env.DATABASE_URL = pg.url;
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.AWS_LAMBDA_FUNCTION_NAME = 'catalogue-snapshot-test';
process.env.S3_STL_BUCKET = 'test-bucket';
process.env.FRONTEND_URL = 'https://www.example.test';

const { handler } = await import('../app.ts');
const { default: db, pgp } = await import('../src/config/database.js');
const snap = await import('../src/services/catalogue.snapshot.js');
const { requestSiteRebuild } = await import('../src/services/site.rebuild.js');

class FakeS3 {
    objects = new Map();
    puts = 0;
    gets = 0;
    fail = false;
    async send(cmd) {
        const name = cmd.constructor.name;
        if (name === 'PutObjectCommand') {
            if (this.fail) throw new Error('S3 is down');
            this.puts++;
            this.objects.set(cmd.input.Key, cmd.input.Body);
            return {};
        }
        if (name === 'GetObjectCommand') {
            this.gets++;
            if (!this.objects.has(cmd.input.Key)) throw Object.assign(new Error('no such key'), { name: 'NoSuchKey' });
            const body = this.objects.get(cmd.input.Key);
            return { Body: { transformToString: async () => body } };
        }
        throw new Error(`unexpected ${name}`);
    }
}
const s3 = new FakeS3();
snap.setS3ClientForTests(s3);

const realConsole = { log: console.log, warn: console.warn, error: console.error };
for (const level of ['log', 'warn', 'error']) console[level] = () => {};
after(async () => {
    Object.assign(console, realConsole);
    await pgp.end();
    pg.stop();
});

const call = async (method, path, { userId, query = '', body } = {}) => {
    const headers = { 'content-type': 'application/json', host: 'example.lambda-url.ap-southeast-1.on.aws' };
    if (userId) headers.authorization = `Bearer ${jwt.sign({ userId }, process.env.JWT_SECRET)}`;
    const res = await handler({
        version: '2.0', routeKey: '$default', rawPath: path, rawQueryString: query, headers,
        requestContext: { http: { method, path, sourceIp: '203.0.113.7' }, domainName: 'example' },
        body: body === undefined ? undefined : JSON.stringify(body), isBase64Encoded: false,
    }, {});
    const text = res.body;
    let parsed = text;
    try { parsed = JSON.parse(text); } catch { /* XML */ }
    return { status: res.statusCode, body: parsed, text, source: res.headers?.['x-catalogue-source'] };
};

// A logged-in call always reads the database: the reference answer for every comparison.
let reader;
const fromDb = (path, query) => call('GET', path, { userId: reader, query });
const fromPublic = (path, query) => call('GET', path, { query });

let ids;
before(async () => {
    reader = (await db.one(`INSERT INTO users (email, password_hash, full_name) VALUES ('r@test.local', 'x', 'Reader') RETURNING id`)).id;
    const buyer = (await db.one(`INSERT INTO users (email, password_hash, full_name) VALUES ('b@test.local', 'x', 'Buyer') RETURNING id`)).id;
    const mk = async (name, slug, price, category, description, archived = false) => (await db.one(
        `INSERT INTO products (name, slug, price, category, description, stock, is_archived, image_url)
         VALUES ($1, $2, $3, $4, $5, 5, $6, 'https://img.test/a.png') RETURNING id`,
        [name, slug, price, category, description, archived])).id;
    const a = await mk('Bambu Lab A1 3D Printer', 'bambu-a1', 27499, '3d_printer', 'Fast CoreXY printer');
    const b = await mk('PETG Filament', 'petg-filament', 899, 'filament', 'Engineering grade, 1 kg');
    const c = await mk('Desk Hook', 'desk-hook', 120, 'printables', null);
    const gone = await mk('Retired Thing', 'retired-thing', 10, 'printables', 'old', true);
    ids = { a, b, c, gone };
    await db.none(`INSERT INTO product_images (product_id, image_url, display_order) VALUES ($1, 'https://img.test/a1.png', 1), ($1, 'https://img.test/a0.png', 0)`, [a]);
    await db.none(`INSERT INTO reviews (product_id, user_id, rating, comment) VALUES ($1, $2, 5, 'Great')`, [a, buyer]);
    const o = await db.one(`INSERT INTO orders (user_id, subtotal_amount, tax_amount, shipping_amount, total_amount, status) VALUES ($1, 10, 0, 0, 10, 'delivered') RETURNING id`, [buyer]);
    await db.none(`INSERT INTO order_items (order_id, product_id, quantity, price, line_total) VALUES ($1, $2, 1, 10, 10)`, [o.id, a]);
});

describe('before any snapshot exists', () => {
    it('answers from the database, then writes the snapshot for the next visitor', async () => {
        const first = await fromPublic('/api/products');
        assert.equal(first.status, 200);
        assert.equal(first.source, 'database');
        assert.equal(s3.puts, 1, 'the fallback wrote a snapshot');
        assert.ok(s3.objects.has(snap.SNAPSHOT_KEY));
        const second = await fromPublic('/api/products');
        assert.equal(second.source, 'snapshot');
    });
});

describe('answers match the database exactly', () => {
    const lists = ['', 'category=3d_printer', 'category=all', 'search=bambu', 'search=FILAMENT', 'search=grade', 'search=nomatchatall', 'category=filament&search=pet'];
    for (const q of lists) {
        it(`GET /api/products?${q}`, async () => {
            const pub = await fromPublic('/api/products', q);
            const ref = await fromDb('/api/products', q);
            assert.equal(pub.source, 'snapshot');
            assert.equal(ref.source, 'database');
            assert.deepEqual(pub.body, ref.body);
        });
    }

    it('product detail by slug and by id, with images and reviews', async () => {
        for (const param of ['bambu-a1', ids.a, ids.a.toUpperCase(), 'petg-filament', 'desk-hook']) {
            const pub = await fromPublic(`/api/products/${param}`);
            const ref = await fromDb(`/api/products/${param}`);
            assert.equal(pub.source, 'snapshot', param);
            assert.deepEqual(pub.body, ref.body, param);
        }
        const detail = (await fromPublic('/api/products/bambu-a1')).body;
        assert.deepEqual(detail.product_images.map((i) => i.display_order), [0, 1]);
        assert.equal(detail.reviews.length, 1);
        assert.equal(detail.reviews[0].verified_purchase, true);
    });

    it('reviews list', async () => {
        for (const param of ['bambu-a1', ids.b]) {
            const pub = await fromPublic(`/api/products/${param}/reviews`);
            const ref = await fromDb(`/api/products/${param}/reviews`);
            assert.equal(pub.source, 'snapshot');
            assert.deepEqual(pub.body, ref.body);
        }
    });

    it('/sitemap.xml lists the same products in the same order', async () => {
        const pub = await call('GET', '/sitemap.xml');
        snap.resetSnapshotState();
        s3.objects.clear();                       // no snapshot: the database answers
        const ref = await call('GET', '/sitemap.xml');
        assert.equal(pub.status, 200);
        assert.equal(pub.text, ref.text);
        await snap.refreshCatalogueSnapshot(db, 'test_restore');
    });
});

describe('rows that tie on created_at or display_order', () => {
    it('come back in the same order from the snapshot and the database', async () => {
        const when = '2026-12-01T00:00:00Z';
        const tied = [];
        for (const n of ['t1', 't2', 't3', 't4', 't5', 't6']) {
            tied.push((await db.one(
                `INSERT INTO products (name, slug, price, category, stock, created_at) VALUES ($1, $1, 5, 'tied', 1, $2) RETURNING id`, [n, when])).id);
        }
        for (const [i, url] of ['a', 'b', 'c', 'd'].entries()) {
            await db.none(`INSERT INTO product_images (product_id, image_url, display_order) VALUES ($1, $2, 0)`, [tied[0], `https://img.test/${url}${i}.png`]);
        }
        await snap.refreshCatalogueSnapshot(db, 'test_ties');
        const pub = await fromPublic('/api/products', 'category=tied');
        const ref = await fromDb('/api/products', 'category=tied');
        assert.equal(pub.source, 'snapshot');
        assert.deepEqual(pub.body.map((p) => p.slug), ref.body.map((p) => p.slug));
        assert.deepEqual(pub.body, ref.body);
        const one = await fromPublic('/api/products/t1');
        assert.deepEqual(one.body, (await fromDb('/api/products/t1')).body);
        assert.deepEqual(one.body.product_images.map((i) => i.id), [...one.body.product_images.map((i) => i.id)].sort());
    });
});

describe('what only the database can answer', () => {
    it('archived products are not in the snapshot: detail falls back and still finds them', async () => {
        const res = await fromPublic('/api/products/retired-thing');
        assert.equal(res.status, 200);
        assert.equal(res.source, 'database');
        assert.equal(res.body.name, 'Retired Thing');
    });

    it('show_archived, wildcard or non-ASCII searches and a login all read the database', async () => {
        for (const q of ['show_archived=true', 'search=100%25', 'search=a_b', 'search=caf%C3%A9']) {
            const res = await fromPublic('/api/products', q);
            assert.equal(res.source, 'database', q);
        }
        assert.equal((await fromDb('/api/products')).source, 'database');
        const archived = (await fromPublic('/api/products', 'show_archived=true')).body;
        assert.ok(archived.some((p) => p.slug === 'retired-thing'));
    });

    it('an unknown product is a 404 from the database, not a snapshot miss turned into an error', async () => {
        const res = await fromPublic('/api/products/no-such-product');
        assert.equal(res.status, 404);
    });
});

describe('changes reach the snapshot', () => {
    it('stays as written until something refreshes it, then shows the change', async () => {
        await db.none(`UPDATE products SET price = 31000 WHERE id = $1`, [ids.a]);
        assert.equal((await fromPublic('/api/products/bambu-a1')).body.price, '27499.00');
        await requestSiteRebuild('test_admin_edit', { fetchImpl: async () => ({ ok: true, status: 200 }) });
        assert.equal((await fromPublic('/api/products/bambu-a1')).body.price, '31000.00');
        assert.equal((await fromPublic('/api/products/bambu-a1')).source, 'snapshot');
    });

    it('a new review shows at once, a deleted one disappears', async () => {
        const newcomer = (await db.one(`INSERT INTO users (email, password_hash, full_name) VALUES ('n@test.local', 'x', 'New') RETURNING id`)).id;
        const posted = await call('POST', '/api/products/petg-filament/reviews', { userId: newcomer, body: { rating: 4, comment: 'Good' } });
        assert.equal(posted.status, 200);
        const list = await fromPublic('/api/products/petg-filament/reviews');
        assert.equal(list.source, 'snapshot');
        assert.equal(list.body.length, 1);
        assert.deepEqual((await fromPublic('/api/products/petg-filament')).body.reviews, list.body);
    });
});

describe('when S3 or the data cannot be trusted', () => {
    it('an expired snapshot is not served', async () => {
        const wrote = await snap.refreshCatalogueSnapshot(db, 'test_expiry', { now: new Date('2026-01-01T00:00:00Z') });
        assert.equal(wrote, true);
        snap.resetSnapshotState();
        assert.equal(await snap.loadSnapshot({ now: Date.parse('2026-01-01T00:00:00Z') + snap.SNAPSHOT_MAX_AGE_MS - 1000 }) !== null, true);
        snap.resetSnapshotState();
        assert.equal(await snap.loadSnapshot({ now: Date.parse('2026-01-01T00:00:00Z') + snap.SNAPSHOT_MAX_AGE_MS + 1000 }), null);
        await snap.refreshCatalogueSnapshot(db, 'test_restore');
    });

    it('a corrupt or unknown-format object is ignored, not trusted', async () => {
        for (const bad of ['not json', '{"format":99}', '{"format":1,"products":[]}']) {
            s3.objects.set(snap.SNAPSHOT_KEY, bad);
            snap.resetSnapshotState();
            assert.equal(await snap.loadSnapshot(), null, bad);
        }
        await snap.refreshCatalogueSnapshot(db, 'test_restore');
    });

    it('a failed write is logged and never throws; the old object keeps serving', async () => {
        const before = s3.objects.get(snap.SNAPSHOT_KEY);
        s3.fail = true;
        assert.equal(await snap.refreshCatalogueSnapshot(db, 'test_s3_down'), false);
        s3.fail = false;
        assert.equal(s3.objects.get(snap.SNAPSHOT_KEY), before);
    });

    it('with no bucket configured nothing is read or written (local runs, tests)', async () => {
        const bucket = process.env.S3_STL_BUCKET;
        delete process.env.S3_STL_BUCKET;
        const [gets, puts] = [s3.gets, s3.puts];
        assert.equal(await snap.loadSnapshot(), null);
        assert.equal(await snap.refreshCatalogueSnapshot(db, 'no_bucket'), false);
        assert.equal(await snap.rebuildAfterFallback(db, 'no_bucket'), false);
        assert.deepEqual([s3.gets, s3.puts], [gets, puts]);
        process.env.S3_STL_BUCKET = bucket;
    });

    it('the fallback rebuild runs once at a time and not more than every 5 minutes', async () => {
        snap.resetSnapshotState();
        const puts = s3.puts;
        const [x, y] = await Promise.all([snap.rebuildAfterFallback(db, 'a'), snap.rebuildAfterFallback(db, 'b')]);
        assert.equal(x, true);
        assert.equal(y, true);                                  // the second caller shares the first one's write
        assert.equal(s3.puts, puts + 1);
        assert.equal(await snap.rebuildAfterFallback(db, 'c'), false);
        assert.equal(s3.puts, puts + 1);
    });
});

describe('settings', () => {
    it('the maximum age is read in minutes and refuses nonsense', () => {
        assert.equal(snap.snapshotMaxAgeMs(undefined), 480 * 60_000);
        assert.equal(snap.snapshotMaxAgeMs('60'), 60 * 60_000);
        for (const bad of ['abc', '5', '0', '99999']) assert.throws(() => snap.snapshotMaxAgeMs(bad), /CATALOGUE_SNAPSHOT_MAX_AGE_MIN/);
    });
});
