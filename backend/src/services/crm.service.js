/*
 * Customers (CRM): one record per person across their account, enquiries,
 * WhatsApp chat, quotes, orders and cart, plus the list of people waiting for
 * the team to answer. See docs/crm.md.
 *
 * Who belongs together is worked out on every request from the rows the shop
 * already holds, by shared account, phone or email (groupIdentities). Nothing
 * is copied, so a person's record can never drift from their orders or chat.
 * Only what the team adds (notes, follow-up dates, "done") is stored, in the
 * crm_* tables (migration 026), keyed by one of the person's identifiers.
 *
 * Timestamps: columns are TIMESTAMP holding UTC (the database session runs
 * in UTC). Every one is read as `col AT TIME ZONE 'UTC'` so node-pg returns
 * the right instant whatever the process time zone is.
 */
import db from '../config/database.js';
import { InputError, normalizePhone } from './leads.service.js';
import { getConfig as whatsappConfig } from './whatsapp.service.js';
import { festivalPrice } from './festival.js';

const HOUR = 3600 * 1000;
// WhatsApp lets the business reply free-form for 24 hours after the customer's last message.
const WINDOW_MS = 24 * HOUR;
// A chat whose free reply window closes within this goes to the top of the list.
export const CLOSING_SOON_MS = 6 * HOUR;
// Same as lead-intel.service.js: a lead scoring 60 or more is hot.
export const HOT_SCORE = 60;
// A cart or unpriced quote worth this much is worth answering before older questions.
export const BIG_DEAL = 20000;
export const PAID_STATUSES = ['processing', 'shipped', 'delivered', 'completed'];
// Each source query reads at most this many rows; reaching it is logged.
const SOURCE_LIMIT = 5000;
// More rows than this in one person usually means a shared number or email.
const SUSPICIOUS_GROUP = 60;

const logEvent = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));
const logWarn = (event, fields = {}) => console.warn(JSON.stringify({ event, ...fields }));
// Millisecond precision: JSON dates carry milliseconds, and a "done up to"
// time sent back by the browser must compare equal to what it was shown.
const utc = (col) => `(date_trunc('milliseconds', ${col}) AT TIME ZONE 'UTC')`;

export class NotFoundError extends Error {
    constructor(message = 'Person not found') { super(message); this.status = 404; }
}

// ---- Identity ---------------------------------------------------------------

/** Phones on accounts, orders and quotes are free text; one that does not parse links nothing. */
export function phoneKey(raw) {
    try {
        const p = normalizePhone(raw);
        return p ? `p:${p}` : null;
    } catch (err) {
        if (err instanceof InputError) return null;
        throw err;
    }
}

// Characters that would change a mailto: link are refused, and the length
// limits match KEY_RE, so every listed person can also be opened.
const EMAIL_RE = /^[^\s@?&%#,;:<>"'/\\]{1,64}@[^\s@?&%#,;:<>"'/\\]{1,189}$/;

export function emailKey(raw) {
    const e = String(raw ?? '').trim().toLowerCase();
    return EMAIL_RE.test(e) && /\.[^.]+$/.test(e) ? `e:${e}` : null;
}

export const userKey = (id) => (id ? `u:${id}` : null);

const KEY_RE = /^(u:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|p:[1-9][0-9]{9,14}|e:.+)$/;

/** A person key from a URL; anything else is "not found", never a query. */
export function parseKey(raw) {
    const key = typeof raw === 'string' ? raw.trim() : '';
    if (key.length > 270 || !KEY_RE.test(key)) throw new NotFoundError();
    if (key.startsWith('e:') && emailKey(key.slice(2)) !== key) throw new NotFoundError();
    return key;
}

const KIND_ORDER = { u: 0, p: 1, e: 2 };
/** The key a person's notes and follow-ups are written under: account, else phone, else email. */
export function primaryKey(keys) {
    return [...keys].sort((a, b) => (KIND_ORDER[a[0]] - KIND_ORDER[b[0]]) || a.localeCompare(b))[0];
}

/**
 * Groups records that share any key (union-find). records: [{ keys: [...] }];
 * keys that are null are ignored, and a record with none is dropped.
 * Returns [{ id, keys, records }], id being the primary key.
 */
export function groupIdentities(records) {
    const parent = new Map();
    const find = (k) => {
        let root = k;
        while (parent.get(root) !== root) root = parent.get(root);
        while (parent.get(k) !== root) { const next = parent.get(k); parent.set(k, root); k = next; }
        return root;
    };
    const live = [];
    for (const r of records) {
        const keys = [...new Set(r.keys.filter(Boolean))];
        if (keys.length === 0) continue;
        for (const k of keys) if (!parent.has(k)) parent.set(k, k);
        for (const k of keys.slice(1)) {
            const a = find(keys[0]);
            const b = find(k);
            if (a !== b) parent.set(b, a);
        }
        live.push({ record: r, first: keys[0] });
    }
    const groups = new Map();
    for (const k of parent.keys()) {
        const root = find(k);
        if (!groups.has(root)) groups.set(root, { keys: [], records: [] });
        groups.get(root).keys.push(k);
    }
    for (const { record, first } of live) groups.get(find(first)).records.push(record);
    return [...groups.values()].map((g) => ({ id: primaryKey(g.keys), keys: g.keys.sort(), records: g.records }));
}

// ---- Loading ----------------------------------------------------------------

async function loadSources(t = db) {
    const [admins, users, leads, contacts, quotes, orders, carts, states] = await Promise.all([
        t.any(`SELECT u.id, u.email, u.phone_number FROM users u
                 JOIN user_roles r ON r.user_id = u.id AND r.role = 'admin'`),
        t.any(`SELECT u.id, u.email, u.full_name, u.phone_number, ${utc('u.created_at')} AS created_at
                 FROM users u
                WHERE NOT EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = u.id AND r.role = 'admin')
                ORDER BY u.created_at DESC LIMIT ${SOURCE_LIMIT}`),
        t.any(`SELECT l.id, l.name, l.phone, l.email, l.user_id, l.status, l.interest, l.message, l.score,
                      l.source, l.medium, l.product_id, p.name AS product_name,
                      ${utc('l.created_at')} AS created_at, ${utc('l.last_submitted_at')} AS last_submitted_at
                 FROM leads l LEFT JOIN products p ON p.id = l.product_id
                ORDER BY l.last_submitted_at DESC LIMIT ${SOURCE_LIMIT}`),
        // last_* is the latest message that counts: a status notification we
        // sent automatically, or a send that failed or was skipped, is not an
        // answer. A chat waits on us when that message is inbound.
        t.any(`SELECT c.id, c.wa_id, c.user_id, c.profile_name, ${utc('c.last_inbound_at')} AS last_inbound_at,
                      ${utc('c.opted_out_at')} AS opted_out_at, m.direction AS last_direction, m.body AS last_body,
                      m.message_type AS last_type, ${utc('m.created_at')} AS last_at
                 FROM whatsapp_contacts c
                 LEFT JOIN LATERAL (SELECT direction, body, message_type, created_at FROM whatsapp_messages
                                     WHERE contact_id = c.id
                                       AND (direction = 'inbound' OR (kind = 'reply' AND status NOT IN ('failed', 'skipped')))
                                     ORDER BY created_at DESC LIMIT 1) m ON true
                ORDER BY COALESCE(m.created_at, c.created_at) DESC LIMIT ${SOURCE_LIMIT}`),
        t.any(`SELECT id, user_id, email, phone, file_name, status, estimated_price, ${utc('created_at')} AS created_at
                 FROM quotes ORDER BY created_at DESC LIMIT ${SOURCE_LIMIT}`),
        t.any(`SELECT id, user_id, status, total_amount, ${utc('created_at')} AS created_at,
                      shipping_address->>'fullName' AS ship_name, shipping_address->>'phone' AS ship_phone,
                      shipping_address->>'email' AS ship_email
                 FROM orders ORDER BY created_at DESC LIMIT ${SOURCE_LIMIT}`),
        // List prices: a sale can lower them a little; this is a size of deal, not a quote.
        t.any(`SELECT c.user_id, sum(ci.quantity * p.price)::float8 AS value, sum(ci.quantity)::int AS items,
                      ${utc('max(ci.updated_at)')} AS updated_at
                 FROM carts c JOIN cart_items ci ON ci.cart_id = c.id JOIN products p ON p.id = ci.product_id
                GROUP BY c.user_id`),
        t.any(`SELECT key, ${utc('next_action_at')} AS next_action_at, next_action, ${utc('cleared_at')} AS cleared_at,
                      ${utc('updated_at')} AS updated_at FROM crm_people_state`),
    ]);
    for (const [name, rows] of Object.entries({ users, leads, contacts, quotes, orders })) {
        if (rows.length >= SOURCE_LIMIT) logWarn('crm_source_truncated', { source: name, limit: SOURCE_LIMIT });
    }
    return { admins, users, leads, contacts, quotes, orders, carts, states };
}

/**
 * The shop's own accounts (admins) are left out, and so are their phones and
 * emails: an admin who typed their own number on a test order or for a
 * customer would otherwise join unrelated people into one.
 */
function identityRecords(src) {
    const blocked = new Set(src.admins.flatMap((a) => [userKey(a.id), emailKey(a.email), phoneKey(a.phone_number)]).filter(Boolean));
    const keep = (keys) => keys.filter((k) => k && !blocked.has(k));
    return [
        ...src.users.map((row) => ({ type: 'user', row, keys: keep([userKey(row.id), emailKey(row.email), phoneKey(row.phone_number)]) })),
        // leads.phone and whatsapp_contacts.wa_id are already E.164 digits.
        ...src.leads.map((row) => ({ type: 'lead', row, keys: keep([row.phone && `p:${row.phone}`, emailKey(row.email), userKey(row.user_id)]) })),
        ...src.contacts.map((row) => ({ type: 'whatsapp', row, keys: keep([`p:${row.wa_id}`, userKey(row.user_id)]) })),
        ...src.quotes.map((row) => ({ type: 'quote', row, keys: keep([userKey(row.user_id), emailKey(row.email), phoneKey(row.phone)]) })),
        ...src.orders.map((row) => ({ type: 'order', row, keys: keep([userKey(row.user_id), phoneKey(row.ship_phone), emailKey(row.ship_email)]) })),
    ];
}

/**
 * A person's state from the rows under any of their keys. Usually there is
 * one: every write folds the others into the primary key and deletes them.
 * Rows from two people who have just been joined are merged per field: the
 * earliest follow-up wins, and the EARLIEST Done time, so nothing either of
 * them sent is hidden.
 */
function stateFor(keys, statesByKey) {
    const rows = keys.map((k) => statesByKey.get(k)).filter(Boolean);
    if (rows.length === 0) return null;
    const followUp = rows.filter((r) => r.next_action_at).sort((a, b) => time(a.next_action_at) - time(b.next_action_at))[0];
    const cleared = rows.filter((r) => r.cleared_at).map((r) => r.cleared_at).sort((a, b) => time(a) - time(b))[0] ?? null;
    return { next_action_at: followUp?.next_action_at ?? null, next_action: followUp?.next_action ?? null, cleared_at: cleared };
}

const time = (d) => (d ? new Date(d).getTime() : 0);
const latest = (...dates) => dates.filter(Boolean).reduce((a, b) => (time(b) > time(a) ? b : a), null);
const clip = (s, n = 160) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s || null);

/**
 * One person's summary and what is waiting on the team. Pure: `now` and the
 * person's rows in, plain data out.
 */
export function summarisePerson(group, { carts, statesByKey, now = Date.now() }) {
    const by = { user: [], lead: [], whatsapp: [], quote: [], order: [] };
    for (const r of group.records) by[r.type].push(r.row);
    // Sources are read newest first, so [0] is the latest of each.
    const user = by.user[0] ?? null;
    const lead = by.lead[0] ?? null;
    const chat = by.whatsapp[0] ?? null;
    const state = stateFor(group.keys, statesByKey);
    const clearedAt = time(state?.cleared_at);

    const paid = by.order.filter((o) => PAID_STATUSES.includes(o.status));
    const pendingQuotes = by.quote.filter((q) => q.status === 'pending');
    const quoteValue = pendingQuotes.reduce((s, q) => s + (Number(q.estimated_price) || 0), 0);
    const cartRows = by.user.map((u) => carts.get(u.id)).filter(Boolean);
    const cart = cartRows.length
        ? { value: cartRows.reduce((s, c) => s + c.value, 0), items: cartRows.reduce((s, c) => s + c.items, 0), updatedAt: latest(...cartRows.map((c) => c.updated_at)) }
        : null;

    const waiting = [];
    for (const c of by.whatsapp) {
        if (c.last_direction === 'inbound' && c.last_inbound_at && time(c.last_inbound_at) > clearedAt) {
            const closes = time(c.last_inbound_at) + WINDOW_MS;
            waiting.push({
                kind: 'whatsapp', at: c.last_inbound_at, ref: c.id,
                text: clip(c.last_body) ?? `Sent a ${c.last_type || 'message'}`,
                windowClosesAt: closes > now ? new Date(closes).toISOString() : null,
            });
        }
    }
    // New enquiries always wait. An open one the team already answered waits
    // again when they send the form again after that Done (a repeat keeps the
    // lead's status, see leads.service.js captureLead).
    for (const l of by.lead) {
        const repeat = ['contacted', 'qualified'].includes(l.status) && clearedAt > 0 && time(l.last_submitted_at) > clearedAt;
        if (l.status === 'new' || repeat) {
            waiting.push({ kind: 'lead', at: l.last_submitted_at, ref: l.id, text: clip(l.message) ?? `Asked about ${l.product_name || l.interest}` });
        }
    }
    for (const q of pendingQuotes) {
        if (time(q.created_at) > clearedAt) waiting.push({ kind: 'quote', at: q.created_at, ref: q.id, text: `Print quote: ${clip(q.file_name, 80)}` });
    }
    if (state?.next_action_at && time(state.next_action_at) <= now) {
        waiting.push({ kind: 'follow_up', at: state.next_action_at, ref: null, text: state.next_action || 'Follow up' });
    }
    waiting.sort((a, b) => time(a.at) - time(b.at));

    const stake = (cart?.value ?? 0) + quoteValue;
    const closingSoon = waiting.some((w) => w.windowClosesAt && time(w.windowClosesAt) - now <= CLOSING_SOON_MS);
    const hot = (lead?.score ?? 0) >= HOT_SCORE || stake >= BIG_DEAL;

    const phones = group.keys.filter((k) => k.startsWith('p:')).map((k) => k.slice(2));
    const emails = group.keys.filter((k) => k.startsWith('e:')).map((k) => k.slice(2));
    return {
        id: group.id,
        name: user?.full_name || lead?.name || by.order.find((o) => o.ship_name)?.ship_name || chat?.profile_name || null,
        // Verified first: the number that messaged us, then the account's and
        // orders' numbers; an enquiry's number is typed by anyone.
        phone: chat?.wa_id || phoneKey(user?.phone_number)?.slice(2) || phoneKey(by.order.find((o) => phoneKey(o.ship_phone))?.ship_phone)?.slice(2)
            || lead?.phone || phones[0] || null,
        phones,
        emails,
        hasAccount: by.user.length > 0,
        lead: lead && { id: lead.id, status: lead.status, score: lead.score, interest: lead.interest, product: lead.product_name, source: lead.source, medium: lead.medium },
        whatsapp: chat && { contactId: chat.id, optedOut: Boolean(chat.opted_out_at), windowOpen: time(chat.last_inbound_at) + WINDOW_MS > now },
        paidOrders: paid.length,
        paidValue: paid.reduce((s, o) => s + Number(o.total_amount), 0),
        openQuotes: pendingQuotes.length,
        quoteValue,
        cart,
        lastActivityAt: latest(
            ...by.user.map((u) => u.created_at), ...by.lead.map((l) => l.last_submitted_at), ...by.whatsapp.map((c) => c.last_at),
            ...by.quote.map((q) => q.created_at), ...by.order.map((o) => o.created_at), cart?.updatedAt,
        ),
        followUp: state?.next_action_at ? { at: state.next_action_at, what: state.next_action } : null,
        waiting,
        // 0: free WhatsApp reply about to expire; 1: hot lead or big deal; 2: the rest.
        priority: closingSoon ? 0 : hot ? 1 : 2,
    };
}

/** Everyone, newest activity first, plus the "waiting on us" order. */
export async function buildPeople({ now = Date.now(), t = db } = {}) {
    const src = await loadSources(t);
    const groups = groupIdentities(identityRecords(src));
    const carts = new Map(src.carts.map((c) => [c.user_id, c]));
    const statesByKey = new Map(src.states.map((s) => [s.key, s]));
    for (const g of groups) {
        if (g.records.length > SUSPICIOUS_GROUP) logWarn('crm_large_person', { records: g.records.length, keys: g.keys.length });
    }
    const people = groups.map((g) => ({ group: g, person: summarisePerson(g, { carts, statesByKey, now }) }));
    return { people, statesByKey };
}

/** Inbox order: expiring WhatsApp windows, then hot, then oldest waiting first. */
export const compareWaiting = (a, b) => (a.priority - b.priority) || (time(a.waiting[0].at) - time(b.waiting[0].at));

export async function listPeople({ now = Date.now() } = {}) {
    const { people } = await buildPeople({ now });
    const list = people.map((p) => p.person).sort((a, b) => time(b.lastActivityAt) - time(a.lastActivityAt));
    const config = whatsappConfig();
    return { people: list, whatsappEnabled: config.enabled, generatedAt: new Date(now).toISOString() };
}

async function findPerson(key, opts) {
    const k = parseKey(key);
    const built = await buildPeople(opts);
    const found = built.people.find((p) => p.group.keys.includes(k));
    if (!found) throw new NotFoundError();
    return found;
}

// ---- Detail -----------------------------------------------------------------

const ids = (group, type) => group.records.filter((r) => r.type === type).map((r) => r.row.id);

export async function personDetail(key, { now = Date.now() } = {}) {
    const { group, person } = await findPerson(key, { now });
    const userIds = ids(group, 'user');
    const leadIds = ids(group, 'lead');
    const contactIds = ids(group, 'whatsapp');
    const quoteIds = ids(group, 'quote');
    const orderIds = ids(group, 'order');

    const [orders, quotes, leads, messages, notes, views, cartItems, alerts] = await Promise.all([
        db.any(`SELECT o.id, o.status, o.total_amount::float8 AS total, ${utc('o.created_at')} AS created_at,
                       COALESCE(json_agg(json_build_object('name', p.name, 'quantity', oi.quantity))
                                FILTER (WHERE oi.id IS NOT NULL), '[]') AS items
                  FROM orders o LEFT JOIN order_items oi ON oi.order_id = o.id LEFT JOIN products p ON p.id = oi.product_id
                 WHERE o.id = ANY($1::uuid[]) GROUP BY o.id ORDER BY o.created_at DESC`, [orderIds]),
        db.any(`SELECT id, status, estimated_price::float8 AS estimated_price, file_name, ${utc('created_at')} AS created_at
                  FROM quotes WHERE id = ANY($1::uuid[]) ORDER BY created_at DESC`, [quoteIds]),
        db.any(`SELECT id, status, interest, message, form, submissions, score, score_reasons, source, medium, campaign,
                       ${utc('created_at')} AS created_at, ${utc('last_submitted_at')} AS last_submitted_at
                  FROM leads WHERE id = ANY($1::uuid[])`, [leadIds]),
        db.any(`SELECT id, contact_id, direction, kind, body, message_type, status, ${utc('created_at')} AS created_at
                  FROM whatsapp_messages WHERE contact_id = ANY($1::uuid[]) ORDER BY created_at DESC LIMIT 40`, [contactIds]),
        db.any(`SELECT n.id, n.body, ${utc('n.created_at')} AS created_at, u.full_name AS author
                  FROM crm_notes n LEFT JOIN users u ON u.id = n.author_id
                 WHERE n.key = ANY($1) ORDER BY n.created_at DESC LIMIT 100`, [group.keys]),
        db.any(`SELECT e.product_id, count(*) FILTER (WHERE e.name = 'product_view')::int AS views,
                       ${utc('max(e.created_at)')} AS last_at
                  FROM visitors v JOIN visitor_events e ON e.visitor_id = v.id
                 WHERE (v.lead_id = ANY($1::uuid[]) OR v.user_id = ANY($2::uuid[])) AND e.product_id IS NOT NULL
                 GROUP BY e.product_id`, [leadIds, userIds]),
        db.any(`SELECT ci.product_id, ci.quantity FROM carts c JOIN cart_items ci ON ci.cart_id = c.id
                 WHERE c.user_id = ANY($1::uuid[])`, [userIds]),
        db.any(`SELECT product_id, kind FROM product_alerts
                 WHERE (lower(email) = ANY($1) OR lead_id = ANY($2::uuid[]))
                   AND unsubscribed_at IS NULL AND notified_at IS NULL`, [person.emails, leadIds]),
    ]);

    // What they wanted, with today's price and stock, so a reply can quote real numbers.
    const signals = new Map();
    const touch = (id, patch) => { if (id) signals.set(id, { ...(signals.get(id) ?? { views: 0 }), ...patch }); };
    for (const v of views) touch(v.product_id, { views: v.views, lastAt: v.last_at });
    for (const c of cartItems) touch(c.product_id, { inCart: c.quantity });
    for (const a of alerts) touch(a.product_id, { alert: a.kind });
    for (const r of group.records) if (r.type === 'lead' && r.row.product_id) touch(r.row.product_id, { enquired: true });
    const products = signals.size === 0 ? [] : await db.any(
        `SELECT id, name, slug, price, compare_at_price, category, stock, is_archived FROM products WHERE id = ANY($1::uuid[])`,
        [[...signals.keys()]],
    );
    const interest = products.map((p) => {
        const live = festivalPrice(p, now);
        return {
            id: p.id, name: p.name, slug: p.slug, price: Number(live.price), stock: p.stock, archived: p.is_archived,
            ...signals.get(p.id),
        };
    }).sort((a, b) => (Number(Boolean(b.inCart)) - Number(Boolean(a.inCart)))
        || (Number(Boolean(b.enquired)) - Number(Boolean(a.enquired))) || (b.views - a.views));

    // One history, newest first. Each fact appears once: products viewed are
    // in `interest`, not here.
    const timeline = [
        ...orders.map((o) => ({ kind: 'order', at: o.created_at, id: o.id, status: o.status, amount: o.total, items: o.items })),
        ...quotes.map((q) => ({ kind: 'quote', at: q.created_at, id: q.id, status: q.status, amount: q.estimated_price, text: q.file_name })),
        ...leads.map((l) => ({
            kind: 'lead', at: l.last_submitted_at, id: l.id, status: l.status, text: l.message, interest: l.interest,
            submissions: l.submissions, channel: l.source ? `${l.source} / ${l.medium}` : null, campaign: l.campaign,
            scoreReasons: l.score_reasons,
        })),
        ...messages.map((m) => ({
            kind: 'whatsapp', at: m.created_at, id: m.id, direction: m.direction, text: m.body, messageType: m.message_type, status: m.status,
            // An automatic order/quote update is not an answer to their question.
            automatic: m.kind === 'notification',
        })),
        ...notes.map((n) => ({ kind: 'note', at: n.created_at, id: n.id, text: n.body, author: n.author })),
    ].sort((a, b) => time(b.at) - time(a.at));

    const chat = group.records.find((r) => r.type === 'whatsapp')?.row;
    const config = whatsappConfig();
    return {
        person,
        whatsapp: chat ? {
            contactId: chat.id,
            optedOut: Boolean(chat.opted_out_at),
            windowClosesAt: chat.last_inbound_at && time(chat.last_inbound_at) + WINDOW_MS > now
                ? new Date(time(chat.last_inbound_at) + WINDOW_MS).toISOString() : null,
            enabled: config.enabled,
        } : null,
        interest,
        timeline,
    };
}

// ---- Team actions ------------------------------------------------------------

/**
 * Changes a person's state inside one transaction: their rows are locked,
 * merged, changed by `change(state)`, written under the primary key, and the
 * rows under their other keys are deleted. Two admins acting on the same
 * person at once therefore apply one after the other instead of one
 * overwriting the other's follow-up.
 */
async function updateState(t, group, change, adminId) {
    // Row locks cannot cover a person's first write (no row yet), so lock the person.
    await t.any('SELECT pg_advisory_xact_lock(hashtext($1))', [`crm:${group.id}`]);
    const rows = await t.any(
        `SELECT key, ${utc('next_action_at')} AS next_action_at, next_action, ${utc('cleared_at')} AS cleared_at
           FROM crm_people_state WHERE key = ANY($1) FOR UPDATE`, [group.keys]);
    const prev = stateFor(group.keys, new Map(rows.map((r) => [r.key, r]))) ?? { next_action_at: null, next_action: null, cleared_at: null };
    const next = { ...prev, ...change(prev) };
    const iso = (d) => (d ? new Date(d).toISOString() : null);
    await t.none(
        `INSERT INTO crm_people_state (key, next_action_at, next_action, cleared_at, updated_by, updated_at)
         VALUES ($1, $2::timestamptz AT TIME ZONE 'UTC', $3, $4::timestamptz AT TIME ZONE 'UTC', $5, now())
         ON CONFLICT (key) DO UPDATE SET next_action_at = EXCLUDED.next_action_at, next_action = EXCLUDED.next_action,
             cleared_at = EXCLUDED.cleared_at, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [group.id, iso(next.next_action_at), next.next_action, iso(next.cleared_at), adminId],
    );
    await t.none('DELETE FROM crm_people_state WHERE key = ANY($1) AND key <> $2', [group.keys, group.id]);
    return { prev, next };
}

export function validateFollowUp(body = {}, now = Date.now()) {
    if (body.at === null || body.at === '' || body.at === undefined) return { at: null, what: null };
    const at = new Date(body.at);
    if (Number.isNaN(at.getTime())) throw new InputError('Pick a date for the follow-up');
    if (at.getTime() < now - 24 * HOUR || at.getTime() > now + 366 * 24 * HOUR) throw new InputError('Follow-up must be within the next year');
    const what = typeof body.what === 'string' ? body.what.trim() : '';
    if (what.length > 200) throw new InputError('Keep the follow-up under 200 characters');
    return { at: at.toISOString(), what: what || null };
}

export async function setFollowUp(key, body, adminId, { now = Date.now() } = {}) {
    const { at, what } = validateFollowUp(body, now);
    const { group } = await findPerson(key, { now });
    await db.tx((t) => updateState(t, group, () => ({ next_action_at: at, next_action: what }), adminId));
    logEvent('crm_follow_up_set', { person: group.id.slice(0, 2), cleared: at === null, adminId });
    return { at, what };
}

/**
 * "Done": everything the person sent up to `upTo` (the newest item the admin
 * was shown) has been answered. Anything that arrived after it stays
 * waiting. A follow-up due by then is cleared, and New enquiries submitted
 * by then move to Contacted, so the Leads section agrees.
 */
export function doneCutoff(upTo, now = Date.now()) {
    if (upTo === undefined || upTo === null) return new Date(now).toISOString();
    const t = new Date(upTo).getTime();
    if (Number.isNaN(t)) throw new InputError('upTo must be a date');
    return new Date(Math.min(t, now)).toISOString();
}

export async function markDone(key, adminId, { upTo, now = Date.now() } = {}) {
    const cutoff = doneCutoff(upTo, now);
    const { group } = await findPerson(key, { now });
    const leadIds = ids(group, 'lead');
    const result = await db.tx(async (t) => {
        const { prev } = await updateState(t, group, (s) => ({
            // Never move Done backwards (a second tab showing older data).
            cleared_at: s.cleared_at && time(s.cleared_at) > time(cutoff) ? s.cleared_at : cutoff,
            ...(s.next_action_at && time(s.next_action_at) <= time(cutoff) && { next_action_at: null, next_action: null }),
        }), adminId);
        const contacted = await t.result(
            `UPDATE leads SET status = 'contacted'
              WHERE id = ANY($1::uuid[]) AND status = 'new'
                AND date_trunc('milliseconds', last_submitted_at) <= $2::timestamptz AT TIME ZONE 'UTC'`,
            [leadIds, cutoff], (r) => r.rowCount);
        return { contacted, followUpCleared: Boolean(prev.next_action_at && time(prev.next_action_at) <= time(cutoff)) };
    });
    logEvent('crm_done', { adminId, leadsContacted: result.contacted, followUpCleared: result.followUpCleared });
    return { leadsContacted: result.contacted };
}

export async function addNote(key, body, adminId) {
    const text = typeof body === 'string' ? body.trim() : '';
    if (!text || text.length > 2000) throw new InputError('A note must be 1 to 2000 characters');
    const { group } = await findPerson(key);
    return db.one(
        `INSERT INTO crm_notes (key, body, author_id) VALUES ($1, $2, $3)
         RETURNING id, body, ${utc('created_at')} AS created_at`,
        [group.id, text, adminId],
    );
}

export async function deleteNote(id) {
    const row = await db.oneOrNone('DELETE FROM crm_notes WHERE id = $1 RETURNING id', [id]);
    return Boolean(row);
}

// ---- Saved replies -------------------------------------------------------------

export function validateReply(body = {}) {
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const text = typeof body.body === 'string' ? body.body.trim() : '';
    if (!title || title.length > 80) throw new InputError('Title must be 1 to 80 characters');
    if (!text || text.length > 4096) throw new InputError('Reply must be 1 to 4096 characters');
    return { title, body: text };
}

export const listReplies = () => db.any('SELECT id, title, body FROM crm_replies ORDER BY title');

export async function saveReply(id, body) {
    const r = validateReply(body);
    if (!id) return db.one('INSERT INTO crm_replies (title, body) VALUES ($1, $2) RETURNING id, title, body', [r.title, r.body]);
    return db.oneOrNone('UPDATE crm_replies SET title = $2, body = $3 WHERE id = $1 RETURNING id, title, body', [id, r.title, r.body]);
}

export async function deleteReply(id) {
    return Boolean(await db.oneOrNone('DELETE FROM crm_replies WHERE id = $1 RETURNING id', [id]));
}
