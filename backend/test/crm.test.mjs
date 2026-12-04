// Customers (CRM) through the real Lambda entrypoint against a real Postgres:
// matching one person across account, enquiry, WhatsApp, quote and order;
// the "waiting on us" list and its order; Done, follow-ups, notes and saved
// replies; and admin-only access.
//
//   tsx --test test/crm.test.mjs

import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { startTempPostgres } from './helpers/temp-postgres.mjs';

const pg = await startTempPostgres();
process.env.DATABASE_URL = pg.url;
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.AWS_LAMBDA_FUNCTION_NAME = 'crm-test';

const { handler } = await import('../app.ts');
const { default: db, pgp } = await import('../src/config/database.js');
const crm = await import('../src/services/crm.service.js');

const realConsole = { log: console.log, warn: console.warn, error: console.error };
for (const level of ['log', 'warn', 'error']) console[level] = () => {};

after(async () => {
    Object.assign(console, realConsole);
    await pgp.end();
    pg.stop();
});

const call = async (method, path, { userId, body } = {}) => {
    const headers = { 'content-type': 'application/json', host: 'example.lambda-url.ap-southeast-1.on.aws' };
    if (userId) headers.authorization = `Bearer ${jwt.sign({ userId }, process.env.JWT_SECRET)}`;
    const res = await handler({
        version: '2.0', routeKey: '$default', rawPath: path, rawQueryString: '', headers,
        requestContext: { http: { method, path, sourceIp: '203.0.113.9' }, domainName: 'example' },
        body: body === undefined ? undefined : JSON.stringify(body), isBase64Encoded: false,
    }, {});
    return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
};

let n = 0;
const seedUser = async ({ role, email, phone, name = 'Person' } = {}) => {
    const id = (await db.one(
        'INSERT INTO users (email, password_hash, full_name, phone_number) VALUES ($1, \'x\', $2, $3) RETURNING id',
        [email ?? `person${++n}@test.local`, name, phone ?? null])).id;
    if (role) await db.none('INSERT INTO user_roles (user_id, role) VALUES ($1, $2)', [id, role]);
    return id;
};
const hoursAgo = (h) => new Date(Date.now() - h * 3600 * 1000).toISOString();
// Timestamps are stored as UTC wall time, as the app's session does.
const at = (iso) => pgp.as.format("$1::timestamptz AT TIME ZONE 'UTC'", [iso]);

const seedProduct = async (price = 45000) => (await db.one(
    `INSERT INTO products (name, price, category, stock) VALUES ('Bambu P1S', $1, '3d_printer', 3) RETURNING id`, [price])).id;
const seedLead = async ({ phone = '919876543210', email = null, productId = null, status = 'new', submitted = hoursAgo(5), message = 'Is the P1S in stock?' } = {}) =>
    (await db.one(
        `INSERT INTO leads (name, phone, email, interest, message, product_id, form, status, consent_text, last_submitted_at, created_at)
         VALUES ('Asha', $1, $2, 'printer', $3, $4, 'product_page', $5, 'consent', ${at(submitted)}, ${at(submitted)}) RETURNING id`,
        [phone, email, message, productId, status])).id;
const seedChat = async ({ waId = '919876543210', inboundAt = hoursAgo(20), body = 'Price for P1S combo?', userId = null } = {}) => {
    const id = (await db.one(
        `INSERT INTO whatsapp_contacts (wa_id, user_id, profile_name, last_inbound_at) VALUES ($1, $2, 'Asha WA', ${at(inboundAt)}) RETURNING id`,
        [waId, userId])).id;
    await db.none(
        `INSERT INTO whatsapp_messages (contact_id, direction, message_type, body, status, created_at)
         VALUES ($1, 'inbound', 'text', $2, 'received', ${at(inboundAt)})`, [id, body]);
    return id;
};
const seedOrder = async ({ userId = null, phone, email, status = 'processing', total = 1200 }) => (await db.one(
    `INSERT INTO orders (user_id, subtotal_amount, tax_amount, shipping_amount, total_amount, status, shipping_address)
     VALUES ($1, $2, 0, 0, $2, $3, $4) RETURNING id`,
    [userId, total, status, JSON.stringify({ fullName: 'Asha Verma', phone, email })])).id;
const seedQuote = async ({ email, phone = null, price = 2500 }) => (await db.one(
    `INSERT INTO quotes (email, phone, file_url, file_name, specifications, estimated_price, status)
     VALUES ($1, $2, 'k', 'bracket.stl', '{}', $3, 'pending') RETURNING id`, [email, phone, price])).id;

let admin;
beforeEach(async () => {
    await db.none(`TRUNCATE crm_notes, crm_people_state, crm_replies, whatsapp_messages, whatsapp_contacts,
                   visitor_events, visitors, leads, order_items, orders, quotes, cart_items, carts, products, user_roles, users CASCADE`);
    admin = await seedUser({ role: 'admin', email: 'owner@shop.test', phone: '9000000001', name: 'Owner' });
});

const people = async () => (await call('GET', '/api/crm/people', { userId: admin })).body.people;
const enc = encodeURIComponent;

describe('identity keys', () => {
    it('reads free-text phones the way the enquiry form does, and ignores junk', () => {
        assert.equal(crm.phoneKey('+91 98765-43210'), 'p:919876543210');
        assert.equal(crm.phoneKey('098765 43210'), 'p:919876543210');
        assert.equal(crm.phoneKey('12345'), null);
        assert.equal(crm.phoneKey(null), null);
        assert.equal(crm.emailKey('  Asha@Example.COM '), 'e:asha@example.com');
        assert.equal(crm.emailKey('not an email'), null);
    });

    it('joins records transitively and names the person by account, then phone, then email', () => {
        const groups = crm.groupIdentities([
            { keys: ['e:a@x.in', 'p:919876543210'] },
            { keys: ['p:919876543210', null] },
            { keys: ['u:11111111-1111-1111-1111-111111111111', 'e:a@x.in'] },
            { keys: ['e:other@x.in'] },
            { keys: [null] },
        ]);
        assert.equal(groups.length, 2);
        const asha = groups.find((g) => g.keys.includes('e:a@x.in'));
        assert.equal(asha.records.length, 3);
        assert.equal(asha.id, 'u:11111111-1111-1111-1111-111111111111');
    });

    it('treats a malformed person key as not found', () => {
        assert.throws(() => crm.parseKey("p:1'; DROP TABLE users"), { status: 404 });
        assert.throws(() => crm.parseKey('x:1'), { status: 404 });
        assert.equal(crm.parseKey('e:a@x.in'), 'e:a@x.in');
    });
});

describe('/api/crm access', () => {
    it('is for admins only', async () => {
        const customer = await seedUser();
        assert.equal((await call('GET', '/api/crm/people')).status, 401);
        assert.equal((await call('GET', '/api/crm/people', { userId: customer })).status, 403);
        assert.equal((await call('GET', '/api/crm/people', { userId: admin })).status, 200);
    });
});

describe('one person across every channel', () => {
    it('merges account, enquiry, WhatsApp, order and quote, and lists what waits on us', async () => {
        const product = await seedProduct();
        const user = await seedUser({ email: 'asha@example.com', name: 'Asha Verma' });
        await seedLead({ email: 'Asha@Example.com', productId: product });
        await seedChat();
        await seedOrder({ userId: user, phone: '+91 98765 43210', status: 'delivered', total: 1800 });
        await seedQuote({ email: 'asha@example.com', price: 2500 });
        await seedUser({ email: 'someone-else@example.com' });

        const list = await people();
        assert.equal(list.length, 2);
        const asha = list.find((p) => p.emails.includes('asha@example.com'));
        assert.equal(asha.id, `u:${user}`);
        assert.equal(asha.name, 'Asha Verma');
        assert.equal(asha.phone, '919876543210');
        assert.equal(asha.paidOrders, 1);
        assert.equal(asha.paidValue, 1800);
        assert.equal(asha.quoteValue, 2500);
        assert.deepEqual(asha.waiting.map((w) => w.kind), ['whatsapp', 'lead', 'quote']);
        // Their last message was 20 hours ago: the free reply window closes in ~4 hours.
        assert.equal(asha.priority, 0);
        assert.ok(asha.waiting[0].windowClosesAt);

        const detail = await call('GET', `/api/crm/people/${enc('p:919876543210')}`, { userId: admin });
        assert.equal(detail.status, 200);
        assert.equal(detail.body.person.id, `u:${user}`);
        assert.deepEqual(new Set(detail.body.timeline.map((e) => e.kind)), new Set(['order', 'quote', 'lead', 'whatsapp']));
        assert.equal(detail.body.interest.length, 1);
        assert.equal(detail.body.interest[0].price, 45000);
        assert.equal(detail.body.interest[0].enquired, true);
        assert.equal(detail.body.whatsapp.enabled, false);
    });

    it("never joins people through the shop's own phone or email", async () => {
        // The owner typed their own number on two different customers' orders.
        await seedOrder({ phone: '9000000001', email: 'first@example.com' });
        await seedOrder({ phone: '9000000001', email: 'second@example.com' });
        const list = await people();
        assert.equal(list.length, 2);
        assert.ok(list.every((p) => p.phones.length === 0 && !p.id.startsWith(`u:${admin}`)));
    });

    it('ranks expiring WhatsApp windows, then hot leads and big deals, then the oldest wait', async () => {
        await seedLead({ phone: '919800000001', submitted: hoursAgo(30) });                  // plain, oldest
        const hot = await seedLead({ phone: '919800000002', submitted: hoursAgo(2) });
        await db.none('UPDATE leads SET score = 72 WHERE id = $1', [hot]);
        await seedChat({ waId: '919800000003', inboundAt: hoursAgo(21) });                   // window closes in 3h
        await seedChat({ waId: '919800000004', inboundAt: hoursAgo(1) });                    // window wide open
        const order = (await people()).filter((p) => p.waiting.length).sort(crm.compareWaiting).map((p) => p.phone);
        assert.deepEqual(order, ['919800000003', '919800000002', '919800000001', '919800000004']);
    });
});

describe('team actions', () => {
    it('Done clears the wait, moves new enquiries to Contacted, and a later message brings them back', async () => {
        const lead = await seedLead();
        const chat = await seedChat({ inboundAt: hoursAgo(3) });
        const done = await call('POST', `/api/crm/people/${enc('p:919876543210')}/done`, { userId: admin });
        assert.equal(done.status, 200);
        assert.equal(done.body.leadsContacted, 1);
        assert.equal((await db.one('SELECT status FROM leads WHERE id = $1', [lead])).status, 'contacted');
        assert.equal((await people())[0].waiting.length, 0);

        await db.none(`UPDATE whatsapp_contacts SET last_inbound_at = ${at(new Date(Date.now() + 1000).toISOString())} WHERE id = $1`, [chat]);
        await db.none(`INSERT INTO whatsapp_messages (contact_id, direction, message_type, body, status, created_at)
                       VALUES ($1, 'inbound', 'text', 'One more thing', 'received', ${at(new Date(Date.now() + 1000).toISOString())})`, [chat]);
        const again = (await people())[0];
        assert.deepEqual(again.waiting.map((w) => w.kind), ['whatsapp']);
        assert.equal(again.waiting[0].text, 'One more thing');
    });

    it('a due follow-up waits on us until Done; a future one does not', async () => {
        await seedLead({ status: 'qualified' });
        const key = enc('p:919876543210');
        const future = await call('PUT', `/api/crm/people/${key}/follow-up`, { userId: admin, body: { at: new Date(Date.now() + 86400000).toISOString(), what: 'Send P1S video' } });
        assert.equal(future.status, 200);
        let p = (await people())[0];
        assert.equal(p.followUp.what, 'Send P1S video');
        assert.equal(p.waiting.length, 0);

        await call('PUT', `/api/crm/people/${key}/follow-up`, { userId: admin, body: { at: hoursAgo(1), what: 'Call back' } });
        p = (await people())[0];
        assert.deepEqual(p.waiting.map((w) => [w.kind, w.text]), [['follow_up', 'Call back']]);

        await call('POST', `/api/crm/people/${key}/done`, { userId: admin });
        p = (await people())[0];
        assert.equal(p.followUp, null);
        assert.equal(p.waiting.length, 0);
    });

    it('rejects a follow-up without a valid date in the next year', async () => {
        await seedLead();
        const key = enc('p:919876543210');
        assert.equal((await call('PUT', `/api/crm/people/${key}/follow-up`, { userId: admin, body: { at: 'soon' } })).status, 400);
        assert.equal((await call('PUT', `/api/crm/people/${key}/follow-up`, { userId: admin, body: { at: '2099-01-01' } })).status, 400);
        assert.equal((await call('PUT', `/api/crm/people/${enc('p:919999999999')}/follow-up`, { userId: admin, body: { at: null } })).status, 404);
    });

    it('reads state written under an older key after the person gains an account', async () => {
        await seedLead({ email: 'asha@example.com' });
        await call('PUT', `/api/crm/people/${enc('p:919876543210')}/follow-up`, { userId: admin, body: { at: new Date(Date.now() + 3600000).toISOString(), what: 'Demo' } });
        const user = await seedUser({ email: 'asha@example.com' });
        const p = (await people()).find((x) => x.id === `u:${user}`);
        assert.equal(p.followUp.what, 'Demo');
        // The next write lands under the account key and keeps the follow-up.
        await call('POST', `/api/crm/people/${enc(`u:${user}`)}/done`, { userId: admin });
        const row = await db.one('SELECT next_action FROM crm_people_state WHERE key = $1', [`u:${user}`]);
        assert.equal(row.next_action, 'Demo');
    });

    it('keeps notes on the person, newest first in the history, and deletes them', async () => {
        await seedLead();
        const key = enc('p:919876543210');
        assert.equal((await call('POST', `/api/crm/people/${key}/notes`, { userId: admin, body: { body: '' } })).status, 400);
        const note = await call('POST', `/api/crm/people/${key}/notes`, { userId: admin, body: { body: 'Wants GST invoice' } });
        assert.equal(note.status, 201);
        const detail = (await call('GET', `/api/crm/people/${key}`, { userId: admin })).body;
        assert.equal(detail.timeline[0].kind, 'note');
        assert.equal(detail.timeline[0].author, 'Owner');
        assert.equal((await call('DELETE', `/api/crm/notes/${note.body.id}`, { userId: admin })).status, 204);
        assert.equal((await call('DELETE', `/api/crm/notes/${note.body.id}`, { userId: admin })).status, 404);
    });
});

describe('review fixes', () => {
    const key = enc('p:919876543210');

    it('a repeat enquiry after Done waits again', async () => {
        const lead = await seedLead({ submitted: hoursAgo(5) });
        await call('POST', `/api/crm/people/${key}/done`, { userId: admin });
        assert.equal((await people())[0].waiting.length, 0);
        await db.none(`UPDATE leads SET last_submitted_at = ${at(new Date(Date.now() + 1000).toISOString())}, message = 'Still there?' WHERE id = $1`, [lead]);
        const p = (await people())[0];
        assert.deepEqual(p.waiting.map((w) => [w.kind, w.text]), [['lead', 'Still there?']]);
    });

    it('an already-contacted lead from before the CRM does not flood the list', async () => {
        await seedLead({ status: 'contacted' });
        assert.equal((await people())[0].waiting.length, 0);
    });

    it('an automatic order update or a failed send does not answer their question', async () => {
        const chat = await seedChat({ inboundAt: hoursAgo(3), body: 'When will it ship?' });
        await db.none(`INSERT INTO whatsapp_messages (contact_id, direction, message_type, kind, body, status, created_at)
                       VALUES ($1, 'outbound', 'template', 'notification', 'Order shipped', 'sent', ${at(hoursAgo(2))}),
                              ($1, 'outbound', 'text', 'reply', 'On its way', 'failed', ${at(hoursAgo(1))})`, [chat]);
        const p = (await people())[0];
        assert.deepEqual(p.waiting.map((w) => [w.kind, w.text]), [['whatsapp', 'When will it ship?']]);
        const detail = (await call('GET', `/api/crm/people/${key}`, { userId: admin })).body;
        assert.equal(detail.timeline.find((e) => e.text === 'Order shipped').automatic, true);
    });

    it('Done covers only what the admin was shown', async () => {
        const shown = hoursAgo(3);
        await seedChat({ inboundAt: shown, body: 'First question' });
        const lateLead = await seedLead({ submitted: hoursAgo(1), message: 'Arrived while the admin was reading' });
        const res = await call('POST', `/api/crm/people/${key}/done`, { userId: admin, body: { upTo: shown } });
        assert.equal(res.body.leadsContacted, 0);
        assert.equal((await db.one('SELECT status FROM leads WHERE id = $1', [lateLead])).status, 'new');
        assert.deepEqual((await people())[0].waiting.map((w) => w.kind), ['lead']);
        assert.equal((await call('POST', `/api/crm/people/${key}/done`, { userId: admin, body: { upTo: 'garbage' } })).status, 400);
    });

    it('Done keeps a follow-up set at the same time, and joining two people loses neither', async () => {
        await seedLead({ email: 'asha@example.com', status: 'qualified' });
        const later = new Date(Date.now() + 86400000).toISOString();
        // Two admins at once: one sets a follow-up, the other presses Done.
        await Promise.all([
            call('PUT', `/api/crm/people/${key}/follow-up`, { userId: admin, body: { at: later, what: 'Demo call' } }),
            call('POST', `/api/crm/people/${key}/done`, { userId: admin }),
        ]);
        assert.equal((await people())[0].followUp?.what, 'Demo call');

        // A separate email-only person with their own Done, then an order joins them.
        await db.none(`INSERT INTO crm_people_state (key, cleared_at, updated_at) VALUES ('e:other@example.com', now(), now() + interval '1 minute')`);
        await seedOrder({ phone: '9876543210', email: 'other@example.com' });
        const joined = (await people()).find((x) => x.emails.includes('other@example.com'));
        assert.equal(joined.followUp?.what, 'Demo call');
        // The next write folds both rows into one.
        await call('POST', `/api/crm/people/${enc(joined.id)}/done`, { userId: admin });
        assert.equal((await db.one('SELECT count(*)::int AS n FROM crm_people_state')).n, 1);
    });

    it("replies go to a verified number, not one typed on someone else's enquiry", async () => {
        await seedUser({ email: 'asha@example.com', phone: '9123456789', name: 'Asha' });
        await seedLead({ phone: '919000011111', email: 'asha@example.com' });
        const p = (await people()).find((x) => x.emails.includes('asha@example.com'));
        assert.equal(p.phone, '919123456789');
    });

    it('every listed person can be opened, and link-breaking emails are refused', async () => {
        const long = `${'a'.repeat(70)}@example.com`;
        assert.equal(crm.emailKey(long), null);
        assert.equal(crm.emailKey('a@b.co?cc=spy@x.in'), null);
        await seedLead({ phone: null, email: 'ok.person@example.com' });
        for (const p of await people()) {
            assert.equal((await call('GET', `/api/crm/people/${enc(p.id)}`, { userId: admin })).status, 200, p.id);
        }
    });
});

describe('saved replies', () => {
    it('creates, edits, lists and deletes', async () => {
        assert.equal((await call('POST', '/api/crm/replies', { userId: admin, body: { title: '', body: 'x' } })).status, 400);
        const created = await call('POST', '/api/crm/replies', { userId: admin, body: { title: 'Price', body: 'Hi {name}, {product} is {price} today.' } });
        assert.equal(created.status, 201);
        const edited = await call('PUT', `/api/crm/replies/${created.body.id}`, { userId: admin, body: { title: 'Price today', body: 'Hi {name}' } });
        assert.equal(edited.body.title, 'Price today');
        assert.deepEqual((await call('GET', '/api/crm/replies', { userId: admin })).body.map((r) => r.title), ['Price today']);
        assert.equal((await call('DELETE', `/api/crm/replies/${created.body.id}`, { userId: admin })).status, 204);
        assert.equal((await call('PUT', '/api/crm/replies/not-a-uuid', { userId: admin, body: { title: 'a', body: 'b' } })).status, 404);
    });
});
