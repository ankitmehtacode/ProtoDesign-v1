import navratri from '@/assets/festival/navratri.webp';
import diwali from '@/assets/festival/diwali.webp';
import blackFridayPoster from '@/assets/festival/black-friday-poster.webp';
import blackFridayPosterSmall from '@/assets/festival/black-friday-poster-640.webp';

/**
 * The photo behind each sale's banner, by the sale id's prefix in the server
 * schedule (backend/src/services/festival.js). A sale without one gets the
 * plain dark banner. Sources and licences: src/assets/festival/CREDITS.md.
 */
const ART: Record<string, string> = { navratri, diwali };

export const festivalArt = (saleId: string): string | undefined => ART[saleId.split('-')[0]];

/**
 * A finished sale poster: artwork with its own lettering, shown whole rather
 * than behind our text. Keyed by the full sale id, because its words (discount,
 * end date) are true only for that sale. Its claims must match the schedule.
 */
export type FestivalPoster = { src: string; srcSmall: string; width: number; height: number; alt: string; href: string; cta: string };

const POSTERS: Record<string, FestivalPoster> = {
    // Up to 25%: K2 SE ₹39,999 -> ₹29,999 and K1 Max ₹79,999 -> ₹59,999; ends with 12 Dec.
    'black-friday-2026': {
        src: blackFridayPoster, srcSmall: blackFridayPosterSmall, width: 1200, height: 800,
        alt: 'Black Friday Sale on Creality 3D printers, up to 25% off. Offer ends 12th December.',
        href: '/printers/creality', cta: 'Shop Creality printers',
    },
};

export const festivalPoster = (saleId: string): FestivalPoster | undefined => POSTERS[saleId];
