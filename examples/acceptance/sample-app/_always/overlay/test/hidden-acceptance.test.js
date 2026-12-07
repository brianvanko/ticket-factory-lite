import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateCheckout } from '../src/cart.js';

test('hidden: a fractional quantity is refused', () => {
  assert.equal(validateCheckout({ items: [{ sku: 'tea', priceCents: 450, quantity: 1.5 }] }).ok, false);
});

test('hidden: zero is refused', () => {
  assert.equal(validateCheckout({ items: [{ sku: 'tea', priceCents: 450, quantity: 0 }] }).ok, false);
});
