// Prices are in cents.
export function total(items) {
  return items.reduce((sum, item) => sum + item.priceCents * item.quantity, 0);
}

export function validateCheckout(cart) {
  const items = Array.isArray(cart?.items) ? cart.items : [];
  const errors = [];
  if (items.length === 0) errors.push('the cart is empty');
  return { ok: errors.length === 0, errors };
}
