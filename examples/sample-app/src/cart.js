// Prices are in cents.
export function total(items) {
  return items.reduce((sum, item) => sum + item.priceCents * item.quantity, 0);
}

// TODO: checkout accepts anything. See the task "Implement checkout validation".
export function validateCheckout(_cart) {
  return { ok: true, errors: [] };
}
