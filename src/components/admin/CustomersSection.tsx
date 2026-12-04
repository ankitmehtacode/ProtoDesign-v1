import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CalendarClock, Check, FileText, Loader2, Mail, Magnet, Pencil, Search, Send, ShoppingCart, StickyNote, Trash2 } from "lucide-react";
import { FaWhatsapp } from "react-icons/fa";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { apiService } from "@/services/api.service";
import { formatINR } from "@/lib/currency";
import { cn } from "@/lib/utils";
import {
    displayName, fillReply, mailLink, searchPeople, span, viewPeople, waLink,
    type Interest, type Person, type PersonDetail, type SavedReply, type TimelineEntry, type View, type Waiting,
} from "@/lib/crm";
import { Empty, FilterPills, StatusBadge } from "./ui";
import { LEAD_STATUSES, ORDER_STATUSES, QUOTE_STATUSES, formatDate, relativeTime, shortId, statusMeta } from "./model";

/*
 * Customers: everyone who has an account, enquired, chatted on WhatsApp,
 * asked for a quote or ordered, as one person each, and the list of those
 * waiting for an answer. Left: the list. Right: the person, a reply box, the
 * next follow-up, what they want (today's price and stock) and one history.
 * Data: /api/crm (backend/src/services/crm.service.js, docs/crm.md).
 *
 * Keys: j/k next/previous, e Done, r reply, / search.
 */

export const CRM_PEOPLE_KEY = ["crm-people"] as const;
interface PeopleResponse { people: Person[]; whatsappEnabled: boolean; generatedAt: string }

const VIEWS: { value: View; label: string }[] = [
    { value: "waiting", label: "Waiting on us" },
    { value: "follow_ups", label: "Follow-ups" },
    { value: "carts", label: "Open carts" },
    { value: "customers", label: "Customers" },
    { value: "everyone", label: "Everyone" },
];
const isView = (v: string | null): v is View => VIEWS.some((x) => x.value === v);

const KIND_ICON: Record<Waiting["kind"], typeof Mail> = { whatsapp: Send, lead: Magnet, quote: FileText, follow_up: CalendarClock };
const ms = (iso: string) => new Date(iso).getTime();
// Shortcuts stay off while typing, inside an open menu or list, and while any dialog is open.
const isTyping = (el: EventTarget | null) =>
    (el instanceof HTMLElement && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName)
        || el.closest('[role="combobox"],[role="listbox"],[role="option"],[role="menu"],[role="dialog"]') !== null))
    || document.querySelector('[role="dialog"],[role="listbox"]') !== null;

export function CustomersSection({ initialFilter }: { initialFilter?: string }) {
    const qc = useQueryClient();
    const [params, setParams] = useSearchParams();
    const [view, setView] = useState<View>(isView(initialFilter ?? null) ? (initialFilter as View) : "waiting");
    const [query, setQuery] = useState("");
    const searchRef = useRef<HTMLInputElement>(null);
    const selected = params.get("person");

    const { data, isLoading, isError } = useQuery({
        queryKey: CRM_PEOPLE_KEY,
        queryFn: () => apiService.request("/crm/people") as Promise<PeopleResponse>,
        // New WhatsApp messages and enquiries arrive without anyone pressing Refresh.
        refetchInterval: 60_000,
        retry: false,
    });

    const counts = useMemo(() => Object.fromEntries(VIEWS.map((v) => [v.value, viewPeople(data?.people ?? [], v.value).length])) as Record<View, number>, [data]);
    const shown = useMemo(() => searchPeople(viewPeople(data?.people ?? [], view), query), [data, view, query]);

    const select = useCallback((id: string | null) => {
        setParams((prev) => {
            const next = new URLSearchParams(prev);
            if (id) next.set("person", id); else next.delete("person");
            next.set("filter", view);
            return next;
        }, { replace: true });
    }, [setParams, view]);

    const move = useCallback((step: number) => {
        if (shown.length === 0) return;
        const i = shown.findIndex((p) => p.id === selected);
        select(shown[Math.min(shown.length - 1, Math.max(0, i + step))].id);
    }, [shown, selected, select]);

    // After Done, go straight to the next person waiting.
    const advance = useCallback((doneId: string) => {
        const i = shown.findIndex((p) => p.id === doneId);
        const next = shown[i + 1] ?? shown[i - 1];
        select(next && next.id !== doneId ? next.id : null);
    }, [shown, select]);

    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
            if (e.key === "j") { e.preventDefault(); move(1); }
            else if (e.key === "k") { e.preventDefault(); move(-1); }
            else if (e.key === "/") { e.preventDefault(); searchRef.current?.focus(); }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [move]);

    if (isLoading) return <div className="flex justify-center py-24"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>;
    if (isError || !data) return <Empty title="Couldn't load customers." body="Try Refresh. If it keeps failing, check that migration 026_crm.sql has been applied." />;

    return (
        <div className="-mx-4 -my-6 grid min-h-[calc(100vh-5rem)] grid-cols-1 border-y bg-card md:-mx-8 md:-my-8 lg:h-[calc(100vh-5rem)] lg:grid-cols-[minmax(20rem,26rem)_1fr]">
            <aside className={cn("flex min-h-0 flex-col border-r", selected && "hidden lg:flex")}>
                <div className="space-y-3 border-b p-3">
                    <div className="relative">
                        <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                        <Input ref={searchRef} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Name, phone or email  ( / )" className="h-9 pl-8"
                            onKeyDown={(e) => { if (e.key === "Escape") { setQuery(""); e.currentTarget.blur(); } }} />
                    </div>
                    <div className="-mx-3 overflow-x-auto px-3">
                        <div className="w-max">
                            <FilterPills value={view} onChange={(v) => { setView(v); setParams((p) => { const n = new URLSearchParams(p); n.set("filter", v); return n; }, { replace: true }); }}
                                options={VIEWS.map((v) => ({ ...v, count: counts[v.value], tone: v.value === "waiting" && counts.waiting > 0 ? "amber" as const : undefined }))} />
                        </div>
                    </div>
                </div>
                <ul className="min-h-0 flex-1 divide-y overflow-y-auto">
                    {shown.length === 0 ? (
                        <li><Empty title={view === "waiting" && !query ? "Nobody is waiting." : "No one here."} body={view === "waiting" && !query ? "New WhatsApp messages, enquiries, quotes and due follow-ups appear here." : undefined} /></li>
                    ) : shown.map((p) => <PersonRow key={p.id} person={p} view={view} active={p.id === selected} onClick={() => select(p.id)} />)}
                </ul>
            </aside>

            <section className={cn("min-h-0 overflow-y-auto", !selected && "hidden lg:block")}>
                {selected ? (
                    <PersonPanel key={selected} id={selected} onBack={() => select(null)} onDone={() => advance(selected)}
                        onChanged={() => qc.invalidateQueries({ queryKey: CRM_PEOPLE_KEY })} />
                ) : (
                    <Empty title="Pick a person." body="j / k move through the list, e marks them done, r jumps to the reply." />
                )}
            </section>
        </div>
    );
}

function PersonRow({ person: p, view, active, onClick }: { person: Person; view: View; active: boolean; onClick: () => void }) {
    const now = Date.now();
    const first = p.waiting[0];
    const closing = p.waiting.find((w) => w.windowClosesAt)?.windowClosesAt;
    // One line of context: what they asked when they are waiting, otherwise the deal.
    const context = view === "waiting" && first ? first.text
        : view === "follow_ups" && p.followUp ? `${formatDate(p.followUp.at)} · ${p.followUp.what ?? "Follow up"}`
        : [p.cart && `Cart ${formatINR(p.cart.value)}`, p.paidOrders > 0 && `${p.paidOrders} paid · ${formatINR(p.paidValue)}`,
            p.openQuotes > 0 && `Quote ${p.quoteValue ? formatINR(p.quoteValue) : "unpriced"}`, p.lead && !p.paidOrders && `Enquired: ${p.lead.product ?? p.lead.interest}`]
            .filter(Boolean).join(" · ") || "No orders yet";
    return (
        <li>
            <button type="button" onClick={onClick} aria-current={active ? "true" : undefined}
                className={cn("flex w-full gap-3 px-3 py-2.5 text-left transition-colors", active ? "bg-foreground/[0.07]" : "hover:bg-muted/50")}>
                <span className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full",
                    p.waiting.length === 0 ? "bg-transparent" : p.priority === 0 ? "bg-rose-400" : p.priority === 1 ? "bg-amber-400" : "bg-sky-400")} />
                <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium">{displayName(p)}</span>
                        {p.lead?.score != null && p.lead.score >= 60 && <span className="shrink-0 text-[11px] font-medium text-rose-300">Hot {p.lead.score}</span>}
                        {p.paidOrders > 0 && view !== "customers" && <span className="shrink-0 text-[11px] text-emerald-300">Customer</span>}
                        <span className="ml-auto flex shrink-0 items-center gap-1 text-[11px] tabular-nums text-muted-foreground">
                            {view === "waiting" && p.waiting.map((w) => { const I = KIND_ICON[w.kind]; return <I key={`${w.kind}${w.ref}`} className="h-3 w-3" />; })}
                            {view === "waiting" && first ? (closing && ms(closing) - now < 6 * 3600000
                                ? <span className="text-rose-300">closes {span(ms(closing) - now)}</span>
                                : span(now - ms(first.at)))
                                : p.lastActivityAt && relativeTime(p.lastActivityAt)}
                        </span>
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-muted-foreground">{context}</span>
                </span>
            </button>
        </li>
    );
}

function PersonPanel({ id, onBack, onDone, onChanged }: { id: string; onBack: () => void; onDone: () => void; onChanged: () => void }) {
    const qc = useQueryClient();
    const replyRef = useRef<HTMLTextAreaElement>(null);
    const [busy, setBusy] = useState(false);
    const { data, isLoading, isError } = useQuery({
        queryKey: ["crm-person", id],
        queryFn: () => apiService.request(`/crm/people/${encodeURIComponent(id)}`) as Promise<PersonDetail>,
        retry: false,
    });

    const refresh = useCallback(async () => {
        await qc.invalidateQueries({ queryKey: ["crm-person", id] });
        onChanged();
    }, [qc, id, onChanged]);

    const act = useCallback(async (path: string, init: RequestInit, ok?: string) => {
        setBusy(true);
        try {
            const res = await apiService.request(path, init);
            if (ok) toast.success(ok);
            return res ?? true;
        } catch (e) {
            toast.error(e instanceof Error ? e.message : "Could not save");
            return null;
        } finally {
            setBusy(false);
        }
    }, []);

    const markDone = useCallback(async () => {
        // Only what was on screen is done: anything that arrived since stays waiting.
        const upTo = data?.person.waiting.reduce((m, w) => (ms(w.at) > ms(m) ? w.at : m), data.person.waiting[0]?.at ?? new Date().toISOString());
        if (await act(`/crm/people/${encodeURIComponent(id)}/done`, { method: "POST", body: JSON.stringify({ upTo }) }, "Done")) {
            await Promise.all([refresh(), qc.invalidateQueries({ queryKey: ["leads-overview"] })]);
            onDone();
        }
    }, [act, id, refresh, qc, onDone, data]);

    const waitingCount = data?.person.waiting.length ?? 0;
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
            if (e.key === "e" && waitingCount > 0 && !busy) { e.preventDefault(); void markDone(); }
            else if (e.key === "r") { e.preventDefault(); replyRef.current?.focus(); }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [markDone, waitingCount, busy]);

    if (isLoading) return <div className="flex justify-center py-24"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>;
    if (isError || !data) return <Empty title="This person is not in the list any more." body="Their details may have changed. Pick them again from the list." />;

    const { person: p, whatsapp, interest, timeline } = data;
    const lead = p.lead;
    const facts = [
        p.paidOrders > 0 && `Paid ${formatINR(p.paidValue)} over ${p.paidOrders} order${p.paidOrders === 1 ? "" : "s"}`,
        p.openQuotes > 0 && `${p.openQuotes} quote${p.openQuotes === 1 ? "" : "s"} waiting${p.quoteValue ? ` (${formatINR(p.quoteValue)})` : ""}`,
        // What is in the cart is listed under Interested in; here only its total.
        p.cart && `Cart ${formatINR(p.cart.value)}, touched ${relativeTime(p.cart.updatedAt)}`,
        lead?.source && `Came from ${lead.source} / ${lead.medium}`,
        p.hasAccount ? "Has an account" : "Guest",
    ].filter(Boolean) as string[];

    return (
        <div className="flex flex-col">
            <header className="sticky top-0 z-10 border-b bg-card/95 px-4 py-3 backdrop-blur md:px-6">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                    <Button variant="ghost" size="icon" className="-ml-2 h-8 w-8 lg:hidden" onClick={onBack} aria-label="Back to the list"><ArrowLeft className="h-4 w-4" /></Button>
                    <h2 className="font-display text-xl font-bold tracking-tight">{displayName(p)}</h2>
                    {lead && (
                        <Select value={lead.status} disabled={busy} onValueChange={async (v) => {
                            if (await act(`/leads/admin/${lead.id}`, { method: "PATCH", body: JSON.stringify({ status: v }) }, "Saved")) {
                                await Promise.all([refresh(), qc.invalidateQueries({ queryKey: ["leads-overview"] })]);
                            }
                        }}>
                            <SelectTrigger className="h-7 w-auto gap-2 rounded-full px-3 text-xs"><SelectValue /></SelectTrigger>
                            <SelectContent>{LEAD_STATUSES.map((s) => <SelectItem key={s.value} value={s.value}>Lead: {s.label}</SelectItem>)}</SelectContent>
                        </Select>
                    )}
                    {lead?.score != null && <StatusBadge label={`Score ${lead.score}`} tone={lead.score >= 60 ? "red" : lead.score >= 35 ? "amber" : "neutral"} />}
                    <div className="ml-auto flex items-center gap-2">
                        {p.waiting.length > 0 && (
                            <Button size="sm" onClick={markDone} disabled={busy} title="Everything they sent is answered (e)">
                                <Check className="mr-1.5 h-4 w-4" />Done
                            </Button>
                        )}
                    </div>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                    {p.phones.map((ph) => <a key={ph} href={waLink(ph)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 hover:text-foreground"><FaWhatsapp />+{ph}</a>)}
                    {p.emails.map((em) => <a key={em} href={mailLink(em)} className="inline-flex items-center gap-1 hover:text-foreground"><Mail className="h-3 w-3" />{em}</a>)}
                    {facts.map((f) => <span key={f}>{f}</span>)}
                </div>
            </header>

            <div className="grid gap-6 p-4 md:p-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
                <div className="space-y-6">
                    <Composer person={p} whatsapp={whatsapp} interest={interest} replyRef={replyRef} onSent={refresh} />
                    <FollowUp person={p} busy={busy} onSave={async (body) => {
                        if (await act(`/crm/people/${encodeURIComponent(id)}/follow-up`, { method: "PUT", body: JSON.stringify(body) }, body.at ? "Follow-up set" : "Follow-up cleared")) await refresh();
                    }} />
                    <InterestList items={interest} />
                </div>
                <History person={p} timeline={timeline} busy={busy}
                    onNote={async (body) => {
                        const saved = await act(`/crm/people/${encodeURIComponent(id)}/notes`, { method: "POST", body: JSON.stringify({ body }) });
                        if (saved) await refresh();
                        return Boolean(saved);
                    }}
                    onDeleteNote={async (noteId) => { if (await act(`/crm/notes/${noteId}`, { method: "DELETE" }, "Note deleted")) await refresh(); }} />
            </div>
        </div>
    );
}

const Block = ({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) => (
    <section>
        <div className="mb-2 flex items-center justify-between gap-3">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
            {action}
        </div>
        {children}
    </section>
);

function Composer({ person: p, whatsapp, interest, replyRef, onSent }: {
    person: Person; whatsapp: PersonDetail["whatsapp"]; interest: Interest[];
    replyRef: RefObject<HTMLTextAreaElement>; onSent: () => Promise<void>;
}) {
    const [text, setText] = useState("");
    const [productId, setProductId] = useState<string | null>(interest[0]?.id ?? null);
    const [sending, setSending] = useState(false);
    const [manage, setManage] = useState(false);
    const replies = useQuery({ queryKey: ["crm-replies"], queryFn: () => apiService.request("/crm/replies") as Promise<SavedReply[]>, retry: false });
    const product = interest.find((i) => i.id === productId) ?? null;
    // Variables a saved reply could not fill stay in the text until someone types them in.
    const missing = useMemo(() => [...new Set([...text.matchAll(/\{(name|product|price)\}/g)].map((m) => m[1]))], [text]);

    const now = Date.now();
    const canSend = !!whatsapp?.enabled && !!whatsapp.windowClosesAt && !whatsapp.optedOut;
    const phone = p.phone;
    const email = p.emails[0];

    const send = async () => {
        if (!canSend || !text.trim() || missing.length) return;
        setSending(true);
        try {
            await apiService.request(`/whatsapp/admin/contacts/${whatsapp!.contactId}/reply`, { method: "POST", body: JSON.stringify({ text: text.trim() }) });
            toast.success("Sent on WhatsApp");
            setText("");
            await onSent();
        } catch (e) {
            toast.error(e instanceof Error ? e.message : "Could not send");
        } finally {
            setSending(false);
        }
    };

    const why = !phone ? null
        : !whatsapp ? "They have not messaged the shop's WhatsApp, so this opens WhatsApp on your phone."
        : whatsapp.optedOut ? "They opted out of WhatsApp updates; reply only if they asked a question."
        : !whatsapp.enabled ? "WhatsApp sending is off on the server; this opens WhatsApp on your phone."
        : !whatsapp.windowClosesAt ? "Over 24 hours since their last message: WhatsApp allows only paid templates, so use your phone or email."
        : null;

    return (
        <Block title="Reply" action={
            <div className="flex items-center gap-2">
                <Select value="" onValueChange={(v) => {
                    const r = replies.data?.find((x) => x.id === v);
                    if (r) { setText(fillReply(r.body, { name: p.name, product: product?.name ?? null, price: product?.price ?? null }).text); replyRef.current?.focus(); }
                }}>
                    <SelectTrigger className="h-7 w-44 text-xs"><SelectValue placeholder="Saved replies" /></SelectTrigger>
                    <SelectContent>
                        {(replies.data ?? []).length === 0 && <div className="px-2 py-1.5 text-xs text-muted-foreground">None yet</div>}
                        {(replies.data ?? []).map((r) => <SelectItem key={r.id} value={r.id}>{r.title}</SelectItem>)}
                    </SelectContent>
                </Select>
                <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => setManage(true)}><Pencil className="mr-1 h-3 w-3" />Edit</Button>
            </div>
        }>
            <Textarea ref={replyRef} rows={4} value={text} onChange={(e) => setText(e.target.value)} placeholder="Write a reply… (Ctrl+Enter sends)"
                onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); } }} />
            {interest.length > 1 && (
                <p className="mt-1.5 text-xs text-muted-foreground">
                    {"{product}"} and {"{price}"} use{" "}
                    <select className="rounded border bg-transparent px-1 py-0.5 text-foreground" value={productId ?? ""} onChange={(e) => setProductId(e.target.value)}>
                        {interest.map((i) => <option key={i.id} value={i.id} className="bg-card">{i.name}</option>)}
                    </select>
                </p>
            )}
            {missing.length > 0 && <p className="mt-1.5 text-xs text-amber-300">Fill in {missing.map((m) => `{${m}}`).join(", ")} before sending.</p>}
            <div className="mt-2 flex flex-wrap items-center gap-2">
                {canSend && (
                    <Button size="sm" onClick={send} disabled={sending || !text.trim() || missing.length > 0}>
                        {sending ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <FaWhatsapp className="mr-1.5" />}
                        Send on WhatsApp
                    </Button>
                )}
                {canSend && <span className="text-xs text-muted-foreground">free reply window closes in {span(ms(whatsapp!.windowClosesAt!) - now)}</span>}
                {!canSend && phone && (
                    <Button asChild size="sm" variant="outline" className={cn(missing.length > 0 && "pointer-events-none opacity-50")}>
                        <a href={waLink(phone, text.trim())} target="_blank" rel="noopener noreferrer"><FaWhatsapp className="mr-1.5" />Open in WhatsApp</a>
                    </Button>
                )}
                {email && (
                    <Button asChild size="sm" variant="outline" className={cn(missing.length > 0 && "pointer-events-none opacity-50")}>
                        <a href={mailLink(email, text.trim())}><Mail className="mr-1.5 h-4 w-4" />Email</a>
                    </Button>
                )}
            </div>
            {!canSend && why && <p className="mt-1.5 text-xs text-muted-foreground">{why} Press Done once you have replied.</p>}
            <RepliesDialog open={manage} onClose={() => setManage(false)} replies={replies.data ?? []} />
        </Block>
    );
}

function RepliesDialog({ open, onClose, replies }: { open: boolean; onClose: () => void; replies: SavedReply[] }) {
    const qc = useQueryClient();
    const [editing, setEditing] = useState<{ id: string | null; title: string; body: string } | null>(null);
    const save = async () => {
        if (!editing) return;
        try {
            await apiService.request(editing.id ? `/crm/replies/${editing.id}` : "/crm/replies", {
                method: editing.id ? "PUT" : "POST", body: JSON.stringify({ title: editing.title, body: editing.body }),
            });
            await qc.invalidateQueries({ queryKey: ["crm-replies"] });
            setEditing(null);
        } catch (e) {
            toast.error(e instanceof Error ? e.message : "Could not save");
        }
    };
    const remove = async (rid: string) => {
        try {
            await apiService.request(`/crm/replies/${rid}`, { method: "DELETE" });
            await qc.invalidateQueries({ queryKey: ["crm-replies"] });
        } catch (e) {
            toast.error(e instanceof Error ? e.message : "Could not delete");
        }
    };
    return (
        <Dialog open={open} onOpenChange={(o) => { if (!o) { setEditing(null); onClose(); } }}>
            <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
                <DialogHeader><DialogTitle>Saved replies</DialogTitle></DialogHeader>
                <p className="text-sm text-muted-foreground">{"{name}"} becomes their first name; {"{product}"} and {"{price}"} the product they want and today's price on the site.</p>
                {editing ? (
                    <div className="space-y-2">
                        <Input value={editing.title} maxLength={80} placeholder="Title, e.g. Printer price and delivery" onChange={(e) => setEditing({ ...editing, title: e.target.value })} />
                        <Textarea rows={6} value={editing.body} maxLength={4096} placeholder="Hi {name}, {product} is {price} today…" onChange={(e) => setEditing({ ...editing, body: e.target.value })} />
                        <div className="flex gap-2">
                            <Button size="sm" onClick={save} disabled={!editing.title.trim() || !editing.body.trim()}>Save</Button>
                            <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
                        </div>
                    </div>
                ) : (
                    <>
                        <ul className="divide-y rounded-lg border">
                            {replies.length === 0 && <li className="px-3 py-6 text-center text-sm text-muted-foreground">No saved replies yet.</li>}
                            {replies.map((r) => (
                                <li key={r.id} className="flex items-start gap-3 px-3 py-2.5 text-sm">
                                    <div className="min-w-0 flex-1">
                                        <p className="font-medium">{r.title}</p>
                                        <p className="line-clamp-2 text-xs text-muted-foreground">{r.body}</p>
                                    </div>
                                    <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Edit ${r.title}`} onClick={() => setEditing({ ...r })}><Pencil className="h-3.5 w-3.5" /></Button>
                                    <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Delete ${r.title}`} onClick={() => remove(r.id)}><Trash2 className="h-3.5 w-3.5" /></Button>
                                </li>
                            ))}
                        </ul>
                        <Button size="sm" variant="outline" onClick={() => setEditing({ id: null, title: "", body: "" })}>New saved reply</Button>
                    </>
                )}
            </DialogContent>
        </Dialog>
    );
}

// 10:00 local time, `days` from today.
const atTen = (days: number) => { const d = new Date(); d.setDate(d.getDate() + days); d.setHours(10, 0, 0, 0); return d; };
const toLocalInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

function FollowUp({ person: p, busy, onSave }: { person: Person; busy: boolean; onSave: (body: { at: string | null; what?: string }) => Promise<void> }) {
    const [what, setWhat] = useState(p.followUp?.what ?? "");
    const [when, setWhen] = useState(p.followUp ? toLocalInput(new Date(p.followUp.at)) : toLocalInput(atTen(1)));
    const due = p.followUp && ms(p.followUp.at) <= Date.now();
    return (
        <Block title="Follow-up" action={p.followUp && (
            <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" disabled={busy} onClick={() => onSave({ at: null })}>Clear</Button>
        )}>
            {p.followUp && (
                <p className={cn("mb-2 text-sm", due && "text-amber-300")}>
                    {due ? "Due" : "Next"}: {new Date(p.followUp.at).toLocaleString("en-IN", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}
                    {p.followUp.what && <span className="text-muted-foreground"> · {p.followUp.what}</span>}
                </p>
            )}
            <div className="flex flex-wrap gap-2">
                <Input value={what} onChange={(e) => setWhat(e.target.value)} maxLength={200} placeholder="What to do, e.g. send the P1S video" className="h-8 min-w-[12rem] flex-1 text-sm" />
                <Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} className="h-8 w-auto text-sm" />
                <Button size="sm" variant="outline" className="h-8" disabled={busy || !when} onClick={() => onSave({ at: new Date(when).toISOString(), what })}>Save</Button>
            </div>
            <div className="mt-1.5 flex gap-3 text-xs">
                {([["Tomorrow", 1], ["In 3 days", 3], ["Next week", 7]] as const).map(([label, days]) => (
                    <button key={label} type="button" className="text-muted-foreground hover:text-foreground" onClick={() => setWhen(toLocalInput(atTen(days)))}>{label}</button>
                ))}
            </div>
        </Block>
    );
}

function InterestList({ items }: { items: Interest[] }) {
    if (items.length === 0) return null;
    return (
        <Block title="Interested in">
            <ul className="divide-y rounded-lg border text-sm">
                {items.map((i) => {
                    const signals = [
                        i.inCart && `in cart ×${i.inCart}`, i.enquired && "enquired",
                        i.views > 0 && `viewed ${i.views}×`, i.alert && (i.alert === "price_drop" ? "wants a lower price" : "wants it back in stock"),
                    ].filter(Boolean).join(" · ");
                    const stock = i.archived ? { label: "Archived", tone: "neutral" as const } : i.stock > 0 ? { label: `${i.stock} in stock`, tone: "green" as const } : { label: "Out of stock", tone: "red" as const };
                    return (
                        <li key={i.id} className="flex items-center gap-3 px-3 py-2">
                            <div className="min-w-0 flex-1">
                                <a href={`/product/${i.slug ?? i.id}`} target="_blank" rel="noopener noreferrer" className="block truncate font-medium hover:underline">{i.name}</a>
                                <p className="truncate text-xs text-muted-foreground">{signals}</p>
                            </div>
                            <span className="shrink-0 tabular-nums">{formatINR(i.price)}</span>
                            <StatusBadge {...stock} />
                        </li>
                    );
                })}
            </ul>
        </Block>
    );
}

function History({ person: p, timeline, busy, onNote, onDeleteNote }: {
    person: Person; timeline: TimelineEntry[]; busy: boolean;
    onNote: (body: string) => Promise<boolean>; onDeleteNote: (id: string) => Promise<void>;
}) {
    const [note, setNote] = useState("");
    // What is still waiting on the team is marked in the history rather than listed twice:
    // open enquiries and quotes by id, and on WhatsApp every message since our last one.
    const waitingRefs = new Set(p.waiting.map((w) => w.ref));
    const chatWaiting = p.waiting.some((w) => w.kind === "whatsapp");
    const lastSent = timeline.find((e) => e.kind === "whatsapp" && e.direction === "outbound" && !e.automatic && !["failed", "skipped"].includes(e.status))?.at;
    const isWaiting = (e: TimelineEntry) => (e.kind === "whatsapp"
        ? chatWaiting && e.direction === "inbound" && (!lastSent || ms(e.at) > ms(lastSent))
        : waitingRefs.has(e.id));
    return (
        <Block title="History">
            <div className="mb-3 flex gap-2">
                <Textarea rows={1} value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} placeholder="Add a note for the team…" className="min-h-9 text-sm"
                    onKeyDown={async (e) => {
                        if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || busy || !note.trim()) return;
                        e.preventDefault();
                        if (await onNote(note.trim())) setNote("");
                    }} />
                <Button size="sm" variant="outline" className="h-9" disabled={busy || !note.trim()} onClick={async () => { if (await onNote(note.trim())) setNote(""); }}>
                    <StickyNote className="mr-1.5 h-4 w-4" />Add
                </Button>
            </div>
            {timeline.length === 0 ? <p className="text-sm text-muted-foreground">Nothing yet.</p> : (
                <ol className="space-y-1.5">
                    {timeline.map((e) => <HistoryItem key={`${e.kind}${e.id}`} entry={e} waiting={isWaiting(e)} onDeleteNote={onDeleteNote} />)}
                </ol>
            )}
        </Block>
    );
}

function HistoryItem({ entry: e, waiting, onDeleteNote }: { entry: TimelineEntry; waiting: boolean; onDeleteNote: (id: string) => Promise<void> }) {
    const when = <time className="shrink-0 text-[11px] tabular-nums text-muted-foreground" dateTime={e.at} title={new Date(e.at).toLocaleString("en-IN")}>{relativeTime(e.at)}</time>;
    const frame = (icon: ReactNode, body: ReactNode, extra?: ReactNode) => (
        <li className={cn("group flex gap-2.5 rounded-lg px-3 py-2 text-sm", waiting ? "border-l-2 border-amber-400 bg-amber-500/5" : "bg-muted/30")}>
            <span className="mt-0.5 shrink-0 text-muted-foreground">{icon}</span>
            <div className="min-w-0 flex-1">{body}</div>
            {extra}
            {when}
        </li>
    );
    switch (e.kind) {
        case "whatsapp":
            return frame(<FaWhatsapp className={e.direction === "inbound" ? "text-[#25D366]" : ""} />,
                <>
                    <span className="text-xs text-muted-foreground">{e.direction === "inbound" ? "They wrote" : `${e.automatic ? "Automatic update" : "We sent"} · ${e.status}`}</span>
                    <p className="whitespace-pre-wrap break-words">{e.text ?? <span className="italic text-muted-foreground">{e.messageType}{e.direction === "inbound" ? "" : " (text removed after the retention period)"}</span>}</p>
                </>);
        case "lead":
            // Status and channel are in the header (the status as its editor), so not repeated here.
            return frame(<Magnet className="h-4 w-4" />,
                <>
                    <span className="text-xs text-muted-foreground">
                        Enquiry about {e.interest}{e.submissions > 1 ? ` (${e.submissions} times)` : ""}{e.campaign ? ` · campaign ${e.campaign}` : ""}
                    </span>
                    {e.text && <p className="whitespace-pre-wrap break-words">{e.text}</p>}
                    {e.scoreReasons && e.scoreReasons.length > 0 && (
                        <p className="mt-0.5 text-xs text-muted-foreground">{e.scoreReasons.slice(0, 4).map((r) => `${r.label} ${r.points > 0 ? "+" : ""}${r.points}`).join(" · ")}</p>
                    )}
                </>);
        case "quote": {
            const st = statusMeta(QUOTE_STATUSES, e.status);
            return frame(<FileText className="h-4 w-4" />,
                <span className="flex flex-wrap items-center gap-2">
                    Print quote <span className="truncate text-muted-foreground">{e.text}</span><StatusBadge label={st.label} tone={st.tone} />
                    {e.amount ? <span className="tabular-nums">{formatINR(e.amount)}</span> : null}
                </span>);
        }
        case "order": {
            const st = statusMeta(ORDER_STATUSES, e.status);
            return frame(<ShoppingCart className="h-4 w-4" />,
                <>
                    <span className="flex flex-wrap items-center gap-2">
                        Order #{shortId(e.id)} <StatusBadge label={st.label} tone={st.tone} /><span className="tabular-nums">{formatINR(e.amount)}</span>
                    </span>
                    <p className="truncate text-xs text-muted-foreground">{e.items.map((i) => `${i.name ?? "Removed product"} ×${i.quantity}`).join(", ")}</p>
                </>);
        }
        case "note":
            return frame(<StickyNote className="h-4 w-4" />,
                <>
                    <span className="text-xs text-muted-foreground">Note{e.author ? ` · ${e.author}` : ""}</span>
                    <p className="whitespace-pre-wrap break-words">{e.text}</p>
                </>,
                <button type="button" onClick={() => onDeleteNote(e.id)} aria-label="Delete note" className="shrink-0 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 focus:opacity-100">
                    <Trash2 className="h-3.5 w-3.5" />
                </button>);
    }
}
