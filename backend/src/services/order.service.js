import db from '../config/database.js';
import { phonePeService } from './phonepe.service.js';
import { notifyOrder } from './whatsapp.service.js';
import { alertNewOrder, alertPaymentFailed, alertStaleHoldsReleased, notifyAdmin } from './telegram.service.js';
import { clock, festivalPrice } from './festival.js';
import { bankTransferDetails } from './bank-transfer.js';

/**
 * Order lifecycle: creation, payment settlement, cancellation, refunds.
 *
 * Every transition that touches money or stock lives here so each rule exists
 * exactly once. The invariants:
 *
 *  - Stock is debited when an order is created (that is the reservation) and
 *    credited back exactly once when the order moves to 'cancelled'. "Exactly
 *    once" is enforced by the guarded UPDATE in cancelOrder: only the caller
 *    whose UPDATE actually flips the row restores stock.
 *  - An order is only marked paid after PhonePe's own status API says
 *    COMPLETED for the exact amount we charged. Webhook bodies are never
 *    trusted for state.
 *  - 'cancelled' is terminal except for 'refunded': a paid order that was
 *    cancelled still has to be paid back. 'refunded' is terminal.
 *  - Only an order the shop was paid for can be refunded: paid online, or cash
 *    collected on delivery.
 */

export const PENDING_STATUSES = ['pending', 'pending_payment'];
export const CANCELLABLE_STATUSES = [...PENDING_STATUSES, 'processing'];
export const CONFIRMED_STATUSES = ['processing', 'shipped', 'delivered', 'completed'];
export const REFUNDABLE_STATUSES = ['processing', 'shipped', 'delivered', 'completed', 'cancelled'];
// Cash on delivery is collected on delivery; before that there is nothing to refund.
const CASH_COLLECTED_STATUSES = ['delivered', 'completed'];

// Shipping, cash-on-delivery and GST rules. src/pages/Cart.tsx and Checkout.tsx
// display the same rules; the server owns them and must never accept a total or
// shipping fee from the client. Change both sides together.
//
//  - Listed prices include GST. tax_amount records the GST inside the subtotal
//    (for invoices); it is not added again. total = subtotal + shipping.
//    Orders placed before 2026-09-27 had GST added on top instead.
//  - A cart containing a 3D printer ships free and cannot be paid by COD.
//  - A cart containing an accessory ships free when paid online; COD is unchanged.
//  - Otherwise shipping is ONLINE_SHIPPING_PAISE, or COD_SHIPPING_PAISE for COD.
//  - COD is allowed when the subtotal is under COD_SUBTOTAL_LIMIT_PAISE, or when
//    any product carries the admin's 'allow_cod_override' specification.
export const PRINTER_CATEGORY = '3d_printer';
export const ACCESSORY_CATEGORY = 'accessory';
export const ONLINE_SHIPPING_PAISE = 19900;
export const COD_SHIPPING_PAISE = 30000;
export const COD_SUBTOTAL_LIMIT_PAISE = 99900;
export const GST_RATE = 0.18;

/** GST contained in a GST-inclusive amount, in paise. */
export const gstIncludedPaise = (grossPaise) => grossPaise - Math.round(grossPaise / (1 + GST_RATE));

// 'bank_transfer' is paid by IMPS straight to our account: no gateway, no fee,
// and nothing confirms it but an admin seeing the money (routes: PUT /:id).
const ALLOWED_GATEWAYS = ['phonepe', 'cod', 'bank_transfer'];

// How an online (PhonePe) order is paid, and its convenience fee in basis
// points of items + shipping, rounded to whole rupees. UPI (any app or QR)
// is free (customers cannot be surcharged on UPI); net banking is the cheap
// way to pay above the banks' UPI limits. src/lib/payment-fees.ts shows the same rates at
// checkout, and PhonePe is told to offer only the chosen method.
export const PAYMENT_FEE_BPS = Object.freeze({ upi: 0, net_banking: 50, debit_card: 150, credit_card: 350 });
export const convenienceFeePaise = (basePaise, method) =>
    Math.round((basePaise * (PAYMENT_FEE_BPS[method] ?? 0)) / 1_000_000) * 100;
const MAX_LINE_ITEMS = 50;
const MAX_QUANTITY = 1000;

// An unpaid bank-transfer order keeps its stock this long. There is no gateway
// to ask, so past this it is released the moment someone else needs the stock.
const BANK_TRANSFER_HOLD_HOURS = 72;
// A pending PhonePe order older than this is presumed abandoned, and its stock
// hold is eligible for release once PhonePe confirms it was not paid.
const STALE_HOLD_MINUTES = 15;
// Within this window a gateway "no such order" answer is not believed: the
// payment may simply not have been registered with PhonePe yet.
const GATEWAY_UNKNOWN_GRACE_MINUTES = 5;
const MAX_RECONCILE_PER_REQUEST = 10;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

const toPaise = (rupees) => Math.round(Number(rupees) * 100);
const fromPaise = (paise) => (paise / 100).toFixed(2);

const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

const logEvent = (event, fields = {}) => console.log(JSON.stringify({ event, ...fields }));
const logFault = (event, fields = {}) => console.error(JSON.stringify({ event, ...fields }));

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

/**
 * Cancels an order and returns its reserved stock, atomically and at most once.
 *
 * @param {string} orderId
 * @param {object} [opts]
 * @param {string[]} [opts.from]   statuses the order may be cancelled from.
 *        A payment *failure* passes PENDING_STATUSES so that a late or replayed
 *        failure notice can never cancel an order that has since been paid.
 * @param {string} [opts.userId]   restrict to this owner (user-initiated cancel).
 * @param {string} [opts.paymentStatus]  new payment_status; unchanged when omitted.
 * @returns {Promise<boolean>} true if this call cancelled the order.
 */
export async function cancelOrder(orderId, { from = CANCELLABLE_STATUSES, userId = null, paymentStatus = null } = {}) {
    return db.tx(async (t) => {
        const flipped = await t.oneOrNone(
            `UPDATE orders
                SET status = 'cancelled',
                    payment_status = COALESCE($3, payment_status),
                    updated_at = NOW()
              WHERE id = $1
                AND status = ANY($2)
                AND ($4::uuid IS NULL OR user_id = $4::uuid)
          RETURNING id`,
            [orderId, from, paymentStatus, userId]
        );
        if (!flipped) return false;
        await restock(t, orderId);
        logEvent('order_cancelled', { orderId, paymentStatus });
        return true;
    });
}

/** Puts an order's items back in stock, inside the caller's transaction. */
async function restock(t, orderId) {
    // Lock in a fixed order so this cannot deadlock with createOrder, which
    // also locks products in id order.
    await t.any(
        `SELECT id FROM products
          WHERE id IN (SELECT product_id FROM order_items WHERE order_id = $1)
          ORDER BY id FOR UPDATE`,
        [orderId]
    );
    // A printer that follows a sold-out seller (price.sync.js) keeps stock 0:
    // its returned units join the held stock that comes back when the seller restocks.
    await t.none(
        `UPDATE price_rules h
            SET held_stock = h.held_stock + r.qty
           FROM (SELECT product_id, SUM(quantity)::int AS qty
                   FROM order_items WHERE order_id = $1 GROUP BY product_id) r
          WHERE h.product_id = r.product_id AND h.held_stock IS NOT NULL`,
        [orderId]
    );
    await t.none(
        `UPDATE products p
            SET stock = COALESCE(p.stock, 0) + r.qty
           FROM (SELECT product_id, SUM(quantity)::int AS qty
                   FROM order_items WHERE order_id = $1 GROUP BY product_id) r
          WHERE p.id = r.product_id
            AND NOT EXISTS (SELECT 1 FROM price_rules h WHERE h.product_id = p.id AND h.held_stock IS NOT NULL)`,
        [orderId]
    );
}

// ---------------------------------------------------------------------------
// Deleting
// ---------------------------------------------------------------------------

// A PhonePe payment link may still be paid for a while after it is cancelled;
// until then the row is the only record of whose money it is.
const PHONEPE_DELETE_AFTER_HOURS = 24;

/**
 * Orders are accounting records, so only ones that never became a sale can be
 * deleted: never paid, never shipped or delivered, never refunded.
 *  - cancelled orders (their stock is already back on the shelf);
 *  - unpaid COD and bank-transfer orders still pending (the hold is released);
 *  - PhonePe orders only once cancelled and a day old, so a late payment still
 *    finds its order and gets flagged for a refund.
 * @returns {string|null} why the order cannot be deleted, or null if it can.
 */
export function deleteRefusal(order, now = Date.now()) {
    if (order.payment_status === 'paid') return 'A paid order is a sale and must stay on record. Refund it instead.';
    const gateway = String(order.payment_gateway ?? '').toLowerCase();
    if (order.status === 'cancelled') {
        const ageHours = (now - new Date(order.created_at).getTime()) / 3_600_000;
        return gateway === 'phonepe' && ageHours < PHONEPE_DELETE_AFTER_HOURS
            ? 'A payment for this order may still arrive. Delete it a day after it was placed.' : null;
    }
    if (PENDING_STATUSES.includes(order.status) && gateway !== 'phonepe') return null;
    return PENDING_STATUSES.includes(order.status)
        ? 'Cancel this order first, then delete it once the payment window has passed.'
        : 'Only cancelled or unpaid orders can be deleted.';
}

/**
 * Permanently deletes an order that never became a sale (deleteRefusal), and
 * gives back any stock it still held. Its items and message links go with it.
 *
 * @returns {Promise<{ outcome: 'deleted'|'not_found'|'refused', order?: object, reason?: string }>}
 */
export async function deleteOrder(orderId) {
    return db.tx(async (t) => {
        const order = await t.oneOrNone(
            `SELECT id, user_id, status, payment_status, payment_gateway, total_amount, created_at
               FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
        if (!order) return { outcome: 'not_found' };
        const reason = deleteRefusal(order);
        if (reason) return { outcome: 'refused', order, reason };
        // A cancelled order's stock went back when it was cancelled.
        if (PENDING_STATUSES.includes(order.status)) await restock(t, orderId);
        await t.none('DELETE FROM orders WHERE id = $1', [orderId]);
        logEvent('order_deleted', { orderId, status: order.status, gateway: order.payment_gateway, total: order.total_amount });
        return { outcome: 'deleted', order };
    });
}

// ---------------------------------------------------------------------------
// Refunds
// ---------------------------------------------------------------------------

/**
 * Marks an order refunded after the shop has sent the whole order total back,
 * at most once, so the customer is told exactly once. Stock: an order that
 * never left the shop ('processing') always gets it back; a cancelled one
 * already has; a shipped or delivered one only when `restock` says the parcel
 * came back sellable (refused at the door, or returned).
 *
 * @returns {Promise<{order: object}|{refused: 'not_found'|'already_refunded'|'unpaid'|'cash_not_collected'|'not_refundable'}>}
 */
export async function refundOrder(orderId, { restock: returned = false } = {}) {
    return db.tx(async (t) => {
        const before = await t.oneOrNone('SELECT status, payment_status FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
        if (!before) return { refused: 'not_found' };
        if (before.status === 'refunded') return { refused: 'already_refunded' };
        if (!REFUNDABLE_STATUSES.includes(before.status)) return { refused: PENDING_STATUSES.includes(before.status) ? 'unpaid' : 'not_refundable' };
        if (before.payment_status !== 'paid' && !CASH_COLLECTED_STATUSES.includes(before.status)) {
            return { refused: before.status === 'shipped' ? 'cash_not_collected' : 'unpaid' };
        }
        const order = await t.one(
            `UPDATE orders SET status = 'refunded', updated_at = NOW() WHERE id = $1 RETURNING *`, [orderId]);
        const restocked = before.status === 'processing' || (returned && before.status !== 'cancelled');
        if (restocked) await restock(t, orderId);
        logEvent('order_refunded', { orderId, from: before.status, restocked });
        return { order };
    });
}

// ---------------------------------------------------------------------------
// Payment settlement
// ---------------------------------------------------------------------------

/** @returns {'paid'|'failed'|'pending'} from a PhonePe status-API response. */
function classifyGatewayState(data) {
    const state = data?.state ?? data?.data?.state;
    const code = data?.code ?? data?.responseCode;
    if (state === 'COMPLETED' || state === 'SUCCESS' || code === 'PAYMENT_SUCCESS') return 'paid';
    if (['FAILED', 'CANCELLED', 'DECLINED'].includes(state)
        || ['PAYMENT_ERROR', 'PAYMENT_DECLINED', 'PAYMENT_CANCELLED'].includes(code)) return 'failed';
    return 'pending';
}

/**
 * Applies a payment outcome that came from PhonePe's status API (never from a
 * webhook body) to the order. Idempotent: replays and races are no-ops.
 *
 * @returns {Promise<'paid'|'cancelled'|'pending'|'noop'|'unknown_order'|'amount_mismatch'|'paid_after_cancel'>}
 */
/** Tells the customer and the shop that an unpaid order was cancelled. Never throws. */
const announcePaymentFailed = (orderId) => Promise.all([notifyOrder(orderId, 'cancelled'), alertPaymentFailed(orderId)]);

/**
 * How a completed PhonePe payment was made, from a status-API answer: 'upi',
 * 'net_banking', 'credit_card', 'debit_card', 'card' (type not given) or
 * another mode in lower case; null when it does not say. paymentDetails lists
 * every attempt, so the completed one is used.
 */
export function paidMethod(data) {
    const details = data?.paymentDetails ?? data?.data?.paymentDetails;
    if (!Array.isArray(details) || details.length === 0) return null;
    const paid = details.find((d) => d?.state === 'COMPLETED') ?? (details.length === 1 ? details[0] : null);
    const mode = paid?.paymentMode;
    if (typeof mode !== 'string' || !mode) return null;
    if (/^UPI/i.test(mode)) return 'upi';
    if (/NET_?BANKING/i.test(mode)) return 'net_banking';
    if (/CARD/i.test(mode)) {
        const text = JSON.stringify(paid);
        if (/CREDIT_CARD/.test(text)) return 'credit_card';
        if (/DEBIT_CARD/.test(text)) return 'debit_card';
        return 'card';
    }
    return mode.toLowerCase();
}

/** True when a payment's method is known and is not the one the order chose (and was charged for). */
export function methodMismatch(chosen, paidWith) {
    if (!chosen || chosen === 'cod' || !paidWith) return false;
    if (paidWith === 'card') return !chosen.endsWith('_card');
    return chosen !== paidWith;
}

/**
 * announce: false leaves telling the customer and the shop about a failed
 * payment to the caller (releaseStaleHolds batches them).
 */
export async function settlePayment(orderId, gatewayData, { announce = true } = {}) {
    const outcome = classifyGatewayState(gatewayData);
    if (outcome === 'pending') return 'pending';

    const order = await db.oneOrNone('SELECT id, total_amount, payment_method, convenience_fee FROM orders WHERE id = $1', [orderId]);
    if (!order) {
        logFault('payment_unknown_order', { orderId });
        return 'unknown_order';
    }

    if (outcome === 'failed') {
        const cancelled = await cancelOrder(orderId, { from: PENDING_STATUSES, paymentStatus: 'failed' });
        if (cancelled && announce) await announcePaymentFailed(orderId);
        return cancelled ? 'cancelled' : 'noop';
    }

    // outcome === 'paid': the amount PhonePe collected must equal what we charged.
    const expectedPaise = toPaise(order.total_amount);
    const collectedPaise = Number(gatewayData?.amount ?? gatewayData?.data?.amount);
    if (!Number.isInteger(collectedPaise) || collectedPaise !== expectedPaise) {
        logFault('payment_amount_mismatch', { orderId, expectedPaise, collectedPaise: collectedPaise || null });
        return 'amount_mismatch';
    }

    const settled = await db.oneOrNone(
        `UPDATE orders SET status = 'processing', payment_status = 'paid', updated_at = NOW()
          WHERE id = $1 AND status = ANY($2) RETURNING id`,
        [orderId, PENDING_STATUSES]
    );
    if (settled) {
        const paidWith = paidMethod(gatewayData);
        logEvent('order_paid', { orderId, method: order.payment_method, paidWith });
        // PhonePe is told to offer only the method whose fee was charged. If it
        // ever let another through, the fee was wrong one way or the other.
        if (methodMismatch(order.payment_method, paidWith)) {
            logFault('payment_method_mismatch', { orderId, method: order.payment_method, paidWith });
            const feeCharged = Number(order.convenience_fee) > 0;
            await notifyAdmin(`⚠️ Order #${orderId.slice(0, 8).toUpperCase()} chose ${order.payment_method.replace('_', ' ')} `
                + `but was paid by ${paidWith.replace('_', ' ')}. `
                + (feeCharged ? `Refund the ₹${Number(order.convenience_fee)} convenience fee if it should not apply. ` : '')
                + 'Check that PhonePe limits checkout to the chosen method.');
        }
        // Only here: after PhonePe's status API confirmed the exact amount, and
        // only for the call that actually flipped the order (so exactly once).
        // Queues the message and returns; it never throws into settlement.
        await Promise.all([notifyOrder(orderId, 'paid'), alertNewOrder(orderId)]);
        return 'paid';
    }

    // Not pending any more. Cancelled + paid means we hold the customer's money
    // for an order we will not fulfil: record it so it is queryable, and shout.
    const late = await db.oneOrNone(
        `UPDATE orders SET payment_status = 'paid', updated_at = NOW()
          WHERE id = $1 AND status = 'cancelled' RETURNING id`,
        [orderId]
    );
    if (late) {
        logFault('payment_received_for_cancelled_order', { orderId, action: 'REFUND_REQUIRED' });
        await notifyAdmin(`🚨 Refund needed: order #${orderId.slice(0, 8).toUpperCase()} was paid after it was cancelled.`);
        return 'paid_after_cancel';
    }
    return 'noop'; // already processing/shipped/etc: a replayed notification
}

/**
 * Asks PhonePe for the truth about one pending order and settles it.
 * A gateway error leaves the order pending (and logs it): "could not check"
 * must never be interpreted as "not paid".
 *
 * @param {string} orderId
 * @param {object} [opts]
 * @param {boolean} [opts.includeCancelled] also check cancelled orders. The
 *        webhook sets this: a payment that completes after the customer
 *        cancelled must be detected (settlePayment flags it for refund), not
 *        skipped because the order is no longer pending.
 * @returns {Promise<string>} a settlePayment outcome, 'unverified', or 'skipped'.
 */
export async function reconcilePendingOrder(orderId, { includeCancelled = false, announce = true } = {}) {
    const order = await db.oneOrNone(
        `SELECT id, status, payment_gateway,
                EXTRACT(EPOCH FROM (NOW() - created_at)) / 60 AS age_minutes
           FROM orders WHERE id = $1`,
        [orderId]
    );
    const checkable = includeCancelled ? [...PENDING_STATUSES, 'cancelled'] : PENDING_STATUSES;
    if (!order || !checkable.includes(order.status) || order.payment_gateway?.toLowerCase() !== 'phonepe') {
        return 'skipped';
    }

    try {
        const data = await phonePeService.verifyPaymentStatus(orderId);
        return await settlePayment(orderId, data, { announce });
    } catch (err) {
        const httpStatus = err.response?.status;
        // PhonePe documents INVALID_MERCHANT_ORDER_ID as the body for an order it
        // has no record of, but not the HTTP status; production logs have shown
        // 400 and 404. Match on either. Believe it only once the order is old
        // enough that registration cannot still be pending.
        const unknownToGateway = err.response?.data?.code === 'INVALID_MERCHANT_ORDER_ID'
            || httpStatus === 404 || httpStatus === 400;
        if (unknownToGateway && Number(order.age_minutes) > GATEWAY_UNKNOWN_GRACE_MINUTES) {
            logEvent('payment_unknown_to_gateway', { orderId, httpStatus });
            const cancelled = await cancelOrder(orderId, { from: PENDING_STATUSES, paymentStatus: 'failed' });
            if (cancelled && announce) await announcePaymentFailed(orderId);
            return cancelled ? 'cancelled' : 'noop';
        }
        logFault('payment_verify_failed', { orderId, httpStatus: httpStatus ?? null, code: err.code ?? null, error: err.message });
        return 'unverified';
    }
}

/** Reconciles a user's most recent pending PhonePe orders; returns orderId -> outcome. */
export async function reconcilePendingOrders(orderIds) {
    const batch = orderIds.slice(0, MAX_RECONCILE_PER_REQUEST);
    const outcomes = await Promise.all(batch.map((id) => reconcilePendingOrder(id)));
    return new Map(batch.map((id, i) => [id, outcomes[i]]));
}

/**
 * Releases stock held by abandoned checkouts of the given products, after
 * PhonePe confirms they were not paid. Called only when a shortage is about to
 * turn a customer away, so the gateway is queried when it matters, not on a
 * timer we do not have.
 *
 * @returns {Promise<number>} how many orders were cancelled.
 */
export async function releaseStaleHolds(productIds) {
    const stale = await db.any(
        `SELECT DISTINCT o.id
           FROM orders o JOIN order_items oi ON oi.order_id = o.id
          WHERE oi.product_id IN ($1:csv)
            AND o.status = ANY($2)
            AND LOWER(o.payment_gateway) = 'phonepe'
            AND o.created_at < NOW() - make_interval(mins => $3)
          LIMIT 20`,
        [productIds, PENDING_STATUSES, STALE_HOLD_MINUTES]
    );
    const released = [];
    for (const { id } of stale) {
        if (await reconcilePendingOrder(id, { announce: false }) === 'cancelled') released.push(id);
    }
    const unpaid = await db.any(
        `SELECT DISTINCT o.id
           FROM orders o JOIN order_items oi ON oi.order_id = o.id
          WHERE oi.product_id IN ($1:csv)
            AND o.status = ANY($2)
            AND o.payment_status IS DISTINCT FROM 'paid'
            AND o.payment_reference IS NULL   -- the customer says they paid: an admin must check, not us
            AND LOWER(o.payment_gateway) = 'bank_transfer'
            AND o.created_at < NOW() - make_interval(hours => $3)
          LIMIT 20`,
        [productIds, PENDING_STATUSES, BANK_TRANSFER_HOLD_HOURS]
    );
    for (const { id } of unpaid) {
        if (await cancelOrder(id, { from: PENDING_STATUSES, paymentStatus: 'failed' })) released.push(id);
    }
    if (released.length) {
        logEvent('stale_holds_released', { released: released.length });
        // Together rather than one by one inside the loop, so a slow channel
        // costs this checkout one send timeout, not one per released order.
        await Promise.all([...released.map((id) => notifyOrder(id, 'cancelled')), alertStaleHoldsReleased(released)]);
    }
    return released.length;
}

// ---------------------------------------------------------------------------
// Bank-transfer payment reference
// ---------------------------------------------------------------------------

/** A bank's transaction reference (UTR / RRN): letters and digits, upper-cased. */
export const normalizePaymentReference = (value) => {
    const ref = String(value ?? '').replace(/[\s-]/g, '').toUpperCase();
    return /^[A-Z0-9]{8,22}$/.test(ref) ? ref : null;
};

/**
 * Records what the customer says they paid with, on their own unpaid
 * bank-transfer order, so an admin can find that credit in the bank
 * statement. It proves nothing: only an admin seeing the money marks it paid.
 * A customer may correct a typo while the order is unpaid.
 *
 * @returns {Promise<{ outcome: 'ok'|'invalid'|'duplicate'|'not_found', reference?: string, order?: object }>}
 */
export async function recordPaymentReference({ orderId, userId, reference }) {
    const normalized = normalizePaymentReference(reference);
    if (!normalized) return { outcome: 'invalid' };
    try {
        const order = await db.oneOrNone(
            `UPDATE orders SET payment_reference = $3, payment_reference_at = NOW(), updated_at = NOW()
              WHERE id = $1 AND user_id = $2
                AND LOWER(payment_gateway) = 'bank_transfer'
                AND status = ANY($4)
                AND payment_status IS DISTINCT FROM 'paid'
          RETURNING id, total_amount`,
            [orderId, userId, normalized, PENDING_STATUSES]
        );
        return order ? { outcome: 'ok', reference: normalized, order } : { outcome: 'not_found' };
    } catch (err) {
        if (err.code === '23505') return { outcome: 'duplicate' }; // uq_orders_payment_reference
        throw err;
    }
}

// ---------------------------------------------------------------------------
// Creation
// ---------------------------------------------------------------------------

/** Validates and merges cart lines: hostile input in, Map(productId -> quantity) out. */
function normalizeItems(items) {
    if (!Array.isArray(items) || items.length === 0) throw httpError(400, 'No items in order');
    if (items.length > MAX_LINE_ITEMS) throw httpError(400, `An order can have at most ${MAX_LINE_ITEMS} line items`);

    const wanted = new Map();
    for (const item of items) {
        if (!isUuid(item?.product_id)) throw httpError(400, 'Invalid product id');
        const quantity = Number(item.quantity);
        // Rejecting (not defaulting) keeps negative and fractional quantities
        // from ever reaching the stock arithmetic.
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
            throw httpError(400, `Quantity must be a whole number between 1 and ${MAX_QUANTITY}`);
        }
        wanted.set(item.product_id, (wanted.get(item.product_id) || 0) + quantity);
    }
    return wanted;
}

/**
 * True when a product's specifications carry allow_cod_override = true. The
 * column holds admin-entered JSON in either shape the product editor has
 * written: [{ key, value }] or { key: value }.
 */
function allowsCodOverride(specifications) {
    let specs = specifications;
    if (typeof specs === 'string') {
        try { specs = JSON.parse(specs); } catch { return false; }
    }
    if (!specs || typeof specs !== 'object') return false;
    const value = Array.isArray(specs)
        ? specs.find((s) => s?.key === 'allow_cod_override')?.value
        : specs.allow_cod_override;
    return String(value).toLowerCase() === 'true';
}

/** Applies the shipping and COD rules above; throws 400 for an ineligible COD order. */
function shippingPaiseFor({ products, subtotalPaise, gateway }) {
    const hasPrinter = products.some((p) => p.category === PRINTER_CATEGORY);
    if (hasPrinter) {
        if (gateway === 'cod') throw httpError(400, 'Cash on delivery is not available for orders containing a 3D printer');
        return 0;
    }
    if (gateway !== 'cod') return products.some((p) => p.category === ACCESSORY_CATEGORY) ? 0 : ONLINE_SHIPPING_PAISE;
    if (subtotalPaise >= COD_SUBTOTAL_LIMIT_PAISE && !products.some((p) => allowsCodOverride(p.specifications))) {
        throw httpError(400, 'Cash on delivery is not available for this order total');
    }
    return COD_SHIPPING_PAISE;
}

async function insertOrderAndReserveStock({ userId, wanted, shippingAddress, gateway, method, expectedSubtotalPaise }) {
    const productIds = [...wanted.keys()].sort();

    return db.tx(async (t) => {
        const products = await t.any(
            'SELECT id, name, price, stock, category, specifications FROM products WHERE id IN ($1:csv)',
            [productIds]
        );
        const byId = new Map(products.map((p) => [p.id, p]));
        const now = clock.now();

        let subtotalPaise = 0;
        const lines = [];
        for (const productId of productIds) {
            const product = byId.get(productId);
            if (!product) throw httpError(404, 'One or more products no longer exist');
            const quantity = wanted.get(productId);
            // The price the customer was shown: festival discount included.
            const unitPaise = toPaise(festivalPrice(product, now).price);
            subtotalPaise += unitPaise * quantity;
            lines.push({
                productId, name: product.name, quantity, unitPaise,
                // Shape consumed by emailService.sendOrderConfirmation.
                product_name: product.name, price: fromPaise(unitPaise)
            });
        }
        // A price can change under an open checkout (a festival sale ending at
        // midnight). Charge only what the shopper was shown; otherwise make them
        // look again. Older clients send no expectation and are not checked.
        if (expectedSubtotalPaise != null && expectedSubtotalPaise !== subtotalPaise) {
            throw Object.assign(httpError(409, 'Prices have changed since you opened checkout. Please review your order.'), { code: 'PRICE_CHANGED' });
        }
        const shippingPaise = shippingPaiseFor({ products, subtotalPaise, gateway });
        const feePaise = convenienceFeePaise(subtotalPaise + shippingPaise, method);
        // The fee is part of what is sold, so its GST is recorded too.
        const gstPaise = gstIncludedPaise(subtotalPaise + feePaise);
        const totalPaise = subtotalPaise + shippingPaise + feePaise;

        // Free gifts with sale items (festival.js), by product id.
        const gifts = new Map();
        const giftLabels = new Map();
        for (const line of lines) {
            const gift = festivalPrice(byId.get(line.productId), now).festival?.gift;
            if (!gift) continue;
            gifts.set(gift.product_id, (gifts.get(gift.product_id) ?? 0) + gift.quantity * line.quantity);
            giftLabels.set(gift.product_id, gift.label);
        }

        const order = await t.one(
            `INSERT INTO orders
                 (user_id, subtotal_amount, tax_amount, shipping_amount, convenience_fee, total_amount,
                  shipping_address, payment_gateway, payment_method, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending')
             RETURNING *`,
            [userId, fromPaise(subtotalPaise), fromPaise(gstPaise), fromPaise(shippingPaise), fromPaise(feePaise),
                fromPaise(totalPaise), JSON.stringify(shippingAddress ?? null), gateway, method]
        );

        // Stock is reserved in ascending product id order, gifts included, so
        // concurrent orders lock shared products in the same order and queue
        // instead of deadlocking. The guard in the WHERE clause is the oversell
        // protection: two buyers racing for the last unit cannot both pass it.
        const reserve = (productId, quantity) => t.oneOrNone(
            'UPDATE products SET stock = stock - $1 WHERE id = $2 AND stock >= $1 RETURNING id', [quantity, productId]);
        const giftLines = [];
        const giftsShort = [];
        for (const productId of [...new Set([...productIds, ...gifts.keys()])].sort()) {
            const paid = wanted.get(productId) ?? 0;
            const free = gifts.get(productId) ?? 0;
            if (free > 0) {
                if (await reserve(productId, paid + free)) {
                    giftLines.push({ productId, quantity: free, label: giftLabels.get(productId) });
                    continue;
                }
                // A gift is while stocks last: it never costs the customer their order.
                giftsShort.push({ productId, quantity: free, label: giftLabels.get(productId) });
                logFault('free_gift_out_of_stock', { orderId: order.id, productId, quantity: free });
            }
            if (paid > 0 && !(await reserve(productId, paid))) {
                const line = lines.find((l) => l.productId === productId);
                throw httpError(409, `Not enough stock for ${line.name}`, { code: 'OUT_OF_STOCK', productIds });
            }
        }

        for (const line of lines) {
            await t.none(
                `INSERT INTO order_items (order_id, product_id, quantity, price, line_total)
                 VALUES ($1, $2, $3, $4, $5)`,
                [order.id, line.productId, line.quantity, fromPaise(line.unitPaise), fromPaise(line.unitPaise * line.quantity)]
            );
        }
        for (const gift of giftLines) {
            // Price 0 marks a free gift on the order, the invoice and in emails.
            await t.none(
                `INSERT INTO order_items (order_id, product_id, quantity, price, line_total) VALUES ($1, $2, $3, 0, 0)`,
                [order.id, gift.productId, gift.quantity]
            );
            lines.push({ productId: gift.productId, name: gift.label, quantity: gift.quantity, unitPaise: 0,
                product_name: gift.label, price: fromPaise(0) });
        }

        return { order, totalPaise, lines, giftsShort };
    });
}

/**
 * Creates a pending order and reserves its stock, free gifts included.
 * Prices, GST, shipping, the convenience fee and the total are computed here
 * from the database; the client supplies only product ids, quantities, an
 * address and how it will pay.
 *
 * @returns {Promise<{order: object, totalPaise: number, lines: object[], giftsShort: object[]}>}
 *          giftsShort: free gifts that were out of stock and left off the order.
 */
export async function createOrder({ userId, items, shippingAddress, paymentGateway, paymentMethod, expectedSubtotal }) {
    const wanted = normalizeItems(items);

    const gateway = String(paymentGateway || 'phonepe').toLowerCase();
    if (!ALLOWED_GATEWAYS.includes(gateway)) throw httpError(400, 'Unsupported payment gateway');
    // A checkout loaded before payment methods existed sends none: UPI, the free one.
    const method = gateway === 'cod' ? 'cod' : gateway === 'bank_transfer' ? 'imps' : String(paymentMethod || 'upi').toLowerCase();
    if (gateway === 'phonepe' && !Object.hasOwn(PAYMENT_FEE_BPS, method)) throw httpError(400, 'Unsupported payment method');
    if (gateway === 'bank_transfer' && !bankTransferDetails()) throw httpError(400, 'Bank transfer is not available right now');

    let expectedSubtotalPaise = null;
    if (expectedSubtotal != null) {
        const n = Number(expectedSubtotal);
        if (!Number.isFinite(n) || n < 0) throw httpError(400, 'expectedSubtotal must be a non-negative amount');
        expectedSubtotalPaise = toPaise(n);
    }
    const attempt = () => insertOrderAndReserveStock({ userId, wanted, shippingAddress, gateway, method, expectedSubtotalPaise });
    try {
        return await attempt();
    } catch (err) {
        if (err.code !== 'OUT_OF_STOCK') throw err;
        // Abandoned checkouts may be holding the stock this buyer needs.
        if (await releaseStaleHolds(err.productIds) === 0) throw err;
        return attempt();
    }
}
