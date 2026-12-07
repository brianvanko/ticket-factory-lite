# Implement checkout validation

`POST /checkout` accepts any cart. `validateCheckout` in `src/cart.js` must refuse a cart that cannot be bought.

## Acceptance criteria

- An empty cart (no items) is refused with the error `the cart is empty`.
- An item whose quantity is not a positive whole number is refused with the error `quantity must be a positive whole number`.
- A refused cart gets HTTP 400 with `{ "errors": [...] }`; a valid cart still gets HTTP 200 with its total.
