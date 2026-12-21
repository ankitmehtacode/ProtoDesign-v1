import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { apiService } from "@/services/api.service";
import { formatINR } from "@/lib/currency";
import { refreshInPageOrder } from "@/lib/gsap";
import { NEW_YEAR_OFFER, offerRegularPrice } from "@/seo/offers.js";
import { MIN_OFFER } from "@/seo/collections.js";
import type { Product } from "./product";

type Offer = { count: number; maxSave: number; from: number };

/** Same rule as /printers/new-year-offer (collections.js): in stock and priced below the regular price. */
function summarise(products: Product[]): Offer | null {
    const now = Date.now();
    const on = products.flatMap((p) => {
        const regular = p.stock > 0 && !p.is_archived ? offerRegularPrice(p, now) : null;
        return regular ? [{ save: regular - Number(p.price), price: Number(p.price) }] : [];
    });
    if (on.length < MIN_OFFER) return null;
    return { count: on.length, maxSave: Math.round(Math.max(...on.map((o) => o.save))), from: Math.min(...on.map((o) => o.price)) };
}

/**
 * The New Year printer offer, as a truck-art card: marigold border, red body,
 * "HORN OK PLEASE". Every figure is read from live prices on the page, with the
 * same rule as the offer page (offers.js), so the banner cannot promise a saving
 * the price tag does not show, and it disappears by itself when the offers end.
 * No end date is shown: the offers follow our suppliers' sales.
 *
 * The wrapper div is always rendered: on the home page GSAP pins sibling
 * sections into spacers, so React must never insert a node next to them.
 */
export function NewYearOfferBanner({ refreshPins }: { refreshPins?: boolean }) {
    const [offer, setOffer] = useState<Offer | null>(null);

    useEffect(() => {
        let cancelled = false;
        apiService
            .getProducts("3d_printer")
            .then((res) => {
                const list: Product[] = Array.isArray(res) ? res : res.data || [];
                if (!cancelled) setOffer(summarise(list));
            })
            .catch((error) => {
                console.error("New Year offer banner: printers unavailable", error);
                if (!cancelled) setOffer(null);
            });
        return () => { cancelled = true; };
    }, []);

    useEffect(() => {
        if (refreshPins && offer) refreshInPageOrder();
    }, [refreshPins, offer]);

    return <div>{offer && <Card offer={offer} />}</div>;
}

function Card({ offer }: { offer: Offer }) {
    return (
        <section aria-label={NEW_YEAR_OFFER.name} className="container mx-auto mb-3 mt-6 px-4">
            <Link
                to={`/printers/${NEW_YEAR_OFFER.slug}`}
                className="group relative block overflow-hidden rounded-2xl border-4 border-[hsl(42_96%_56%)] bg-[hsl(2_72%_32%)] text-white shadow-[0_18px_50px_-24px_hsl(42_96%_40%/0.55)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(42_96%_56%)] focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
                {/* Truck-art bunting: repeating marigold, teal and cream triangles along the top edge. */}
                <div
                    aria-hidden="true"
                    className="h-3 w-full bg-[linear-gradient(135deg,hsl(42_96%_56%)_25%,transparent_25%),linear-gradient(225deg,hsl(174_62%_40%)_25%,transparent_25%),linear-gradient(135deg,hsl(40_60%_92%)_25%,transparent_25%)] bg-[length:24px_12px]"
                />
                <div className="flex flex-col gap-4 px-5 py-6 md:flex-row md:items-center md:justify-between md:gap-8 md:px-8">
                    <div className="max-w-2xl">
                        <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.24em] text-[hsl(42_96%_62%)]">
                            Happy New Year 2027 · from 19 Dec
                        </p>
                        <p className="mt-2 text-2xl font-bold leading-tight tracking-tight md:text-4xl">
                            नया साल, नया प्रिंटर! Save up to <span className="text-[hsl(42_96%_62%)]">{formatINR(offer.maxSave)}</span>
                        </p>
                        <p className="mt-2 text-sm text-white/85 md:text-base">
                            {offer.count} printers in stock priced below their regular price, from {formatINR(offer.from)}. GST included, free shipping.
                            Offer prices follow our suppliers' sales, so grab yours while they last.
                        </p>
                    </div>
                    <span className="inline-flex shrink-0 items-center gap-2 self-start rounded-full bg-[hsl(42_96%_56%)] px-5 py-3 text-sm font-bold text-[hsl(2_72%_20%)] md:self-center">
                        See the offers
                        <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
                    </span>
                </div>
                <p aria-hidden="true" className="border-t-2 border-dashed border-[hsl(42_96%_56%/0.6)] px-5 py-1.5 text-center font-mono text-[11px] font-bold uppercase tracking-[0.4em] text-[hsl(42_96%_62%)]">
                    Horn OK Please
                </p>
            </Link>
        </section>
    );
}
