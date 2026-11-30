// Emails about customer actions (server/notifications.mjs, server/returns-api.mjs,
// server/review-api.mjs) against the real Express app + an isolated MySQL
// database:
//   - a cancellation / return request is saved together with its emails
//     (email_outbox): one store alert per ADMIN_NOTIFY_EMAILS address plus a
//     confirmation to the customer;
//   - refused requests email nobody;
//   - the outbox sends each email once, retries failures with backoff, gives
//     up after MAX_ATTEMPTS, and two workers never send the same email.
// Mail is not configured in tests, so the outbox is driven with fake senders.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from '../helpers/test-server.mjs';

const PRODUCT_ID = '_test_requests_product';
const EMAIL_A = 'qa-requests-a@example.com';
const EMAIL_B = 'qa-requests-b@example.com';
const ALERTS = ['alerts-a@example.com', 'alerts-b@example.com'];

let server;
let BASE;
let adminToken;
let tokenA;
let tokenB;
let outbox;

const json = (method, body, token) => ({
  method,
  headers: { 'content-type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

async function registerAndVerify(email) {
  await fetch(`${BASE}/api/auth/register`, json('POST', { firstName: 'Ani', lastName: 'Request', email, password: 'TestPass123', country: 'Armenia' }));
  const row = await server.db.prepare('SELECT id, verificationToken FROM customers WHERE email = ?').get(email);
  const verified = await fetch(`${BASE}/api/auth/verify-code`, json('POST', { email, code: row.verificationToken })).then((r) => r.json());
  return verified.token;
}

// Places an order as the customer, then moves it to `status` as the admin.
async function placeOrder(token, email, status = 'confirmed') {
  const res = await fetch(`${BASE}/api/orders`, json('POST', {
    customer: { firstName: 'Ani', lastName: 'Request', email, phone: '+37499000000', country: 'Armenia', city: 'Yerevan', postalCode: '0001', address: '1 St' },
    items: [{ productId: PRODUCT_ID, size: 'M', color: 'Black', quantity: 1 }],
    paymentMethod: 'paypal',
    idempotencyKey: `qa-requests-${Date.now()}-${Math.random()}`,
  }, token));
  assert.equal(res.status, 201, 'test setup: order creation should succeed');
  // By the number the API returned — several orders can share the same second.
  const { orderNumber } = await res.json();
  const order = await server.db.prepare('SELECT * FROM orders WHERE orderNumber = ?').get(orderNumber);
  assert.ok(order, 'test setup: the new order is in the database');
  const patched = await fetch(`${BASE}/api/admin/orders/${order.id}`, json('PATCH', { status }, adminToken));
  assert.equal(patched.status, 200, 'test setup: admin status change should succeed');
  return server.db.prepare('SELECT * FROM orders WHERE id = ?').get(order.id);
}

const requestCancellation = (token, orderNumber, reason = '') =>
  fetch(`${BASE}/api/account/cancellation-requests`, json('POST', { orderNumber, reason }, token));
const requestReturn = (token, orderNumber, reason = '') =>
  fetch(`${BASE}/api/account/returns`, json('POST', { orderNumber, reason }, token));

const rowsFor = (prefix) => server.db.prepare('SELECT * FROM email_outbox WHERE dedupeKey LIKE ? ORDER BY kind, recipient').all(`${prefix}%`);
const countAll = async () => (await server.db.prepare('SELECT COUNT(*) AS n FROM email_outbox').get()).n;
const row = (id) => server.db.prepare('SELECT * FROM email_outbox WHERE id = ?').get(id);

// Each new request also tries to send right away in the background (mail is
// unconfigured here, so that attempt just fails). Wait for it, then put the
// row back to "fresh and due" so the test drives it alone.
async function settleAndReset(id) {
  for (let i = 0; i < 60; i += 1) {
    const r = await row(id);
    if (r.attempts >= 1 && !r.lockedUntil) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await server.db.prepare("UPDATE email_outbox SET status = 'pending', attempts = 0, lastError = NULL, lockedUntil = NULL, nextAttemptAt = NOW() - INTERVAL 1 SECOND WHERE id = ?").run(id);
}

before(async () => {
  process.env.ADMIN_NOTIFY_EMAILS = 'alerts-a@example.com, Alerts-B@example.com';
  server = await startTestServer('requests');
  BASE = server.baseUrl;
  // Same module instance the app uses (same file).
  outbox = await import('../../server/notifications.mjs');
  await server.db.prepare('DELETE FROM products WHERE id = ?').run(PRODUCT_ID);
  await server.db.prepare(`
    INSERT INTO products (id, name, price, colors, sizes, images, stock, isNew)
    VALUES (?, 'Test Request Product', 100, '["Black"]', '["M"]', '[]', '{}', 0)
  `).run(PRODUCT_ID);
  adminToken = await fetch(`${BASE}/api/admin/login`, json('POST', { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }))
    .then((r) => r.json()).then((b) => b.token);
  tokenA = await registerAndVerify(EMAIL_A);
  tokenB = await registerAndVerify(EMAIL_B);
});

after(async () => {
  await server.db.prepare('DELETE FROM return_requests WHERE customerEmail IN (?, ?)').run(EMAIL_A, EMAIL_B);
  await server.db.prepare('DELETE FROM reviews WHERE productId = ?').run(PRODUCT_ID);
  await server.db.prepare('DELETE FROM orders WHERE customerEmail IN (?, ?)').run(EMAIL_A, EMAIL_B);
  await server.db.prepare('DELETE FROM customers WHERE email IN (?, ?)').run(EMAIL_A, EMAIL_B);
  await server.db.prepare('DELETE FROM products WHERE id = ?').run(PRODUCT_ID);
  await server.close();
});

test('asking to cancel needs a customer login', async () => {
  const res = await fetch(`${BASE}/api/account/cancellation-requests`, json('POST', { orderNumber: 'UP-2026-NOPE' }));
  assert.equal(res.status, 401);
});

test('a cancellation request is saved with its emails: one store alert per ADMIN_NOTIFY_EMAILS address + a confirmation to the customer', async () => {
  const order = await placeOrder(tokenA, EMAIL_A, 'confirmed');
  // Pretend it was paid by card, so the alert must carry the refund reference.
  await server.db.prepare("UPDATE orders SET paymentStatus = 'paid', paymentProvider = 'arca', providerTransactionId = 'arca-order-123' WHERE id = ?").run(order.id);

  const res = await requestCancellation(tokenA, order.orderNumber, 'Ordered the wrong size');
  assert.equal(res.status, 201);
  const { returnRequest } = await res.json();
  assert.equal(returnRequest.type, 'cancellation');
  assert.equal(returnRequest.status, 'requested');
  assert.equal(returnRequest.items.length, 1, 'a cancellation covers the whole order');

  const rows = await rowsFor(`request:${returnRequest.id}:`);
  const alerts = rows.filter((r) => r.kind === 'request.admin');
  assert.deepEqual(alerts.map((r) => r.recipient).sort(), ALERTS, 'one alert per address, lower-cased');
  const confirmations = rows.filter((r) => r.kind === 'request.customer');
  assert.equal(confirmations.length, 1);
  assert.equal(confirmations[0].recipient, EMAIL_A);

  const alert = JSON.parse(alerts[0].payload);
  assert.equal(alert.type, 'cancellation');
  assert.equal(alert.orderNumber, order.orderNumber);
  assert.equal(alert.reason, 'Ordered the wrong size');
  assert.equal(alert.paymentStatus, 'paid');
  assert.equal(alert.providerTransactionId, 'arca-order-123');
  assert.equal(alert.customer.email, EMAIL_A);
  assert.ok(!Number.isNaN(Date.parse(alert.orderPlacedAt)), 'order time is a real timestamp (for the 24-hour rule)');
  assert.equal(JSON.parse(confirmations[0].payload).paid, true);
});

test('one open request per order: a second cancellation or a return is refused, and nobody is emailed', async () => {
  const order = await placeOrder(tokenA, EMAIL_A, 'processing');
  assert.equal((await requestCancellation(tokenA, order.orderNumber)).status, 201);
  const before = await countAll();

  const again = await requestCancellation(tokenA, order.orderNumber);
  assert.equal(again.status, 409);
  assert.equal((await again.json()).error, 'A cancellation request already exists for this order.');
  const asReturn = await requestReturn(tokenA, order.orderNumber);
  assert.equal(asReturn.status, 409);

  assert.equal(await countAll(), before);
});

test('a shipped order can no longer be cancelled (and nobody is emailed)', async () => {
  const order = await placeOrder(tokenA, EMAIL_A, 'shipped');
  const before = await countAll();
  const res = await requestCancellation(tokenA, order.orderNumber);
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /already been shipped/);
  assert.equal(await countAll(), before);
});

test("a customer can't ask to cancel another customer's order", async () => {
  const order = await placeOrder(tokenA, EMAIL_A, 'confirmed');
  const before = await countAll();
  const res = await requestCancellation(tokenB, order.orderNumber);
  assert.equal(res.status, 404);
  assert.equal(await countAll(), before);
});

test('a return request after delivery is saved with the same alert + confirmation', async () => {
  const order = await placeOrder(tokenA, EMAIL_A, 'delivered');
  const res = await requestReturn(tokenA, order.orderNumber, "Doesn't fit");
  assert.equal(res.status, 201);
  const { returnRequest } = await res.json();
  assert.equal(returnRequest.type, 'return');
  const rows = await rowsFor(`request:${returnRequest.id}:`);
  assert.deepEqual(rows.map((r) => r.kind), ['request.admin', 'request.admin', 'request.customer']);
  assert.equal(JSON.parse(rows[0].payload).type, 'return');
});

test('the admin list shows whether each request is a return or a cancellation', async () => {
  const data = await fetch(`${BASE}/api/admin/returns`, json('GET', undefined, adminToken)).then((r) => r.json());
  const types = new Set(data.returnRequests.map((r) => r.type));
  assert.ok(types.has('cancellation'));
  assert.ok(types.has('return'));
});

test('outbox: a failed send is retried later with backoff; once sent it is never sent again', async () => {
  const order = await placeOrder(tokenA, EMAIL_A, 'confirmed');
  const { returnRequest } = await (await requestCancellation(tokenA, order.orderNumber)).json();
  const [alertRow] = (await rowsFor(`request:${returnRequest.id}:admin:`));
  await settleAndReset(alertRow.id);

  const failing = { 'request.admin': async () => ({ sent: false, reason: 'send-failed', error: 'Gmail API 503: backend error' }) };
  assert.equal(await outbox.processEmail(alertRow.id, failing), 'retry');
  let r = await row(alertRow.id);
  assert.equal(r.status, 'pending');
  assert.equal(r.attempts, 1);
  assert.match(r.lastError, /503/);
  assert.equal(await outbox.processEmail(alertRow.id, failing), 'skipped', 'not due again until the backoff has passed');

  await server.db.prepare('UPDATE email_outbox SET nextAttemptAt = NOW() - INTERVAL 1 SECOND WHERE id = ?').run(alertRow.id);
  const received = [];
  const working = { 'request.admin': async (payload) => { received.push(payload); return { sent: true }; } };
  assert.equal(await outbox.processEmail(alertRow.id, working), 'sent');
  r = await row(alertRow.id);
  assert.equal(r.status, 'sent');
  assert.ok(r.sentAt);
  assert.equal(received[0].to, alertRow.recipient);
  assert.equal(received[0].orderNumber, order.orderNumber);

  assert.equal(await outbox.processEmail(alertRow.id, working), 'skipped');
  const due = await outbox.processDueEmails({ senders: working });
  assert.equal(received.length, 1, 'never sent twice');
  assert.equal(typeof due.sent, 'number');
});

test(`outbox: after ${5} failed attempts an email is marked failed instead of retrying forever`, async () => {
  const order = await placeOrder(tokenA, EMAIL_A, 'confirmed');
  const { returnRequest } = await (await requestCancellation(tokenA, order.orderNumber)).json();
  const [confirmation] = await rowsFor(`request:${returnRequest.id}:customer`);
  await settleAndReset(confirmation.id);
  await server.db.prepare('UPDATE email_outbox SET attempts = ? WHERE id = ?').run(outbox.MAX_ATTEMPTS - 1, confirmation.id);

  const failing = { 'request.customer': async () => ({ sent: false, reason: 'unconfigured' }) };
  assert.equal(await outbox.processEmail(confirmation.id, failing), 'failed');
  const r = await row(confirmation.id);
  assert.equal(r.status, 'failed');
  assert.equal(r.attempts, outbox.MAX_ATTEMPTS);
  assert.equal(await outbox.processEmail(confirmation.id, failing), 'skipped');
});

test('outbox: two workers at the same moment send an email only once (lease)', async () => {
  const order = await placeOrder(tokenA, EMAIL_A, 'confirmed');
  const { returnRequest } = await (await requestCancellation(tokenA, order.orderNumber)).json();
  const [alertRow] = await rowsFor(`request:${returnRequest.id}:admin:`);
  await settleAndReset(alertRow.id);

  let calls = 0;
  const slow = { 'request.admin': async () => { calls += 1; await new Promise((resolve) => setTimeout(resolve, 150)); return { sent: true }; } };
  const results = await Promise.all([outbox.processEmail(alertRow.id, slow), outbox.processEmail(alertRow.id, slow)]);
  assert.equal(calls, 1);
  assert.deepEqual(results.sort(), ['sent', 'skipped']);
});

test('a new review waiting for approval queues an alert for the store', async () => {
  await placeOrder(tokenB, EMAIL_B, 'confirmed'); // a verified purchase
  const res = await fetch(`${BASE}/api/reviews`, json('POST', { productId: PRODUCT_ID, rating: 4, body: 'Great fabric, runs a little small.' }, tokenB));
  assert.equal(res.status, 201);
  const { review } = await res.json();
  const rows = await rowsFor(`review:${review.id}:admin:`);
  assert.deepEqual(rows.map((r) => r.recipient).sort(), ALERTS);
  const payload = JSON.parse(rows[0].payload);
  assert.equal(payload.productName, 'Test Request Product');
  assert.equal(payload.rating, 4);
  assert.equal(payload.email, EMAIL_B);
});
