// The emails about customer actions (server/mailer.mjs): the store alert and
// the customer confirmation for return/cancellation requests, the review
// alert, the payment-problem alert, and where alerts go (ADMIN_NOTIFY_EMAILS).
// Pure template checks — nothing is sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';

const ENV_KEYS = ['GMAIL_USER', 'GMAIL_SERVICE_ACCOUNT_KEY', 'ZEPTOMAIL_TOKEN', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM', 'MAIL_FROM', 'ADMIN_NOTIFY_EMAILS', 'ADMIN_EMAIL', 'ORDERS_EMAIL', 'SUPPORT_EMAIL', 'PUBLIC_URL'];

// mailer.mjs reads its settings once at import, so each case gets a fresh copy.
async function freshMailer(env) {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  try {
    return await import(`../../server/mailer.mjs?t=${Date.now()}-${Math.random()}`);
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

const mailer = await freshMailer({ PUBLIC_URL: 'https://shop.example' });

const cancellation = {
  to: 'alerts@example.com',
  type: 'cancellation',
  orderNumber: 'UP-2026-ABCD1234',
  orderStatus: 'confirmed',
  orderPlacedAt: '2026-11-30T08:00:00.000Z',
  requestedAt: '2026-11-30T10:00:00.000Z',
  paymentMethod: 'card',
  paymentStatus: 'paid',
  paymentProvider: 'arca',
  providerTransactionId: '2ea0cc6b-c622-4a93-ac67-16f6bb0b011e',
  total: 80,
  items: [{ name: 'Phoenix Tee', color: 'Black', size: 'M', quantity: 1, lineTotal: 80 }],
  reason: 'Wrong size <script>alert(1)</script>',
  customer: { firstName: 'Ani\r\nBcc: evil@example.com', lastName: 'Petrosyan', email: 'ani@example.com', phone: '+374 99 000000' },
};

test('store alert for a paid card cancellation: one-line subject, refund reference, 24-hour rule, escaped HTML', () => {
  const email = mailer.buildRequestAdminAlertEmail(cancellation);
  assert.doesNotMatch(email.subject, /[\r\n]/, 'customer text can never add email headers');
  assert.match(email.subject, /^Cancellation request #UP-2026-ABCD1234 — Ani/);
  assert.match(email.text, /Asked 2 h after the order was placed — within the free 24-hour cancellation window/);
  assert.match(email.text, /ArCa \(card\) reference \(for the refund\): 2ea0cc6b-c622-4a93-ac67-16f6bb0b011e/);
  assert.match(email.text, /Refund the payment in the ArCa bank portal/);
  assert.match(email.text, /Review it: https:\/\/shop\.example\/admin\/returns/);
  assert.match(email.text, /1× Phoenix Tee \(Black \/ M\)/);
  assert.ok(!email.html.includes('<script>alert(1)</script>'));
  assert.match(email.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(email.html, /https:\/\/shop\.example\/admin\/returns/);
});

test('after 24 hours the alert says the cancellation needs approval; an unpaid order needs no refund', () => {
  const email = mailer.buildRequestAdminAlertEmail({ ...cancellation, requestedAt: '2026-12-02T10:00:00.000Z', paymentStatus: 'not_charged', providerTransactionId: null });
  assert.match(email.text, /after 24 hours, so under the Cancellation Policy it needs your approval/);
  assert.match(email.text, /Nothing has been charged for this order/);
  assert.doesNotMatch(email.text, /reference \(for the refund\)/);
});

test('return alert: items to return and the return steps', () => {
  const email = mailer.buildRequestAdminAlertEmail({ ...cancellation, type: 'return', orderStatus: 'delivered', reason: '' });
  assert.match(email.subject, /^Return request #UP-2026-ABCD1234/);
  assert.match(email.text, /Items to return:/);
  assert.match(email.text, /\(no reason given\)/);
  assert.match(email.text, /customer was told not to send anything before that/);
  assert.doesNotMatch(email.text, /24-hour/);
});

test('customer confirmation of a paid cancellation follows the Cancellation Policy', () => {
  const email = mailer.buildRequestReceivedEmail({ to: 'ani@example.com', type: 'cancellation', firstName: 'Ani', orderNumber: 'UP-2026-ABCD1234', paid: true, items: cancellation.items, reason: 'Wrong size' });
  assert.equal(email.subject, 'We received your cancellation request — order #UP-2026-ABCD1234');
  assert.match(email.text, /^Hi Ani,/);
  assert.match(email.text, /final only once we confirm it/);
  assert.match(email.text, /within 24 hours of being placed/);
  assert.match(email.text, /normally within 3 business days/);
  assert.match(email.html, /https:\/\/shop\.example\/account/);
});

test('customer confirmation of a return asks them not to send anything yet', () => {
  const email = mailer.buildRequestReceivedEmail({ type: 'return', firstName: '', orderNumber: 'UP-2026-ABCD1234', items: cancellation.items });
  assert.equal(email.subject, 'We received your return request — order #UP-2026-ABCD1234');
  assert.match(email.text, /^Hi there,/);
  assert.match(email.text, /Please don't send anything back before that/);
  assert.doesNotMatch(email.text, /Your note/);
});

test('review alert: product, stars, escaped review text, link to the admin reviews page', () => {
  const email = mailer.buildReviewAdminAlertEmail({ productName: 'Phoenix Tee', rating: 4, body: 'Love it <img src=x onerror=alert(1)>', author: 'Ani P.', email: 'ani@example.com', photos: 2 });
  assert.equal(email.subject, 'New review to approve — Phoenix Tee — ★★★★☆');
  assert.ok(!email.html.includes('<img src=x'));
  assert.match(email.html, /https:\/\/shop\.example\/admin\/reviews/);
  assert.match(email.text, /Photos: 2/);
});

test('payment problem alert: what was charged vs expected, and what to do', () => {
  const email = mailer.buildPaymentProblemAlertEmail({ provider: 'arca', problem: 'amount-mismatch', reference: '123456789012', providerTransactionId: 'abc-123', charged: 5, expected: 31200, customer: { firstName: 'Ani', email: 'ani@example.com' } });
  assert.match(email.subject, /^ACTION NEEDED: ArCa \(card\) payment without an order — 123456789012$/);
  assert.match(email.text, /Charged: 5 AMD/);
  assert.match(email.text, /Expected: 31,200 AMD/);
  assert.match(email.text, /Find the payment in the ArCa bank portal/);
  assert.doesNotMatch(email.text, /keeps retrying/);
  const retrying = mailer.buildPaymentProblemAlertEmail({ provider: 'arca', problem: 'order-not-created', reference: '1', charged: 100, retrying: true });
  assert.match(retrying.text, /keeps retrying for about 3 hours/);
  assert.doesNotMatch(retrying.text, /Expected:/);
});

test('ADMIN_NOTIFY_EMAILS: a cleaned list (trimmed, lower-cased, no duplicates or junk); otherwise the old address', async () => {
  const configured = await freshMailer({ ADMIN_NOTIFY_EMAILS: ' Boss@Example.com, ops@example.com;boss@example.com, not-an-email ', ADMIN_EMAIL: 'admin@example.com' });
  assert.deepEqual(configured.getAdminAlertRecipients(), ['boss@example.com', 'ops@example.com']);
  const fallback = await freshMailer({ ADMIN_EMAIL: 'admin@example.com' });
  assert.deepEqual(fallback.getAdminAlertRecipients(), ['admin@example.com']);
  assert.deepEqual(fallback.getAdminAlertRecipients(['support@example.com']), ['support@example.com']);
});

test('startup check warns when alerts would go to the Gmail mailbox that sends them (Gmail files those under Sent)', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = JSON.stringify({ client_email: 'mail@test.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  const self = await freshMailer({ GMAIL_USER: 'info@example.com', GMAIL_SERVICE_ACCOUNT_KEY: key, ADMIN_NOTIFY_EMAILS: 'info@example.com' });
  const warning = self.describeAdminAlerts();
  assert.equal(warning.status, 'warning');
  assert.match(warning.message, /only under Sent/);
  const other = await freshMailer({ GMAIL_USER: 'info@example.com', GMAIL_SERVICE_ACCOUNT_KEY: key, ADMIN_NOTIFY_EMAILS: 'owner@example.com' });
  assert.equal(other.describeAdminAlerts().status, 'configured');
});
