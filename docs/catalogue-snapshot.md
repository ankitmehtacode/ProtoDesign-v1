# Catalogue snapshot

Public catalogue reads are answered from one JSON object in S3
(`snapshots/catalogue.json` in the app bucket) instead of the database, so that
browsing the shop does not wake Neon. Code: `backend/src/services/catalogue.snapshot.js`.

## Why

Neon bills compute by the hour the database is awake and only sleeps it after 5 idle
minutes. On 2026-12-22 the API logged 165 catalogue reads a day (list 70, product 55,
reviews 40) plus sitemap fetches from crawlers: a request every few minutes, so the
database was awake ~17 h a day and 94% of the month's 100 compute-hours was gone.

## What is answered from it

`GET /api/products` (category and plain-text search), `GET /api/products/:id` (uuid or
slug, with images and reviews), `GET /api/products/:id/reviews` and `/sitemap.xml`.
The response header `X-Catalogue-Source` says `snapshot` or `database`.

Everything else reads the database as before, including checkout, the cart, orders,
tracking, the Merchant feed, and **any request carrying a login** (the admin panel and
signed-in customers). Festival prices are applied when answering, not stored.

The database answers when the snapshot is missing, older than 8 hours
(`CATALOGUE_SNAPSHOT_MAX_AGE_MIN`, 30 to 2880), unreadable, or the request is one it
cannot answer exactly: `show_archived=true`, a search with `% _ \` or non-ASCII text, an
archived or unknown product. A fallback read writes a new snapshot (once, at most every
5 minutes per container) before it answers.

## Who rewrites it

- every price-sync run (four a day, see `docs/market-pricing.md`), changed or not, so it is
  never older than the sync interval;
- `requestSiteRebuild`, i.e. admin product create / update / delete / archive / restore /
  bulk, the catalogue sync, and price sync when it changed a price. It is written
  **before** the Vercel rebuild is requested, because the build prerenders from the API;
- a posted or deleted review.

## What can be out of date

Stock changed by orders is not rewritten on each order: a sold-out product can show
"in stock" until the next rewrite (at most a few hours). Checkout checks stock and price
against the database, so nobody is charged a stale price. Rows changed by hand in the
Neon console appear at the next rewrite; to publish at once, open the admin product page
and save any product, or wait for the next sync burst.

## Failure behaviour

Writes never throw: a failed write is logged (`catalogue_snapshot_failed`) and the old
object keeps serving until it expires, then readers use the database. Reads that fail are
logged (`catalogue_snapshot_read_failed`) and fall back. With `S3_STL_BUCKET` unset
(local runs, tests) nothing is read or written.

## Turning it off

Remove `S3_STL_BUCKET` from the API function's environment (every read then uses the
database), or deploy with a short `CATALOGUE_SNAPSHOT_MAX_AGE_MIN`. After upgrading the
Neon plan it can stay on: it only saves compute.
