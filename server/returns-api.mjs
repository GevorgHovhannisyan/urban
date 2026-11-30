import { randomUUID } from 'node:crypto';
import { all, get, run, toJson, fromJson, withTransaction } from './db.mjs';
import { RETURN_WINDOW_DAYS, isReturnWindowOpen, isCancellable } from '../src/data/returnPolicy.js';
import { revokePointsForReturnedItems } from './loyalty.mjs';
import { getAdminAlertRecipients } from './mailer.mjs';
import { queueEmail, sendSoon } from './notifications.mjs';

const clean = (value, max = 200) => String(value ?? '').trim().slice(0, max);
const ALLOWED_STATUSES = new Set(['requested', 'approved', 'rejected', 'refunded']);

function serialize(row) {
  if (!row) return null;
  return {
    id: row.id,
    // 'return' (items after delivery) or 'cancellation' (whole order, before shipping)
    type: row.type || 'return',
    orderId: row.orderId,
    orderNumber: row.orderNumber,
    customerEmail: row.customerEmail,
    items: fromJson(row.items, []),
    reason: row.reason,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function activeRequestError(type) {
  return type === 'cancellation'
    ? 'A cancellation request already exists for this order.'
    : 'A return request already exists for this order.';
}

// DB DATETIMEs are 'YYYY-MM-DD HH:MM:SS' in UTC (db.mjs dateStrings).
function dbTimeToIso(value) {
  const str = String(value || '');
  const date = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(str) ? `${str.replace(' ', 'T')}Z` : str);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// Everything the request emails show, copied from the order now — the
// email still makes sense if it's retried later or the order changes.
function requestEmailPayload(order, { type, items, reason }) {
  return {
    type,
    orderNumber: order.orderNumber,
    orderStatus: order.status,
    orderPlacedAt: dbTimeToIso(order.createdAt),
    requestedAt: new Date().toISOString(),
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    paymentProvider: order.paymentProvider || null,
    providerTransactionId: order.providerTransactionId || null,
    total: Number(order.total) || 0,
    items: items.map((item) => ({ name: item.name, color: item.color, size: item.size, quantity: item.quantity, lineTotal: item.lineTotal })),
    reason,
    customer: {
      firstName: order.customerFirstName || '',
      lastName: order.customerLastName || '',
      email: order.customerEmail || '',
      phone: order.customerPhone || '',
    },
  };
}

// Inside the request's own transaction: the alert to the store (one email
// per ADMIN_NOTIFY_EMAILS address) and the confirmation to the customer.
// Sent right after the commit by server/notifications.mjs, retried if needed.
async function queueRequestEmails(tx, requestId, order, details) {
  const payload = requestEmailPayload(order, details);
  const ids = [];
  for (const to of getAdminAlertRecipients()) {
    ids.push(await queueEmail(tx, { kind: 'request.admin', dedupeKey: `request:${requestId}:admin:${to}`, payload: { ...payload, to } }));
  }
  ids.push(await queueEmail(tx, {
    kind: 'request.customer',
    dedupeKey: `request:${requestId}:customer`,
    payload: {
      to: order.customerEmail,
      type: payload.type,
      firstName: payload.customer.firstName,
      orderNumber: payload.orderNumber,
      paid: order.paymentStatus === 'paid',
      items: payload.items,
      reason: payload.reason,
    },
  }));
  return ids;
}

async function saveRequest({ order, email, type, items, reason }) {
  const id = randomUUID();
  const emailIds = await withTransaction(async (tx) => {
    await tx.run(
      `INSERT INTO return_requests (id, orderId, orderNumber, customerEmail, items, reason, status, type)
       VALUES (?, ?, ?, ?, ?, ?, 'requested', ?)`,
      [id, order.id, order.orderNumber, email, toJson(items), reason, type]
    );
    return queueRequestEmails(tx, id, order, { type, items, reason });
  });
  sendSoon(emailIds);
  return get('SELECT * FROM return_requests WHERE id = ?', [id]);
}

export async function createReturnRequest(customerEmail, payload = {}) {
  const email = clean(customerEmail, 120).toLowerCase();
  const orderNumber = clean(payload.orderNumber, 40);
  if (!email || !orderNumber) return { status: 400, body: { error: 'Order number is required.' } };

  const order = await get('SELECT * FROM orders WHERE orderNumber = ? AND customerEmail = ?', [orderNumber, email]);
  if (!order) return { status: 404, body: { error: 'Order not found.' } };

  const deliveredOrConfirmed = ['confirmed', 'processing', 'shipped', 'delivered'].includes(order.status);
  if (!deliveredOrConfirmed) return { status: 400, body: { error: 'This order is not eligible for a return yet.' } };

  // 14 days from delivery (src/data/returnPolicy.js — same rule the account page uses).
  if (!isReturnWindowOpen(order)) {
    return { status: 400, body: { error: `The ${RETURN_WINDOW_DAYS}-day return window for this order has passed.` } };
  }

  const existing = await get("SELECT id, type FROM return_requests WHERE orderId = ? AND status != 'rejected'", [order.id]);
  if (existing) return { status: 409, body: { error: activeRequestError(existing.type) } };

  const orderItems = fromJson(order.items, []);
  const requestedItems = Array.isArray(payload.items) && payload.items.length > 0
    ? payload.items
        .map((item) => orderItems.find((oi) => oi.productId === item.productId && oi.size === item.size && oi.color === item.color))
        .filter(Boolean)
    : orderItems;
  if (requestedItems.length === 0) return { status: 400, body: { error: 'Select at least one item to return.' } };

  const row = await saveRequest({ order, email, type: 'return', items: requestedItems, reason: clean(payload.reason, 500) });
  return { status: 201, body: { returnRequest: serialize(row) } };
}

// Customer asks to cancel a whole order that hasn't been shipped yet. Like a
// return, it's a request: the store confirms it by cancelling the order in
// Admin → Orders (which emails the customer) and refunding the payment.
export async function createCancellationRequest(customerEmail, payload = {}) {
  const email = clean(customerEmail, 120).toLowerCase();
  const orderNumber = clean(payload.orderNumber, 40);
  if (!email || !orderNumber) return { status: 400, body: { error: 'Order number is required.' } };

  const order = await get('SELECT * FROM orders WHERE orderNumber = ? AND customerEmail = ?', [orderNumber, email]);
  if (!order) return { status: 404, body: { error: 'Order not found.' } };
  if (order.status === 'cancelled') return { status: 400, body: { error: 'This order is already cancelled.' } };
  if (!isCancellable(order)) {
    return { status: 400, body: { error: 'This order has already been shipped, so it can no longer be cancelled. You can request a return once it has been delivered.' } };
  }

  const existing = await get("SELECT id, type FROM return_requests WHERE orderId = ? AND status != 'rejected'", [order.id]);
  if (existing) return { status: 409, body: { error: activeRequestError(existing.type) } };

  const row = await saveRequest({ order, email, type: 'cancellation', items: fromJson(order.items, []), reason: clean(payload.reason, 500) });
  return { status: 201, body: { returnRequest: serialize(row) } };
}

export async function listMyReturnRequests(customerEmail) {
  const email = clean(customerEmail, 120).toLowerCase();
  const rows = await all('SELECT * FROM return_requests WHERE customerEmail = ? ORDER BY createdAt DESC', [email]);
  return rows.map(serialize);
}

export async function listAllReturnRequests() {
  const rows = await all('SELECT * FROM return_requests ORDER BY createdAt DESC');
  return rows.map(serialize);
}

export async function updateReturnStatus(id, status) {
  const returnId = clean(id, 80);
  if (!ALLOWED_STATUSES.has(status)) return { status: 400, body: { error: 'Invalid status.' } };
  const existing = await get('SELECT id FROM return_requests WHERE id = ?', [returnId]);
  if (!existing) return { status: 404, body: { error: 'Return request not found.' } };

  await run('UPDATE return_requests SET status = ?, updatedAt = CURRENT_TIMESTAMP WHERE id = ?', [status, returnId]);

  // Refunded items no longer count as spent: take back the UP Society points
  // they earned — once per return, even if the status is toggled again.
  if (status === 'refunded') {
    const claimed = await run('UPDATE return_requests SET pointsReversed = 1 WHERE id = ? AND pointsReversed = 0', [returnId]);
    if (claimed.changes) {
      const request = await get('SELECT orderId, items FROM return_requests WHERE id = ?', [returnId]);
      await revokePointsForReturnedItems(request.orderId, fromJson(request.items, []));
    }
  }
  const row = await get('SELECT * FROM return_requests WHERE id = ?', [returnId]);
  return { status: 200, body: { returnRequest: serialize(row) } };
}
