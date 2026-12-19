// Types for collections.js (plain JS so the Node prerender script can import it).
export type Printer = {
    id: string; name: string; price: number | string; stock: number; slug?: string; category?: string;
    sub_category?: string | null; specifications?: unknown; is_archived?: boolean;
    offer_regular?: number; offer_save?: number;
};
export type Collection = {
    kind: "brand" | "budget" | "offer"; slug: string; path: string; name: string; h1: string; title: string; description: string; intro: string;
    items: Printer[]; inStock: Printer[]; min: number; max: number; faq: { q: string; a: string }[];
};

export const BUDGET_STEPS: number[];
export const MIN_BRAND_IN_STOCK: number;
export const MIN_BRAND_LISTED: number;
export const MIN_BUDGET: number;
export const MIN_OFFER: number;
export const COLLECTION_CRUMBS: { name: string; path: string }[];
export function resolveCollections<P extends Printer>(products: P[]): (Collection & { items: P[]; inStock: P[] })[];
export function collectionLabel(c: Collection): string;
export function brandCollectionFor<C extends Collection>(collections: C[], p: { id: string }): C | undefined;
export function collectionLd(c: Collection): object[];
export function collectionUrl(c: Collection): string;
