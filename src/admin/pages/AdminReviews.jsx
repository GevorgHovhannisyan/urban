import { useEffect, useState } from 'react';
import { useAdminAuth } from '../context/AdminAuthContext';
import { useToast } from '../context/ToastContext';
import AdminLayout, { Badge, Button } from '../components/AdminLayout';
import { ConfirmModal } from '../components/Modal';
import ReviewPhotoImage from '../../components/ReviewPhotoImage';

export default function AdminReviews({ onNavigate }) {
  const { adminFetch, token } = useAdminAuth();
  const [lightbox, setLightbox] = useState(null); // data: URL of the photo shown large
  const toast = useToast();
  const [reviews, setReviews] = useState([]);
  const [loading, setLoading] = useState(true);
  const [deleteTarget, setDeleteTarget] = useState(null);

  const load = () => {
    setLoading(true);
    adminFetch('/reviews')
      .then((data) => setReviews(data.reviews))
      .catch((err) => toast(err.message, true))
      .finally(() => setLoading(false));
  };

  useEffect(load, []); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = async (review) => {
    const next = review.status === 'published' ? 'hidden' : 'published';
    try {
      await adminFetch(`/reviews/${encodeURIComponent(review.id)}`, { method: 'PATCH', body: JSON.stringify({ status: next }) });
      toast('Review updated.');
      load();
    } catch (err) {
      toast(err.message, true);
    }
  };

  const remove = async () => {
    try {
      await adminFetch(`/reviews/${encodeURIComponent(deleteTarget.id)}`, { method: 'DELETE' });
      toast('Review deleted.');
      setDeleteTarget(null);
      load();
    } catch (err) {
      toast(err.message, true);
    }
  };

  return (
    <AdminLayout
      section="reviews"
      onNavigate={onNavigate}
      title="Reviews"
      subtitle={`${reviews.length} review(s) · ${reviews.filter((r) => r.status === 'pending').length} awaiting approval — only published reviews appear on the website`}
    >
      {loading ? (
        <p className="text-white/40 text-sm">Loading…</p>
      ) : (
        <div className="border border-white/8 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-white/8 text-left text-[11px] font-mono uppercase tracking-widest text-white/40">
                <th className="px-4 py-3">Product</th>
                <th className="px-4 py-3">Author</th>
                <th className="px-4 py-3">Rating</th>
                <th className="px-4 py-3">Comment</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3"></th>
              </tr>
            </thead>
            <tbody>
              {reviews.length === 0 && (
                <tr><td colSpan={6} className="px-4 py-10 text-center text-white/40">No reviews yet.</td></tr>
              )}
              {reviews.map((r) => (
                <tr key={r.id} className="border-b border-white/5 hover:bg-white/[0.02] align-top">
                  <td className="px-4 py-3 font-mono text-white/40 whitespace-nowrap">{r.productId}</td>
                  <td className="px-4 py-3 whitespace-nowrap">{r.author}<div className="text-white/40 text-xs">{r.email}</div></td>
                  <td className="px-4 py-3 whitespace-nowrap">{'★'.repeat(r.rating)}{'☆'.repeat(5 - r.rating)}</td>
                  <td className="px-4 py-3 max-w-md">
                    {r.body}
                    {r.photos?.length > 0 && (
                      <div className="flex flex-wrap gap-2 mt-3" aria-label={`${r.photos.length} photo(s)`}>
                        {r.photos.map((photo, i) => (
                          <div key={photo.id} className="w-16 h-16">
                            {/* private until published: loaded with the admin token */}
                            <ReviewPhotoImage url={photo.url} token={token} alt={`Review photo ${i + 1}`} onClick={setLightbox} />
                          </div>
                        ))}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3"><Badge tone={r.status === 'published' ? 'success' : r.status === 'pending' ? 'warn' : 'neutral'}>{r.status}</Badge></td>
                  <td className="px-4 py-3 text-right space-x-2 whitespace-nowrap">
                    <Button variant={r.status === 'published' ? 'secondary' : 'primary'} onClick={() => toggle(r)}>{r.status === 'published' ? 'Hide' : 'Publish'}</Button>
                    <Button variant="danger" onClick={() => setDeleteTarget(r)}>Delete</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {lightbox && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Review photo"
          className="fixed inset-0 z-50 bg-black/85 flex items-center justify-center p-6 cursor-zoom-out"
          onClick={() => setLightbox(null)}
          onKeyDown={(e) => e.key === 'Escape' && setLightbox(null)}
          tabIndex={-1}
        >
          <img src={lightbox} alt="Review photo" className="max-w-full max-h-full object-contain" />
        </div>
      )}

      <ConfirmModal
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={remove}
        title="Delete review"
        message="Delete this review permanently?"
      />
    </AdminLayout>
  );
}
