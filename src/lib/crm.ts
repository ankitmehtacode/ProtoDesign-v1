/*
 * Customers (CRM) pure helpers: the shapes /api/crm returns, saved-reply
 * filling, contact links and the list filters. Kept free of React so they run
 * under node --test.
 */
import { formatINR } from "./currency.ts";

export type WaitingKind = "whatsapp" | "lead" | "quote" | "follow_up";

export interface Waiting { kind: WaitingKind; at: string; ref: string | null; text: string; windowClosesAt?: string | null }

export interface Person {
    id: string;
    name: string | null;
    phone: string | null;
    phones: string[];
    emails: string[];
    hasAccount: boolean;
    lead: { id: string; status: string; score: number | null; interest: string; product: string | null; source: string | null; medium: string | null } | null;
    whatsapp: { contactId: string; optedOut: boolean; windowOpen: boolean } | null;
    paidOrders: number;
    paidValue: number;
    openQuotes: number;
    quoteValue: number;
    cart: { value: number; items: number; updatedAt: string } | null;
    lastActivityAt: string | null;
    followUp: { at: string; what: string | null } | null;
    waiting: Waiting[];
    priority: 0 | 1 | 2;
}

export interface Interest {
    id: string; name: string; slug: string | null; price: number; stock: number; archived: boolean;
    views: number; lastAt?: string; inCart?: number; alert?: "back_in_stock" | "price_drop"; enquired?: boolean;
}

export type TimelineEntry =
    | { kind: "order"; at: string; id: string; status: string; amount: number; items: { name: string | null; quantity: number }[] }
    | { kind: "quote"; at: string; id: string; status: string; amount: number | null; text: string }
    | { kind: "lead"; at: string; id: string; status: string; text: string | null; interest: string; submissions: number; channel: string | null; campaign: string | null; scoreReasons: { label: string; points: number }[] | null }
    | { kind: "whatsapp"; at: string; id: string; direction: "inbound" | "outbound"; text: string | null; messageType: string; status: string; automatic: boolean }
    | { kind: "note"; at: string; id: string; text: string; author: string | null };

export interface PersonDetail {
    person: Person;
    whatsapp: { contactId: string; optedOut: boolean; windowClosesAt: string | null; enabled: boolean } | null;
    interest: Interest[];
    timeline: TimelineEntry[];
}

export interface SavedReply { id: string; title: string; body: string }

export type View = "waiting" | "follow_ups" | "carts" | "customers" | "everyone";

// Same rule as backend crm.service.js compareWaiting.
const t = (iso: string | null | undefined) => (iso ? new Date(iso).getTime() : 0);
export const compareWaiting = (a: Person, b: Person) => (a.priority - b.priority) || (t(a.waiting[0]?.at) - t(b.waiting[0]?.at));

/** Each list view: who is in it, and in what order. */
export function viewPeople(people: Person[], view: View): Person[] {
    switch (view) {
        case "waiting": return people.filter((p) => p.waiting.length > 0).sort(compareWaiting);
        case "follow_ups": return people.filter((p) => p.followUp).sort((a, b) => t(a.followUp!.at) - t(b.followUp!.at));
        case "carts": return people.filter((p) => p.cart).sort((a, b) => b.cart!.value - a.cart!.value);
        case "customers": return people.filter((p) => p.paidOrders > 0).sort((a, b) => b.paidValue - a.paidValue);
        default: return people;
    }
}

/** All-time headline counts, so the Overview and the Customers tabs agree. */
export function peopleTotals(people: Person[]) {
    return {
        accounts: people.filter((p) => p.hasAccount).length,
        customers: people.filter((p) => p.paidOrders > 0).length,
        everyone: people.length,
    };
}

export function searchPeople(people: Person[], query: string): Person[] {
    const q = query.trim().toLowerCase();
    if (!q) return people;
    const digits = q.replace(/\D/g, "");
    return people.filter((p) =>
        (p.name ?? "").toLowerCase().includes(q)
        || p.emails.some((e) => e.includes(q))
        || (digits.length >= 4 && p.phones.some((ph) => ph.includes(digits))));
}

export const displayName = (p: Pick<Person, "name" | "phone" | "emails">) =>
    p.name || (p.phone ? `+${p.phone}` : p.emails[0]) || "Unknown";

export const firstName = (name: string | null) => (name ? name.trim().split(/\s+/)[0] : null);

/**
 * Fills {name}, {product} and {price}. A variable with no value stays in the
 * text, so it is visible before sending, and is reported in `missing`.
 */
export function fillReply(template: string, ctx: { name: string | null; product: string | null; price: number | null }) {
    const values: Record<string, string | null> = {
        name: firstName(ctx.name),
        product: ctx.product,
        price: ctx.price !== null && ctx.price > 0 ? formatINR(ctx.price) : null,
    };
    const missing = new Set<string>();
    const text = template.replace(/\{(name|product|price)\}/g, (m, k: string) => {
        if (values[k]) return values[k]!;
        missing.add(k);
        return m;
    });
    return { text, missing: [...missing] };
}

export const waLink = (phone: string, text = "") => `https://wa.me/${phone}${text ? `?text=${encodeURIComponent(text)}` : ""}`;
// The address is encoded too: a typed "a@b.in?cc=x@y.in" must not add a recipient.
export const mailLink = (email: string, body = "") =>
    `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent("ProtoDesign")}${body ? `&body=${encodeURIComponent(body)}` : ""}`;

/** "45m", "5h", "3d": how long something has waited, or how long is left. */
export function span(ms: number) {
    const m = Math.max(0, Math.round(ms / 60000));
    if (m < 60) return `${m}m`;
    const h = Math.round(m / 60);
    return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}
