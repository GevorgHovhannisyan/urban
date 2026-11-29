// Review moderation, enforced by the server (not just the page):
//   - a new review is 'pending' and is NOT in the public list (so it is not
//     counted in the product's rating or review count, which are computed
//     from that list);
//   - it appears only after the admin publishes it (PATCH status=published);
//   - a customer editing their review sends it back to 'pending';
//   - hiding removes it from the public list again;
//   - the admin overview counts published and pending reviews separately;
//   - customers cannot publish their own review.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from '../helpers/test-server.mjs';

let server;
let BASE;
let adminToken;
let buyerToken;
let reviewId;

const PRODUCT_ID = '_test_moderation_product';
const EMAIL = 'qa-moderation-buyer@example.com';

async function registerAndVerify(email) {
  await fetch(`${BASE}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ firstName: 'QA', lastName: 'Moderation', email, password: 'TestPass123', country: 'Armenia' }),
  });
  const row = await server.db.prepare('SELECT id, verificationToken FROM customers WHERE email = ?').get(email);
  const res = await fetch(`${BASE}/api/auth/verify-code`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, code: row.verificationToken }),
  });
  return (await res.json()).token;
}

const admin = (path, init = {}) => fetch(`${BASE}/api/admin${path}`, {
  ...init, headers: { 'content-type': 'application/json', Authorization: `Bearer ${adminToken}` },
}).then(async (r) => ({ status: r.status, body: await r.json() }));

const publicReviews = () => fetch(`${BASE}/api/reviews?productId=${PRODUCT_ID}`).then((r) => r.json()).then((b) => b.reviews);

before(async () => {
  server = await startTestServer('review-moderation');
  BASE = server.baseUrl;
  await server.db.prepare(`
    INSERT INTO products (id, name, price, colors, sizes, images, stock, isNew)
    VALUES (?, 'Test Moderation Product', 100, '["Black"]', '["M"]', '[]', '{}', 0)
  `).run(PRODUCT_ID);
  adminToken = (await fetch(`${BASE}/api/admin/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
  }).then((r) => r.json())).token;

  // a confirmed, paid buyer of the product
  buyerToken = await registerAndVerify(EMAIL);
  const orderRes = await fetch(`${BASE}/api/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${buyerToken}` },
    body: JSON.stringify({
      customer: { firstName: 'QA', lastName: 'Moderation', email: EMAIL, phone: '123', country: 'Armenia', city: 'Yerevan', postalCode: '0001', address: '1 St' },
      items: [{ productId: PRODUCT_ID, size: 'M', color: 'Black', quantity: 1 }],
      paymentMethod: 'paypal',
      idempotencyKey: `qa-moderation-${Date.now()}`,
    }),
  });
  assert.equal(orderRes.status, 201);
  const order = await server.db.prepare('SELECT id FROM orders WHERE customerEmail = ? ORDER BY createdAt DESC LIMIT 1').get(EMAIL);
  const patched = await admin(`/orders/${order.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'confirmed', paymentStatus: 'paid' }) });
  assert.equal(patched.status, 200);
});

after(async () => {
  await server.db.prepare('DELETE FROM orders WHERE customerEmail = ?').run(EMAIL);
  await server.db.prepare('DELETE FROM reviews WHERE productId = ?').run(PRODUCT_ID);
  await server.db.prepare('DELETE FROM customers WHERE email = ?').run(EMAIL);
  await server.db.prepare('DELETE FROM products WHERE id = ?').run(PRODUCT_ID);
  await server.close();
});

test('a new review is pending and is not shown publicly (so not in rating/count)', async () => {
  const before = await admin('/overview');
  const res = await fetch(`${BASE}/api/reviews`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${buyerToken}` },
    body: JSON.stringify({ productId: PRODUCT_ID, rating: 2, body: 'Waiting for the admin to approve this.' }),
  });
  assert.equal(res.status, 201);
  const { review } = await res.json();
  reviewId = review.id;
  assert.equal(review.status, 'pending');
  assert.deepEqual(await publicReviews(), []);

  const row = await server.db.prepare('SELECT status FROM reviews WHERE id = ?').get(reviewId);
  assert.equal(row.status, 'pending');

  const after = await admin('/overview');
  assert.equal(after.body.reviewCount, before.body.reviewCount, 'published count unchanged');
  assert.equal(after.body.pendingReviewCount, before.body.pendingReviewCount + 1);

  // the author still sees their own review (marked pending) on the product page
  const elig = await fetch(`${BASE}/api/reviews/eligibility?productId=${PRODUCT_ID}`, { headers: { Authorization: `Bearer ${buyerToken}` } }).then((r) => r.json());
  assert.equal(elig.reason, 'already_reviewed');
  assert.equal(elig.review.status, 'pending');
});

test('the admin list shows the pending review first', async () => {
  const { status, body } = await admin('/reviews');
  assert.equal(status, 200);
  assert.equal(body.reviews[0].id, reviewId);
  assert.equal(body.reviews[0].status, 'pending');
});

test('a customer cannot publish their own review', async () => {
  const res = await fetch(`${BASE}/api/admin/reviews/${reviewId}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json', Authorization: `Bearer ${buyerToken}` },
    body: JSON.stringify({ status: 'published' }),
  });
  assert.ok([401, 403].includes(res.status), `expected 401/403, got ${res.status}`);
  assert.deepEqual(await publicReviews(), []);
});

test('after the admin publishes it, the review appears publicly and is counted', async () => {
  const before = await admin('/overview');
  const res = await admin(`/reviews/${reviewId}`, { method: 'PATCH', body: JSON.stringify({ status: 'published' }) });
  assert.equal(res.status, 200);
  const list = await publicReviews();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, reviewId);
  assert.equal(list[0].rating, 2);
  const after = await admin('/overview');
  assert.equal(after.body.reviewCount, before.body.reviewCount + 1);
  assert.equal(after.body.pendingReviewCount, before.body.pendingReviewCount - 1);
});

test('editing a published review sends it back for approval', async () => {
  const res = await fetch(`${BASE}/api/reviews/${reviewId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${buyerToken}` },
    body: JSON.stringify({ rating: 5, body: 'Changed my mind, this is now a different text.' }),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).review.status, 'pending');
  assert.deepEqual(await publicReviews(), []);
});

test('publishing again shows the edited text; hiding removes it', async () => {
  await admin(`/reviews/${reviewId}`, { method: 'PATCH', body: JSON.stringify({ status: 'published' }) });
  let list = await publicReviews();
  assert.equal(list.length, 1);
  assert.equal(list[0].rating, 5);
  assert.match(list[0].body, /different text/);

  const hidden = await admin(`/reviews/${reviewId}`, { method: 'PATCH', body: JSON.stringify({ status: 'hidden' }) });
  assert.equal(hidden.status, 200);
  list = await publicReviews();
  assert.deepEqual(list, []);
});

test('an unknown moderation status is rejected', async () => {
  const res = await admin(`/reviews/${reviewId}`, { method: 'PATCH', body: JSON.stringify({ status: 'approved-by-me' }) });
  assert.equal(res.status, 400);
});
