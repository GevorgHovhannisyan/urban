// Unit tests for the Gmail API sender (server/gmail-api.mjs) and for
// mailer.mjs picking it when GMAIL_USER + GMAIL_SERVICE_ACCOUNT_KEY are set.
// Google is never contacted: a fake fetch plays the token and send endpoints,
// and a throwaway RSA key stands in for the service account key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { createGmailSender, loadServiceAccount, GMAIL_SCOPE } from '../../server/gmail-api.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KEY_JSON = JSON.stringify({
  type: 'service_account',
  client_email: 'website-mail@urban-test.iam.gserviceaccount.com',
  client_id: '123456789012345678901',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  token_uri: 'https://oauth2.googleapis.com/token',
});

const fromB64url = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

function fakeGoogle({ tokenError = null, sendStatus = 200 } = {}) {
  const calls = { token: [], send: [] };
  const fetchImpl = async (url, init) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      const params = new URLSearchParams(String(init.body));
      calls.token.push(params);
      if (tokenError) return new Response(JSON.stringify({ error: tokenError, error_description: 'Client is unauthorized' }), { status: 401 });
      return new Response(JSON.stringify({ access_token: `tok-${calls.token.length}`, expires_in: 3599 }), { status: 200 });
    }
    calls.send.push({ url, init, body: JSON.parse(init.body) });
    if (sendStatus !== 200) return new Response(JSON.stringify({ error: { message: 'Gmail API has not been used in project' } }), { status: sendStatus });
    return new Response(JSON.stringify({ id: `msg-${calls.send.length}`, threadId: 't1' }), { status: 200 });
  };
  return { calls, fetchImpl };
}

const mail = {
  from: 'Urban Phoenix Orders <orders@urbanphoenix.am>',
  to: 'Customer <customer@example.com>',
  replyTo: 'support@urbanphoenix.am',
  subject: 'Your order UP-2026-TEST',
  html: '<p>Hello</p>',
  text: 'Hello',
};

test('loadServiceAccount reads the JSON text or a file path and refuses a bad key', () => {
  const fromText = loadServiceAccount(KEY_JSON);
  assert.equal(fromText.clientEmail, 'website-mail@urban-test.iam.gserviceaccount.com');
  const file = path.join(os.tmpdir(), `gmail-key-${process.pid}.json`);
  fs.writeFileSync(file, KEY_JSON);
  try {
    assert.equal(loadServiceAccount(file).clientId, '123456789012345678901');
  } finally {
    fs.unlinkSync(file);
  }
  assert.throws(() => loadServiceAccount('/no/such/key.json'), /cannot read the key file/);
  assert.throws(() => loadServiceAccount('{"type":"service_account"}'), /no client_email\/private_key/);
});

test('signs a valid RS256 JWT for the gmail.send scope, acting as GMAIL_USER, and sends the raw message', async () => {
  const google = fakeGoogle();
  const sender = createGmailSender({ user: 'admin@urbanphoenix.am', serviceAccount: loadServiceAccount(KEY_JSON), fetchImpl: google.fetchImpl });

  const result = await sender.send(mail);
  assert.deepEqual(result, { id: 'msg-1', threadId: 't1' });

  const params = google.calls.token[0];
  assert.equal(params.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  const [header, claims, signature] = params.get('assertion').split('.');
  const payload = JSON.parse(fromB64url(claims).toString());
  assert.equal(payload.iss, 'website-mail@urban-test.iam.gserviceaccount.com');
  assert.equal(payload.sub, 'admin@urbanphoenix.am');
  assert.equal(payload.scope, GMAIL_SCOPE);
  assert.equal(payload.aud, 'https://oauth2.googleapis.com/token');
  assert.equal(payload.exp - payload.iat, 3600);
  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${header}.${claims}`);
  assert.ok(verifier.verify(publicKey, fromB64url(signature)), 'JWT signature verifies with the service account public key');

  const send = google.calls.send[0];
  assert.equal(send.url, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
  assert.equal(send.init.headers.authorization, 'Bearer tok-1');
  const raw = fromB64url(send.body.raw).toString();
  assert.match(raw, /^From: Urban Phoenix Orders <orders@urbanphoenix\.am>\r$/m);
  assert.match(raw, /^To: Customer <customer@example\.com>\r$/m);
  assert.match(raw, /^Reply-To: support@urbanphoenix\.am\r$/m);
  assert.match(raw, /^Subject: Your order UP-2026-TEST\r$/m);
  assert.match(raw, /text\/html/);
});

test('reuses the access token for later sends instead of signing in every time', async () => {
  const google = fakeGoogle();
  const sender = createGmailSender({ user: 'admin@urbanphoenix.am', serviceAccount: loadServiceAccount(KEY_JSON), fetchImpl: google.fetchImpl });
  await sender.send(mail);
  await sender.send(mail);
  assert.equal(google.calls.token.length, 1);
  assert.equal(google.calls.send.length, 2);
});

test('a missing domain-wide delegation is explained in the error', async () => {
  const google = fakeGoogle({ tokenError: 'unauthorized_client' });
  const sender = createGmailSender({ user: 'admin@urbanphoenix.am', serviceAccount: loadServiceAccount(KEY_JSON), fetchImpl: google.fetchImpl });
  await assert.rejects(sender.send(mail), /domain-wide delegation is missing.*123456789012345678901.*gmail\.send/);
  assert.equal(google.calls.send.length, 0);
});

test('a Gmail API refusal is reported with its reason', async () => {
  const google = fakeGoogle({ sendStatus: 403 });
  const sender = createGmailSender({ user: 'admin@urbanphoenix.am', serviceAccount: loadServiceAccount(KEY_JSON), fetchImpl: google.fetchImpl });
  await assert.rejects(sender.send(mail), /Gmail API 403: Gmail API has not been used in project.*enabled/);
});

async function freshMailer(env) {
  const keys = ['GMAIL_USER', 'GMAIL_SERVICE_ACCOUNT_KEY', 'ZEPTOMAIL_TOKEN', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM', 'MAIL_FROM', 'ORDERS_EMAIL', 'SUPPORT_EMAIL'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, env);
  try {
    return await import(`../../server/mailer.mjs?t=${Date.now()}-${Math.random()}`);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test('mailer uses the Gmail API (ahead of ZeptoMail/SMTP) when GMAIL_USER + key are set', async () => {
  const mailer = await freshMailer({
    GMAIL_USER: 'admin@urbanphoenix.am',
    GMAIL_SERVICE_ACCOUNT_KEY: KEY_JSON,
    ZEPTOMAIL_TOKEN: 'zepto-token',
    SMTP_HOST: 'smtp.zoho.eu', SMTP_PORT: '465', SMTP_USER: 'admin@urbanphoenix.am', SMTP_PASS: 'secret',
  });
  const config = mailer.describeSmtpConfig();
  assert.equal(config.status, 'configured');
  assert.match(config.message, /Gmail API .* as admin@urbanphoenix\.am/);
  assert.ok(!config.message.includes('PRIVATE KEY'));
  assert.equal(mailer.EMAIL_SENDERS.orders.email, 'admin@urbanphoenix.am', 'orders mail falls back to the Gmail mailbox');
});

test('a broken Gmail key is reported, never silently ignored', async () => {
  const mailer = await freshMailer({ GMAIL_USER: 'admin@urbanphoenix.am', GMAIL_SERVICE_ACCOUNT_KEY: '/no/such/key.json' });
  const config = mailer.describeSmtpConfig();
  assert.equal(config.status, 'partial');
  assert.match(config.message, /cannot read the key file/);
  const check = await mailer.verifySmtpConnection();
  assert.equal(check.ok, false);
});
