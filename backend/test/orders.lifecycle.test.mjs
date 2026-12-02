// Order lifecycle tests: payment settlement, stock reservation/release,
// authorization, and hostile input.
//
// Runs against a real disposable Postgres with the project's migrations
// (see helpers/temp-postgres.mjs). Only PhonePe's HTTP calls are stubbed --
// that is the one boundary these tests do not cross.
//
//   node --test test/orders.lifecycle.test.mjs

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import { startTempPostgres } from './helpers/temp-postgres.mjs';

const pg = await startTempPostgres();
process.env.DATABASE_URL = pg.url;
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.PHONEPE_WEBHOOK_USERNAME = 'hook-user';
process.env.PHONEPE_WEBHOOK_PASSWORD = 'hook-pass';

const { default: db, pgp } = await import('../src/config/database.js');
const orders = await import('../src/services/order.service.js');
const { phonePeService } = await import('../src/services/phonepe.service.js');
const { emailService, refundEmail, orderStatusEmail, GOOGLE_REVIEW_URL } = await import('../src/services/email.service.js');
const festival = await import('../src/services/festival.js');
const { TEST_SALES } = await import('./helpers/festival-schedule.mjs');
festival.schedule.sales = TEST_SALES;

// Outside every festival sale, so list prices are what gets charged.
const OFF_SEASON = new Date('2026-12-01T12:00:00+05:30').getTime();
festival.clock.now = () => OFF_SEASON;
const { default: ordersRouter } = await import('../src/routes/orders.routes.js');
const { default: errorHandler } = await import('../src/middleware/errorHandler.js');

// ---- capture structured logs so tests can assert on them ------------------
const logs = [];
const realConsole = { log: console.log, warn: console.warn, error: console.error };
for (const level of ['log', 'warn', 'error']) console[level] = (...args) => logs.push(args.join(' '));
const logged = (event) => logs.some((l) => l.includes(`"event":"${event}"`));

// ---- PhonePe boundary stub ------------------------------------------------
const gateway = { responses: new Map(), calls: [], failInitiate: false };
phonePeService.verifyPaymentStatus = async (orderId) => {
    gateway.calls.push(orderId);
    const r = gateway.responses.get(orderId);
    if (r instanceof Error) throw r;
    if (!r) throw Object.assign(new Error('order not found'), { response: { status: 404 } });
    return r;
};
phonePeService.initiatePayment = async (...args) => {
    gateway.initiated = args;
    if (gateway.failInitiate) throw new Error('Payment Gateway Error');
    return 'https://pay.example/redirect';
};
// ---- email boundary stub (no SMTP in tests) -------------------------------
emailService.sendOrderConfirmation = async () => {};
emailService.sendOrderStatusEmail = async () => {};
const bankEmails = [];
emailService.sendBankTransferInstructions = async (email, d) => { bankEmails.push({ email, d }); };
const refundEmails = [];
let failRefundEmail = false;
emailService.sendRefundEmail = async (email, fullName, order) => {
    if (failRefundEmail) throw new Error('smtp down');
    refundEmails.push({ email, fullName, order });
};

const gatewayState = (orderId, state, amountPaise) => gateway.responses.set(orderId, { state, amount: amountPaise });
const gatewayCompleted = (order) => gatewayState(order.id, 'COMPLETED', Math.round(Number(order.total_amount) * 100));

// ---- HTTP app -------------------------------------------------------------
const app = express();
app.use(express.json());
app.use('/api/orders', ordersRouter);
app.use(errorHandler);
const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const base = `http://127.0.0.1:${server.address().port}`;

const call = async (method, path, { token, body, headers = {} } = {}) => {
    const res = await fetch(`${base}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, body: await res.json().catch(() => null) };
};
const tokenFor = (userId, role = 'user') => jwt.sign({ userId, email: 'x@test.local', role }, process.env.JWT_SECRET);
const hookAuth = createHash('sha256').update('hook-user:hook-pass').digest('hex');

// ---- fixtures -------------------------------------------------------------
let seq = 0;
async function seedUser({ admin = false } = {}) {
    const u = await db.one(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'Test User') RETURNING id`, [`user${++seq}@test.local`]);
    await db.none('INSERT INTO user_roles (user_id, role) VALUES ($1, $2)', [u.id, admin ? 'admin' : 'user']);
    return u.id;
}
// The column default category is '3d_printer', which changes shipping and COD
// rules, so fixtures default to an ordinary category.
const seedProduct = async ({ stock = 10, price = '199.00', category = 'filament', specifications = {} } = {}) =>
    (await db.one('INSERT INTO products (name, price, stock, category, specifications) VALUES ($1, $2, $3, $4, $5) RETURNING id',
        [`Widget ${++seq}`, price, stock, category, JSON.stringify(specifications)])).id;
const stockOf = async (id) => (await db.one('SELECT stock FROM products WHERE id = $1', [id])).stock;
const orderRow = (id) => db.one('SELECT * FROM orders WHERE id = $1', [id]);
const place = async (userId, lines, paymentGateway = 'phonepe') => (await orders.createOrder({
    userId,
    items: lines.map(([product_id, quantity]) => ({ product_id, quantity })),
    shippingAddress: { phone: '9000000000', city: 'Pune' },
    paymentGateway
})).order;
const backdate = (orderId, minutes) =>
    db.none(`UPDATE orders SET created_at = NOW() - make_interval(mins => $2) WHERE id = $1`, [orderId, minutes]);
const rejectsWith = async (promise, status) => {
    await assert.rejects(promise, (err) => { assert.equal(err.status, status, err.message); return true; });
};

after(async () => {
    Object.assign(console, realConsole);
    await new Promise((resolve) => server.close(resolve));
    await pgp.end();
    pg.stop();
});

// ===========================================================================
describe('createOrder: server-side pricing and stock reservation', () => {
    it('computes GST (included in the price), shipping and total from the database and reserves stock', async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 10, price: '199.00' });
        const order = await place(user, [[product, 2]]);

        assert.equal(order.subtotal_amount, '398.00');
        assert.equal(order.tax_amount, '60.71');     // 398 - 398/1.18
        assert.equal(order.shipping_amount, '199.00');
        assert.equal(order.total_amount, '597.00');   // subtotal + shipping; GST is not added on top
        assert.equal(order.status, 'pending');
        assert.equal(await stockOf(product), 8);
    });

    it('charges COD shipping for an eligible cash-on-delivery order', async () => {
        const user = await seedUser();
        const order = await place(user, [[await seedProduct({ price: '500.00' }), 1]], 'cod');
        assert.deepEqual([order.shipping_amount, order.total_amount], ['300.00', '800.00']);
    });

    it('ships 3D printers free and refuses them as cash on delivery', async () => {
        const user = await seedUser();
        const printer = await seedProduct({ price: '20000.00', category: '3d_printer', stock: 5 });
        const order = await place(user, [[printer, 1], [await seedProduct({ price: '100.00' }), 1]]);
        assert.deepEqual([order.shipping_amount, order.total_amount], ['0.00', '20100.00']);

        await rejectsWith(place(user, [[printer, 1]], 'cod'), 400);
        assert.equal(await stockOf(printer), 4);
    });

    it('ships accessories free when paid online, keeps the COD charge, and still charges other items', async () => {
        const user = await seedUser();
        const accessory = await seedProduct({ price: '500.00', category: 'accessory' });
        const filament = await seedProduct({ price: '100.00', category: 'filament' });
        const online = await place(user, [[accessory, 1], [filament, 1]]);
        assert.deepEqual([online.shipping_amount, online.total_amount], ['0.00', '600.00']);
        const cod = await place(user, [[accessory, 1]], 'cod');
        assert.deepEqual([cod.shipping_amount, cod.total_amount], ['300.00', '800.00']);
        const plain = await place(user, [[filament, 1]]);
        assert.deepEqual([plain.shipping_amount, plain.total_amount], ['199.00', '299.00']);
    });

    it('charges the festival price for printers during a sale, and only for printers', async () => {
        festival.clock.now = () => new Date('2026-10-15T12:00:00+05:30').getTime();
        try {
            const user = await seedUser();
            const printer = await seedProduct({ price: '20000.00', category: '3d_printer', stock: 5 });
            const filament = await seedProduct({ price: '100.00', category: 'filament' });
            const order = await place(user, [[printer, 1], [filament, 1]]);
            // Navratri: 5% off the printer only.
            assert.equal(order.subtotal_amount, '19100.00');
            assert.equal(order.total_amount, '19100.00');

            // A checkout tab opened in Navratri and submitted in Diwali must not be charged silently.
            const stale = (expectedSubtotal) => orders.createOrder({
                userId: user, items: [{ product_id: printer, quantity: 1 }],
                shippingAddress: { phone: '9000000000', city: 'Pune' }, paymentGateway: 'phonepe', expectedSubtotal,
            });
            festival.clock.now = () => new Date('2026-10-21T00:00:30+05:30').getTime();
            await rejectsWith(stale('19000.00'), 409);
            assert.equal(await stockOf(printer), 4, 'a refused order reserves nothing');
            assert.equal((await stale('19400.00')).order.subtotal_amount, '19400.00');
        } finally {
            festival.clock.now = () => OFF_SEASON;
        }
    });

    it('refuses cash on delivery at or above the subtotal limit unless a product overrides it', async () => {
        const user = await seedUser();
        const plain = await seedProduct({ price: '999.00', stock: 5 });
        await rejectsWith(place(user, [[plain, 1]], 'cod'), 400);
        assert.equal(await stockOf(plain), 5);

        // Both shapes the product editor has written for specifications.
        for (const specifications of [[{ key: 'allow_cod_override', value: 'true' }], { allow_cod_override: 'TRUE' }]) {
            const overridden = await seedProduct({ price: '999.00', specifications });
            const order = await place(user, [[overridden, 1]], 'cod');
            assert.equal(order.shipping_amount, '300.00');
        }
    });

    it('rejects negative, zero, fractional, non-numeric and absurd quantities without touching stock', async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 5 });
        for (const quantity of [-5, 0, 1.5, 'abc', null, 1001]) {
            await rejectsWith(place(user, [[product, quantity]]), 400);
        }
        assert.equal(await stockOf(product), 5);
        assert.equal((await db.one('SELECT count(*)::int AS n FROM orders WHERE user_id = $1', [user])).n, 0);
    });

    it('rejects malformed input: bad product id, empty items, unknown gateway', async () => {
        const user = await seedUser();
        const product = await seedProduct();
        await rejectsWith(place(user, [['not-a-uuid', 1]]), 400);
        await rejectsWith(orders.createOrder({ userId: user, items: [], shippingAddress: {}, paymentGateway: 'phonepe' }), 400);
        await rejectsWith(place(user, [[product, 1]], 'bitcoin'), 400);
        await rejectsWith(place(user, [[randomUUID(), 1]]), 404);
    });

    it('lets exactly one of two concurrent buyers take the last unit', async () => {
        const [a, b] = [await seedUser(), await seedUser()];
        const product = await seedProduct({ stock: 1 });

        const results = await Promise.allSettled([place(a, [[product, 1]]), place(b, [[product, 1]])]);

        assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
        const loser = results.find((r) => r.status === 'rejected');
        assert.equal(loser.reason.status, 409);
        assert.equal(await stockOf(product), 0);
    });

    it('merges duplicate lines and checks the combined quantity against stock', async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 3 });
        await rejectsWith(place(user, [[product, 2], [product, 2]]), 409);
        assert.equal(await stockOf(product), 3);
    });

    it('rolls the whole order back when a later line is out of stock', async () => {
        const user = await seedUser();
        const plenty = await seedProduct({ stock: 10 });
        const scarce = await seedProduct({ stock: 0 });
        await rejectsWith(place(user, [[plenty, 1], [scarce, 1]]), 409);
        assert.equal(await stockOf(plenty), 10, 'first line must not stay debited');
        assert.equal((await db.one('SELECT count(*)::int AS n FROM orders WHERE user_id = $1', [user])).n, 0);
    });
});

// ===========================================================================
describe('cancelOrder: stock is returned exactly once', () => {
    it('restores stock on cancel', async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 5 });
        const order = await place(user, [[product, 3]]);
        assert.equal(await stockOf(product), 2);

        assert.equal(await orders.cancelOrder(order.id), true);
        assert.equal(await stockOf(product), 5);
        assert.equal((await orderRow(order.id)).status, 'cancelled');
    });

    it('restores stock once even when cancels race', async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 5 });
        const order = await place(user, [[product, 3]]);

        const results = await Promise.all([1, 2, 3, 4].map(() => orders.cancelOrder(order.id)));

        assert.equal(results.filter(Boolean).length, 1);
        assert.equal(await stockOf(product), 5, 'stock must not be over-restored');
    });

    it('will not cancel a paid order from a payment-failure path', async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 5 });
        const order = await place(user, [[product, 1]]);
        await db.none(`UPDATE orders SET status = 'processing', payment_status = 'paid' WHERE id = $1`, [order.id]);

        assert.equal(await orders.cancelOrder(order.id, { from: orders.PENDING_STATUSES, paymentStatus: 'failed' }), false);
        assert.equal((await orderRow(order.id)).status, 'processing');
        assert.equal(await stockOf(product), 4);
    });
});

// ===========================================================================
describe('settlePayment: only PhonePe-verified, amount-matching payments count', () => {
    const fresh = async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 5, price: '100.00' });
        return { user, product, order: await place(user, [[product, 1]]) }; // total 299.00 (GST included)
    };

    it('marks paid when COMPLETED for the exact amount, and replays are no-ops', async () => {
        const { order } = await fresh();
        assert.equal(await orders.settlePayment(order.id, { state: 'COMPLETED', amount: 29900 }), 'paid');
        const row = await orderRow(order.id);
        assert.equal(row.status, 'processing');
        assert.equal(row.payment_status, 'paid');
        assert.equal(await orders.settlePayment(order.id, { state: 'COMPLETED', amount: 29900 }), 'noop');
    });

    it('refuses to mark paid when the collected amount differs or is missing', async () => {
        const { order } = await fresh();
        for (const data of [{ state: 'COMPLETED', amount: 100 }, { state: 'COMPLETED', amount: 16799 },
            { state: 'COMPLETED' }, { state: 'COMPLETED', amount: 'lots' }]) {
            assert.equal(await orders.settlePayment(order.id, data), 'amount_mismatch');
        }
        assert.equal((await orderRow(order.id)).status, 'pending');
        assert.ok(logged('payment_amount_mismatch'));
    });

    it('cancels and releases stock on FAILED', async () => {
        const { order, product } = await fresh();
        assert.equal(await orders.settlePayment(order.id, { state: 'FAILED' }), 'cancelled');
        const row = await orderRow(order.id);
        assert.equal(row.status, 'cancelled');
        assert.equal(row.payment_status, 'failed');
        assert.equal(await stockOf(product), 5);
    });

    it('ignores a late FAILED notice for an order that has since been paid', async () => {
        const { order, product } = await fresh();
        await orders.settlePayment(order.id, { state: 'COMPLETED', amount: 29900 });
        assert.equal(await orders.settlePayment(order.id, { state: 'FAILED' }), 'noop');
        assert.equal((await orderRow(order.id)).status, 'processing');
        assert.equal(await stockOf(product), 4);
    });

    it('records and flags money received for an already-cancelled order', async () => {
        const { order, product } = await fresh();
        await orders.cancelOrder(order.id);
        assert.equal(await orders.settlePayment(order.id, { state: 'COMPLETED', amount: 29900 }), 'paid_after_cancel');
        const row = await orderRow(order.id);
        assert.equal(row.status, 'cancelled');
        assert.equal(row.payment_status, 'paid', 'must be queryable as cancelled+paid to trigger a refund');
        assert.equal(await stockOf(product), 5, 'stock must not be re-debited');
        assert.ok(logged('payment_received_for_cancelled_order'));
    });

    it('leaves PENDING alone and reports unknown orders', async () => {
        const { order } = await fresh();
        assert.equal(await orders.settlePayment(order.id, { state: 'PENDING' }), 'pending');
        assert.equal(await orders.settlePayment(randomUUID(), { state: 'COMPLETED', amount: 1 }), 'unknown_order');
    });
});

// ===========================================================================
describe('reconcilePendingOrder: a gateway error is never read as "not paid"', () => {
    const fresh = async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 5, price: '100.00' });
        return { user, product, order: await place(user, [[product, 1]]) };
    };

    it('keeps the order pending and stock held on a network error, even when old', async () => {
        const { order, product } = await fresh();
        await backdate(order.id, 120);
        gateway.responses.set(order.id, Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }));

        assert.equal(await orders.reconcilePendingOrder(order.id), 'unverified');
        assert.equal((await orderRow(order.id)).status, 'pending');
        assert.equal(await stockOf(product), 4);
        assert.ok(logged('payment_verify_failed'));
    });

    it('does not believe "unknown to gateway" for a brand-new order', async () => {
        const { order } = await fresh(); // no gateway response registered => 404
        assert.equal(await orders.reconcilePendingOrder(order.id), 'unverified');
        assert.equal((await orderRow(order.id)).status, 'pending');
    });

    it('cancels and releases stock once the gateway has never heard of an old order', async () => {
        const { order, product } = await fresh();
        await backdate(order.id, 10);
        assert.equal(await orders.reconcilePendingOrder(order.id), 'cancelled');
        assert.equal((await orderRow(order.id)).status, 'cancelled');
        assert.equal(await stockOf(product), 5);
    });

    it('recognises the documented INVALID_MERCHANT_ORDER_ID body whatever the HTTP status', async () => {
        const { order, product } = await fresh();
        await backdate(order.id, 10);
        gateway.responses.set(order.id, Object.assign(new Error('unprocessable'), {
            response: { status: 422, data: { code: 'INVALID_MERCHANT_ORDER_ID', message: 'No entry found for given merchant order id' } }
        }));
        assert.equal(await orders.reconcilePendingOrder(order.id), 'cancelled');
        assert.equal(await stockOf(product), 5);
    });

    it('skips orders that are not pending PhonePe orders', async () => {
        const user = await seedUser();
        const product = await seedProduct();
        const cod = await place(user, [[product, 1]], 'cod');
        assert.equal(await orders.reconcilePendingOrder(cod.id), 'skipped');
    });
});

// ===========================================================================
describe('abandoned checkouts release stock when it is needed', () => {
    it('gives the last unit to a new buyer once PhonePe confirms the old hold failed', async () => {
        const [a, b] = [await seedUser(), await seedUser()];
        const product = await seedProduct({ stock: 1 });
        const abandoned = await place(a, [[product, 1]]);
        await backdate(abandoned.id, 20);
        gatewayState(abandoned.id, 'FAILED');

        const order = await place(b, [[product, 1]]);

        assert.ok(order.id);
        assert.equal((await orderRow(abandoned.id)).status, 'cancelled');
        assert.equal(await stockOf(product), 0);
    });

    it('keeps the hold while PhonePe still says the payment may complete', async () => {
        const [a, b] = [await seedUser(), await seedUser()];
        const product = await seedProduct({ stock: 1 });
        const inFlight = await place(a, [[product, 1]]);
        await backdate(inFlight.id, 20);
        gatewayState(inFlight.id, 'PENDING');

        await rejectsWith(place(b, [[product, 1]]), 409);
        assert.equal((await orderRow(inFlight.id)).status, 'pending');
    });
});

// ===========================================================================
describe('PhonePe callback', () => {
    const fresh = async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 5, price: '100.00' });
        return { user, product, order: await place(user, [[product, 1]]) };
    };
    const forged = (orderId) => ({ event: 'checkout.order.completed', payload: { merchantOrderId: orderId, state: 'COMPLETED', amount: 1 } });
    const callback = (orderId, headers = {}, body = forged(orderId)) =>
        call('POST', '/api/orders/payment/callback', { body, headers });

    it('cannot be used to mark an order paid: the body is not evidence', async () => {
        const { order } = await fresh();
        gatewayState(order.id, 'PENDING'); // reality: not paid

        const res = await callback(order.id, { Authorization: hookAuth });

        assert.equal(res.status, 200);
        assert.equal((await orderRow(order.id)).status, 'pending');
        assert.equal((await orderRow(order.id)).payment_status, 'pending');
    });

    it('rejects a missing or wrong Authorization header without contacting PhonePe', async () => {
        const { order } = await fresh();
        gatewayCompleted(order);
        const callsBefore = gateway.calls.length;

        assert.equal((await callback(order.id)).status, 401);
        assert.equal((await callback(order.id, { Authorization: 'deadbeef' })).status, 401);
        assert.equal(gateway.calls.length, callsBefore);
        assert.equal((await orderRow(order.id)).status, 'pending');
    });

    it('settles a genuinely completed payment (header with or without SHA256 prefix)', async () => {
        const { order } = await fresh();
        gatewayCompleted(order);
        assert.equal((await callback(order.id, { Authorization: `SHA256 ${hookAuth}` })).status, 200);
        assert.equal((await orderRow(order.id)).status, 'processing');
    });

    it('accepts the base64 `response` envelope', async () => {
        const { order } = await fresh();
        gatewayCompleted(order);
        const body = { response: Buffer.from(JSON.stringify({ data: { merchantOrderId: order.id } })).toString('base64') };
        assert.equal((await callback(order.id, { Authorization: hookAuth }, body)).status, 200);
        assert.equal((await orderRow(order.id)).status, 'processing');
    });

    it('cancels and releases stock when PhonePe reports failure', async () => {
        const { order, product } = await fresh();
        gatewayState(order.id, 'FAILED');
        await callback(order.id, { Authorization: hookAuth });
        assert.equal((await orderRow(order.id)).status, 'cancelled');
        assert.equal(await stockOf(product), 5);
    });

    it('returns 503 (so PhonePe retries) when the gateway cannot be reached', async () => {
        const { order } = await fresh();
        gateway.responses.set(order.id, Object.assign(new Error('down'), { code: 'ETIMEDOUT' }));
        assert.equal((await callback(order.id, { Authorization: hookAuth })).status, 503);
        assert.equal((await orderRow(order.id)).status, 'pending');
    });

    it('rejects bodies without a valid order id', async () => {
        for (const body of [{}, { payload: { merchantOrderId: "1'; DROP TABLE orders;--" } }, { response: '%%%not-base64-json' }]) {
            assert.equal((await callback(randomUUID(), { Authorization: hookAuth }, body)).status, 400);
        }
        // no body at all (Express 5 leaves req.body undefined)
        const res = await fetch(`${base}/api/orders/payment/callback`, { method: 'POST', headers: { Authorization: hookAuth } });
        assert.equal(res.status, 400);
    });

    it('flags a completed payment that arrives after the customer cancelled', async () => {
        const { order } = await fresh();
        await orders.cancelOrder(order.id);
        gatewayCompleted(order);
        await callback(order.id, { Authorization: hookAuth });
        const row = await orderRow(order.id);
        assert.deepEqual([row.status, row.payment_status], ['cancelled', 'paid']);
    });

    it('still verifies with PhonePe when webhook credentials are not configured, and says so', async () => {
        const { order } = await fresh();
        gatewayCompleted(order);
        const saved = [process.env.PHONEPE_WEBHOOK_USERNAME, process.env.PHONEPE_WEBHOOK_PASSWORD];
        delete process.env.PHONEPE_WEBHOOK_USERNAME;
        delete process.env.PHONEPE_WEBHOOK_PASSWORD;
        try {
            assert.equal((await callback(order.id)).status, 200);
            assert.equal((await orderRow(order.id)).status, 'processing');
            assert.ok(logged('payment_callback_auth_unconfigured'));
        } finally {
            [process.env.PHONEPE_WEBHOOK_USERNAME, process.env.PHONEPE_WEBHOOK_PASSWORD] = saved;
        }
    });
});

describe('verifyCallbackAuth', () => {
    it('validates SHA256(username:password) in constant-time-safe fashion', () => {
        assert.deepEqual(phonePeService.verifyCallbackAuth(hookAuth), { configured: true, valid: true });
        assert.deepEqual(phonePeService.verifyCallbackAuth(hookAuth.toUpperCase()), { configured: true, valid: true });
        assert.equal(phonePeService.verifyCallbackAuth('nope').valid, false);
        assert.equal(phonePeService.verifyCallbackAuth('').valid, false);
        assert.equal(phonePeService.verifyCallbackAuth(undefined).valid, false);
        assert.equal(phonePeService.verifyCallbackAuth(['a', 'b']).valid, false);
    });
});

// ===========================================================================
describe('POST /api/orders', () => {
    it('ignores client-supplied totals and shipping fees', async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 5, price: '100.00' });

        const res = await call('POST', '/api/orders', {
            token: tokenFor(user),
            body: {
                items: [{ product_id: product, quantity: 1, price: 0.01 }],
                shippingAmount: -1000, totalAmount: 1,
                shippingAddress: { phone: '9000000000' }, paymentGateway: 'phonepe'
            }
        });

        assert.equal(res.status, 201);
        assert.ok(res.body.redirectUrl);
        const row = await orderRow(res.body.orderId);
        assert.deepEqual([row.subtotal_amount, row.tax_amount, row.shipping_amount, row.total_amount],
            ['100.00', '15.25', '199.00', '299.00']);
    });

    it('releases the reserved stock when payment initiation fails', async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 5 });
        gateway.failInitiate = true;
        try {
            const res = await call('POST', '/api/orders', {
                token: tokenFor(user),
                body: { items: [{ product_id: product, quantity: 2 }], shippingAddress: { phone: '9' }, paymentGateway: 'phonepe' }
            });
            assert.equal(res.status, 400);
        } finally {
            gateway.failInitiate = false;
        }
        assert.equal(await stockOf(product), 5);
        const [row] = await db.any('SELECT status, payment_status FROM orders WHERE user_id = $1', [user]);
        assert.deepEqual([row.status, row.payment_status], ['cancelled', 'failed']);
    });

    it('rejects a missing address, and hostile quantities, with 400 and no side effects', async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 5 });
        const token = tokenFor(user);
        assert.equal((await call('POST', '/api/orders', { token, body: { items: [{ product_id: product, quantity: 1 }] } })).status, 400);
        const negative = await call('POST', '/api/orders', {
            token, body: { items: [{ product_id: product, quantity: -50 }], shippingAddress: {}, paymentGateway: 'phonepe' }
        });
        assert.equal(negative.status, 400);
        assert.equal(await stockOf(product), 5);
    });

    it('does not leak internal error text on a 500', async () => {
        const res = await call('GET', '/api/orders/admin/all', { token: tokenFor(await seedUser(), 'admin') });
        assert.equal(res.status, 403); // sanity: a plain auth failure is still specific
        const original = db.any;
        db.any = async () => { throw new Error('connection to server at "10.0.3.7" failed: password authentication'); };
        try {
            const r = await call('GET', '/api/orders', { token: tokenFor(await seedUser()) });
            assert.equal(r.status, 500);
            assert.equal(r.body.error.message, 'Internal Server Error');
            assert.ok(!JSON.stringify(r.body).includes('10.0.3.7'));
        } finally {
            db.any = original;
        }
    });
});

// ===========================================================================
describe('cancel and address update act on the requested order only', () => {
    it('cancelling one order leaves a same-second sibling untouched', async () => {
        const user = await seedUser();
        const [p1, p2] = [await seedProduct({ stock: 5 }), await seedProduct({ stock: 5 })];
        const first = await place(user, [[p1, 1]]);
        const second = await place(user, [[p2, 1]]);
        await db.none('UPDATE orders SET created_at = (SELECT created_at FROM orders WHERE id = $1) WHERE id = $2', [first.id, second.id]);

        const res = await call('POST', `/api/orders/${first.id}/cancel`, { token: tokenFor(user) });

        assert.equal(res.status, 200);
        assert.equal((await orderRow(first.id)).status, 'cancelled');
        assert.equal((await orderRow(second.id)).status, 'pending');
        assert.equal(await stockOf(p1), 5);
        assert.equal(await stockOf(p2), 4, 'sibling order must keep its reservation');
    });

    it('updating one order address leaves a same-second sibling untouched', async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 9 });
        const first = await place(user, [[product, 1]]);
        const second = await place(user, [[product, 1]]);
        await db.none('UPDATE orders SET created_at = (SELECT created_at FROM orders WHERE id = $1) WHERE id = $2', [first.id, second.id]);

        const res = await call('PUT', `/api/orders/${first.id}/address`, { token: tokenFor(user), body: { address: { city: 'Delhi' } } });

        assert.equal(res.status, 200);
        assert.equal((await orderRow(first.id)).shipping_address.city, 'Delhi');
        assert.equal((await orderRow(second.id)).shipping_address.city, 'Pune');
    });

    it("cannot touch another user's order, and reports 404 not 403 (no existence leak)", async () => {
        const [owner, intruder] = [await seedUser(), await seedUser()];
        const product = await seedProduct({ stock: 5 });
        const order = await place(owner, [[product, 1]]);
        const token = tokenFor(intruder);

        assert.equal((await call('POST', `/api/orders/${order.id}/cancel`, { token })).status, 404);
        assert.equal((await call('PUT', `/api/orders/${order.id}/address`, { token, body: { address: { city: 'X' } } })).status, 404);
        assert.equal((await call('GET', `/api/orders/${order.id}`, { token })).status, 404);
        assert.equal((await orderRow(order.id)).status, 'pending');
    });

    it('refuses to cancel or re-address a shipped order, and handles bad ids without a 500', async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 5 });
        const order = await place(user, [[product, 1]]);
        await db.none(`UPDATE orders SET status = 'shipped' WHERE id = $1`, [order.id]);
        const token = tokenFor(user);

        assert.equal((await call('POST', `/api/orders/${order.id}/cancel`, { token })).status, 400);
        assert.equal((await call('PUT', `/api/orders/${order.id}/address`, { token, body: { address: { city: 'X' } } })).status, 400);
        assert.equal(await stockOf(product), 4, 'shipped goods are not restocked');
        assert.equal((await call('POST', '/api/orders/not-a-uuid/cancel', { token })).status, 404);
        assert.equal((await call('GET', '/api/orders/not-a-uuid', { token })).status, 404);
    });
});

// ===========================================================================
describe('GET /api/orders reconciliation', () => {
    it('reflects a payment completed moments ago even before the webhook arrives', async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 5, price: '100.00' });
        const order = await place(user, [[product, 1]]);
        gatewayCompleted(order);

        const res = await call('GET', '/api/orders', { token: tokenFor(user) });

        assert.equal(res.status, 200);
        assert.equal(res.body.data.find((o) => o.id === order.id).status, 'processing');
    });

    it('does not cancel an old pending order just because PhonePe was unreachable', async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 5 });
        const order = await place(user, [[product, 1]]);
        await backdate(order.id, 240);
        gateway.responses.set(order.id, Object.assign(new Error('timeout'), { code: 'ECONNABORTED' }));

        const res = await call('GET', '/api/orders', { token: tokenFor(user) });

        assert.equal(res.body.data.find((o) => o.id === order.id).status, 'pending');
        assert.equal(await stockOf(product), 4);
    });
});

// ===========================================================================
describe('admin authorization is read from user_roles, not the JWT', () => {
    it('rejects a token that merely claims role=admin', async () => {
        const notAdmin = await seedUser();
        assert.equal((await call('GET', '/api/orders/admin/all', { token: tokenFor(notAdmin, 'admin') })).status, 403);
    });

    it('honours a real admin even if their token predates the promotion', async () => {
        const admin = await seedUser({ admin: true });
        assert.equal((await call('GET', '/api/orders/admin/all', { token: tokenFor(admin, 'user') })).status, 200);
    });

    it('revokes immediately on demotion, without waiting for token expiry', async () => {
        const admin = await seedUser({ admin: true });
        const token = tokenFor(admin, 'admin');
        assert.equal((await call('GET', '/api/orders/admin/all', { token })).status, 200);
        await db.none(`DELETE FROM user_roles WHERE user_id = $1 AND role = 'admin'`, [admin]);
        assert.equal((await call('GET', '/api/orders/admin/all', { token })).status, 403);
    });

    it('applies the same check to order updates', async () => {
        const [user, admin] = [await seedUser(), await seedUser({ admin: true })];
        const product = await seedProduct({ stock: 5 });
        const order = await place(user, [[product, 1]]);
        const attempt = (token) => call('PUT', `/api/orders/${order.id}`, { token, body: { status: 'shipped' } });

        assert.equal((await attempt(tokenFor(user, 'admin'))).status, 403);
        assert.equal((await attempt(tokenFor(admin))).status, 200);
    });
});

describe('admin order updates', () => {
    const setup = async () => {
        const [user, admin] = [await seedUser(), await seedUser({ admin: true })];
        const product = await seedProduct({ stock: 5 });
        const order = await place(user, [[product, 2]]);
        return { order, product, token: tokenFor(admin), put: (id, status, token, extra = {}) => call('PUT', `/api/orders/${id}`, { token, body: { status, ...extra } }) };
    };

    it('returns stock when an admin cancels', async () => {
        const { order, product, token, put } = await setup();
        assert.equal((await put(order.id, 'cancelled', token)).status, 200);
        assert.equal(await stockOf(product), 5);
    });

    it('treats cancelled as terminal', async () => {
        const { order, product, token, put } = await setup();
        await put(order.id, 'cancelled', token);
        assert.equal((await put(order.id, 'processing', token)).status, 409);
        assert.equal((await orderRow(order.id)).status, 'cancelled');
        assert.equal(await stockOf(product), 5);
    });

    it('will not "cancel" an order that has already shipped (and so never restocks it)', async () => {
        const { order, product, token, put } = await setup();
        await put(order.id, 'shipped', token);
        assert.equal((await put(order.id, 'cancelled', token)).status, 409);
        assert.equal(await stockOf(product), 3);
    });

    it('validates status and id', async () => {
        const { order, token, put } = await setup();
        assert.equal((await put(order.id, 'teleported', token)).status, 400);
        assert.equal((await put(randomUUID(), 'shipped', token)).status, 404);
        assert.equal((await put('not-a-uuid', 'shipped', token)).status, 404);
    });

    describe('refunds', () => {
        const paid = (id, status = 'processing') => db.none(`UPDATE orders SET status = $2, payment_status = 'paid' WHERE id = $1`, [id, status]);
        const emailsFor = (id) => refundEmails.filter((e) => e.order.id === id);

        it('refunds a paid order once, and emails the customer once', async () => {
            const { order, product, token, put } = await setup();
            await paid(order.id, 'shipped');
            const res = await put(order.id, 'refunded', token);
            assert.equal(res.status, 200);
            assert.equal(res.body.customerEmailed, true);
            assert.equal((await orderRow(order.id)).status, 'refunded');
            const [sent] = emailsFor(order.id);
            assert.match(sent.email, /@test\.local$/);
            assert.equal(Number(sent.order.total_amount), Number(order.total_amount));
            assert.equal(await stockOf(product), 3); // shipped: out of the shop, not restocked

            const again = await put(order.id, 'refunded', token);
            assert.equal(again.status, 409);
            assert.match(again.body.error, /already refunded/);
            assert.equal((await put(order.id, 'delivered', token)).status, 409); // terminal
            assert.equal(emailsFor(order.id).length, 1);
        });

        it('returns the stock of a paid order that never left the shop', async () => {
            const { order, product, token, put } = await setup();
            await paid(order.id, 'processing');
            assert.equal((await put(order.id, 'refunded', token)).status, 200);
            assert.equal(await stockOf(product), 5);
        });

        it('pays back a paid order that was cancelled, without restocking it twice', async () => {
            const { order, product, token, put } = await setup();
            await paid(order.id, 'processing');
            assert.equal((await put(order.id, 'cancelled', token)).status, 200);
            assert.equal((await put(order.id, 'processing', token)).status, 409);
            assert.equal((await put(order.id, 'refunded', token)).status, 200);
            assert.equal(await stockOf(product), 5);
            assert.equal(emailsFor(order.id).length, 1);
        });

        it('refuses an order nobody paid for', async () => {
            const { order, token, put } = await setup(); // pending, unpaid
            const res = await put(order.id, 'refunded', token);
            assert.equal(res.status, 409);
            assert.match(res.body.error, /never paid/);

            // Cash on delivery: shipped but not yet collected, then collected on delivery.
            await db.none(`UPDATE orders SET status = 'shipped', payment_gateway = 'cod' WHERE id = $1`, [order.id]);
            assert.match((await put(order.id, 'refunded', token)).body.error, /nothing to refund/);
            await db.none(`UPDATE orders SET status = 'delivered' WHERE id = $1`, [order.id]);
            assert.equal((await put(order.id, 'refunded', token)).status, 200);
            assert.equal(emailsFor(order.id).length, 1);
        });

        it('puts a returned parcel back in stock only when the admin says it came back', async () => {
            const kept = await setup();
            await paid(kept.order.id, 'shipped');
            assert.equal((await kept.put(kept.order.id, 'refunded', kept.token)).status, 200);
            assert.equal(await stockOf(kept.product), 3);

            const back = await setup();
            await paid(back.order.id, 'shipped');
            assert.equal((await back.put(back.order.id, 'refunded', back.token, { restock: true })).status, 200);
            assert.equal(await stockOf(back.product), 5);

            // A cancelled order was restocked when it was cancelled; never twice.
            const cancelled = await setup();
            await paid(cancelled.order.id, 'processing');
            await cancelled.put(cancelled.order.id, 'cancelled', cancelled.token);
            await cancelled.put(cancelled.order.id, 'refunded', cancelled.token, { restock: true });
            assert.equal(await stockOf(cancelled.product), 5);
        });

        it('does not tell the customer "shipped" when another tab changed the order meanwhile', async () => {
            const { order, token, put } = await setup();
            await paid(order.id, 'processing');
            const statusEmails = [];
            const real = emailService.sendOrderStatusEmail;
            emailService.sendOrderStatusEmail = async (...args) => { statusEmails.push(args); };
            // The other tab's refund lands between this request's read and its
            // write: the guarded write then changes no row (simulated by a
            // trigger that skips it, as the status filter would).
            await db.none(`CREATE FUNCTION skip_ship() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$`);
            await db.none(`CREATE TRIGGER skip_ship BEFORE UPDATE ON orders FOR EACH ROW WHEN (NEW.status = 'shipped') EXECUTE FUNCTION skip_ship()`);
            try {
                const res = await put(order.id, 'shipped', token);
                assert.equal(res.status, 409);
                assert.match(res.body.error, /meanwhile/);
            } finally {
                emailService.sendOrderStatusEmail = real;
                await db.none('DROP TRIGGER skip_ship ON orders; DROP FUNCTION skip_ship()');
            }
            assert.equal(statusEmails.length, 0);
            assert.equal((await orderRow(order.id)).status, 'processing');
        });

        it('still records the refund when the email fails, and says so', async () => {
            const { order, token, put } = await setup();
            await paid(order.id, 'delivered');
            failRefundEmail = true;
            try {
                const res = await put(order.id, 'refunded', token);
                assert.equal(res.status, 200);
                assert.equal(res.body.customerEmailed, false);
            } finally {
                failRefundEmail = false;
            }
            assert.equal((await orderRow(order.id)).status, 'refunded');
            assert.ok(logged('email_failed'));
        });

        it('refunds once when two admins press it at the same time', async () => {
            const { order, token, put } = await setup();
            await paid(order.id, 'processing');
            const results = await Promise.all([put(order.id, 'refunded', token), put(order.id, 'refunded', token)]);
            assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
            assert.equal(emailsFor(order.id).length, 1);
        });
    });
});

describe('refund email', () => {
    const order = { id: 'ab12cd34-0000-4000-8000-000000000000', total_amount: '45999.00', payment_gateway: 'phonepe',
        created_at: new Date('2026-10-20T20:15:00Z') };

    it('says how much, when and where, in India time and rupees', () => {
        const mail = refundEmail('Asha Rao', order);
        assert.equal(mail.subject, 'Refund of ₹45,999.00 initiated for order #AB12CD34');
        for (const part of [mail.text, mail.html]) {
            assert.match(part, /Asha/);
            assert.match(part, /₹45,999\.00/);
            assert.match(part, /5.7 working days/);
            assert.match(part, /21 October 2026/); // 20:15 UTC is the 21st in India
            assert.match(part, /UPI app, card or bank account you paid with/);
            assert.doesNotMatch(part, /localhost/);
        }
    });

    it('asks a cash-on-delivery customer where to send it', () => {
        const mail = refundEmail('Ravi', { ...order, payment_gateway: 'cod' });
        assert.match(mail.text, /UPI ID or bank account you gave us/);
    });

    it('cannot be used to inject markup through a customer name', () => {
        const mail = refundEmail('<img/src=x/onerror=alert(1)>', order);
        assert.doesNotMatch(mail.html, /<img/);
        assert.match(mail.html, /&lt;img\/src=x\/onerror=alert\(1\)&gt;/);
        assert.match(refundEmail('', order).text, /^Hi there,/);
    });
});

describe('order status email', () => {
    const id = 'ab12cd34-0000-4000-8000-000000000000';

    it('has a real Google review link to send', () => {
        assert.match(GOOGLE_REVIEW_URL, /^https:\/\/(g\.page\/r\/|search\.google\.com\/local\/writereview\?placeid=)/);
    });

    it('asks every delivered customer for a Google review, and offers help', () => {
        const mail = orderStatusEmail('Asha Rao', id, 'delivered');
        assert.equal(mail.subject, '🎉 Your Order has been Delivered! #ab12cd34');
        for (const part of [mail.text, mail.html]) {
            assert.ok(part.includes(GOOGLE_REVIEW_URL));
            assert.match(part, /reply to this email/);
            // No incentive for a review: Google's policy, and India's fake-review rules.
            assert.doesNotMatch(part, /discount|coupon|free|% off|reward/i);
        }
    });

    it('asks for a review only once the order is delivered', () => {
        for (const status of ['shipped', 'cancelled']) {
            const mail = orderStatusEmail('Asha', id, status);
            assert.ok(!mail.text.includes('Google review') && !mail.html.includes('Review us on Google'), status);
        }
        assert.equal(orderStatusEmail('Asha', id, 'processing'), null);
    });

    it('cannot be used to inject markup through a customer name', () => {
        const mail = orderStatusEmail('<img/src=x/onerror=alert(1)>', id, 'delivered');
        assert.doesNotMatch(mail.html, /<img/);
        assert.match(orderStatusEmail('', id, 'shipped').text, /^Hello there,/);
    });
});

// ===========================================================================
describe('payment methods: UPI free, cards with a convenience fee', () => {
    const post = async (user, productId, body) => call('POST', '/api/orders', {
        token: tokenFor(user),
        body: { items: [{ product_id: productId, quantity: 1 }], shippingAddress: { phone: '9000000000' }, paymentGateway: 'phonepe', ...body },
    });

    it('charges 3.5% for credit, 1.5% for debit, 0.5% for net banking and nothing for UPI, on items + shipping, in whole rupees', async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 10, price: '27099.00', category: '3d_printer' }); // ships free
        const cases = [['credit_card', '948.00'], ['debit_card', '406.00'], ['upi', '0.00'], ['net_banking', '135.00']];
        for (const [method, fee] of cases) {
            const res = await post(user, product, { paymentMethod: method });
            assert.equal(res.status, 201, method);
            const row = await orderRow(res.body.orderId);
            assert.deepEqual([row.payment_method, row.convenience_fee], [method, fee], method);
            assert.equal(Number(row.total_amount), 27099 + Number(fee), method);
            // PhonePe is asked for exactly this amount, and told to offer only this method.
            assert.deepEqual([gateway.initiated[1], gateway.initiated[4]], [Number(row.total_amount), method]);
        }
        // On items + shipping: 3.5% of 100 + 199 is 10.465, so ₹10. Its GST is
        // recorded with the items': 110 includes 16.78 of GST.
        const small = await seedProduct({ stock: 5, price: '100.00' });
        const row = await orderRow((await post(user, small, { paymentMethod: 'credit_card' })).body.orderId);
        assert.deepEqual([row.convenience_fee, row.total_amount, row.tax_amount], ['10.00', '309.00', '16.78']);
    });

    it('treats a checkout without a method as UPI, refuses unknown methods, and charges no fee on cash on delivery', async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 5, price: '100.00' });
        const legacy = await orderRow((await post(user, product, {})).body.orderId);
        assert.deepEqual([legacy.payment_method, legacy.convenience_fee], ['upi', '0.00']);
        assert.equal((await post(user, product, { paymentMethod: 'crypto' })).status, 400);
        const cod = await orderRow((await post(user, product, { paymentGateway: 'cod', paymentMethod: 'credit_card' })).body.orderId);
        assert.deepEqual([cod.payment_method, cod.convenience_fee, cod.total_amount], ['cod', '0.00', '400.00']);
    });

    it('reads the completed attempt and flags any method other than the one charged for', () => {
        const paid = (...modes) => orders.paidMethod({ paymentDetails: modes.map(([paymentMode, state, extra = {}]) => ({ paymentMode, state, ...extra })) });
        assert.equal(paid(['UPI_QR', 'FAILED'], ['CARD', 'COMPLETED', { instrument: { type: 'CREDIT_CARD' } }]), 'credit_card');
        assert.equal(paid(['CARD', 'COMPLETED', { cardType: 'DEBIT_CARD' }], ['UPI_INTENT', 'FAILED']), 'debit_card');
        assert.equal(paid(['NET_BANKING', 'COMPLETED']), 'net_banking');
        assert.equal(paid(['CARD', 'COMPLETED']), 'card');
        assert.equal(orders.paidMethod({}), null);

        assert.equal(orders.methodMismatch('upi', 'card'), true);
        assert.equal(orders.methodMismatch('credit_card', 'upi'), true, 'a fee charged on a UPI payment');
        assert.equal(orders.methodMismatch('debit_card', 'credit_card'), true);
        assert.equal(orders.methodMismatch('credit_card', 'card'), false, 'card type unknown: cannot tell');
        assert.equal(orders.methodMismatch('upi', 'upi'), false);
        assert.equal(orders.methodMismatch('cod', 'upi'), false);
        assert.equal(orders.methodMismatch(null, 'card'), false, 'orders from before payment methods');
    });

    it('flags a UPI order that PhonePe let the customer pay by card', async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 5, price: '100.00' });
        const { order } = await orders.createOrder({ userId: user, items: [{ product_id: product, quantity: 1 }],
            shippingAddress: { phone: '9' }, paymentGateway: 'phonepe', paymentMethod: 'upi' });
        const amount = Math.round(Number(order.total_amount) * 100);
        assert.equal(await orders.settlePayment(order.id, { state: 'COMPLETED', amount, paymentDetails: [{ paymentMode: 'CARD' }] }), 'paid');
        assert.ok(logged('payment_method_mismatch'));
    });
});

describe('free gift with sale printers', () => {
    const during = new Date('2026-10-30T12:00:00+05:30').getTime();
    const withSale = async (prices, giftId, fn) => {
        festival.schedule.sales = [{ id: 'gift-test', name: 'Gift Sale', category: '3d_printer', prices,
            gift: { productId: giftId, quantity: 1, label: 'Free 1 kg PLA filament roll' },
            startsAt: '2026-10-22T00:00:00+05:30', endsAt: '2026-11-08T00:00:00+05:30' }];
        festival.clock.now = () => during;
        try { return await fn(); } finally { festival.schedule.sales = TEST_SALES; festival.clock.now = () => OFF_SEASON; }
    };

    it('adds one free roll per sale printer at ₹0, reserves it, and returns it on cancel', async () => {
        const user = await seedUser();
        const pla = await seedProduct({ stock: 10, price: '699.00' });
        const printer = await seedProduct({ stock: 5, price: '30000.00', category: '3d_printer' });
        const other = await seedProduct({ stock: 5, price: '20000.00', category: '3d_printer' }); // not in the sale
        await withSale({ [printer]: 27099 }, pla, async () => {
            const { order, lines, giftsShort } = await orders.createOrder({ userId: user,
                items: [{ product_id: printer, quantity: 2 }, { product_id: other, quantity: 1 }, { product_id: pla, quantity: 1 }],
                shippingAddress: { phone: '9' }, paymentGateway: 'phonepe' });
            assert.deepEqual(giftsShort, []);
            assert.equal(order.subtotal_amount, '74897.00'); // 2 × 27099 + 20000 + 699: the gift adds nothing
            const items = await db.any('SELECT product_id, quantity, price FROM order_items WHERE order_id = $1 ORDER BY price', [order.id]);
            assert.deepEqual(items.filter((i) => i.product_id === pla).map((i) => [i.quantity, i.price]), [[2, '0.00'], [1, '699.00']]);
            assert.ok(lines.some((l) => l.product_name === 'Free 1 kg PLA filament roll' && l.price === '0.00'));
            assert.equal(await stockOf(pla), 7); // 1 bought + 2 free

            assert.ok(await orders.cancelOrder(order.id));
            assert.equal(await stockOf(pla), 10);
            assert.equal(await stockOf(printer), 5);
        });
    });

    it('never costs the customer their order when the gift is out of stock', async () => {
        const user = await seedUser();
        const pla = await seedProduct({ stock: 0, price: '699.00' });
        const printer = await seedProduct({ stock: 5, price: '30000.00', category: '3d_printer' });
        await withSale({ [printer]: 27099 }, pla, async () => {
            const { order, giftsShort } = await orders.createOrder({ userId: user, items: [{ product_id: printer, quantity: 1 }],
                shippingAddress: { phone: '9' }, paymentGateway: 'phonepe' });
            assert.deepEqual(giftsShort.map((g) => [g.productId, g.quantity]), [[pla, 1]]);
            assert.equal((await db.one('SELECT count(*)::int AS n FROM order_items WHERE order_id = $1', [order.id])).n, 1);
            assert.equal(await stockOf(pla), 0);
            assert.ok(logged('free_gift_out_of_stock'));
        });
    });

    it('still refuses an order whose paid item is out of stock', async () => {
        const user = await seedUser();
        const pla = await seedProduct({ stock: 1, price: '699.00' });
        const printer = await seedProduct({ stock: 5, price: '30000.00', category: '3d_printer' });
        await withSale({ [printer]: 27099 }, pla, async () => {
            // Two rolls bought, one in stock: refused, whatever the gift.
            await rejectsWith(orders.createOrder({ userId: user, items: [{ product_id: printer, quantity: 1 }, { product_id: pla, quantity: 2 }],
                shippingAddress: { phone: '9' }, paymentGateway: 'phonepe' }), 409);
            assert.deepEqual([await stockOf(pla), await stockOf(printer)], [1, 5]);
        });
    });
});


// ===========================================================================
describe('admin delete: only orders that never became a sale', () => {
    const del = (id, token) => call('DELETE', `/api/orders/${id}`, { token });
    const exists = async (id) => (await db.oneOrNone('SELECT 1 AS x FROM orders WHERE id = $1', [id])) !== null;
    const itemRows = async (id) => Number((await db.one('SELECT COUNT(*) AS n FROM order_items WHERE order_id = $1', [id])).n);
    const setup = async () => {
        const [user, admin] = [await seedUser(), await seedUser({ admin: true })];
        const product = await seedProduct({ stock: 5, price: '100.00' });
        return { user, admin, product, token: tokenFor(admin) };
    };

    it('deletes a cancelled order with its items, without touching stock again', async () => {
        const { user, product, token } = await setup();
        const order = await place(user, [[product, 2]], 'cod');
        await orders.cancelOrder(order.id);
        assert.equal(await stockOf(product), 5);
        assert.equal((await del(order.id, token)).status, 200);
        assert.deepEqual([await exists(order.id), await itemRows(order.id), await stockOf(product)], [false, 0, 5]);
        assert.equal((await del(order.id, token)).status, 404, 'a second delete finds nothing');
    });

    it('deletes an unpaid pending COD order and gives its stock back', async () => {
        const { user, product, token } = await setup();
        const order = await place(user, [[product, 2]], 'cod');
        assert.equal(await stockOf(product), 3);
        assert.equal((await del(order.id, token)).status, 200);
        assert.deepEqual([await exists(order.id), await stockOf(product)], [false, 5]);
    });

    it('deletes an unpaid pending bank-transfer order and gives its stock back', async () => {
        process.env.BANK_TRANSFER_DETAILS = 'H|B|123456789012|TEST0001234';
        try {
            const { user, product, token } = await setup();
            const order = await place(user, [[product, 1]], 'bank_transfer');
            assert.equal((await del(order.id, token)).status, 200);
            assert.deepEqual([await exists(order.id), await stockOf(product)], [false, 5]);
        } finally { delete process.env.BANK_TRANSFER_DETAILS; }
    });

    it('refuses a paid order, even a cancelled one that was paid late, and a refunded one', async () => {
        const { user, product, token } = await setup();
        const paid = await place(user, [[product, 1]]);
        await db.none(`UPDATE orders SET status = 'processing', payment_status = 'paid' WHERE id = $1`, [paid.id]);
        const late = await place(user, [[product, 1]]);
        await orders.cancelOrder(late.id);
        await db.none(`UPDATE orders SET payment_status = 'paid' WHERE id = $1`, [late.id]);
        const refunded = await place(user, [[product, 1]]);
        await db.none(`UPDATE orders SET status = 'refunded', payment_status = 'paid' WHERE id = $1`, [refunded.id]);
        for (const order of [paid, late, refunded]) {
            const res = await del(order.id, token);
            assert.equal(res.status, 409, order.id);
            assert.equal(await exists(order.id), true);
        }
    });

    it('refuses an order that has shipped or been delivered', async () => {
        const { user, product, token } = await setup();
        for (const status of ['shipped', 'delivered', 'completed', 'processing']) {
            const order = await place(user, [[product, 1]], 'cod');
            await db.none('UPDATE orders SET status = $2 WHERE id = $1', [order.id, status]);
            assert.equal((await del(order.id, token)).status, 409, status);
        }
    });

    it('keeps a PhonePe order until it is cancelled and a day old, so a late payment still finds it', async () => {
        const { user, product, token } = await setup();
        const order = await place(user, [[product, 1]]);
        assert.equal((await del(order.id, token)).status, 409, 'pending: the customer may be paying');
        await orders.cancelOrder(order.id);
        assert.equal((await del(order.id, token)).status, 409, 'cancelled a moment ago');
        await backdate(order.id, 25 * 60);
        assert.equal((await del(order.id, token)).status, 200);
        assert.equal(await exists(order.id), false);
    });

    it('is for admins only, and rejects bad ids', async () => {
        const { user, product, token } = await setup();
        const order = await place(user, [[product, 1]], 'cod');
        assert.equal((await del(order.id, tokenFor(user))).status, 403);
        assert.equal((await del(order.id)).status, 401);
        assert.equal(await exists(order.id), true);
        assert.equal((await del('not-a-uuid', token)).status, 404);
        assert.equal((await del(randomUUID(), token)).status, 404);
    });

    it('logs what was deleted', async () => {
        const { user, product, token } = await setup();
        const order = await place(user, [[product, 1]], 'cod');
        await del(order.id, token);
        assert.ok(logged('order_deleted'));
    });
});

// ===========================================================================
describe('bank transfer (IMPS): no fee, paid when an admin sees the money', () => {
    const DETAILS = 'TEST_HOLDER_LTD|Test_Bank|123456789012|TEST0001234';
    const withDetails = async (fn) => {
        process.env.BANK_TRANSFER_DETAILS = DETAILS;
        try { return await fn(); } finally { delete process.env.BANK_TRANSFER_DETAILS; }
    };
    const post = (user, productId, body = {}) => call('POST', '/api/orders', {
        token: tokenFor(user),
        body: { items: [{ product_id: productId, quantity: 1 }], shippingAddress: { phone: '9000000000' }, paymentGateway: 'bank_transfer', ...body },
    });

    it('creates a pending, fee-free order, never calls PhonePe, and returns where to pay', () => withDetails(async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 3, price: '27099.00', category: '3d_printer' });
        gateway.initiated = null;
        const res = await post(user, product);
        assert.equal(res.status, 201);
        const row = await orderRow(res.body.orderId);
        assert.deepEqual([row.status, row.payment_gateway, row.payment_method, row.convenience_fee, row.total_amount], ['pending', 'bank_transfer', 'imps', '0.00', '27099.00']);
        assert.equal(gateway.initiated, null);
        assert.equal(await stockOf(product), 2);
        assert.deepEqual(res.body.bankTransfer, {
            holder: 'TEST HOLDER LTD', bank: 'Test Bank', account: '123456789012', ifsc: 'TEST0001234',
            amount: 27099, reference: res.body.orderId.slice(0, 8).toUpperCase(),
        });
        assert.equal(bankEmails.at(-1).d.reference, res.body.bankTransfer.reference);
        // The owner sees the details on their orders while it is unpaid; nobody else does.
        const mine = (await call('GET', '/api/orders', { token: tokenFor(user) })).body.data.find((o) => o.id === row.id);
        assert.equal(mine.bank_transfer.account, '123456789012');
        assert.equal((await call('GET', `/api/orders/${row.id}`, { token: tokenFor(await seedUser()) })).status, 404);
    }));

    it('is refused when no account is configured, and PhonePe cannot be paired with IMPS', async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 3 });
        assert.equal((await post(user, product)).status, 400);
        assert.equal(await stockOf(product), 3);
        process.env.BANK_TRANSFER_DETAILS = 'broken|details';
        assert.equal((await post(user, product)).status, 400);
        delete process.env.BANK_TRANSFER_DETAILS;
        assert.equal((await post(user, product, { paymentGateway: 'phonepe', paymentMethod: 'imps' })).status, 400);
    });

    it('is marked paid when an admin moves it on, once, and can then be refunded', () => withDetails(async () => {
        const [user, admin] = [await seedUser(), await seedUser({ admin: true })];
        const product = await seedProduct({ stock: 3 });
        const id = (await post(user, product)).body.orderId;
        const put = (status) => call('PUT', `/api/orders/${id}`, { token: tokenFor(admin), body: { status } });
        assert.equal((await orderRow(id)).payment_status, 'pending');
        assert.equal((await put('processing')).status, 200);
        assert.deepEqual([(await orderRow(id)).status, (await orderRow(id)).payment_status], ['processing', 'paid']);
        assert.equal((await put('shipped')).status, 200);
        assert.equal((await put('refunded')).status, 200);
    }));

    it('releases an unpaid hold after 72 hours, only when someone needs the stock', () => withDetails(async () => {
        const [first, second] = [await seedUser(), await seedUser()];
        const product = await seedProduct({ stock: 1 });
        const held = (await post(first, product)).body.orderId;
        await backdate(held, 71 * 60);
        assert.equal((await post(second, product)).status, 409, 'still within 72 hours');
        await backdate(held, 73 * 60);
        assert.equal((await post(second, product)).status, 201, 'stale hold released');
        assert.equal((await orderRow(held)).status, 'cancelled');
    }));

    describe('payment reference (UTR)', () => {
        const ref = (user, orderId, reference) => call('POST', `/api/orders/${orderId}/payment-reference`, { token: tokenFor(user), body: { reference } });
        const placed = async (user, stock = 3) => (await post(user, await seedProduct({ stock }))).body.orderId;

        it('stores it tidied up, lets the owner fix a typo, and shows it to them and to admins', () => withDetails(async () => {
            const [user, admin] = [await seedUser(), await seedUser({ admin: true })];
            const id = await placed(user);
            assert.equal((await ref(user, id, ' 4123 5678-90ab ')).body.reference, '4123567890AB');
            assert.equal((await orderRow(id)).payment_reference, '4123567890AB');
            assert.equal((await ref(user, id, 'CORRECT123456')).status, 200);
            const mine = (await call('GET', '/api/orders', { token: tokenFor(user) })).body.data.find((o) => o.id === id);
            assert.equal(mine.payment_reference, 'CORRECT123456');
            const seen = (await call('GET', '/api/orders/admin/all', { token: tokenFor(admin) })).body.data.find((o) => o.id === id);
            assert.equal(seen.payment_reference, 'CORRECT123456');
        }));

        it('refuses a malformed reference, someone else\'s order, and a non-bank-transfer order', () => withDetails(async () => {
            const [user, other] = [await seedUser(), await seedUser()];
            const id = await placed(user);
            for (const bad of ['', '123', 'has/slash/123456', 'x'.repeat(40), null]) assert.equal((await ref(user, id, bad)).status, 400, String(bad));
            assert.equal((await ref(other, id, 'ABC123456789')).status, 404);
            assert.equal((await ref(user, 'not-a-uuid', 'ABC123456789')).status, 404);
            const phonepe = await place(user, [[await seedProduct({ stock: 2 }), 1]]);
            assert.equal((await ref(user, phonepe.id, 'ABC123456789')).status, 404);
            assert.equal((await orderRow(id)).payment_reference, null);
        }));

        it('will not let one reference back two orders', () => withDetails(async () => {
            const user = await seedUser();
            const [a, b] = [await placed(user), await placed(user)];
            assert.equal((await ref(user, a, 'SAME12345678')).status, 200);
            assert.equal((await ref(user, b, 'same 1234 5678')).status, 409);
            assert.equal((await orderRow(b)).payment_reference, null);
            assert.equal((await ref(user, a, 'SAME12345678')).status, 200, 'the same order may repeat it');
        }));

        it('is refused once the order is paid or cancelled', () => withDetails(async () => {
            const [user, admin] = [await seedUser(), await seedUser({ admin: true })];
            const [paid, cancelled] = [await placed(user), await placed(user)];
            await call('PUT', `/api/orders/${paid}`, { token: tokenFor(admin), body: { status: 'processing' } });
            await call('POST', `/api/orders/${cancelled}/cancel`, { token: tokenFor(user) });
            assert.equal((await ref(user, paid, 'LATE12345678')).status, 404);
            assert.equal((await ref(user, cancelled, 'LATE87654321')).status, 404);
        }));

        it('keeps the stock held for an order whose customer says they paid', () => withDetails(async () => {
            const [first, second] = [await seedUser(), await seedUser()];
            const product = await seedProduct({ stock: 1 });
            const held = (await post(first, product)).body.orderId;
            await ref(first, held, 'CLAIMED12345');
            await backdate(held, 100 * 60);
            assert.equal((await post(second, product)).status, 409);
            assert.equal((await orderRow(held)).status, 'pending');
        }));
    });

    it('only a fulfilment status confirms payment; going back to pending does not', () => withDetails(async () => {
        const [user, admin] = [await seedUser(), await seedUser({ admin: true })];
        const id = (await post(user, await seedProduct({ stock: 2 }))).body.orderId;
        const put = (status) => call('PUT', `/api/orders/${id}`, { token: tokenFor(admin), body: { status } });
        assert.equal((await put('pending_payment')).status, 200);
        assert.equal((await orderRow(id)).payment_status, 'pending');
        assert.equal((await put('processing')).status, 200);
        assert.equal((await orderRow(id)).payment_status, 'paid');
        assert.equal((await put('pending')).status, 200, 'an admin correcting the status');
        assert.equal((await orderRow(id)).payment_status, 'paid', 'money received stays recorded');
    }));

    it('lets the customer cancel an unpaid order, UTR sent or not, and returns the stock', () => withDetails(async () => {
        const user = await seedUser();
        const product = await seedProduct({ stock: 2 });
        const [plain, claimed] = [(await post(user, product)).body.orderId, (await post(user, product)).body.orderId];
        await call('POST', `/api/orders/${claimed}/payment-reference`, { token: tokenFor(user), body: { reference: 'UTR123456789' } });
        assert.equal(await stockOf(product), 0);
        for (const id of [plain, claimed]) assert.equal((await call('POST', `/api/orders/${id}/cancel`, { token: tokenFor(user) })).status, 200);
        assert.equal(await stockOf(product), 2);
    }));

    it('refunds a paid IMPS order the admin then cancels', () => withDetails(async () => {
        const [user, admin] = [await seedUser(), await seedUser({ admin: true })];
        const product = await seedProduct({ stock: 2 });
        const id = (await post(user, product)).body.orderId;
        const put = (status) => call('PUT', `/api/orders/${id}`, { token: tokenFor(admin), body: { status } });
        await put('processing');
        assert.equal((await put('cancelled')).status, 200);
        assert.equal(await stockOf(product), 2, 'stock back when the order never left');
        assert.equal((await put('refunded')).status, 200, 'the money received is paid back');
        assert.equal((await orderRow(id)).status, 'refunded');
    }));

    it('takes a printer by IMPS: free shipping, no fee, no cash-on-delivery rule', () => withDetails(async () => {
        const user = await seedUser();
        const printer = await seedProduct({ stock: 1, price: '99999.00', category: '3d_printer' });
        const res = await post(user, printer);
        assert.equal(res.status, 201);
        const row = await orderRow(res.body.orderId);
        assert.deepEqual([row.shipping_amount, row.convenience_fee, row.total_amount], ['0.00', '0.00', '99999.00']);
    }));

    it('never releases a bank-transfer order that was confirmed as paid', () => withDetails(async () => {
        const [first, second, admin] = [await seedUser(), await seedUser(), await seedUser({ admin: true })];
        const product = await seedProduct({ stock: 1 });
        const held = (await post(first, product)).body.orderId;
        await call('PUT', `/api/orders/${held}`, { token: tokenFor(admin), body: { status: 'processing' } });
        await backdate(held, 100 * 60);
        assert.equal((await post(second, product)).status, 409);
        assert.equal((await orderRow(held)).status, 'processing');
    }));
});
