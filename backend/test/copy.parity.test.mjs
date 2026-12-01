// What the website tells customers must equal what the server charges. The
// fee and shipping figures live in order.service.js (charged), and are repeated
// in the frontend (shown) and the legal pages (promised); they drifted once
// (the legal page kept 2.5% after credit cards went to 3.5%). This fails first.
//
//   node --test test/copy.parity.test.mjs

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

process.env.DATABASE_URL ||= 'postgres://parity:parity@127.0.0.1:1/none'; // imported, never queried
const orders = await import('../src/services/order.service.js');
const { FACTS } = await import('../../src/seo/faq.js');

const src = (path) => readFile(new URL(`../../${path}`, import.meta.url), 'utf8');
const pct = (bps) => `${bps / 100}%`;

describe('convenience fees: charged = shown = promised', () => {
    it('the checkout shows the rates the server charges', async () => {
        const ts = await src('src/lib/payment-fees.ts');
        const shown = Object.fromEntries([...ts.match(/PAYMENT_FEE_BPS[^=]*=\s*\{([^}]*)\}/)[1].matchAll(/(\w+):\s*(\d+)/g)].map(([, k, v]) => [k, Number(v)]));
        for (const [method, bps] of Object.entries(orders.PAYMENT_FEE_BPS)) assert.equal(shown[method], bps, method);
        assert.equal(shown.imps, 0, 'IMPS is a direct transfer with no fee');
    });

    it('the terms page states the same rates', async () => {
        const legal = (await src('src/pages/Legal.tsx')).replace(/\s+/g, ' ');
        const m = legal.match(/net banking adds a ([\d.]+)% convenience fee, by debit card ([\d.]+)%, and by credit card ([\d.]+)%/);
        assert.ok(m, 'the fee sentence is still there');
        const { net_banking, debit_card, credit_card, upi } = orders.PAYMENT_FEE_BPS;
        assert.deepEqual([m[1], m[2], m[3]].map((x) => `${x}%`), [pct(net_banking), pct(debit_card), pct(credit_card)]);
        assert.equal(upi, 0);
        assert.match(legal, /Paying by UPI carries no convenience fee/);
    });
});

describe('shipping and COD: charged = shown = promised', () => {
    it('the FAQ and home page figures equal the server constants', () => {
        assert.equal(FACTS.shippingOnlineInr * 100, orders.ONLINE_SHIPPING_PAISE);
        assert.equal(FACTS.shippingCodInr * 100, orders.COD_SHIPPING_PAISE);
        assert.equal(FACTS.codLimitInr * 100, orders.COD_SUBTOTAL_LIMIT_PAISE);
    });

    it('cart, checkout and the shipping policy quote the same amounts', async () => {
        const online = orders.ONLINE_SHIPPING_PAISE / 100;
        const cod = orders.COD_SHIPPING_PAISE / 100;
        const cart = await src('src/pages/Cart.tsx');
        const checkout = await src('src/pages/Checkout.tsx');
        assert.match(cart, new RegExp(`\\? 0 : ${online};`), 'cart default shipping');
        assert.match(checkout, new RegExp(`selectedGateway === 'cod' \\? ${cod} : ${online}`), 'checkout shipping');
        const policy = (await src('src/pages/Legal.tsx')).replace(/\s+/g, ' ');
        assert.match(policy, new RegExp(`₹${online} when you pay online, and ₹${cod} with cash on delivery`));
    });

    it('free-shipping categories match the server', async () => {
        assert.deepEqual([orders.PRINTER_CATEGORY, orders.ACCESSORY_CATEGORY], ['3d_printer', 'accessory']);
        const site = await src('src/seo/site.js');
        assert.match(site, /PRINTER_CATEGORY = "3d_printer"/);
        assert.match(site, /ACCESSORY_CATEGORY = "accessory"/);
    });
});
