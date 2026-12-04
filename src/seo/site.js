// @ts-check
/*
 * Single source of truth for search metadata. Read by the React app (Seo.tsx,
 * for client-side navigation) and by scripts/prerender.mjs (which writes a
 * static HTML file per route so crawlers that do not run JavaScript, and
 * Google's first pass before rendering, see the right title, description,
 * canonical URL, structured data and a text summary).
 *
 * Plain JS with JSDoc so Node can import it without a TypeScript step.
 *
 * Copy rules: every claim here must be true of the business today. Delivery
 * times, materials and file formats below come from the shipping policy and
 * the quote page; change them there and here together.
 */

export const SITE_URL = "https://www.protodesignstudio.com";
export const SITE_NAME = "ProtoDesign";
export const DEFAULT_IMAGE = `${SITE_URL}/og-image.png`;

export const ORG = {
    legalName: "Zon Robotics and AI Pvt. Ltd.",
    cin: "U72100MP2025PTC077687",
    gstin: "23AACCZ6818Q1ZO",
    email: "help@protodesignstudio.com",
    telephone: "+91-8249581682",
    address: {
        streetAddress: "01, Marg, Jawahar Tekri, Sinhasa",
        addressLocality: "Indore",
        addressRegion: "Madhya Pradesh",
        postalCode: "452009",
        addressCountry: "IN",
    },
    logo: `${SITE_URL}/apple-touch-icon.png`,
    // Certificate of Incorporation, 7 July 2025.
    foundingDate: "2025-07-07",
    description: "ProtoDesign is a 3D printing service and 3D printer store in Indore, India, operated by Zon Robotics and AI Pvt. Ltd. It prints customers' STL, OBJ, 3MF and STEP files in PLA, PETG and ABS, sells made-to-order 3D printed products, 3D printers, filament and resin, and ships across India.",
    // Official profiles, as linked in the site footer. Lets search engines and
    // AI assistants tie these accounts to this business.
    sameAs: [
        "https://www.instagram.com/protodesignstudio.3d/",
        "https://www.youtube.com/@ProtoDesignStudio3d",
        "https://www.facebook.com/profile.php?id=61586266060055",
    ],
    grievanceOfficer: "Ankit Kumar Mehta",
};

/** When the phone is answered and the workshop is open (contact and Indore pages). */
export const OPEN_HOURS = "Mon–Sat, 10 AM – 7 PM";

/**
 * @typedef {{ name: string, path: string }} Crumb
 * @typedef {{
 *   title: string,
 *   description: string,
 *   h1?: string,
 *   heading?: string,
 *   intro?: string,
 *   noindex?: boolean,
 *   crumbs?: Crumb[],
 *   service?: boolean,
 *   category?: string,
 * }} PageMeta
 */

/** @type {Record<string, PageMeta>} */
export const PAGES = {
    "/": {
        title: "3D Printing Service & 3D Printers in India | ProtoDesign",
        description:
            "Instant 3D printing quotes: upload an STL, OBJ, 3MF or STEP file, printed in PLA, PETG or ABS and delivered across India. Shop 3D printers and filament too.",
        h1: "Make it real: 3D printing service and 3D printers in India",
        intro: "Upload a model for an instant quote, or shop the printers, filament and resin we print with. Based in Indore, shipping across India: metro cities in 3–5 working days, the rest of India in 5–7.",
    },
    "/custom": {
        title: "Online 3D Printing Service in India: Instant Quote | ProtoDesign",
        description:
            "Get an instant price for custom 3D printing. Upload an STL, OBJ, 3MF or STEP file up to 200 MB, choose PLA, PETG or ABS, and we print and ship anywhere in India.",
        h1: "Custom 3D printing with an instant quote",
        intro: "Upload an STL, OBJ, 3MF or STEP file up to 200 MB. Choose PLA, PETG or ABS and a colour, see the estimated weight, print time and price, then send the job. We check the file, email you a payment link, print it and ship it anywhere in India.",
        crumbs: [{ name: "Custom 3D printing", path: "/custom" }],
        service: true,
    },
    "/printer-advisor": {
        title: "Which 3D Printer Should I Buy? Free Printer Advisor | ProtoDesign",
        description:
            "Answer three questions about your budget, what you want to print and which materials, and get the three best 3D printers in stock in India, with prices in rupees.",
        h1: "Which 3D printer should you buy?",
        intro: "Tell us your budget, what you want to print and which materials. We match you with the best three printers we have in stock, and say why each one fits.",
        crumbs: [{ name: "3D printers", path: "/printers" }, { name: "Printer advisor", path: "/printer-advisor" }],
    },
    "/filament-calculator": {
        title: "3D Printer Filament Usage & Cost Calculator | ProtoDesign",
        description:
            "Work out how much PLA, PETG, ABS or carbon-fibre filament you use a month, how often you need a new spool, and what it costs in rupees.",
        h1: "How much filament do you use?",
        intro: "Enter how many prints you make a week and how heavy they are. See your monthly filament use, how long a spool lasts and the monthly cost at our prices.",
        crumbs: [{ name: "Filaments", path: "/filaments" }, { name: "Filament calculator", path: "/filament-calculator" }],
    },
    "/shop": {
        title: "Buy 3D Printers, Filament & Resin Online in India | ProtoDesign",
        description:
            "Shop 3D printers, PLA and PETG filament, resin, accessories and spare parts online. Dispatched in 2–3 business days and delivered across India.",
        h1: "Everything we print with",
        intro: "3D printers, filament, resin, accessories and spare parts. In-stock orders are dispatched in 2–3 business days and delivered across India.",
        crumbs: [{ name: "Shop", path: "/shop" }],
    },
    // "3d printer price in india" and its variants are the most searched
    // queries this page shows for (Search Console, Oct 2026).
    "/printers": {
        title: "3D Printer Price in India: Buy FDM & Resin Printers | ProtoDesign",
        description:
            "Compare 3D printer prices in India: Bambu Lab, Creality, ELEGOO, Anycubic and more, GST included, free shipping on every printer. Delivered from Indore.",
        h1: "3D printers",
        // The page's visible heading (CategoryPage title in App.tsx); h1 stays
        // the category's name in navigation and breadcrumbs.
        heading: "3D printer prices in India",
        intro: "FDM and resin 3D printers, plus 3D scanners and laser engravers, priced in rupees with GST included and free shipping across India.",
        crumbs: [{ name: "Shop", path: "/shop" }, { name: "3D printers", path: "/printers" }],
        category: "3d_printer",
    },
    "/printables": {
        title: "3D Printed Products & Decor to Buy in India | ProtoDesign",
        description: "3D printed decor, gifts, organisers and fidget toys, made to order in PLA or PETG at our Indore workshop. GST included, shipped across India.",
        h1: "3D printables",
        intro: "3D printed pieces, made to order at our workshop in Indore.",
        crumbs: [{ name: "Shop", path: "/shop" }, { name: "3D printables", path: "/printables" }],
        category: "3dprintables",
    },
    "/filaments": {
        title: "3D Printer Filament Online in India: PLA, PETG, ABS | ProtoDesign",
        description: "Buy 3D printer filament online in India: PLA, PETG, ABS and engineering materials for FDM printers.",
        h1: "3D printer filament",
        intro: "Filament for FDM printers, delivered across India.",
        crumbs: [{ name: "Shop", path: "/shop" }, { name: "Filament", path: "/filaments" }],
        category: "filament",
    },
    "/resins": {
        title: "3D Printer Resin Online in India | ProtoDesign",
        description: "Buy photopolymer resin for SLA, DLP and LCD resin 3D printers online in India. GST included, dispatched from Indore in 2–3 business days.",
        h1: "3D printer resin",
        intro: "Photopolymer resins for SLA and DLP printers.",
        crumbs: [{ name: "Shop", path: "/shop" }, { name: "Resin", path: "/resins" }],
        category: "resin",
    },
    "/accessories": {
        title: "3D Printer Accessories Online in India | ProtoDesign",
        description: "3D printer tools, upgrades and accessories, GST included and delivered across India. Orders with a printer accessory paid online ship free.",
        h1: "3D printer accessories",
        intro: "Tools and upgrades for your printer.",
        crumbs: [{ name: "Shop", path: "/shop" }, { name: "Accessories", path: "/accessories" }],
        category: "accessory",
    },
    "/spare-parts": {
        title: "3D Printer Spare Parts Online in India | ProtoDesign",
        description: "Replacement and spare parts for 3D printer maintenance and repair, delivered across India.",
        h1: "3D printer spare parts",
        intro: "Replacement parts for maintenance and repair.",
        crumbs: [{ name: "Shop", path: "/shop" }, { name: "Spare parts", path: "/spare-parts" }],
        category: "spare_part",
    },
    "/contact": {
        title: "Contact ProtoDesign: 3D Printing in Indore, India",
        description: "Reach ProtoDesign by email at help@protodesignstudio.com or phone +91 8249581682. Based in Indore, Madhya Pradesh.",
        crumbs: [{ name: "Contact", path: "/contact" }],
    },
    "/shipping-policy": { title: "Shipping Policy | ProtoDesign", description: "Dispatch in 2–3 business days; delivery in 3–5 working days to metro cities and 5–7 to the rest of India." },
    "/return-policy": { title: "Return Policy | ProtoDesign", description: "Returns within 7 days of delivery for items that arrive defective, damaged or not as described." },
    "/refund-policy": { title: "Refund Policy | ProtoDesign", description: "Cancel within 7 days of ordering, before dispatch. Damaged, defective or wrong items reported within 7 days of delivery are replaced or refunded." },
    "/privacy-policy": { title: "Privacy Policy | ProtoDesign", description: "What ProtoDesign collects to fulfil orders and answer enquiries, and the usage data kept only if you allow analytics. Run by Zon Robotics and AI Pvt. Ltd." },
    "/terms-and-conditions": { title: "Terms and Conditions | ProtoDesign", description: "Terms for buying from ProtoDesign, a brand of Zon Robotics and AI Pvt. Ltd., Indore: GST-inclusive prices, no fee on UPI, and card and net banking fees." },

    // Private or transactional: kept out of search results.
    "/auth": { title: "Sign in | ProtoDesign", description: "Sign in to ProtoDesign.", noindex: true },
    "/cart": { title: "Cart | ProtoDesign", description: "Your cart.", noindex: true },
    "/checkout": { title: "Checkout | ProtoDesign", description: "Checkout.", noindex: true },
    "/orders": { title: "Your orders | ProtoDesign", description: "Your orders.", noindex: true },
    "/profile": { title: "Your profile | ProtoDesign", description: "Your profile.", noindex: true },
    "/admin": { title: "Admin | ProtoDesign", description: "Admin.", noindex: true },
    "/bulk-upload": { title: "Bulk upload | ProtoDesign", description: "Admin bulk upload.", noindex: true },
    "/forgot-password": { title: "Reset password | ProtoDesign", description: "Reset your password.", noindex: true },
    "/reset-password": { title: "Reset password | ProtoDesign", description: "Reset your password.", noindex: true },
};

export const NOT_FOUND = { title: "Page not found | ProtoDesign", description: "This page does not exist.", noindex: true };

// --- Structured data (schema.org JSON-LD) ------------------------------------

export const organizationLd = () => ({
    "@context": "https://schema.org",
    "@type": "Organization",
    "@id": `${SITE_URL}/#organization`,
    name: SITE_NAME,
    legalName: ORG.legalName,
    url: SITE_URL,
    logo: ORG.logo,
    email: ORG.email,
    telephone: ORG.telephone,
    identifier: { "@type": "PropertyValue", propertyID: "CIN", value: ORG.cin },
    taxID: ORG.gstin,
    foundingDate: ORG.foundingDate,
    description: ORG.description,
    sameAs: ORG.sameAs,
    address: { "@type": "PostalAddress", ...ORG.address },
    contactPoint: [
        { "@type": "ContactPoint", contactType: "customer service", email: ORG.email, telephone: ORG.telephone, areaServed: "IN", availableLanguage: ["en", "hi"] },
    ],
    areaServed: { "@type": "Country", name: "India" },
});

export const websiteLd = () => ({
    "@context": "https://schema.org",
    "@type": "WebSite",
    "@id": `${SITE_URL}/#website`,
    name: SITE_NAME,
    url: SITE_URL,
    inLanguage: "en-IN",
    publisher: { "@id": `${SITE_URL}/#organization` },
});

/** @param {Crumb[]} crumbs */
export const breadcrumbLd = (crumbs) => ({
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [{ name: "Home", path: "/" }, ...crumbs].map((c, i) => ({
        "@type": "ListItem",
        position: i + 1,
        name: c.name,
        item: `${SITE_URL}${c.path}`,
    })),
});

export const quoteServiceLd = () => ({
    "@context": "https://schema.org",
    "@type": "Service",
    serviceType: "3D printing service",
    name: "Custom 3D printing with instant quote",
    provider: { "@id": `${SITE_URL}/#organization` },
    areaServed: { "@type": "Country", name: "India" },
    url: `${SITE_URL}/custom`,
    description: PAGES["/custom"].description,
});

// Mirrors backend/src/services/order.service.js: an order containing a 3D
// printer or an accessory ships free when paid online; any other order pays
// ONLINE_SHIPPING_PAISE.
export const PRINTER_CATEGORY = "3d_printer";
export const ACCESSORY_CATEGORY = "accessory";
/** @param {{ category?: string }} p */
export const shipsFree = (p) => p.category === PRINTER_CATEGORY || p.category === ACCESSORY_CATEGORY;
const ONLINE_SHIPPING_INR = 199;

/**
 * @typedef {{ name: string, slug?: string, id: string, description?: string, short_description?: string,
 *             price: number | string, list_price?: number | string, stock: number, image_url?: string | null,
 *             images?: string[], category?: string, specifications?: unknown,
 *             festival?: { name: string, ends_at: string, gift?: { label: string } } | null }} SeoProduct
 */

/**
 * @param {SeoProduct} p
 * @param {string} categoryName
 * @param {string} categoryPath
 */
export const productLd = (p, categoryName, categoryPath) => {
    const url = productUrl(p);
    const specs = specMap(p.specifications);
    const grams = parseFloat(specs["Approx. weight"] ?? "");
    const brand = productBrand(p);
    const regular = festivalRegularPrice(p);
    const comparable = comparableSpecs(p.specifications);
    return [
        {
            "@context": "https://schema.org",
            "@type": "Product",
            name: plainText(p.name, 200),
            url,
            description: plainText(p.short_description || p.description || p.name, 5000),
            image: p.images?.length ? p.images : p.image_url ? [p.image_url] : undefined,
            sku: p.id,
            // The maker, not the shop: a Bambu Lab printer is not a ProtoDesign product.
            brand: brand ? { "@type": "Brand", name: brand } : undefined,
            model: specLookup(p.specifications, MODEL_KEYS),
            // The specs shoppers compare printers on, under one name each.
            additionalProperty: comparable.length
                ? comparable.map(([name, value]) => ({ "@type": "PropertyValue", name, value }))
                : undefined,
            category: categoryName,
            material: specs.Material || undefined,
            weight: grams > 0 ? { "@type": "QuantitativeValue", value: grams, unitCode: "GRM" } : undefined,
            // Credits the original design (required by CC BY licences).
            isBasedOn: specs.Source ? {
                "@type": "CreativeWork",
                url: specs.Source,
                author: specs.Designer ? { "@type": "Person", name: specs.Designer } : undefined,
                license: specs.License || undefined,
            } : undefined,
            // No aggregateRating: rating markup is only allowed for genuine reviews,
            // and review_count includes seeded placeholder reviews (kept at the owner's request, 15 Nov 2026).
            offers: {
                "@type": "Offer",
                url,
                priceCurrency: "INR",
                price: Number(p.price).toFixed(2),
                // During a festival sale, the price this product sold at the day before.
                priceSpecification: regular ? {
                    "@type": "UnitPriceSpecification",
                    priceType: "https://schema.org/StrikethroughPrice",
                    price: regular.toFixed(2),
                    priceCurrency: "INR",
                } : undefined,
                // A festival price lapses at its sale's end; its last day, in IST.
                priceValidUntil: p.festival?.ends_at
                    ? new Date(new Date(p.festival.ends_at).getTime() - 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" })
                    : undefined,
                // Same rule as the Merchant feed (sitemap.routes.js). Google has no
                // MadeToOrder availability, so made-to-order pages failed to match the feed.
                availability: p.stock > 0 ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
                itemCondition: "https://schema.org/NewCondition",
                seller: { "@id": `${SITE_URL}/#organization` },
                shippingDetails: {
                    "@type": "OfferShippingDetails",
                    shippingDestination: { "@type": "DefinedRegion", addressCountry: "IN" },
                    shippingRate: { "@type": "MonetaryAmount", value: shipsFree(p) ? 0 : ONLINE_SHIPPING_INR, currency: "INR" },
                    deliveryTime: {
                        "@type": "ShippingDeliveryTime",
                        handlingTime: { "@type": "QuantitativeValue", minValue: 2, maxValue: 3, unitCode: "DAY" },
                        transitTime: { "@type": "QuantitativeValue", minValue: 3, maxValue: 10, unitCode: "DAY" },
                    },
                },
                hasMerchantReturnPolicy: {
                    "@type": "MerchantReturnPolicy",
                    applicableCountry: "IN",
                    returnPolicyCategory: "https://schema.org/MerchantReturnFiniteReturnWindow",
                    merchantReturnDays: 7,
                    merchantReturnLink: `${SITE_URL}/return-policy`,
                },
            },
        },
        breadcrumbLd([{ name: "Shop", path: "/shop" }, { name: categoryName, path: categoryPath }, { name: plainText(p.name, 200), path: new URL(url).pathname }]),
    ];
};

/**
 * A category page's products as an ItemList, so search engines and assistants
 * read the listing as a set of products rather than a page of links.
 * @param {SeoProduct[]} products
 */
export const itemListLd = (products) => ({
    "@context": "https://schema.org",
    "@type": "ItemList",
    numberOfItems: products.length,
    itemListElement: products.map((p, i) => ({
        "@type": "ListItem",
        position: i + 1,
        url: productUrl(p),
        name: plainText(p.name, 200),
    })),
});

// --- Helpers ------------------------------------------------------------------

/** @param {{ slug?: string, id: string }} p */
export const productUrl = (p) => `${SITE_URL}/product/${encodeURIComponent(p.slug || p.id)}`;

/** Category key -> [human name, listing path]. */
export const CATEGORY_PAGES = Object.fromEntries(
    Object.entries(PAGES)
        .filter(([, m]) => m.category)
        .map(([path, m]) => [/** @type {string} */ (m.category), [/** @type {string} */ (m.h1), path]]),
);

/**
 * Specifications arrive as [{ key, value }] (admin editor, catalog sync) or a
 * plain object (older rows). Returns a plain object either way.
 * @param {unknown} specs
 * @returns {Record<string, string>}
 */
export function specMap(specs) {
    if (!specs || typeof specs !== "object") return {};
    const entries = Array.isArray(specs) ? specs.map((s) => [s?.key, s?.value]) : Object.entries(specs);
    return Object.fromEntries(entries.filter(([k, v]) => typeof k === "string" && v != null).map(([k, v]) => [k, String(v)]));
}

/**
 * The festival's struck price: the stored price while a sale discounts it.
 * Null outside a sale. Our own earlier price is the only honest strikethrough;
 * reference prices copied from other stores are never marked up as one.
 * @param {SeoProduct} p
 */
export function festivalRegularPrice(p) {
    const regular = Number(p.list_price);
    return p.festival && regular > Number(p.price) ? regular : null;
}

// Makers we resell, spelled as they spell themselves. Matched at the start of
// a product name when the Brand specification is missing.
const MAKERS = ["Bambu Lab", "Creality", "ELEGOO", "Anycubic", "Snapmaker", "Phrozen", "Flashforge", "Prusa", "QIDI", "Sovol", "Formlabs", "xTool", SITE_NAME];

/**
 * The maker: the Brand specification, else a known maker the name starts
 * with. ProtoDesign for our own prints, filament and parts. A printer we
 * cannot attribute gets no brand rather than ours.
 * @param {SeoProduct} p
 */
export function productBrand(p) {
    const fromSpec = specLookup(p.specifications, ["brand"]);
    if (fromSpec) return fromSpec;
    const name = plainText(p.name, 200).toLowerCase();
    const maker = MAKERS.find((m) => name === m.toLowerCase() || new RegExp(`^${m.toLowerCase()}\\b`).test(name));
    if (maker) return maker;
    return p.category === PRINTER_CATEGORY ? undefined : SITE_NAME;
}

const MODEL_KEYS = ["model", "model name", "model no."];

// Specification keys arrive from several sources with stray tabs, colons and
// casing ("Build Size (mm)\t", " Technology:"). Each comparable spec lists the
// keys that mean it; the first one present wins.
const COMPARABLE_SPECS = /** @type {const} */ ([
    ["Technology", ["technology", "print technology"]],
    ["Build volume", ["build volume", "build size (mm)", "print size (l x w x h) (mm)", "build volume (w*d*h)", "build volume (mm3)", "print volume", "printing volume"]],
    ["Max print speed", ["max print speed", "printing speed (mm/s)", "print speed", "printing speed", "maximum printing speed", "max speed of toolhead"]],
    ["Max nozzle temperature", ["max nozzle temperature", "nozzle max temperature (°c)", "max hotend temperature", "max hot end temperature", "nozzle temperature (°c)"]],
    ["Materials", ["filament compatibility", "filament supported", "ideal filament"]],
    // Resin printers' masking screen. Not "screen type": on most listings that is the touchscreen.
    ["Screen", ["screen", "lcd screen"]],
    ["Multi-colour", ["multi-colour"]],
    ["Bed levelling", ["bed levelling"]],
    ["Motion system", ["motion system"]],
    ["Connectivity", ["connectivity", "data transmission method"]],
]);

const normKey = (/** @type {string} */ k) => k.replace(/[\t:]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The value of the first of `keys` present, matched loosely; undefined if none.
 * @param {unknown} specs
 * @param {readonly string[]} keys
 */
export function specLookup(specs, keys) {
    const byKey = new Map(Object.entries(specMap(specs)).map(([k, v]) => [normKey(k), plainText(v, 200)]));
    for (const key of keys) {
        const value = byKey.get(key);
        if (value) return value;
    }
    return undefined;
}

// A bare number under a key that named its unit ("Printing Speed (mm/s)": "500").
const UNITS = /** @type {Record<string, string>} */ ({ "Max print speed": "mm/s", "Max nozzle temperature": "°C" });

/** [name, value] for each comparable spec the product records. @param {unknown} specs */
export const comparableSpecs = (specs) => COMPARABLE_SPECS
    .map(([name, keys]) => {
        const value = specLookup(specs, keys);
        return [name, value && UNITS[name] && /^\d+(\.\d+)?$/.test(value) ? `${value} ${UNITS[name]}` : value];
    })
    .filter((/** @type {[string, string | undefined]} */ [, v]) => v);

/** "11 Oct": the day an instant falls on in IST, where sale dates are set. @param {string | number} at */
export const istDay = (at) => new Date(at).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });

/** A sale's last day; its end is the exclusive midnight after it. @param {string} endsAt */
export const saleLastDay = (endsAt) => istDay(new Date(endsAt).getTime() - 1000);

/** Strip markup and collapse whitespace, then trim to a word boundary. */
export function plainText(s = "", max = 160) {
    const t = String(s).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    if (t.length <= max) return t;
    const cut = t.slice(0, max - 1);
    return `${cut.slice(0, cut.lastIndexOf(" ") > 40 ? cut.lastIndexOf(" ") : cut.length)}…`;
}

/**
 * Product title for search: name, category hint and region, kept near 60 chars.
 * A printer's title says "Price in India" and the price, the words and number
 * people search printers by ("bambu lab p1s price in india"); during a sale
 * the sale's name follows when it fits.
 */
export const productTitle = (/** @type {string} */ rawName, /** @type {string} */ _categoryName, /** @type {Partial<SeoProduct>} */ p = {}) => {
    const name = plainText(rawName, 200);
    const priced = p.category === PRINTER_CATEGORY && Number(p.price) > 0
        ? (() => {
            const price = `₹${Math.round(Number(p.price)).toLocaleString("en-IN")}`;
            const label = p.festival ? plainText(p.festival.name, 40) : "";
            return [
                ...(label ? [`${name} Price in India: ${price} | ${label}`] : []),
                `${name} Price in India: ${price} | ${SITE_NAME}`,
                `${name} Price in India: ${price}`,
                `${name} at ${price} | ${SITE_NAME}`,
                `${name} at ${price}`,
            ];
        })()
        : [];
    for (const candidate of [...priced, `${name}: Buy Online in India | ${SITE_NAME}`, `${name} | Buy in India | ${SITE_NAME}`, `${name} | ${SITE_NAME}`]) {
        if (candidate.length <= 65) return candidate;
    }
    return `${plainText(name, 50)} | ${SITE_NAME}`;
};

export const productDescription = (/** @type {SeoProduct} */ p) => {
    const price = `₹${Math.round(Number(p.price)).toLocaleString("en-IN")}`;
    const name = plainText(p.name, 200);
    if (p.category === PRINTER_CATEGORY) {
        // The full price to the door, so it compares straight against other stores.
        const gift = p.festival?.gift ? ` with a ${plainText(p.festival.gift.label, 60).replace(/^Free /, "free ")}` : "";
        const sale = p.festival ? ` in our ${p.festival.name}${gift}, until ${saleLastDay(p.festival.ends_at)}` : "";
        const body = plainText(p.short_description || p.description || "", 90);
        return plainText(`${name} at ${price}${sale}, GST included, free shipping across India. ${body}`, 160);
    }
    const body = plainText(p.short_description || p.description || "", 110);
    return plainText(`${name} at ${price}. ${body} Delivered across India.`, 160);
};
