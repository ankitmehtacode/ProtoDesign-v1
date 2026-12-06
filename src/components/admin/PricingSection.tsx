import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ExternalLink, Loader2, RefreshCw, Trash2, Undo2, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { apiService } from "@/services/api.service";
import { formatINR } from "@/lib/currency";
import { Empty, Kpi, PageHeader, Panel, StatusBadge } from "./ui";
import { relativeTime, type Tone } from "./model";

/*
 * Pricing: printer prices that follow the cheapest IN-STOCK price at trusted
 * sellers. Every number here names its source and links to the page to buy
 * from, so a price is never a mystery. Data: GET /api/pricing/overview
 * (backend/src/routes/pricing.routes.js); the rules are in
 * backend/src/services/pricing/engine.js.
 */

interface Listing {
    id: string; source_key: string; source: string; url: string; enabled: boolean;
    price: number | null; in_stock: boolean | null; title: string | null;
    checked_at: string | null; error: string | null; failures: number;
}
interface Preview {
    action: "noop" | "apply" | "review" | "hold" | "wait" | "out_of_stock"; target: number | null; reason: string; flags: string[];
    reference: { source: string; url: string; price: number } | null;
}
interface Rule { mode: "follow" | "auto" | "review" | "off"; offset_pct: number; min_price: number | null; max_price: number | null; scarcity_uplift_pct: number; offer?: boolean }
interface Row {
    id: string; name: string; slug: string; price: number; compare_at_price: number | null; stock: number;
    rule: Rule | null; listings: Listing[]; preview: Preview | null;
}
interface Change {
    id: string; product_id: string; old_price: string; new_price: string; reference_price: string | null;
    reference_source: string | null; reference_url: string | null; status: string; reason: string; created_at: string;
}
interface Overview {
    auto_apply: boolean; sources: { key: string; name: string; note: string; hosts: string[] }[];
    products: Row[]; pending: Change[]; recent: Change[];
}

const REASONS: Record<string, string> = {
    exceeds_step: "moves more than 10%",
    review_mode: "rule is in review mode",
    awaiting_confirmation: "waiting for a second matching check",
    confirmed: "confirmed on two checks",
    confirmed_large_drop: "a drop over 10%, confirmed on three checks in a row",
    within_deadband: "already within 1% of the market",
    market_out_of_stock: "every trusted seller is out of stock",
    no_fresh_data: "no recent reading from any seller",
    no_current_price: "product has no price",
    rule_off: "rule is off",
    dry_run: "dry run: automatic changes are switched off",
    outlier_ignored: "a suspiciously low price was ignored",
    clamped_to_min: "held at your minimum",
    clamped_to_max: "held at the MRP",
    only_we_have_stock: "only we have it in stock",
    scarcity_uplift: "scarcity uplift",
    offer_markup: "offer printer: the seller's offer price plus our margin",
    offer_over: "offer printer, but the seller's own regular price leaves no room for a margin",
    offer_ended: "the seller's price jumped: the offer is over, so the markup is switched off",
    matches_supplier: "same as the seller",
    supplier_rise: "the seller's price went up",
    supplier_out_of_stock: "the seller is out of stock, so it shows out of stock here",
    supplier_unreadable: "no seller's stock has been confirmed in the last 45 minutes, so it shows out of stock here",
    no_listing: "no seller linked",
};
const why = (reason: string) => reason.split(", ").map((r) => REASONS[r] ?? r).join(" · ");

const STATUS_TONE: Record<string, Tone> = { applied: "green", pending: "amber", rejected: "neutral", reverted: "violet", superseded: "neutral" };
const pctChange = (from: number, to: number) => ((to - from) / from) * 100;
const signed = (n: number) => `${n > 0 ? "+" : ""}${n.toFixed(1)}%`;

async function act(label: string, fn: () => Promise<unknown>, done: () => void) {
    try {
        await fn();
        toast.success(label);
        done();
    } catch (e) {
        toast.error(e instanceof Error ? e.message : "Something went wrong");
    }
}

const BuyLink = ({ source, url, price }: { source: string; url: string; price?: number | null }) => (
    <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sky-300 hover:underline">
        {price != null && <span className="tabular-nums">{formatINR(price)}</span>} at {source} <ExternalLink className="h-3 w-3" />
    </a>
);

/** onPriceChanged reloads the dashboard's product list after a price is set or undone. */
export function PricingSection({ onPriceChanged }: { onPriceChanged: () => void }) {
    const qc = useQueryClient();
    const { data, isLoading, isError } = useQuery({
        queryKey: ["pricing"],
        queryFn: () => apiService.request("/pricing/overview") as Promise<Overview>,
        retry: false,
    });
    const [q, setQ] = useState("");
    const [open, setOpen] = useState<string | null>(null);
    const [running, setRunning] = useState(false);
    const refresh = () => void qc.invalidateQueries({ queryKey: ["pricing"] });

    const names = useMemo(() => new Map((data?.products ?? []).map((p) => [p.id, p.name])), [data]);
    const rows = useMemo(() => {
        const n = q.trim().toLowerCase();
        return (data?.products ?? []).filter((p) => !n || p.name.toLowerCase().includes(n));
    }, [data, q]);

    if (isLoading) return <div className="flex justify-center py-20"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>;
    if (isError || !data) return <Empty title="Couldn't load pricing" body="Check that the pricing migration (021) has been applied, then refresh." />;

    const tracked = data.products.filter((p) => p.listings.length > 0);
    const cheaper = tracked.filter((p) => p.preview?.reference && pctChange(p.price, p.preview.reference.price) < -1).length;

    const runNow = async () => {
        setRunning(true);
        await act("Price check finished", () => apiService.request("/pricing/run", { method: "POST" }), refresh);
        setRunning(false);
    };

    return (
        <div className="space-y-6">
            <PageHeader
                title="Pricing"
                description="Printer prices follow the cheapest in-stock price at trusted sellers. Each price shows where to buy it."
                actions={
                    <Button variant="outline" size="sm" onClick={runNow} disabled={running}>
                        {running ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
                        Check prices now
                    </Button>
                }
            />

            <div className="flex items-center gap-3 rounded-lg border bg-card px-4 py-3 text-sm">
                <StatusBadge label={data.auto_apply ? "Live" : "Dry run"} tone={data.auto_apply ? "green" : "amber"} />
                <span className="text-muted-foreground">
                    {data.auto_apply
                        ? "Printers set to Auto are repriced by the job; bigger moves still wait for you."
                        : "Nothing changes a price until you approve it. Set the PriceSyncAutoApply stack parameter to true to let Auto rules act."}
                </span>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <Kpi label="Printers tracked" value={String(tracked.length)} change={null} hint={`of ${data.products.length}`} />
                <Kpi label="Waiting for approval" value={String(data.pending.length)} change={null} />
                <Kpi label="Cheaper elsewhere" value={String(cheaper)} change={null} hint="market is over 1% below us" />
                <Kpi label="Trusted sellers" value={String(data.sources.length)} change={null} hint={data.sources.map((s) => s.name).join(", ")} />
            </div>

            <Panel title="Waiting for your approval" description="Proposed by the price check. Approving sets the price on the storefront.">
                {data.pending.length === 0 ? (
                    <Empty title="Nothing waiting" body="Proposals appear here when the market moves." />
                ) : (
                    <ul className="divide-y">
                        {data.pending.map((c) => {
                            const from = Number(c.old_price), to = Number(c.new_price);
                            return (
                                <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
                                    <div className="min-w-0">
                                        <p className="truncate font-medium">{names.get(c.product_id) ?? "Product"}</p>
                                        <p className="text-sm tabular-nums">
                                            {formatINR(from)} → <strong>{formatINR(to)}</strong>{" "}
                                            <span className={to < from ? "text-rose-300" : "text-emerald-300"}>{signed(pctChange(from, to))}</span>
                                        </p>
                                        <p className="text-xs text-muted-foreground">
                                            {c.reference_url && c.reference_source && <BuyLink source={c.reference_source} url={c.reference_url} price={Number(c.reference_price)} />}
                                            {" · "}{why(c.reason)} · {relativeTime(c.created_at)}
                                        </p>
                                    </div>
                                    <div className="flex gap-2">
                                        <Button size="sm" onClick={() => act("Price updated", () => apiService.request(`/pricing/changes/${c.id}/approve`, { method: "POST" }), () => { refresh(); onPriceChanged(); })}>
                                            <Check className="mr-1 h-4 w-4" /> Approve
                                        </Button>
                                        <Button size="sm" variant="outline" onClick={() => act("Rejected", () => apiService.request(`/pricing/changes/${c.id}/reject`, { method: "POST" }), refresh)}>
                                            <X className="mr-1 h-4 w-4" /> Reject
                                        </Button>
                                    </div>
                                </li>
                            );
                        })}
                    </ul>
                )}
            </Panel>

            <Panel title="Printers" description="Open a printer to attach seller links and set its rule."
                action={<Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search printers" className="h-8 w-48" />}>
                <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                        <thead className="text-left text-xs text-muted-foreground">
                            <tr><th className="px-5 py-2 font-medium">Printer</th><th className="px-3 py-2 font-medium">Our price</th>
                                <th className="px-3 py-2 font-medium">Cheapest in stock</th><th className="px-3 py-2 font-medium">Algorithm</th>
                                <th className="px-3 py-2 font-medium">Rule</th></tr>
                        </thead>
                        <tbody className="divide-y">
                            {rows.map((p) => (
                                <PrinterRow key={p.id} p={p} data={data} open={open === p.id} onToggle={() => setOpen(open === p.id ? null : p.id)} onChanged={refresh} />
                            ))}
                        </tbody>
                    </table>
                </div>
            </Panel>

            <Panel title="Recent changes" description="Every price the job set or proposed. Revert undoes an applied change and puts that printer back in review mode.">
                {data.recent.length === 0 ? <Empty title="No history yet" /> : (
                    <ul className="divide-y">
                        {data.recent.map((c) => (
                            <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-2.5 text-sm">
                                <div className="min-w-0">
                                    <span className="font-medium">{names.get(c.product_id) ?? "Product"}</span>{" "}
                                    <span className="tabular-nums text-muted-foreground">{formatINR(Number(c.old_price))} → {formatINR(Number(c.new_price))}</span>
                                    <p className="text-xs text-muted-foreground">
                                        {c.reference_url && c.reference_source && <><BuyLink source={c.reference_source} url={c.reference_url} price={Number(c.reference_price)} />{" · "}</>}
                                        {why(c.reason)} · {relativeTime(c.created_at)}
                                    </p>
                                </div>
                                <div className="flex items-center gap-2">
                                    <StatusBadge label={c.status} tone={STATUS_TONE[c.status] ?? "neutral"} />
                                    {c.status === "applied" && (
                                        <Button size="sm" variant="ghost" onClick={() => act("Reverted; rule is now in review mode", () => apiService.request(`/pricing/changes/${c.id}/revert`, { method: "POST" }), () => { refresh(); onPriceChanged(); })}>
                                            <Undo2 className="mr-1 h-4 w-4" /> Revert
                                        </Button>
                                    )}
                                </div>
                            </li>
                        ))}
                    </ul>
                )}
            </Panel>
        </div>
    );
}

function PrinterRow({ p, data, open, onToggle, onChanged }: { p: Row; data: Overview; open: boolean; onToggle: () => void; onChanged: () => void }) {
    const ref = p.preview?.reference;
    const gap = ref ? pctChange(p.price, ref.price) : null;
    const verdict = p.preview
        ? p.preview.target != null && p.preview.action !== "hold"
            ? `${p.preview.action === "noop" ? "In line" : `→ ${formatINR(p.preview.target)}`} (${why(p.preview.reason)})`
            : why(p.preview.reason)
        : p.listings.length ? "Set a rule" : "No seller linked";
    return (
        <>
            <tr className="cursor-pointer hover:bg-muted/40" onClick={onToggle}>
                <td className="px-5 py-2.5 font-medium">{p.name}<span className="ml-2 text-xs font-normal text-muted-foreground">stock {p.stock}</span></td>
                <td className="px-3 py-2.5 tabular-nums">{formatINR(p.price)}</td>
                <td className="px-3 py-2.5" onClick={(e) => e.stopPropagation()}>
                    {ref ? (
                        <>
                            <BuyLink source={ref.source} url={ref.url} price={ref.price} />
                            {gap !== null && Math.abs(gap) >= 1 && <span className={`ml-2 text-xs ${gap < 0 ? "text-rose-300" : "text-emerald-300"}`}>{signed(gap)} vs us</span>}
                        </>
                    ) : <span className="text-muted-foreground">{p.listings.length ? "none in stock" : "—"}</span>}
                </td>
                <td className="px-3 py-2.5 text-xs text-muted-foreground">{verdict}</td>
                <td className="px-3 py-2.5">{p.rule ? <StatusBadge label={p.rule.mode} tone={p.rule.mode === "auto" || p.rule.mode === "follow" ? "green" : p.rule.mode === "review" ? "amber" : "neutral"} /> : <span className="text-muted-foreground">—</span>}</td>
            </tr>
            {open && <tr><td colSpan={5} className="bg-muted/20 px-5 py-4"><PrinterDetail key={JSON.stringify(p.rule)} p={p} data={data} onChanged={onChanged} /></td></tr>}
        </>
    );
}

function PrinterDetail({ p, data, onChanged }: { p: Row; data: Overview; onChanged: () => void }) {
    const [url, setUrl] = useState("");
    const [busy, setBusy] = useState(false);
    const [rule, setRule] = useState({
        mode: p.rule?.mode ?? "review", offset_pct: String(p.rule?.offset_pct ?? 0),
        min_price: p.rule?.min_price != null ? String(p.rule.min_price) : "", max_price: p.rule?.max_price != null ? String(p.rule.max_price) : "",
        scarcity_uplift_pct: String(p.rule?.scarcity_uplift_pct ?? 0), offer: p.rule?.offer === true,
    });

    const addLink = async () => {
        setBusy(true);
        await act("Link added and read", async () => {
            const r = await apiService.request("/pricing/listings", { method: "POST", body: JSON.stringify({ product_id: p.id, url }) });
            if (r?.read && !r.read.ok) throw new Error(`Link saved, but the page could not be read: ${r.read.error}`);
        }, () => { setUrl(""); onChanged(); });
        onChanged();
        setBusy(false);
    };

    const saveRule = () => act("Rule saved", () => apiService.request(`/pricing/rules/${p.id}`, {
        method: "PUT",
        body: JSON.stringify({
            mode: rule.mode, ...(rule.mode === "follow" ? { offer: rule.offer } : {}), offset_pct: Number(rule.offset_pct || 0), scarcity_uplift_pct: Number(rule.scarcity_uplift_pct || 0),
            min_price: rule.min_price === "" ? null : Number(rule.min_price), max_price: rule.max_price === "" ? null : Number(rule.max_price),
        }),
    }), onChanged);

    return (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <div className="space-y-3">
                <h4 className="text-sm font-semibold">Where to buy</h4>
                {p.listings.length === 0 && <p className="text-sm text-muted-foreground">No seller linked yet.</p>}
                {p.listings.map((l) => (
                    <div key={l.id} className="rounded-lg border bg-card p-3 text-sm">
                        <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                                <a href={l.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-sky-300 hover:underline">
                                    {l.source} <ExternalLink className="h-3 w-3" />
                                </a>
                                {/* The seller's own title: check it names the same model as ours (Combo vs not). */}
                                <p className="truncate text-xs text-muted-foreground" title={l.title ?? ""}>{l.title ?? "Not read yet"}</p>
                            </div>
                            <div className="text-right">
                                <p className="font-semibold tabular-nums">{l.price != null ? formatINR(l.price) : "—"}</p>
                                {l.in_stock !== null && <StatusBadge label={l.in_stock ? "In stock" : "Out of stock"} tone={l.in_stock ? "green" : "red"} />}
                            </div>
                        </div>
                        {l.error && <p className="mt-1 text-xs text-rose-300">{l.error} ({l.failures} failed {l.failures === 1 ? "try" : "tries"})</p>}
                        <div className="mt-2 flex items-center justify-between text-xs text-muted-foreground">
                            <span>{l.checked_at ? `Read ${relativeTime(l.checked_at)}` : "Never read"}</span>
                            <span className="flex gap-1">
                                <Button size="sm" variant="ghost" className="h-7 px-2" onClick={() => act("Read again", () => apiService.request(`/pricing/listings/${l.id}/refresh`, { method: "POST" }), onChanged)}><RefreshCw className="h-3.5 w-3.5" /></Button>
                                <Button size="sm" variant="ghost" className="h-7 px-2" onClick={() => act(l.enabled ? "Paused" : "Resumed", () => apiService.request(`/pricing/listings/${l.id}`, { method: "PATCH", body: JSON.stringify({ enabled: !l.enabled }) }), onChanged)}>{l.enabled ? "Pause" : "Resume"}</Button>
                                <Button size="sm" variant="ghost" className="h-7 px-2 text-rose-300" onClick={() => act("Link removed", () => apiService.request(`/pricing/listings/${l.id}`, { method: "DELETE" }), onChanged)}><Trash2 className="h-3.5 w-3.5" /></Button>
                            </span>
                        </div>
                    </div>
                ))}
                <div className="space-y-1.5">
                    <Label htmlFor={`link-${p.id}`} className="text-xs">Add a seller link ({data.sources.map((s) => s.name).join(", ")})</Label>
                    <div className="flex gap-2">
                        <Input id={`link-${p.id}`} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://… product page" />
                        <Button onClick={addLink} disabled={busy || !url.trim()}>{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Add"}</Button>
                    </div>
                </div>
            </div>

            <div className="space-y-3">
                <h4 className="text-sm font-semibold">Pricing rule</h4>
                <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                        <Label className="text-xs">Mode</Label>
                        <Select value={rule.mode} onValueChange={(v) => setRule({ ...rule, mode: v as Rule["mode"] })}>
                            <SelectTrigger><SelectValue /></SelectTrigger>
                            <SelectContent>
                                <SelectItem value="follow">Follow: the seller's price and stock</SelectItem>
                                <SelectItem value="review">Review: I approve each change</SelectItem>
                                <SelectItem value="auto">Auto: apply small changes</SelectItem>
                                <SelectItem value="off">Off</SelectItem>
                            </SelectContent>
                        </Select>
                    </div>
                    <Field label="Vs market, % (−1 undercuts by 1%)" value={rule.offset_pct} onChange={(v) => setRule({ ...rule, offset_pct: v })} />
                    <Field label="Never below, ₹ (cost + margin)" value={rule.min_price} onChange={(v) => setRule({ ...rule, min_price: v })} />
                    <Field label="Never above, ₹ (MRP)" value={rule.max_price} onChange={(v) => setRule({ ...rule, max_price: v })} />
                    <Field label="If only we have stock, raise by %" value={rule.scarcity_uplift_pct} onChange={(v) => setRule({ ...rule, scarcity_uplift_pct: v })} />
                </div>
                {rule.mode === "follow" && (
                    <label className="flex items-start gap-2 text-sm">
                        <input type="checkbox" className="mt-1" checked={rule.offer} onChange={(e) => setRule({ ...rule, offer: e.target.checked })} />
                        <span>
                            On offer at the seller: add a margin to the cheapest seller (₹3,000 under ₹60,000, ₹4,250 to ₹70,000, ₹5,500 and
                            more over ₹70,000, plus ₹500 to ₹1,000 for a deep offer). It switches itself off when the seller's price jumps 10% or more (the offer is over).
                        </span>
                    </label>
                )}
                <p className="text-xs text-muted-foreground">
                    Auto applies a change only after two matching checks and never moves more than 10% at once. The uplift needs an MRP.
                </p>
                <Button onClick={saveRule}>Save rule</Button>
            </div>
        </div>
    );
}

const Field = ({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) => (
    <div className="space-y-1.5">
        <Label className="text-xs">{label}</Label>
        <Input inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
);
