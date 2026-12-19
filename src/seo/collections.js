// @ts-check
/*
 * Printer collection pages: one per brand (/printers/elegoo) and one per budget
 * (/printers/under-50000). People search "elegoo", "creality 3d printer" or
 * "3d printer under 30000" and want a page about that, not one model's page;
 * Search Console showed those searches landing on a single product, or on
 * page 2 of /printers, and getting almost no clicks.
 *
 * The pages are generated from the catalogue, never written by hand, so every
 * name, price and count is one a customer can buy at today. Rules that keep
 * them honest and keep Google from seeing thin or duplicate pages:
 *  - A page exists only with enough printers behind it (MIN_BRAND, MIN_BUDGET).
 *  - A budget page that lists the same printers as a smaller budget, or as
 *    every printer in stock, is not made: it would duplicate another page.
 *  - Prices are what customers pay (festival prices included). Counts and price
 *    ranges use printers in stock; a brand page also lists its sold-out models,
 *    last, so a page does not vanish (and 404) the day one model sells out.
 *  - "Printer" means a product whose name says printer, as in faq.js: the
 *    category also holds scanners, engravers and wash stations.
 * One source for the React pages, their prerendered HTML and the sitemap
 * entries (scripts/prerender.mjs), like guides.js.
 */

import { FACTS, faqLd, isResinPrinter } from "./faq.js";
import { NEW_YEAR_OFFER, offerRegularPrice } from "./offers.js";
import { SITE_NAME, SITE_URL, PRINTER_CATEGORY, breadcrumbLd, itemListLd, plainText, productBrand } from "./site.js";

/** Budget ceilings in rupees; a page is "under" the ceiling. */
export const BUDGET_STEPS = [30000, 50000, 100000];
/** Printers (in stock) a page needs before it is worth Google's time. */
export const MIN_BRAND_IN_STOCK = 1;
export const MIN_BRAND_LISTED = 2;
export const MIN_BUDGET = 3;
/** Printers (in stock) below their regular price before the New Year offer page is worth making. */
export const MIN_OFFER = 3;

export const COLLECTION_CRUMBS = [{ name: "3D printers", path: "/printers" }];

const inr = (/** @type {number | string} */ n) => `₹${Math.round(Number(n)).toLocaleString("en-IN")}`;

/**
 * @typedef {{ id: string, name: string, price: number | string, stock: number, slug?: string, category?: string,
 *             sub_category?: string | null, specifications?: unknown, is_archived?: boolean,
 *             offer_regular?: number, offer_save?: number }} Printer
 * @typedef {{ kind: "brand" | "budget" | "offer", slug: string, path: string, name: string, h1: string, title: string,
 *             description: string, intro: string, items: Printer[], inStock: Printer[], min: number, max: number,
 *             faq: { q: string, a: string }[] }} Collection
 */

const slugify = (/** @type {string} */ s) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** A printer we list: priced, not archived, and named a printer. */
const isListedPrinter = (/** @type {Printer} */ p) =>
    p.category === PRINTER_CATEGORY && !p.is_archived && Number(p.price) > 0 && /\bprinter\b/i.test(p.name);

const byPrice = (/** @type {Printer} */ a, /** @type {Printer} */ b) => Number(a.price) - Number(b.price);
const name = (/** @type {Printer} */ p) => plainText(p.name, 200);
const nameList = (/** @type {Printer[]} */ ps, max = 6) =>
    `${ps.slice(0, max).map((p) => `${name(p)} (${inr(p.price)})`).join(", ")}${ps.length > max ? `, and ${ps.length - max} more` : ""}`;

/** "3 filament (FDM) and 2 resin printers", counting only what there is. */
function techMix(/** @type {Printer[]} */ ps) {
    const resin = ps.filter(isResinPrinter).length;
    const fdm = ps.length - resin;
    return [fdm && `${fdm} filament (FDM)`, resin && `${resin} resin`].filter(Boolean).join(" and ");
}

/** "a Creality" but "an ELEGOO": by the letter, which is right for the brands we sell. */
const a = (/** @type {string} */ word) => (/^[aeiou]/i.test(word) ? "an" : "a");

const shipping = `Prices include 18% GST and every printer ships free across India, dispatched in ${FACTS.dispatchDays} business days.`;

/** The first title that fits a search result's width. */
const fit = (/** @type {string[]} */ candidates) => candidates.find((t) => t.length <= 65) ?? plainText(candidates[candidates.length - 1], 65);

/**
 * "head + as many names as fit + tail" within a search result's 160 characters,
 * so a description never ends mid-list in an ellipsis.
 */
function describeWith(/** @type {string} */ head, /** @type {string[]} */ names, /** @type {string} */ tail) {
    let list = "";
    for (const n of names) {
        const next = list ? `${list}, ${n}` : n;
        if (`${head}${next}${tail}`.length > 160) break;
        list = next;
    }
    return list ? `${head}${list}${tail}` : `${head.replace(/: $/, "")}${tail}`;
}

/** @param {string} brand @param {Printer[]} inStock */
function brandCopy(brand, inStock) {
    const cheapest = inStock[0];
    const dearest = inStock[inStock.length - 1];
    const range = inStock.length === 1 ? inr(cheapest.price) : `${inr(cheapest.price)} to ${inr(dearest.price)}`;
    const noun = inStock.length === 1 ? "3D printer" : "3D printers";
    const faq = [
        {
            q: `How much does ${a(brand)} ${brand} 3D printer cost in India?`,
            a: `${inStock.length === 1 ? `The ${brand} 3D printer in stock here` : `The ${inStock.length} ${brand} 3D printers in stock here`} ${inStock.length === 1 ? "costs" : "cost"} ${inStock.length === 1 ? inr(cheapest.price) : `from ${inr(cheapest.price)} (${name(cheapest)}) to ${inr(dearest.price)} (${name(dearest)})`}. ${shipping}`,
        },
        { q: `Which ${brand} 3D printers are in stock?`, a: `${nameList(inStock, 8)}.` },
    ];
    const resin = inStock.find(isResinPrinter);
    const fdm = inStock.find((p) => !isResinPrinter(p));
    if (resin && fdm) {
        faq.push({
            q: `What is the cheapest ${brand} 3D printer?`,
            a: `The cheapest ${brand} filament (FDM) printer is the ${name(fdm)} at ${inr(fdm.price)}; the cheapest resin printer is the ${name(resin)} at ${inr(resin.price)}.`,
        });
    } else if (inStock.length > 1) {
        faq.push({ q: `What is the cheapest ${brand} 3D printer?`, a: `The ${name(cheapest)} at ${inr(cheapest.price)}.` });
    }
    return {
        h1: `${brand} 3D printers in India`,
        title: fit([`${brand} 3D Printers in India: Prices from ${inr(cheapest.price)} | ${SITE_NAME}`, `${brand} 3D Printer Price in India | ${SITE_NAME}`, `${brand} 3D Printers | ${SITE_NAME}`]),
        description: describeWith(`${inStock.length} ${brand} ${noun} in stock${inStock.length === 1 ? " at" : ", from"} ${range}: `, inStock.map(name), ". GST included, free shipping across India."),
        intro: `${inStock.length} ${brand} ${noun} in stock, ${inStock.length === 1 ? "at" : "from"} ${range}${techMix(inStock) ? `: ${techMix(inStock)}` : ""}. ${shipping}`,
        faq,
    };
}

/** @param {number} ceiling @param {Printer[]} inStock */
function budgetCopy(ceiling, inStock) {
    const cheapest = inStock[0];
    const dearest = inStock[inStock.length - 1];
    const label = inr(ceiling);
    return {
        h1: `3D printers under ${label} in India`,
        title: fit([`3D Printers Under ${label} in India: ${inStock.length} in Stock | ${SITE_NAME}`, `3D Printers Under ${label} in India | ${SITE_NAME}`, `3D Printers Under ${label} | ${SITE_NAME}`]),
        description: describeWith(`${inStock.length} 3D printers under ${label} in India, from ${inr(cheapest.price)}: `, inStock.map(name), ". GST included, free shipping across India."),
        intro: `${inStock.length} 3D printers in stock under ${label}, from ${inr(cheapest.price)} to ${inr(dearest.price)}: ${techMix(inStock)}. ${shipping}`,
        faq: [
            { q: `Which 3D printers cost under ${label}?`, a: `${nameList(inStock, 8)}.` },
            { q: `What is the cheapest 3D printer under ${label}?`, a: `The ${name(cheapest)} at ${inr(cheapest.price)}${isResinPrinter(cheapest) ? ", a resin printer" : ", a filament (FDM) printer"}.` },
            { q: `Do these prices include GST and shipping?`, a: shipping },
        ],
    };
}

/**
 * The New Year offer: printers priced below their regular price (offers.js),
 * biggest saving first, sold-out ones last. Each carries offer_regular and
 * offer_save for the page's struck price. Null with too few to be a page.
 * @param {Printer[]} printers
 * @returns {Collection | null}
 */
function offerCollection(printers) {
    const now = Date.now();
    const on = printers.flatMap((p) => {
        const regular = offerRegularPrice(p, now);
        return regular ? [{ ...p, offer_regular: regular, offer_save: Math.round(regular - Number(p.price)) }] : [];
    });
    const bySaving = (/** @type {Printer} */ x, /** @type {Printer} */ y) => (y.offer_save ?? 0) - (x.offer_save ?? 0) || byPrice(x, y);
    const inStock = on.filter((p) => p.stock > 0).sort(bySaving);
    if (inStock.length < MIN_OFFER) return null;
    const items = [...inStock, ...on.filter((p) => p.stock <= 0).sort(bySaving)];
    const maxSave = inStock[0].offer_save ?? 0;
    const brands = [...new Set(inStock.map((p) => plainText(productBrand(/** @type {any} */ (p)) ?? "", 40)).filter(Boolean))];
    const withSaving = (/** @type {Printer} */ p) => `${name(p)} ${inr(p.price)} (regular ${inr(p.offer_regular ?? 0)})`;
    const average = Math.round(inStock.reduce((s, p) => s + (p.offer_save ?? 0), 0) / inStock.length);
    const faq = [
        { q: "What are the New Year 3D printer offers in India?", a: `From 19 December 2026, ${inStock.length} printers in stock cost less than their regular price, by up to ${inr(maxSave)}: ${inStock.slice(0, 6).map(withSaving).join("; ")}${inStock.length > 6 ? `; and ${inStock.length - 6} more` : ""}. ${shipping}` },
        ...brands.slice(0, 3).map((brand) => {
            const mine = inStock.filter((p) => plainText(productBrand(/** @type {any} */ (p)) ?? "", 40) === brand);
            return { q: `Which ${brand} 3D printers are on offer?`, a: `${mine.map(withSaving).join("; ")}.` };
        }),
        { q: "How much can I save on a 3D printer in the New Year offer?", a: `Up to ${inr(maxSave)}, on the ${name(inStock[0])}. The average saving across the ${inStock.length} printers in stock is ${inr(average)}.` },
        { q: "How long does the New Year printer offer last?", a: "There is no fixed end date. Each offer price follows our suppliers' sale and holds while it runs; a printer goes back to its regular price when its supplier's offer ends. The price shown on the product page and at checkout is the price you pay." },
        { q: "Do these prices include GST and shipping?", a: shipping },
    ];
    const range = `${inr(inStock.reduce((m, p) => Math.min(m, Number(p.price)), Infinity))} to ${inr(inStock.reduce((m, p) => Math.max(m, Number(p.price)), 0))}`;
    return {
        kind: "offer", slug: NEW_YEAR_OFFER.slug, path: `/printers/${NEW_YEAR_OFFER.slug}`, name: NEW_YEAR_OFFER.name,
        h1: `New Year 3D printer offer in India: save up to ${inr(maxSave)}`,
        title: fit([`New Year 3D Printer Offer India: Save up to ${inr(maxSave)} | ${SITE_NAME}`, `New Year 3D Printer Offer in India | ${SITE_NAME}`, `3D Printer Offer | ${SITE_NAME}`]),
        description: describeWith(`${inStock.length} 3D printers below their regular price from 19 Dec 2026, save up to ${inr(maxSave)}: `, inStock.map((p) => `${name(p)} ${inr(p.price)}`), ". GST included, free shipping."),
        intro: `From 19 December 2026, ${inStock.length} 3D printers in stock cost less than their regular price, by up to ${inr(maxSave)}: ${brands.join(", ")}. Each price here is what the printer costs today (${range}), with the regular price struck through. Offer prices follow our suppliers' sales, so a printer returns to its regular price when its offer ends. ${shipping}`,
        items, inStock, min: Number(inStock.reduce((m, p) => Math.min(m, Number(p.price)), Infinity)), max: Number(inStock.reduce((m, p) => Math.max(m, Number(p.price)), 0)), faq,
    };
}

/**
 * Every collection the catalogue supports right now, brands first (A to Z),
 * then budgets (smallest first).
 * @param {Printer[]} products
 * @returns {Collection[]}
 */
export function resolveCollections(products) {
    const printers = products.filter(isListedPrinter);
    const stocked = printers.filter((p) => p.stock > 0).sort(byPrice);
    /** @type {Collection[]} */
    const out = [];
    // First, so it leads every list of collections while the offer runs.
    const offer = offerCollection(printers);
    if (offer) out.push(offer);

    /** @type {Map<string, { names: Map<string, number>, items: Printer[] }>} */
    const brands = new Map();
    for (const p of printers) {
        const brand = plainText(productBrand(/** @type {any} */ (p)) ?? "", 40);
        const slug = slugify(brand);
        if (!slug) continue;
        const entry = brands.get(slug) ?? { names: new Map(), items: [] };
        entry.names.set(brand, (entry.names.get(brand) ?? 0) + 1);
        entry.items.push(p);
        brands.set(slug, entry);
    }
    for (const [slug, { names, items }] of [...brands].sort(([a], [b]) => a.localeCompare(b))) {
        const inStock = items.filter((p) => p.stock > 0).sort(byPrice);
        if (inStock.length < MIN_BRAND_IN_STOCK || items.length < MIN_BRAND_LISTED) continue;
        // "Bambu Lab" or "BAMBU LAB": the spelling most listings use.
        const brand = [...names].sort((a, b) => b[1] - a[1])[0][0];
        const listed = [...inStock, ...items.filter((p) => p.stock <= 0).sort(byPrice)];
        out.push({
            kind: "brand", slug, path: `/printers/${slug}`, name: brand, items: listed, inStock,
            min: Number(inStock[0].price), max: Number(inStock[inStock.length - 1].price), ...brandCopy(brand, inStock),
        });
    }

    let previous = "";
    for (const ceiling of BUDGET_STEPS) {
        const inStock = stocked.filter((p) => Number(p.price) < ceiling);
        const key = inStock.map((p) => p.id).join(",");
        // The same printers as a smaller budget, or as /printers itself, add nothing.
        if (inStock.length < MIN_BUDGET || key === previous || inStock.length === stocked.length) continue;
        previous = key;
        out.push({
            kind: "budget", slug: `under-${ceiling}`, path: `/printers/under-${ceiling}`, name: `Under ${inr(ceiling)}`,
            items: inStock, inStock, min: Number(inStock[0].price), max: Number(inStock[inStock.length - 1].price), ...budgetCopy(ceiling, inStock),
        });
    }
    return out;
}

/** How a collection is named in a link list. */
export const collectionLabel = (/** @type {Collection} */ c) =>
    c.kind === "brand" ? `${c.name} 3D printers` : c.kind === "offer" ? "New Year 3D printer offer" : `3D printers ${c.name.toLowerCase()}`;

/** The brand page a printer belongs to, if it has one. */
export const brandCollectionFor = (/** @type {Collection[]} */ collections, /** @type {{ id: string }} */ p) =>
    collections.find((c) => c.kind === "brand" && c.items.some((x) => x.id === p.id));

/** Structured data: breadcrumbs, the printers listed, and the questions answered. */
export const collectionLd = (/** @type {Collection} */ c) => [
    breadcrumbLd([...COLLECTION_CRUMBS, { name: c.kind === "budget" ? c.h1 : c.name, path: c.path }]),
    { ...itemListLd(c.inStock), name: c.h1 },
    faqLd(c.faq, c.path),
];

export const collectionUrl = (/** @type {Collection} */ c) => `${SITE_URL}${c.path}`;
