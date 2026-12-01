// The production app role has no blanket rights, so the delete-order feature
// has to work with exactly the privileges the migrations grant it. Tests that
// run as the database owner cannot see a missing GRANT.
//
//   node --test test/orders.delete-grant.test.mjs

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { startTempPostgres } from './helpers/temp-postgres.mjs';

const pg = await startTempPostgres();
process.env.DATABASE_URL = pg.url;
const { default: db, pgp } = await import('../src/config/database.js');
after(async () => { await pgp.end(); pg.stop(); });

// What the app role holds in production before 023: it works on the tables but cannot delete orders.
await db.none('CREATE ROLE protodesign_user NOLOGIN');
await db.none('GRANT USAGE ON SCHEMA public TO protodesign_user');
await db.none('GRANT SELECT, INSERT, UPDATE ON orders, order_items, products, users TO protodesign_user');

const asApp = (fn) => db.tx(async (t) => { await t.none('SET LOCAL ROLE protodesign_user'); return fn(t); });

const seedOrder = async () => {
    const user = await db.one(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'T') RETURNING id`, [`u${Math.random()}@t.local`]);
    const product = await db.one(`INSERT INTO products (name, price, stock) VALUES ('W', 10, 1) RETURNING id`);
    const order = await db.one(
        `INSERT INTO orders (user_id, subtotal_amount, tax_amount, shipping_amount, total_amount, status) VALUES ($1, 10, 1, 0, 10, 'cancelled') RETURNING id`, [user.id]);
    await db.none(`INSERT INTO order_items (order_id, product_id, quantity, price, line_total) VALUES ($1, $2, 1, 10, 10)`, [order.id, product.id]);
    return order.id;
};

describe('the app role and DELETE on orders', () => {
    it('cannot delete orders before migration 023 (the failure seen in production)', async () => {
        const id = await seedOrder();
        await assert.rejects(asApp((t) => t.none('DELETE FROM orders WHERE id = $1', [id])), /permission denied for table orders/);
    });

    it('can after 023, and the order items go with it', async () => {
        await db.none(await readFile(new URL('../migrations/023_orders_delete_grant.sql', import.meta.url), 'utf8'));
        const id = await seedOrder();
        await asApp((t) => t.none('DELETE FROM orders WHERE id = $1', [id]));
        assert.equal(await db.oneOrNone('SELECT 1 FROM orders WHERE id = $1', [id]), null);
        assert.equal(Number((await db.one('SELECT COUNT(*) AS n FROM order_items WHERE order_id = $1', [id])).n), 0);
    });

    it('does not widen anything else: the role still cannot delete products or users', async () => {
        await assert.rejects(asApp((t) => t.none('DELETE FROM products')), /permission denied/);
        await assert.rejects(asApp((t) => t.none('DELETE FROM users')), /permission denied/);
    });
});
