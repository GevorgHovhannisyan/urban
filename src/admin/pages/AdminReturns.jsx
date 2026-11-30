import { useEffect, useState } from 'react';
import { useAdminAuth } from '../context/AdminAuthContext';
import { useToast } from '../context/ToastContext';
import AdminLayout, { Badge, Button } from '../components/AdminLayout';
import Modal from '../components/Modal';

const STATUS_TONE = { requested: 'warn', approved: 'success', rejected: 'neutral', refunded: 'success' };
const TYPE_LABELS = { return: 'Return', cancellation: 'Cancellation' };
const FILTERS = [['all', 'All'], ['cancellation', 'Cancellations'], ['return', 'Returns']];

export default function AdminReturns({ onNavigate }) {
  const { adminFetch } = useAdminAuth();
  const toast = useToast();
  const [returns, setReturns] = useState([]);
  const [loading, setLoading] = useState(true);
  const [detail, setDetail] = useState(null);
  const [filter, setFilter] = useState('all');
  const shown = returns.filter((r) => filter === 'all' || (r.type || 'return') === filter);
  const openCount = returns.filter((r) => r.status === 'requested').length;

  const load = () => {
    setLoading(true);
    adminFetch('/returns')
      .then((data) => setReturns(data.returnRequests))
      .catch((err) => toast(err.message, true))
      .finally(() => setLoading(false));
  };

  useEffect(load, []); // eslint-disable-line react-hooks/exhaustive-deps

  const setStatus = async (id, status) => {
    try {
      await adminFetch(`/returns/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ status }) });
      toast('Request updated.');
      setReturns((prev) => prev.map((r) => (r.id === id ? { ...r, status } : r)));
      setDetail((prev) => (prev?.id === id ? { ...prev, status } : prev));
    } catch (err) {
      toast(err.message, true);
    }
  };

  return (
    <AdminLayout section="returns" onNavigate={onNavigate} title="Returns & cancellations" subtitle={`${returns.length} request(s) · ${openCount} waiting for you`}>
      <div className="flex flex-wrap gap-2 mb-4">
        {FILTERS.map(([value, label]) => (
          <Button key={value} variant={filter === value ? 'primary' : 'secondary'} onClick={() => setFilter(value)}>{label}</Button>
        ))}
      </div>
      {loading ? (
        <p className="text-white/40 text-sm">Loading…</p>
      ) : (
        <div className="border border-white/8 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-white/8 text-left text-[11px] font-mono uppercase tracking-widest text-white/40">
                <th className="px-4 py-3">Type</th>
                <th className="px-4 py-3">Order #</th>
                <th className="px-4 py-3">Customer</th>
                <th className="px-4 py-3">Items</th>
                <th className="px-4 py-3">Requested</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3"></th>
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 && (
                <tr><td colSpan={7} className="px-4 py-10 text-center text-white/40">No requests yet.</td></tr>
              )}
              {shown.map((r) => (
                <tr key={r.id} className="border-b border-white/5 hover:bg-white/[0.02]">
                  <td className="px-4 py-3"><Badge tone={r.type === 'cancellation' ? 'warn' : 'neutral'}>{TYPE_LABELS[r.type] || 'Return'}</Badge></td>
                  <td className="px-4 py-3 font-mono">{r.orderNumber}</td>
                  <td className="px-4 py-3 text-white/70">{r.customerEmail}</td>
                  <td className="px-4 py-3 text-white/60">{r.items.length} item(s)</td>
                  <td className="px-4 py-3 text-white/60">{new Date(r.createdAt).toLocaleDateString()}</td>
                  <td className="px-4 py-3"><Badge tone={STATUS_TONE[r.status] || 'neutral'}>{r.status}</Badge></td>
                  <td className="px-4 py-3 text-right">
                    <Button variant="secondary" onClick={() => setDetail(r)}>Review</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal
        open={Boolean(detail)}
        onClose={() => setDetail(null)}
        title={detail ? `${TYPE_LABELS[detail.type] || 'Return'} — Order ${detail.orderNumber}` : ''}
        footer={<Button variant="secondary" onClick={() => setDetail(null)}>Close</Button>}
      >
        {detail && (
          <div className="space-y-4">
            <div>
              <p className="text-[11px] uppercase tracking-wide text-white/45 mb-1">Customer</p>
              <p className="text-sm">{detail.customerEmail}</p>
            </div>
            <div>
              <p className="text-[11px] uppercase tracking-wide text-white/45 mb-1">Items</p>
              <ul className="text-sm space-y-1">
                {detail.items.map((item, i) => (
                  <li key={i} className="text-white/80">{item.name} — {item.size} / {item.color} × {item.quantity}</li>
                ))}
              </ul>
            </div>
            {detail.reason && (
              <div>
                <p className="text-[11px] uppercase tracking-wide text-white/45 mb-1">Reason</p>
                <p className="text-sm text-white/80">{detail.reason}</p>
              </div>
            )}
            <div>
              <p className="text-[11px] uppercase tracking-wide text-white/45 mb-2">Update status</p>
              <div className="flex flex-wrap gap-2">
                {['requested', 'approved', 'rejected', 'refunded'].map((s) => (
                  <Button key={s} variant={detail.status === s ? 'primary' : 'secondary'} onClick={() => setStatus(detail.id, s)}>
                    {s}
                  </Button>
                ))}
              </div>
              {detail.type === 'cancellation' ? (
                <ol className="text-[11px] text-white/50 mt-3 leading-relaxed list-decimal pl-4 space-y-1">
                  <li>If the order hasn't been handed to the delivery service, open Orders and set it to <strong>Cancelled</strong> — the customer gets the cancellation email automatically.</li>
                  <li>If it was paid, refund it in the bank portal (card) or Idram, then set Payment to <strong>Refunded</strong> in Orders.</li>
                  <li>Mark this request Approved / Refunded here — or Rejected, and reply to the customer by email.</li>
                </ol>
              ) : (
                <ol className="text-[11px] text-white/50 mt-3 leading-relaxed list-decimal pl-4 space-y-1">
                  <li>Approve or reject the request, and email the customer the return instructions.</li>
                  <li>When the items are back, refund them in the bank portal (card) or Idram, then mark this request <strong>Refunded</strong>.</li>
                </ol>
              )}
              <p className="text-[11px] text-white/40 mt-2 leading-relaxed">
                Marking a request "refunded" only updates this label (and takes back the UP Society points for
                the returned items) — it does not restore inventory or send money back. The payment refund itself
                is done in the bank portal or Idram.
              </p>
            </div>
          </div>
        )}
      </Modal>
    </AdminLayout>
  );
}
