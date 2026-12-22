/**
 * A shared copy of the public catalogue (live products, their images, their reviews)
 * in S3, so that browsing the shop does not wake the database.
 *
 * Why: Neon bills compute by the hour the database is awake and only sleeps it after
 * 5 idle minutes. Visitors and crawlers read the catalogue every few minutes, which
 * kept it awake all day (2026-12-22: 165 catalogue reads a day, ~2.5 CU-hours a day).
 *
 * How: whoever changes catalogue data (price sync, admin product edits, the catalogue
 * sync, review changes) rewrites one JSON object, `snapshots/catalogue.json`, in the
 * app bucket. The public read routes answer from it and fall back to the database when
 * it is missing, older than SNAPSHOT_MAX_AGE_MS, or the request is one it cannot answer
 * exactly (archived products, wildcard searches). The price sync rewrites it on every
 * run, so in practice it is never older than the sync interval.
 *
 * It holds exactly what those routes return today (festival prices are applied when
 * answering, not stored), so the pages cannot disagree with the database except in
 * the gap between a change and the write that follows it. Checkout never reads it.
 *
 * The database is passed in, never imported: this module must load without DATABASE_URL.
 */
import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { VERIFIED_PURCHASE_SQL } from './review.sql.js';

export const SNAPSHOT_KEY = 'snapshots/catalogue.json';
const FORMAT = 1;
// Containers re-read S3 at most this often; another container's refresh is seen within it.
const MEMORY_TTL_MS = 60_000;
// After a fallback to the database, wait this long before trying to rebuild a missing snapshot.
const REBUILD_RETRY_MS = 5 * 60_000;

/** Minutes a snapshot may be served after it was written. A bad value stops start-up. */
export function snapshotMaxAgeMs(raw) {
    if (raw === undefined || raw === '') return 480 * 60_000;
    const minutes = Number(raw);
    if (!Number.isFinite(minutes) || minutes < 30 || minutes > 2880) {
        throw new Error(`CATALOGUE_SNAPSHOT_MAX_AGE_MIN must be 30 to 2880 minutes, got "${raw}"`);
    }
    return minutes * 60_000;
}
export const SNAPSHOT_MAX_AGE_MS = snapshotMaxAgeMs(process.env.CATALOGUE_SNAPSHOT_MAX_AGE_MIN);

const log = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));
const bucket = () => process.env.S3_STL_BUCKET || '';

let client = null;
const s3 = () => (client ??= new S3Client({ region: process.env.AWS_REGION || 'ap-southeast-1' }));

let memory = null; // { at: ms, snapshot }
let inflight = null;
let lastRebuildTry = 0;
/** Tests only. */
export function resetSnapshotState() { memory = null; inflight = null; lastRebuildTry = 0; }
/** Tests only: replaces the S3 client (the routes and refreshes below use it unless given another). */
export function setS3ClientForTests(c) { client = c; }

const isFresh = (snapshot, now) => now - Date.parse(snapshot.generatedAt) <= SNAPSHOT_MAX_AGE_MS;

/** Reads the live catalogue with the same queries the public routes use. */
export async function buildSnapshot(db, now = new Date()) {
    const products = await db.any(
        'SELECT * FROM products WHERE (is_archived = false OR is_archived IS NULL) ORDER BY created_at DESC, id');
    const ids = products.map((p) => p.id);
    const images = ids.length
        ? await db.any('SELECT * FROM product_images WHERE product_id IN ($1:csv) ORDER BY product_id, display_order ASC, id', [ids])
        : [];
    const reviews = ids.length
        ? await db.any(`
            SELECT r.*, COALESCE(u.full_name, 'Anonymous') as user, ${VERIFIED_PURCHASE_SQL} AS verified_purchase
            FROM reviews r LEFT JOIN users u ON r.user_id = u.id
            WHERE r.product_id IN ($1:csv) ORDER BY r.product_id, r.created_at DESC, r.id`, [ids])
        : [];
    const group = (rows) => {
        const by = new Map();
        for (const row of rows) {
            if (!by.has(row.product_id)) by.set(row.product_id, []);
            by.get(row.product_id).push(row);
        }
        return by;
    };
    const imagesBy = group(images);
    const reviewsBy = group(reviews);
    return {
        format: FORMAT,
        generatedAt: now.toISOString(),
        products: products.map((p) => ({ ...p, product_images: imagesBy.get(p.id) ?? [] })),
        reviews: Object.fromEntries([...reviewsBy.entries()]),
    };
}

/**
 * Rewrites the snapshot from the database. Never throws: a failure is logged and the
 * old snapshot keeps being served until it expires (then readers use the database).
 * @returns {Promise<boolean>} whether a new snapshot was written
 */
export async function refreshCatalogueSnapshot(db, reason, { s3Client, now = new Date() } = {}) {
    const Bucket = bucket();
    if (!Bucket) { log('catalogue_snapshot_skipped', { reason, detail: 'S3_STL_BUCKET unset' }); return false; }
    try {
        const snapshot = await buildSnapshot(db, now);
        const body = JSON.stringify(snapshot);
        await (s3Client ?? s3()).send(new PutObjectCommand({
            Bucket, Key: SNAPSHOT_KEY, Body: body, ContentType: 'application/json', CacheControl: 'no-store',
        }));
        memory = { at: now.getTime(), snapshot };
        log('catalogue_snapshot_written', { reason, products: snapshot.products.length, bytes: Buffer.byteLength(body) });
        return true;
    } catch (err) {
        log('catalogue_snapshot_failed', { reason, error: err.message });
        return false;
    }
}

/**
 * The snapshot, or null when the caller must use the database: no bucket, not written
 * yet, too old, unreadable, or in a format this code does not know.
 */
export async function loadSnapshot({ s3Client, now = Date.now() } = {}) {
    const Bucket = bucket();
    if (!Bucket) return null;
    if (memory && now - memory.at < MEMORY_TTL_MS && isFresh(memory.snapshot, now)) return memory.snapshot;
    try {
        const res = await (s3Client ?? s3()).send(new GetObjectCommand({ Bucket, Key: SNAPSHOT_KEY }));
        const snapshot = JSON.parse(await res.Body.transformToString());
        if (snapshot?.format !== FORMAT || !Array.isArray(snapshot.products)
            || typeof snapshot.reviews !== 'object' || snapshot.reviews === null || Number.isNaN(Date.parse(snapshot.generatedAt))) {
            log('catalogue_snapshot_invalid', {});
            return null;
        }
        if (!isFresh(snapshot, now)) { log('catalogue_snapshot_stale', { generatedAt: snapshot.generatedAt }); return null; }
        memory = { at: now, snapshot };
        return snapshot;
    } catch (err) {
        if (err?.name !== 'NoSuchKey') log('catalogue_snapshot_read_failed', { error: err.message });
        return null;
    }
}

/**
 * Called by a route that just answered from the database because the snapshot was
 * unusable: write a new one (once at a time, at most every 5 minutes per container) so
 * the next visitor does not need the database.
 */
export function rebuildAfterFallback(db, reason, deps = {}) {
    const now = deps.now?.getTime?.() ?? Date.now();
    if (!bucket()) return Promise.resolve(false);
    if (inflight) return inflight;
    if (now - lastRebuildTry < REBUILD_RETRY_MS) return Promise.resolve(false);
    lastRebuildTry = now;
    inflight = refreshCatalogueSnapshot(db, reason, deps).finally(() => { inflight = null; });
    return inflight;
}

// ---- Answering from a snapshot: each returns null when only the database can answer exactly.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** GET /api/products. Same filters as the SQL: category, name/description search, archived hidden. */
export function listFromSnapshot(snapshot, query = {}) {
    const { category, search, show_archived: showArchived } = query;
    if (showArchived === 'true') return null;                       // archived products are not in the snapshot
    if (category !== undefined && typeof category !== 'string') return null;
    if (search !== undefined && typeof search !== 'string') return null;
    let rows = snapshot.products;
    if (category && category !== 'all') rows = rows.filter((p) => p.category === category);
    if (search) {
        // ILIKE treats % _ \ as wildcards and folds case by locale; only plain ASCII is matched here.
        if (/[%_\\]/.test(search) || /[^\x20-\x7e]/.test(search)) return null;
        const needle = search.toLowerCase();
        rows = rows.filter((p) => String(p.name ?? '').toLowerCase().includes(needle)
            || String(p.description ?? '').toLowerCase().includes(needle));
    }
    return rows;
}

/** GET /api/products/:id (uuid or slug), with images and reviews. */
export function productFromSnapshot(snapshot, param) {
    if (typeof param !== 'string') return null;
    const p = UUID_RE.test(param)
        ? snapshot.products.find((x) => String(x.id).toLowerCase() === param.toLowerCase())
        : snapshot.products.find((x) => x.slug === param);
    return p ? { ...p, reviews: snapshot.reviews[p.id] ?? [] } : null;
}

/** GET /api/products/:id/reviews. */
export function reviewsFromSnapshot(snapshot, param) {
    const p = productFromSnapshot(snapshot, param);
    return p ? p.reviews : null;
}

/** The rows /sitemap.xml lists: live products (is_archived = false), newest change first. */
export function sitemapProductsFromSnapshot(snapshot) {
    const time = (p) => (p.updated_at ? Date.parse(p.updated_at) : -Infinity);
    return snapshot.products
        .filter((p) => p.is_archived === false)
        .map(({ id, slug, name, image_url, updated_at }) => ({ id, slug, name, image_url, updated_at }))
        .sort((a, b) => time(b) - time(a));
}
