import assert from 'node:assert/strict';
import { test } from 'node:test';
import { total, validateCheckout } from '../src/cart.js';

test('total multiplies price by quantity', () => {
  assert.equal(total([{ priceCents: 450, quantity: 2 }, { priceCents: 100, quantity: 1 }]), 1000);
});

test('a normal cart can be checked out', () => {
  assert.deepEqual(validateCheckout({ items: [{ sku: 'tea', priceCents: 450, quantity: 1 }] }), { ok: true, errors: [] });
});
