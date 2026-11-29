// Review photos: backend validation + privacy.
//   - valid JPEG/PNG/WEBP photos are accepted (max 4, max 8 MB each) and re-encoded
//     (metadata such as GPS location removed);
//   - wrong formats, files that only pretend to be images, oversized files and
//     too many files are rejected with 400;
//   - before the review is published, its photos are visible only to the admin
//     and to the author — the public (and other customers) get 404;
//   - after Publish they are public; editing/deleting cleans up the files.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { startTestServer } from '../helpers/test-server.mjs';

let server;
let BASE;
let adminToken;
let buyerToken;
let otherToken;
let review;

const PRODUCT_ID = '_test_review_photos_product';
const EMAIL = 'qa-photos-buyer@example.com';
const EMAIL_OTHER = 'qa-photos-other@example.com';
const PHOTOS_DIR = path.join(process.cwd(), 'data', 'review-photos');

async function registerAndVerify(email) {
  await fetch(`${BASE}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ firstName: 'QA', lastName: 'Photos', email, password: 'TestPass123', country: 'Armenia' }),
  });
  const row = await server.db.prepare('SELECT verificationToken FROM customers WHERE email = ?').get(email);
  const res = await fetch(`${BASE}/api/auth/verify-code`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, code: row.verificationToken }),
  });
  return (await res.json()).token;
}

const image = (format, w = 640, h = 480) => sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 80, b: 30 } } })
  .toFormat(format).toBuffer();

function form(fields, files = []) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, typeof v === 'string' ? v : JSON.stringify(v));
  for (const f of files) fd.append('photos', new Blob([f.data], { type: f.type }), f.name);
  return fd;
}
const send = (method, url, token, body) => fetch(`${BASE}${url}`, {
  method, body, headers: token ? { Authorization: `Bearer ${token}` } : {},
}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const getPhoto = (url, token) => fetch(`${BASE}${url}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
const admin = (p, init = {}) => fetch(`${BASE}/api/admin${p}`, {
  ...init, headers: { 'content-type': 'application/json', Authorization: `Bearer ${adminToken}` },
}).then(async (r) => ({ status: r.status, body: await r.json() }));

before(async () => {
  server = await startTestServer('review-photos');
  BASE = server.baseUrl;
  await server.db.prepare(`
    INSERT INTO products (id, name, price, colors, sizes, images, stock, isNew)
    VALUES (?, 'Test Photos Product', 100, '["Black"]', '["M"]', '[]', '{}', 0)
  `).run(PRODUCT_ID);
  adminToken = (await fetch(`${BASE}/api/admin/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
  }).then((r) => r.json())).token;
  buyerToken = await registerAndVerify(EMAIL);
  otherToken = await registerAndVerify(EMAIL_OTHER);
  const res = await fetch(`${BASE}/api/orders`, {
    method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${buyerToken}` },
    body: JSON.stringify({
      customer: { firstName: 'QA', lastName: 'Photos', email: EMAIL, phone: '123', country: 'Armenia', city: 'Yerevan', postalCode: '0001', address: '1 St' },
      items: [{ productId: PRODUCT_ID, size: 'M', color: 'Black', quantity: 1 }],
      paymentMethod: 'paypal', idempotencyKey: `qa-photos-${Date.now()}`,
    }),
  });
  assert.equal(res.status, 201);
  const order = await server.db.prepare('SELECT id FROM orders WHERE customerEmail = ? ORDER BY createdAt DESC LIMIT 1').get(EMAIL);
  assert.equal((await admin(`/orders/${order.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'confirmed', paymentStatus: 'paid' }) })).status, 200);
});

after(async () => {
  const rows = await server.db.prepare('SELECT photos FROM reviews WHERE productId = ?').all(PRODUCT_ID);
  for (const r of rows) for (const p of JSON.parse(r.photos || '[]')) fs.rmSync(path.join(PHOTOS_DIR, p.file), { force: true });
  await server.db.prepare('DELETE FROM reviews WHERE productId = ?').run(PRODUCT_ID);
  await server.db.prepare('DELETE FROM orders WHERE customerEmail = ?').run(EMAIL);
  await server.db.prepare('DELETE FROM customers WHERE email IN (?, ?)').run(EMAIL, EMAIL_OTHER);
  await server.db.prepare('DELETE FROM products WHERE id = ?').run(PRODUCT_ID);
  await server.close();
});

const fields = { productId: PRODUCT_ID, rating: '5', body: 'Lovely hoodie, photos attached below.' };

test('rejects a file that only pretends to be a JPEG', async () => {
  const fake = Buffer.from('<html><script>alert(1)</script></html>');
  const r = await send('POST', '/api/reviews', buyerToken, form(fields, [{ data: fake, type: 'image/jpeg', name: 'x.jpg' }]));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /JPEG, PNG or WEBP/);
});

test('rejects formats other than JPEG/PNG/WEBP (e.g. GIF)', async () => {
  const r = await send('POST', '/api/reviews', buyerToken, form(fields, [{ data: await image('gif'), type: 'image/gif', name: 'x.gif' }]));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /JPEG, PNG or WEBP/);
});

test('rejects a corrupt image with a valid signature', async () => {
  const corrupt = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
  const r = await send('POST', '/api/reviews', buyerToken, form(fields, [{ data: corrupt, type: 'image/jpeg', name: 'x.jpg' }]));
  assert.equal(r.status, 400);
});

test('rejects files over 8 MB', async () => {
  const big = Buffer.concat([await image('jpeg'), Buffer.alloc(8 * 1024 * 1024 + 10)]);
  const r = await send('POST', '/api/reviews', buyerToken, form(fields, [{ data: big, type: 'image/jpeg', name: 'big.jpg' }]));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /8 MB/);
});

test('rejects more than 4 photos', async () => {
  const jpg = await image('jpeg');
  const files = Array.from({ length: 5 }, (_, i) => ({ data: jpg, type: 'image/jpeg', name: `p${i}.jpg` }));
  const r = await send('POST', '/api/reviews', buyerToken, form(fields, files));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /up to 4/);
  const count = await server.db.prepare('SELECT COUNT(*) AS c FROM reviews WHERE productId = ?').get(PRODUCT_ID);
  assert.equal(Number(count.c), 0, 'no review was created by any rejected request');
});

test('accepts JPEG + PNG + WEBP, re-encodes them, review starts pending', async () => {
  const withGps = await sharp(await image('jpeg', 2400, 1800)).withExif({ IFD0: { Copyright: 'qa' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '40/1 10/1 0/1' } }).jpeg().toBuffer();
  const files = [
    { data: withGps, type: 'image/jpeg', name: 'a.jpg' },
    { data: await image('png'), type: 'image/png', name: 'b.png' },
    { data: await image('webp'), type: 'image/webp', name: 'c.webp' },
  ];
  const r = await send('POST', '/api/reviews', buyerToken, form(fields, files));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  review = r.body.review;
  assert.equal(review.status, 'pending');
  assert.equal(review.photos.length, 3);
  const stored = fs.readFileSync(path.join(PHOTOS_DIR, review.photos[0].id));
  const meta = await sharp(stored).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.ok(Math.max(meta.width, meta.height) <= 1600, 'resized to max 1600 px');
  assert.equal(meta.exif, undefined, 'metadata (incl. GPS) removed');
});

test('before Publish: photos hidden from the public and other customers, visible to admin and author', async () => {
  const url = review.photos[0].url;
  assert.equal((await getPhoto(url)).status, 404);
  assert.equal((await getPhoto(url, otherToken)).status, 404);
  const mine = await getPhoto(url, buyerToken);
  assert.equal(mine.status, 200);
  assert.equal(mine.headers.get('content-type'), 'image/jpeg');
  assert.match(mine.headers.get('cache-control'), /no-store/);
  assert.equal((await getPhoto(url, adminToken)).status, 200);
  const pub = await fetch(`${BASE}/api/reviews?productId=${PRODUCT_ID}`).then((x) => x.json());
  assert.deepEqual(pub.reviews, []);
  const list = await admin('/reviews');
  assert.equal(list.body.reviews.find((x) => x.id === review.id).photos.length, 3, 'admin list includes photos');
});

test('after Publish: review and photos are public', async () => {
  assert.equal((await admin(`/reviews/${review.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'published' }) })).status, 200);
  const pub = await fetch(`${BASE}/api/reviews?productId=${PRODUCT_ID}`).then((x) => x.json());
  assert.equal(pub.reviews[0].photos.length, 3);
  const res = await getPhoto(pub.reviews[0].photos[1].url);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control'), /public/);
});

test('editing (remove some photos, add one) goes back to pending and deletes removed files', async () => {
  const keep = [review.photos[0].id];
  const removed = review.photos.slice(1).map((p) => p.id);
  const r = await send('PUT', `/api/reviews/${review.id}`, buyerToken,
    form({ rating: '4', body: 'Updated review with a new photo.', keepPhotos: keep }, [{ data: await image('jpeg'), type: 'image/jpeg', name: 'new.jpg' }]));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.review.status, 'pending');
  assert.equal(r.body.review.photos.length, 2);
  assert.equal(r.body.review.photos[0].id, keep[0]);
  for (const f of removed) assert.equal(fs.existsSync(path.join(PHOTOS_DIR, f)), false, 'removed photo file deleted');
  assert.equal((await getPhoto(r.body.review.photos[0].url)).status, 404, 'hidden again until re-published');
  review = r.body.review;
});

test('editing cannot exceed 4 photos in total', async () => {
  const jpg = await image('jpeg');
  const r = await send('PUT', `/api/reviews/${review.id}`, buyerToken,
    form({ rating: '4', body: 'Trying to add too many photos.' }, [1, 2, 3].map((i) => ({ data: jpg, type: 'image/jpeg', name: `n${i}.jpg` }))));
  assert.equal(r.status, 400);
});

test('deleting the review deletes its photo files', async () => {
  const files = review.photos.map((p) => p.id);
  assert.equal((await send('DELETE', `/api/reviews/${review.id}`, buyerToken)).status, 200);
  for (const f of files) assert.equal(fs.existsSync(path.join(PHOTOS_DIR, f)), false);
});

test('anonymous visitors cannot upload', async () => {
  const r = await send('POST', '/api/reviews', null, form(fields, [{ data: await image('jpeg'), type: 'image/jpeg', name: 'a.jpg' }]));
  assert.equal(r.status, 401);
});
