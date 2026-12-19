export const NEW_YEAR_OFFER: {
    readonly slug: string;
    readonly name: string;
    readonly startsAt: string;
    readonly endsAt: string;
    readonly regular: Readonly<Record<string, number>>;
};
export function offerRegularPrice(p: { id: string; price: number | string }, now?: number): number | null;
