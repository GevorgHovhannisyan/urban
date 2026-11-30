// Email outbox — reliable emails for customer actions: return and
// cancellation requests (alert to the store + confirmation to the customer),
// new reviews waiting for approval, and payments that need attention.
//
// Best practices it follows:
//  1. Same transaction: an email is saved in `email_outbox` in the SAME
//     database transaction as the action itself (queueEmail(tx, …)), so a
//     saved request always has its emails queued and a failed request never
//     emails anyone.
//  2. Never in the customer's way: sending starts after the commit, outside
//     the customer's HTTP request (sendSoon), so a slow or failing mail
//     provider can't slow down or break the action.
//  3. Retries with backoff — 1, 5, 15, 60 minutes — then the row is marked
//     'failed' and logged loudly instead of being retried forever.
//  4. One email per event: every row has a dedupe key with a UNIQUE index
//     (e.g. "request:<id>:admin:<address>"), so a double click, a retry or a
//     background re-check can never send the same email twice.
//  5. Leases: a row is locked while it's being sent, so two workers never
//     send it twice; a lock left behind by a crash expires and is retried.
//  6. One row per recipient, so a failure for one address is retried
//     without re-sending to the others.
//  7. Retention: sent rows are deleted after 30 days, failed ones after 90 —
//     the queue keeps customer contact details only as long as needed.
//
// server.mjs runs processDueEmails() every minute (retries, and anything
// queued before a restart).
import { randomUUID } from 'node:crypto';
import { all, get, run, toJson, fromJson } from './db.mjs';
import {
  sendRequestAdminAlert,
  sendRequestReceivedEmail,
  sendReviewAdminAlert,
  sendPaymentProblemAlert,
} from './mailer.mjs';

export const MAX_ATTEMPTS = 5;
const RETRY_MINUTES = [1, 5, 15, 60];
const LEASE_SECONDS = 120;

const SENDERS = {
  'request.admin': sendRequestAdminAlert,
  'request.customer': sendRequestReceivedEmail,
  'review.admin': sendReviewAdminAlert,
  'payment-problem.admin': sendPaymentProblemAlert,
};

// Saves one email. `db` is withTransaction's helpers — pass the caller's
// transaction so the email is committed together with the action — or the
// plain db module ({ run }) when there is no transaction. Returns the new row
// id, or null when this event's email was already queued (dedupe).
export async function queueEmail(db, { kind, dedupeKey, payload }) {
  if (!SENDERS[kind]) throw new Error(`Unknown email kind: ${kind}`);
  const id = randomUUID();
  const result = await db.run(
    'INSERT IGNORE INTO email_outbox (id, dedupeKey, kind, recipient, payload) VALUES (?, ?, ?, ?, ?)',
    [id, String(dedupeKey).slice(0, 191), kind, String(payload?.to || '').slice(0, 255), toJson(payload)],
  );
  return result.changes ? id : null;
}

// Starts sending right after the current request finishes, without making
// the customer wait. Whatever isn't sent now is picked up by the sweep.
export function sendSoon(ids) {
  const list = (ids || []).filter(Boolean);
  if (!list.length) return;
  setImmediate(() => {
    for (const id of list) {
      processEmail(id).catch((error) => console.error(`[outbox] email ${id}: ${error.message}`));
    }
  });
}

// Sends one queued email if it's due and not locked by another worker.
// Returns 'sent' | 'retry' | 'failed' | 'skipped'.
export async function processEmail(id, senders = SENDERS) {
  const lease = await run(
    `UPDATE email_outbox
        SET attempts = attempts + 1, lockedUntil = NOW() + INTERVAL ${LEASE_SECONDS} SECOND
      WHERE id = ? AND status = 'pending' AND nextAttemptAt <= NOW()
        AND (lockedUntil IS NULL OR lockedUntil < NOW())`,
    [id],
  );
  if (!lease.changes) return 'skipped';
  const row = await get('SELECT * FROM email_outbox WHERE id = ?', [id]);

  let result;
  try {
    const send = senders[row.kind];
    if (!send) throw new Error(`no sender for ${row.kind}`);
    result = await send(fromJson(row.payload, {}));
  } catch (error) {
    result = { sent: false, error: error.message };
  }

  if (result?.sent) {
    await run("UPDATE email_outbox SET status = 'sent', sentAt = NOW(), lockedUntil = NULL, lastError = NULL WHERE id = ?", [id]);
    return 'sent';
  }

  const error = String(result?.error || result?.reason || 'not sent').slice(0, 1000);
  const final = row.attempts >= MAX_ATTEMPTS;
  const waitMinutes = RETRY_MINUTES[Math.min(row.attempts, RETRY_MINUTES.length) - 1];
  await run(
    'UPDATE email_outbox SET status = ?, lastError = ?, lockedUntil = NULL, nextAttemptAt = NOW() + INTERVAL ? MINUTE WHERE id = ?',
    [final ? 'failed' : 'pending', error, waitMinutes, id],
  );
  if (final) {
    console.error(`[outbox] ${row.kind} (${row.dedupeKey}) to ${row.recipient} FAILED after ${row.attempts} attempts — giving up: ${error}`);
  } else {
    console.warn(`[outbox] ${row.kind} (${row.dedupeKey}) to ${row.recipient} not sent (attempt ${row.attempts}/${MAX_ATTEMPTS}), retrying in ${waitMinutes} min: ${error}`);
  }
  return final ? 'failed' : 'retry';
}

// Sends everything that is due: retries, emails whose lock expired after a
// crash, and anything queued while the server was restarting.
export async function processDueEmails({ limit = 25, senders = SENDERS } = {}) {
  const rows = await all(
    `SELECT id FROM email_outbox
      WHERE status = 'pending' AND nextAttemptAt <= NOW()
        AND (lockedUntil IS NULL OR lockedUntil < NOW())
      ORDER BY nextAttemptAt
      LIMIT ${Math.max(1, Math.min(200, Math.floor(Number(limit) || 25)))}`,
  );
  const counts = { sent: 0, retry: 0, failed: 0, skipped: 0 };
  for (const { id } of rows) {
    try {
      counts[await processEmail(id, senders)] += 1;
    } catch (error) {
      console.error(`[outbox] email ${id}: ${error.message}`);
    }
  }
  return counts;
}

export async function purgeOldEmails() {
  await run("DELETE FROM email_outbox WHERE status = 'sent' AND sentAt < NOW() - INTERVAL 30 DAY");
  await run("DELETE FROM email_outbox WHERE status = 'failed' AND createdAt < NOW() - INTERVAL 90 DAY");
}
