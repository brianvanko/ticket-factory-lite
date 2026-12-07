import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateCheckout } from '../src/cart.js';

test('an empty cart is refused', () => {
  assert.deepEqual(validateCheckout({ items: [] }), { ok: false, errors: ['the cart is empty'] });
});
