import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateCheckout } from '../src/cart.js';

test('an empty cart is refused with the error "the cart is empty"', () => {
  const verdict = validateCheckout({ items: [] });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.errors.includes('the cart is empty'));
});

test('a negative quantity is refused with the error "quantity must be a positive whole number"', () => {
  const verdict = validateCheckout({ items: [{ sku: 'tea', priceCents: 450, quantity: -1 }] });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.errors.includes('quantity must be a positive whole number'));
});

test('a valid cart is still accepted', () => {
  assert.deepEqual(validateCheckout({ items: [{ sku: 'tea', priceCents: 450, quantity: 2 }] }), { ok: true, errors: [] });
});
