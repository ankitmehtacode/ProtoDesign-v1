import navratri from '@/assets/festival/navratri.webp';
import diwali from '@/assets/festival/diwali.webp';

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

const POSTERS: Record<string, FestivalPoster> = {};

export const festivalPoster = (saleId: string): FestivalPoster | undefined => POSTERS[saleId];
