// Brand and budget collection pages (src/seo/collections.js): which pages exist,
// and that every number on them comes from the catalogue.
//
//   node --test src/seo/collections.test.js

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { NEW_YEAR_OFFER } from "./offers.js";
import { BUDGET_STEPS, brandCollectionFor, collectionLabel, collectionLd, resolveCollections } from "./collections.js";

let n = 0;
const printer = (name, price, o = {}) => ({
    id: `p${++n}`, slug: `p-${n}`, name, price, stock: 3, category: "3d_printer", is_archived: false, specifications: {}, ...o,
});

const catalogue = () => [
    printer("ELEGOO Mars 5 Ultra 3D Printer", 31840, { sub_category: "SLA" }),
    printer("ELEGOO Centauri Carbon 3D Printer", 24999),
    printer("ELEGOO Neptune 4 Pro 3D Printer", 18999),
    printer("Elegoo Jupiter 2 Large-Format Resin 3D Printer", 99999, { stock: 0 }),
    printer("Creality K2 Pro Combo 3D Printer", 87111),
    printer("Creality Ender-3 V4 Combo 3D Printer", 21000),
    printer("Bambu Lab A1 Mini 3D Printer", 21499),
    printer("ELEGOO Mercury Plus 3.0 Wash and Cure Station", 16999),
    printer("Creality Falcon2 22W Laser Engraver", 80345),
    printer("Creality CR-Scan Raptor 3D Scanner", 50000),
];

const bySlug = (cs, slug) => cs.find((c) => c.slug === slug);

describe("which pages exist", () => {
    it("makes a brand page for a brand with 2+ printers and one in stock, and not for a lone printer", () => {
        const cs = resolveCollections(catalogue());
        assert.ok(bySlug(cs, "elegoo"));
        assert.ok(bySlug(cs, "creality"));
        assert.equal(bySlug(cs, "bambu-lab"), undefined, "one Bambu printer is a product page, not a collection");
    });

    it("leaves out wash stations, scanners, engravers, archived and unpriced products", () => {
        const cs = resolveCollections([
            ...catalogue(),
            printer("ELEGOO Old 3D Printer", 9999, { is_archived: true }),
            printer("ELEGOO Free 3D Printer", 0),
        ]);
        const names = bySlug(cs, "elegoo").items.map((p) => p.name);
        assert.ok(!names.some((x) => /Mercury|Old|Free/.test(x)), names.join());
        assert.ok(!bySlug(cs, "creality").items.some((p) => /Scanner|Engraver/.test(p.name)));
    });

    it("keeps a brand page when one model sells out, but drops it when none is in stock", () => {
        const cs = resolveCollections(catalogue());
        const elegoo = bySlug(cs, "elegoo");
        assert.equal(elegoo.inStock.length, 3);
        assert.equal(elegoo.items.length, 4);
        assert.equal(elegoo.items.at(-1).stock, 0, "sold-out models are listed last");
        const allOut = catalogue().map((p) => (/ELEGOO/i.test(p.name) ? { ...p, stock: 0 } : p));
        assert.equal(bySlug(resolveCollections(allOut), "elegoo"), undefined);
    });

    it("merges spellings of a brand into one page named by the commonest spelling", () => {
        const elegoo = bySlug(resolveCollections(catalogue()), "elegoo");
        assert.equal(elegoo.name, "ELEGOO");
        assert.equal(resolveCollections(catalogue()).filter((c) => c.slug === "elegoo").length, 1);
    });

    it("takes the brand from the Brand specification when the name does not say", () => {
        const cs = resolveCollections([
            printer("Nova X1 3D Printer", 12000, { specifications: { Brand: "Nova" } }),
            printer("Nova X2 3D Printer", 15000, { specifications: [{ key: "Brand", value: "Nova" }] }),
        ]);
        assert.equal(bySlug(cs, "nova").name, "Nova");
    });
});

describe("budget pages", () => {
    it("lists printers priced under the ceiling, in stock, cheapest first", () => {
        const cs = resolveCollections(catalogue());
        const b = bySlug(cs, "under-30000");
        assert.deepEqual(b.items.map((p) => p.price), [18999, 21000, 21499, 24999]);
        assert.ok(b.items.every((p) => p.stock > 0));
    });

    it("needs 3 printers, and never repeats the printers of a smaller budget or the whole range", () => {
        const cs = resolveCollections(catalogue());
        const budgets = cs.filter((c) => c.kind === "budget").map((c) => c.slug);
        assert.ok(budgets.includes("under-30000"));
        // 30,000 -> 4 printers; 50,000 -> adds 31,840 (5); 1,00,000 -> everything in stock, so /printers already is that page.
        assert.deepEqual(budgets, ["under-30000", "under-50000"]);
        const few = resolveCollections([printer("A 3D Printer", 1000), printer("B 3D Printer", 2000), printer("C 3D Printer", 99999999)]);
        assert.equal(few.filter((c) => c.kind === "budget").length, 0, "2 printers under the ceiling is too thin");
    });

    it("counts a sale price, not the list price", () => {
        const cs = resolveCollections([...catalogue(), printer("ELEGOO Sale 3D Printer", 29999)]);
        assert.ok(bySlug(cs, "under-30000").items.some((p) => /Sale/.test(p.name)));
    });
});

describe("what a page says", () => {
    const cs = resolveCollections(catalogue());

    it("states counts and prices that match its printers", () => {
        const e = bySlug(cs, "elegoo");
        assert.match(e.intro, /^3 ELEGOO 3D printers in stock, from ₹18,999 to ₹31,840/);
        assert.match(e.description, /^3 ELEGOO 3D printers in stock, from ₹18,999 to ₹31,840: /);
        assert.ok(e.description.endsWith(". GST included, free shipping across India."));
        assert.ok(!e.description.includes("…"), "lists whole names or none, never cuts one off");
        assert.match(e.faq[0].a, /from ₹18,999 \(ELEGOO Neptune 4 Pro 3D Printer\) to ₹31,840 \(ELEGOO Mars 5 Ultra 3D Printer\)/);
        assert.deepEqual([e.min, e.max], [18999, 31840]);
    });

    it("says \"an\" before a vowel and \"a\" before a consonant", () => {
        assert.equal(bySlug(cs, "elegoo").faq[0].q, "How much does an ELEGOO 3D printer cost in India?");
        assert.equal(bySlug(cs, "creality").faq[0].q, "How much does a Creality 3D printer cost in India?");
    });

    it("never names a sold-out printer as available", () => {
        const e = bySlug(cs, "elegoo");
        assert.ok(!JSON.stringify([e.intro, e.description, e.faq]).includes("Jupiter"));
    });

    it("splits filament and resin truthfully", () => {
        assert.match(bySlug(cs, "elegoo").intro, /2 filament \(FDM\) and 1 resin/);
    });

    it("fits a search result: title near 65 characters, description under 161", () => {
        for (const c of cs) {
            assert.ok(c.title.length <= 65, `${c.title} (${c.title.length})`);
            assert.ok(c.description.length <= 160, c.description);
            assert.ok(c.title.includes("ProtoDesign") || c.title.length <= 65);
        }
    });

    it("has unique paths and titles, so no two pages compete for the same search", () => {
        assert.equal(new Set(cs.map((c) => c.path)).size, cs.length);
        assert.equal(new Set(cs.map((c) => c.title)).size, cs.length);
        assert.equal(new Set(cs.map((c) => c.description)).size, cs.length);
    });

    it("labels links by what the page is", () => {
        assert.equal(collectionLabel(bySlug(cs, "elegoo")), "ELEGOO 3D printers");
        assert.equal(collectionLabel(bySlug(cs, "under-30000")), "3D printers under ₹30,000");
    });

    it("emits breadcrumbs, a list of the printers in stock and the FAQ", () => {
        const ld = collectionLd(bySlug(cs, "elegoo"));
        assert.deepEqual(ld.map((x) => x["@type"]), ["BreadcrumbList", "ItemList", "FAQPage"]);
        assert.equal(ld[1].numberOfItems, 3);
        assert.equal(ld[2].mainEntity.length, bySlug(cs, "elegoo").faq.length);
    });

    it("finds the brand page for a printer, and none for one without", () => {
        const elegoo = catalogue().find((p) => /Neptune/.test(p.name));
        const cs2 = resolveCollections([elegoo, ...catalogue().filter((p) => p !== elegoo)]);
        assert.equal(brandCollectionFor(cs2, elegoo)?.slug, "elegoo");
        assert.equal(brandCollectionFor(cs2, { id: "nope" }), undefined);
    });
});

describe("safety", () => {
    it("makes no pages from an empty or unusable catalogue", () => {
        assert.deepEqual(resolveCollections([]), []);
        assert.deepEqual(resolveCollections([printer("X", "abc"), printer("Y 3D Printer", -5)]), []);
    });

    it("never builds a slug from markup or odd characters", () => {
        const cs = resolveCollections([
            printer("<b>Evil</b> 3D Printer", 100, { specifications: { Brand: "Evil <script>/../x" } }),
            printer("Evil 2 3D Printer", 200, { specifications: { Brand: "Evil <script>/../x" } }),
        ]);
        for (const c of cs) assert.match(c.slug, /^[a-z0-9-]+$/, c.slug);
    });

    it("exposes the budget ceilings it uses", () => assert.deepEqual(BUDGET_STEPS, [30000, 50000, 100000]));
});

describe("the New Year offer page", () => {
    // Printers the campaign knows, at their regular price, then marked down.
    const ids = Object.keys(NEW_YEAR_OFFER.regular);
    const onSale = (i, price, o = {}) => printer(`Bambu Lab Test ${i} 3D Printer`, price, { id: ids[i], ...o });
    const regular = (i) => NEW_YEAR_OFFER.regular[ids[i]];
    const base = () => [onSale(0, regular(0) - 3000), onSale(1, regular(1) - 5000), onSale(2, regular(2) - 2000), printer("ELEGOO Neptune 4 Pro 3D Printer", 18999), printer("ELEGOO Mars 5 Ultra 3D Printer", 31840)];
    const offer = (cs) => cs.find((c) => c.kind === "offer");

    it("exists once enough printers are below their regular price, and comes first", () => {
        const cs = resolveCollections(base());
        assert.equal(offer(cs)?.path, "/printers/new-year-offer");
        assert.equal(cs[0].kind, "offer");
    });

    it("never calls a printer on offer unless its price is below regular", () => {
        const cs = resolveCollections([onSale(0, regular(0)), onSale(1, regular(1) + 500), onSale(2, regular(2) - 1), ...base().slice(3)]);
        assert.equal(offer(cs), undefined, "one printer below regular is not a page");
        const c = offer(resolveCollections([...base(), onSale(3, regular(3)), onSale(4, regular(4) + 10)]));
        assert.deepEqual(c.items.map((p) => p.id).sort(), [ids[0], ids[1], ids[2]].sort());
    });

    it("states each saving as regular minus today's price, biggest first, sold-out last", () => {
        const c = offer(resolveCollections([...base(), onSale(3, regular(3) - 9000, { stock: 0 })]));
        assert.deepEqual(c.inStock.map((p) => p.offer_save), [5000, 3000, 2000]);
        assert.equal(c.items.at(-1).id, ids[3]);
        for (const p of c.items) assert.equal(p.offer_regular - Number(p.price), p.offer_save);
        assert.match(c.h1, /save up to ₹5,000/);
        assert.match(c.faq[0].a, /up to ₹5,000/);
    });

    it("promises no end date and drops out of range dates", () => {
        const c = offer(resolveCollections(base()));
        assert.match(c.faq.map((f) => f.a).join(" "), /no fixed end date/);
        assert.equal(collectionLd(c).length, 3);
        assert.match(collectionLabel(c), /New Year/);
    });
});
