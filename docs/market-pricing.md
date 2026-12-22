# Market-linked printer pricing

Printer prices follow the cheapest **in-stock** price at trusted sellers, and the
admin panel (Admin → Pricing) shows, for every price, where to buy it.

Code: `backend/src/services/pricing/{sources,engine}.js`, `backend/src/services/price.sync.js`,
`backend/src/routes/pricing.routes.js`, `src/components/admin/PricingSection.tsx`.
Migration: `backend/migrations/021_market_pricing.sql`.

## How a price is decided

On `PriceSyncCadence` (EventBridge; four times a day since 2026-12-22, see below) the job reads the seller
listings (WooCommerce sellers in one batched request; others one page per second
per site, in parallel across sites, within the API Lambda's 90 s), then for each printer touched whose rule is
`auto` or `review` applies these rules in order (`engine.js`, all unit-tested):

1. Only quotes read in the last 36 h count.
2. Only **in-stock** quotes count. A sold-out cheap price is not a market price.
3. Reference = the cheapest in-stock quote. With 3+ quotes, one under 70% of the
   others' median is treated as a glitch or flash sale and skipped.
4. Target = reference × (1 + offset %), rounded to the rupee, clamped to the
   printer's *minimum* (cost + margin) and *maximum* (MRP; selling above MRP is illegal).
5. Moves under 1% are ignored.
6. Moves over 10% are never automatic: they wait for an admin.
7. Automatic moves need the same target on two consecutive checks.
8. If no trusted seller has it in stock, the price is held. Optionally, when *we*
   have stock, the last market price is raised by `scarcity_uplift_pct`, never above the MRP.

Only `products.price` (the stored list price) changes. Festival discounts are
applied at read time and are untouched. A price is written only if it still equals
what the decision was based on, so an admin's manual edit always wins.

## 'follow' mode: printers resold from trusted sellers

On `PriceSyncCadence` the job reads every
linked seller page: WOL3D (WooCommerce, one batched request), Ideal3D and
Robocraze (Shopify feeds) and 3Idea (the schema.org product data on each page).
For each printer whose rule is `follow` (`decideFollow` in `engine.js`):

- Our price = the cheapest seller that has it in stock (offset 0), to the rupee.
  Equal prices are broken by seller name, so the same data always picks the same
  seller. A page titled as a pre-order does not count as stock.
- A link whose product name changes (sellers reuse pages for other products)
  stops counting and is reported as failing; remove and re-add it once checked.
- A **rise** applies on that run, with no confirmation and no cap: an offer that
  ended must stop being sold at the offer price.
- A **drop** up to 10% applies once two runs agree (15 minutes). A bigger drop
  also applies with no admin, once three runs in a row read the same price
  (30 minutes), so a typo or glitch on a seller's page is gone before it counts.
- **No seller has it**, counting only readings from the last 45 minutes (3 checks): our stock goes to 0 and the old
  figure is kept in `price_rules.held_stock`. Units from an order cancelled
  meanwhile join the hold. When a seller restocks, the held stock is added back, but
  only once our price is no lower than that seller's. An admin's own stock edit clears
  the hold (their figure is what gets held next). A hold left by a rule that no
  longer follows a seller (mode changed, a change reverted, the listing removed)
  is given back on the next run.
- A printer we have at stock 0 when the sellers sell out has nothing held, so it
  stays at 0 when they restock.
- 2 failed reads in a row of any seller page (30 minutes) sends a Telegram alert.
- Reverting an applied change switches the rule to `review`, so the printer stops
  following sellers until it is set back to `follow`.
- The struck "was" price is the cheapest sellers' own pre-sale price, only when
  every seller at that price states the same one (WOL3D publishes it; Shopify
  compare-at prices are not used, being set freely; 3Idea publishes none).
- The MRP (`max_price`) still caps our price.
- The job runs in its own Lambda (`PriceSyncFunction`, 120 s, no public URL);
  the web API keeps its 20 s limit.
- Festival sales must not list a `follow` printer (see `festival.js`): its price
  already includes the seller's sale, and a fixed sale price would outlive it.

### Offer printers (`price_rules.offer`, migration 027)

A seller gives resellers no vendor discount on a product that is already on
offer, so the offer price is our cost and following it exactly leaves no margin.
For a printer flagged `offer` (Admin → Pricing → the rule, follow mode only) the
target is the cheapest in-stock seller's price plus a markup (`offerMarkup` and
`offerExtra` in `engine.js`):

| Seller price | Base markup |
|---|---|
| under ₹30,000 | +₹1,500 |
| ₹30,000 to ₹50,000 | +₹2,500 |
| ₹50,000 to ₹80,000 | +₹3,000 |
| ₹80,000 to ₹1,25,000 | +₹4,000 |
| ₹1,25,000 to ₹2,00,000 | +₹6,000 |
| ₹2,00,000 and over | +₹8,000 (the owner gave no tier above ₹2,50,000) |

The tiers are the owner's (2026-12-18); each band starts at its lower figure.
On top, +₹1,000 when the offer is 15% or more below the regular price, +₹500 at
8% or more, nothing under 8%.

An offer price is always below the MRP, so a flagged printer needs no other
evidence to take its markup. If a seller states its own pre-sale price the
markup never passes it, and `max_price` still caps it. What ends the markup is
the offer ending: when the cheapest in-stock seller's price jumps **10% or more**
above the last one read (`OFFER_ENDED_RISE_PCT`), the markup is not added (it
could pass the MRP, which is illegal), the `offer` flag is switched off, and an
admin gets a Telegram message. Tick "On offer" again for the next offer. The same
happens if the offer seller sells out and the next seller is at the regular price.
Printers without the flag are unchanged: the cheapest in-stock seller, offset 0.
Migration 027 flagged the 11 printers on offer on 2026-12-06. A paid order keeps its price.

Migration `024_follow_sellers.sql` links 56 printers to every trusted seller
that sells the same model (144 links; each pair checked by name, Combo / AMS /
bundle and price on 2026-12-03). Bundles with free filament follow only the
seller that sells that bundle. Not linked, so priced by hand: ProtoDesign
Kobra 3, Phrozen Sonic Mega 8K LCD and the Phrozen Wash & Cure Kit (no trusted
seller lists them). robu.in answers automated reads with a Cloudflare challenge, so it
is not a source; we do not route around a site's refusal.

Residual risk: an order placed in the minutes between a seller changing and the
next run is at the old price.

## Rollout (safe by default)

1. Apply `021_market_pricing.sql` in Neon as the table owner. Additive only.
2. Deploy. `PriceSyncAutoApply` defaults to `false` = **dry run**: the job only
   queues proposals; nothing changes a price without an admin approving it.
3. In Admin → Pricing open a printer, paste the seller's product-page link (the
   page is read immediately: check the seller's title names the *same model*, e.g.
   Combo vs not), set the rule's minimum and MRP.
4. After a week of proposals you agree with, set a printer's rule to **Auto** and
   deploy with `PriceSyncAutoApply=true`. Big moves still need approval.

Rollback: set `PriceSyncState=DISABLED` (stops the job), or revert any applied
change from the Recent changes list (also drops that printer to review mode).
Full removal: `DROP TABLE price_changes, price_listings, price_rules;`.

## Trusted sources

An allowlist in code (`sources.js`), not data: no admin account can make the
server fetch another host. Each source is read through its storefront's public
structured feed, never by scraping HTML. Current: Robocraze (Shopify `.js`),
WOL3D (WooCommerce Store API).

Not included on purpose: Amazon/Flipkart (terms forbid automated price reads;
price is a rotating third-party seller) and robu.in (returns 403 to automated
clients; we do not route around that). Variable WooCommerce products are refused
because their top-level price belongs to one variation.

Adding a source: add an entry to `SOURCES`, an adapter if the platform is new, and
a fixture test in `test/price.sources.test.mjs`. Verify first that its robots.txt
and terms allow reading product data.

## Limits to know

- `min_price` bounds the stored list price only. A percentage festival sale is applied on top at read time, so a customer can pay below it during a sale. Auto mode also follows sellers' own sale prices.
- Backorderable items can read as in stock (Shopify `available`, Woo `is_in_stock`).
- With two quotes there is no outlier check beyond the 10% step and two-run confirmation; a seller changing a listing's model is only caught by the owner reading the title shown beside each link.
- Auto mode requires both a minimum and a maximum (MRP).

- A link is a human decision: the algorithm never guesses which seller page is the
  same model. Wrong mappings are the biggest risk; the panel shows the seller's title for that reason.
- Shopify's feed does not expose "continue selling when out of stock", so a backorderable item can read as in stock.
- Quotes are GST-inclusive INR, the same basis as our prices.

## Compute budget: why the sync runs four times a day (2026-12-22)

Neon's free plan allows about 100 compute-hours a month and only sleeps the database after
5 idle minutes, so a job every 15 minutes kept it awake ~17 h a day (4.3 CU-h/day, 94% of
the month gone by 22 Dec). The price sync, product alerts and lead scoring now run together at
00:30 / 06:30 / 12:30 / 18:30 UTC (`PriceSyncCadence`, `ProductAlertsCadence`,
`LeadScoringCadence`), sharing one wake. Consequences: a seller **rise** is applied up to 6 h
late (sales in that gap are at the old, lower price); a **drop** waits for two runs to agree
(6-12 h); a reading counts for 7 h (`PriceSyncMaxAgeMin`, 420) so one failed read does not pull
a printer from sale; an admin is told after two failed reads in a row (12 h).
To go back after upgrading Neon: `PriceSyncCadence='rate(15 minutes)'`,
`ProductAlertsCadence='rate(1 hour)'`, `LeadScoringCadence='rate(1 hour)'`,
`PriceSyncMaxAgeMin='45'` (a parameter-only deploy).

Visitor reads of the catalogue are served from a shared S3 snapshot for the same reason: see `docs/catalogue-snapshot.md`.
