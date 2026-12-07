import http from 'node:http';
import { total, validateCheckout } from './cart.js';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sample shop</title></head>
<body><h1>Checkout</h1>
<label>Quantity <input id="qty" type="number" value="1"></label>
<button id="pay">Pay</button><p id="result" role="status"></p>
<script>
document.getElementById('pay').addEventListener('click', async () => {
  const quantity = Number(document.getElementById('qty').value);
  const res = await fetch('/checkout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: [{ sku: 'tea', priceCents: 450, quantity }] }) });
  const body = await res.json();
  document.getElementById('result').textContent = res.ok ? 'Order placed: ' + body.totalCents + ' cents' : 'Cannot check out: ' + body.errors.join(', ');
});
</script></body></html>`;

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

export const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') return send(res, 200, { status: 'ok' });
  if (req.method === 'GET' && req.url === '/') return void res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE);
  if (req.method === 'POST' && req.url === '/checkout') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let cart;
      try {
        cart = JSON.parse(raw || '{}');
      } catch {
        return send(res, 400, { errors: ['the body is not JSON'] });
      }
      const verdict = validateCheckout(cart);
      if (!verdict.ok) return send(res, 400, { errors: verdict.errors });
      send(res, 200, { totalCents: total(cart.items ?? []) });
    });
    return;
  }
  send(res, 404, { errors: ['not found'] });
});

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) server.listen(Number(process.env.PORT ?? 4319));
