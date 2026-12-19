// @ts-check
/*
 * The New Year 2026-27 printer offer: which printers it covers and the regular
 * price each is measured against. It feeds the /printers/new-year-offer page,
 * its structured data and the offer section of /llms.txt (collections.js,
 * scripts/prerender.mjs), and nothing else.
 *
 * The prices themselves are never listed here. They come from the catalogue
 * (printer prices follow our suppliers' offers, price.sync.js), and a printer
 * counts as on offer only while the price a customer pays is below its regular
 * price below. So the page and the markup can never claim a saving that is not
 * on the price tag, and they drop a printer by themselves the day its supplier's
 * offer ends and the price goes back up.
 *
 * "Regular" is our own list price on 18 Dec 2026, the day before the suppliers'
 * sales started (19 Dec, Hydrotech 3D Chennai, Ideal3D and WOL3D); the sellers
 * print the same figure as their regular price. It is the only honest "was":
 * prices copied from other stores are not used.
 *
 * The campaign is ignored after `endsAt` even if prices stay low, so an old
 * "was" price can never turn an ordinary later price cut into an "offer".
 * Move `endsAt` if the offers run on.
 */

export const NEW_YEAR_OFFER = Object.freeze({
    slug: "new-year-offer",
    name: "New Year printer offer",
    startsAt: "2026-12-19T00:00:00+05:30",
    endsAt: "2027-01-15T00:00:00+05:30",
    /** Product id to regular price in rupees. */
    regular: Object.freeze({
    "2f1e8908-5bf4-47eb-a3b5-f6f622746613": 21499, // Bambu Lab A1 Mini 3D Printer
    "3e80ba86-3318-437e-895b-11f4bdef9b48": 36499, // Bambu Lab A1 Mini Combo 3D Printer
    "0c43822c-c9ee-4a7f-91bf-23285f9e2ad5": 29999, // Bambu Lab A1 3D Printer
    "4621092f-3ac1-4e51-8912-57ebbe568983": 45999, // Bambu Lab A1 Combo 3D Printer with AMS lite
    "37c28fae-6435-4c71-bd0b-49df35d30888": 48999, // Bambu Lab A2L 3D Printer
    "331f8102-c2e1-48b3-a5bc-2b120fb08ad1": 65999, // Bambu Lab A2L Combo 3D Printer with AMS lite
    "f109b298-623f-4723-b82f-ab085de0611d": 50999, // Bambu Lab P1S 3D Printer
    "cbc693da-3ad6-46cd-873a-de17f85f62d5": 68999, // Bambu Lab P1S Combo 3d Printer
    "7173380f-c5b6-445e-8055-dbe03478dd7e": 67999, // Bambu Lab P2S 3D Printer
    "95b1b400-8e94-4602-8ba9-3367b7b5353b": 94999, // Bambu Lab P2S Combo 3D Printer with AMS 2 Pro
    "47b66700-5d85-44cd-8fc8-cd246937a8da": 98999, // Bambu Lab X2D 3D Printer
    "a4cf6b29-982d-4c79-976d-9787726fd6bd": 132999, // Bambu Lab X2D Combo 3D Printer with AMS 2 Pro
    "5fe14e9f-13bf-4d94-b632-39bf4b2c91ed": 148999, // Bambu Lab H2S 3D Printer (Without AMS)
    "707fa3a9-6a87-4568-a719-195524e74766": 176999, // Bambu lab H2S AMS combo 3D printer
    "0d7c36c0-2053-4a99-9893-5dc917d14634": 204999, // Bambu Lab H2D 3D Printer (Without AMS)
    "6506f594-d110-467e-9801-ef43eb2d5398": 227999, // Bambu Lab H2D Combo 3D Printer with AMS 2 Pro
    "6ac35214-cc92-403e-ab4d-0ab69349c99a": 309999, // Bambu Lab H2C-AMS-Combo 3D Printer
    "82279cb2-3e74-47c3-8a42-db7337728571": 46999, // Creality SPARKX i7 Combo 3D Printer with CFS Lite
    "5ecfe231-fb97-466d-8026-97b52cfb211d": 39999, // Creality SPARKX i7 3D Printer with CFS Nano
    "0ef7830b-bc28-4713-beb5-c2d8ed399bca": 36999, // Creality K2 SE 3D Printer
    "8ac90401-6e6f-486b-8bbe-e12554d13ec3": 47999, // Creality K2 SE Combo 3D Printer
    "bb9e29c9-af0b-4836-ac9a-b9be525ee9c1": 79999, // Creality K1 Max 3D Printer
    "edec599a-2068-418a-9ff5-89a577068354": 46799, // Creality K1C 3D Printer
    "12c83780-1ee0-4e72-bef0-ff6d42650697": 28489, // Creality Ender-3 V3 KE 3D Printer
    "bd5ae4c2-d508-4534-a39b-7b31df89c4a5": 42999, // Creality Ender-3 V4 Combo 3D Printer with CFS
    "5a68bdb8-a8f2-47e3-8471-811df8bfba23": 102999, // Creality K2 Pro Combo 3D Printer
    "f15f5238-a685-404f-a8c1-b0afc4873570": 55999, // Anycubic Photon Mono M7 Pro Resin 3D Printer
    "acfea98e-424e-418d-8a24-f1aa22b66e7d": 86999, // Anycubic Photon Mono M7 Max Resin 3D Printer
    }),
});

/**
 * The regular price a printer is on offer against, or null when it is not on
 * offer: not in the campaign, outside its dates, or not priced below regular.
 * @param {{ id: string, price: number | string }} p
 * @param {number} [now]
 * @returns {number | null}
 */
export function offerRegularPrice(p, now = Date.now()) {
    if (now < Date.parse(NEW_YEAR_OFFER.startsAt) || now >= Date.parse(NEW_YEAR_OFFER.endsAt)) return null;
    /** @type {number | undefined} */
    const regular = /** @type {Record<string, number>} */ (NEW_YEAR_OFFER.regular)[p.id];
    return regular > Number(p.price) && Number(p.price) > 0 ? regular : null;
}
