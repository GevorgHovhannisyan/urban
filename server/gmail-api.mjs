// Google Workspace (Gmail) sender — used by server/mailer.mjs when GMAIL_USER
// and GMAIL_SERVICE_ACCOUNT_KEY are set. Sends through the Gmail API over
// HTTPS (port 443), so it works on DigitalOcean, which blocks outgoing SMTP
// ports 465/587 (Gmail's SMTP server would not be reachable from there).
//
// Auth: a Google Cloud service account with domain-wide delegation for ONE
// scope, https://www.googleapis.com/auth/gmail.send (send only — it can't
// read anyone's mail). The service account signs a short JWT (RS256, with
// node:crypto — no extra dependency) asking to act as GMAIL_USER; Google
// answers with a 1-hour access token, cached here until it expires.
//
// The message itself (HTML + text, headers, encoding) is built by nodemailer
// exactly as for SMTP, then handed to Gmail as a raw RFC 822 message.
//
// Environment:
//   GMAIL_USER                — the Workspace mailbox mail is sent as, e.g.
//                               admin@urbanphoenix.am. From addresses such as
//                               support@ work when they are aliases of this
//                               mailbox ("Send mail as"); otherwise Gmail
//                               sends from GMAIL_USER itself.
//   GMAIL_SERVICE_ACCOUNT_KEY — path to the service account's JSON key file
//                               (keep it outside the app folder, e.g.
//                               /etc/urban-phoenix/google/mail-key.json), or
//                               the JSON itself on one line.
import fs from 'node:fs';
import { createSign } from 'node:crypto';
import nodemailer from 'nodemailer';

export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';

const base64url = (input) => Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// Accepts a file path or the JSON text. Throws a readable error (never
// including the key itself) when it can't be used.
export function loadServiceAccount(value) {
  const raw = String(value || '').trim();
  if (!raw) throw new Error('GMAIL_SERVICE_ACCOUNT_KEY is empty');
  let text = raw;
  if (!raw.startsWith('{')) {
    try {
      text = fs.readFileSync(raw, 'utf8');
    } catch (error) {
      throw new Error(`cannot read the key file ${raw} (${error.code || error.message})`);
    }
  }
  let key;
  try {
    key = JSON.parse(text);
  } catch {
    throw new Error('the service account key is not valid JSON');
  }
  if (!key.client_email || !key.private_key) {
    throw new Error('the JSON key has no client_email/private_key — download a "JSON" key for the service account');
  }
  return {
    clientEmail: key.client_email,
    clientId: key.client_id || '',
    // Keys pasted with literal "\n" sequences still work.
    privateKey: String(key.private_key).replace(/\\n/g, '\n'),
    tokenUrl: key.token_uri || DEFAULT_TOKEN_URL,
  };
}

// Google's token errors, explained for whoever reads the server log.
function tokenErrorHint(error, user, clientId) {
  if (error === 'unauthorized_client') {
    return `domain-wide delegation is missing: in admin.google.com → Security → API controls → Domain-wide delegation, add Client ID ${clientId || '(the service account Unique ID)'} with scope ${GMAIL_SCOPE}`;
  }
  if (error === 'invalid_grant') {
    return `Google refused to act as ${user} — check that GMAIL_USER is a real Workspace user (not an alias or group) and that the server clock is correct`;
  }
  return '';
}

export function createGmailSender({ user, serviceAccount, fetchImpl = fetch, sendUrl = SEND_URL }) {
  const sa = serviceAccount;
  const composer = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' });
  let cached = null; // { token, expiresAt }

  async function getAccessToken() {
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
    const now = Math.floor(Date.now() / 1000);
    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = base64url(JSON.stringify({ iss: sa.clientEmail, sub: user, scope: GMAIL_SCOPE, aud: sa.tokenUrl, iat: now, exp: now + 3600 }));
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${claims}`);
    const signature = base64url(signer.sign(sa.privateKey));

    const response = await fetchImpl(sa.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claims}.${signature}` }),
      signal: AbortSignal.timeout(15000),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload?.access_token) {
      const code = payload?.error || `HTTP ${response.status}`;
      const hint = tokenErrorHint(payload?.error, user, sa.clientId);
      throw new Error(`Google sign-in failed: ${code}${payload?.error_description ? ` (${payload.error_description})` : ''}${hint ? ` — ${hint}` : ''}`);
    }
    cached = { token: payload.access_token, expiresAt: Date.now() + (Number(payload.expires_in) || 3600) * 1000 };
    return cached.token;
  }

  // `mail` is the same object nodemailer's sendMail takes (from, to,
  // subject, html, text, replyTo, …). Resolves to { id, threadId }.
  async function send(mail) {
    const { message } = await composer.sendMail(mail);
    const token = await getAccessToken();
    const response = await fetchImpl(sendUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ raw: base64url(message) }),
      signal: AbortSignal.timeout(20000),
    });
    const payload = await response.json().catch(() => null);
    if (response.status === 401) cached = null; // token revoked/expired early — next send signs in again
    if (!response.ok) {
      const reason = payload?.error?.message || payload?.error?.status || 'send failed';
      const hint = response.status === 403 ? ' — is the Gmail API enabled in the Google Cloud project?' : '';
      throw new Error(`Gmail API ${response.status}: ${reason}${hint}`);
    }
    return { id: payload?.id || null, threadId: payload?.threadId || null };
  }

  return { send, getAccessToken, user };
}
