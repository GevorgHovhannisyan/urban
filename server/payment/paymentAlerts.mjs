// "A customer paid but no order exists" — the one situation the store must
// hear about right away (the money is taken, the customer is waiting).
// Used by arcaService.mjs and idramService.mjs.
//
// Queued through the email outbox (server/notifications.mjs) with ONE alert
// per payment and problem (dedupe key), however often the reconciliation
// sweep re-checks the same payment. Never throws: a problem with alerting
// must never change the payment flow itself.
import { run } from '../db.mjs';
import { getAdminAlertRecipients } from '../mailer.mjs';
import { queueEmail, sendSoon } from '../notifications.mjs';

// problem: 'order-not-created' | 'amount-mismatch'. charged/expected in AMD.
export async function alertPaymentProblem({ provider, reference, providerTransactionId, problem, charged, expected, customer, error, retrying = false }) {
  try {
    const c = customer || {};
    const ids = [];
    for (const to of getAdminAlertRecipients()) {
      ids.push(await queueEmail({ run }, {
        kind: 'payment-problem.admin',
        dedupeKey: `payment-problem:${provider}:${reference}:${problem}:${to}`,
        payload: {
          to,
          provider,
          reference,
          providerTransactionId: providerTransactionId || null,
          problem,
          charged: charged ?? null,
          expected: expected ?? null,
          error: error ? String(error).slice(0, 500) : '',
          retrying: Boolean(retrying),
          customer: { firstName: c.firstName || '', lastName: c.lastName || '', email: c.email || '', phone: c.phone || '' },
        },
      }));
    }
    sendSoon(ids);
  } catch (alertError) {
    console.error(`[${provider}] could not queue the payment alert for ${reference}: ${alertError.message}`);
  }
}
