// Run: npm test (node --test, no build step).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fillReply, mailLink, peopleTotals, searchPeople, span, viewPeople, waLink, type Person } from "./crm.ts";

const person = (over: Partial<Person>): Person => ({
    id: "p:919800000000", name: null, phone: null, phones: [], emails: [], hasAccount: false, lead: null, whatsapp: null,
    paidOrders: 0, paidValue: 0, openQuotes: 0, quoteValue: 0, cart: null, lastActivityAt: null, followUp: null,
    waiting: [], priority: 2, ...over,
});

test("fillReply uses the first name and today's price, and leaves unknown values visible", () => {
    const r = fillReply("Hi {name}, {product} is {price}.", { name: "Asha Verma", product: "Bambu P1S", price: 45000 });
    assert.equal(r.text, "Hi Asha, Bambu P1S is ₹45,000.");
    assert.deepEqual(r.missing, []);
    const gap = fillReply("Hi {name}, {product} is {price}.", { name: null, product: null, price: null });
    assert.equal(gap.text, "Hi {name}, {product} is {price}.");
    assert.deepEqual(gap.missing, ["name", "product", "price"]);
});

test("contact links carry the drafted text", () => {
    assert.equal(waLink("919876543210", "Hi & bye"), "https://wa.me/919876543210?text=Hi%20%26%20bye");
    assert.equal(waLink("919876543210"), "https://wa.me/919876543210");
    assert.equal(mailLink("a@x.in", "Hi"), "mailto:a%40x.in?subject=ProtoDesign&body=Hi");
    assert.equal(mailLink("a@b.co?cc=spy@x.in"), "mailto:a%40b.co%3Fcc%3Dspy%40x.in?subject=ProtoDesign");
});

test("views filter and order people", () => {
    const now = Date.now();
    const iso = (h: number) => new Date(now - h * 3600000).toISOString();
    const old = person({ id: "a", waiting: [{ kind: "lead", at: iso(30), ref: null, text: "" }] });
    const urgent = person({ id: "b", priority: 0, waiting: [{ kind: "whatsapp", at: iso(21), ref: null, text: "" }] });
    const bigCart = person({ id: "c", cart: { value: 90000, items: 1, updatedAt: iso(1) } });
    const smallCart = person({ id: "d", cart: { value: 900, items: 1, updatedAt: iso(1) }, paidOrders: 2, paidValue: 5000 });
    const all = [old, urgent, bigCart, smallCart];
    assert.deepEqual(viewPeople(all, "waiting").map((p) => p.id), ["b", "a"]);
    assert.deepEqual(viewPeople(all, "carts").map((p) => p.id), ["c", "d"]);
    assert.deepEqual(viewPeople(all, "customers").map((p) => p.id), ["d"]);
});

test("search matches name, email or at least four phone digits", () => {
    const all = [person({ id: "a", name: "Asha Verma", phones: ["919876543210"], emails: ["asha@x.in"] }), person({ id: "b", name: "Ravi" })];
    assert.deepEqual(searchPeople(all, "verma").map((p) => p.id), ["a"]);
    assert.deepEqual(searchPeople(all, "98765 4").map((p) => p.id), ["a"]);
    assert.deepEqual(searchPeople(all, "98").map((p) => p.id), []);
    assert.deepEqual(searchPeople(all, "ASHA@").map((p) => p.id), ["a"]);
});

test("span reads as minutes, hours, then days", () => {
    assert.equal(span(5 * 60000), "5m");
    assert.equal(span(5 * 3600000), "5h");
    assert.equal(span(72 * 3600000), "3d");
    assert.equal(span(-1), "0m");
});

test("peopleTotals counts accounts, paying customers and everyone once each", () => {
    const people = [
        person({ id: "u:1", hasAccount: true, paidOrders: 2 }),
        person({ id: "u:2", hasAccount: true }),
        person({ id: "p:919800000001", paidOrders: 1 }),
        person({ id: "p:919800000002" }),
    ];
    assert.deepEqual(peopleTotals(people), { accounts: 2, customers: 2, everyone: 4 });
    assert.deepEqual(peopleTotals([]), { accounts: 0, customers: 0, everyone: 0 });
});
