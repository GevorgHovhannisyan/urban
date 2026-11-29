import { useEffect, useRef, useState } from 'react';
import { useApp } from '../context/AppContext';
import Icon from './Icon';
import ReviewPhotoImage from './ReviewPhotoImage';

const initialForm = { rating: 5, body: '' };

// Same limits the server enforces (server/review-photos.mjs) — checked here
// only to give instant feedback; the server is the real check.
const MAX_PHOTOS = 4;
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const readAsDataUrl = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = reject;
  reader.readAsDataURL(file);
});

// Gate block reused for both "sign in" and "purchase required" states —
// same visual language (.review-login-gate), just different copy and an
// optional CTA. Server-enforced eligibility (see /api/reviews/eligibility)
// is what actually decides which of these renders; this component never
// makes that call itself, it only reflects what the server already said.
function GateBlock({ eyebrow, title, body, cta, onCta }) {
  return (
    <section className="review-login-gate">
      <div>
        <p className="review-login-gate__eyebrow">{eyebrow}</p>
        <h3>{title}</h3>
        <p>{body}</p>
      </div>
      {cta && <button type="button" onClick={onCta}>{cta}</button>}
    </section>
  );
}

export default function ProductReviewForm({ productId, onCreated, onUpdated, onDeleted }) {
  const { user, navigate } = useApp();
  const [eligibility, setEligibility] = useState(null);
  const [eligLoading, setEligLoading] = useState(true);
  const [form, setForm] = useState(initialForm);
  const [status, setStatus] = useState({ type: '', message: '' });
  const [submitting, setSubmitting] = useState(false);
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // Selected photos: { key, file, preview } for new ones, { key, existing: photo } for already attached ones.
  const [photos, setPhotos] = useState([]);
  const fileInput = useRef(null);

  const loadEligibility = () => {
    setEligLoading(true);
    const headers = user?.sessionToken ? { Authorization: `Bearer ${user.sessionToken}` } : {};
    fetch(`/api/reviews/eligibility?productId=${encodeURIComponent(productId)}`, { headers })
      .then((response) => (response.ok ? response.json() : Promise.reject()))
      .then((data) => setEligibility(data))
      .catch(() => setEligibility(null))
      .finally(() => setEligLoading(false));
  };

  useEffect(() => {
    loadEligibility();
    setForm(initialForm);
    setPhotos([]);
    setEditing(false);
    setStatus({ type: '', message: '' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productId, user?.sessionToken]);

  const update = (event) => {
    const { name, value } = event.target;
    setForm((current) => ({ ...current, [name]: name === 'rating' ? Number(value) : value }));
    setStatus({ type: '', message: '' });
  };

  // Add chosen files after checking type / size / count (instant feedback; the server checks again).
  const addPhotos = async (event) => {
    const chosen = Array.from(event.target.files || []);
    event.target.value = ''; // allow choosing the same file again after removing it
    if (!chosen.length) return;
    const room = MAX_PHOTOS - photos.length;
    let message = '';
    const ok = [];
    for (const file of chosen) {
      if (!PHOTO_TYPES.includes(file.type)) { message = 'Photos must be JPEG, PNG or WEBP images.'; continue; }
      if (file.size > MAX_PHOTO_BYTES) { message = 'Each photo must be 8 MB or smaller.'; continue; }
      if (ok.length >= room) { message = 'You can attach up to 4 photos.'; continue; }
      ok.push(file);
    }
    const added = await Promise.all(ok.map(async (file) => ({
      key: `${file.name}-${file.size}-${Math.random().toString(36).slice(2)}`,
      file,
      preview: await readAsDataUrl(file),
    })));
    setPhotos((current) => [...current, ...added].slice(0, MAX_PHOTOS));
    setStatus(message ? { type: 'error', message } : { type: '', message: '' });
  };

  const removePhoto = (key) => setPhotos((current) => current.filter((photo) => photo.key !== key));

  const startEdit = () => {
    const existing = eligibility?.review;
    setForm({ rating: existing?.rating || 5, body: existing?.body || '' });
    setPhotos((existing?.photos || []).map((photo) => ({ key: photo.id, existing: photo })));
    setEditing(true);
    setStatus({ type: '', message: '' });
  };

  const submit = async (event) => {
    event.preventDefault();
    if (!user) {
      navigate('login');
      return;
    }
    const body = form.body.trim();
    if (!body) {
      setStatus({ type: 'error', message: 'Please write a comment.' });
      return;
    }
    if (body.length < 10) {
      setStatus({ type: 'error', message: 'Your comment must contain at least 10 characters.' });
      return;
    }

    const isEditing = editing && eligibility?.review;
    setSubmitting(true);
    try {
      // Multipart so the photos travel with the review (browser sets the Content-Type boundary).
      const payload = new FormData();
      payload.append('productId', productId);
      payload.append('rating', String(form.rating));
      payload.append('body', body);
      if (isEditing) payload.append('keepPhotos', JSON.stringify(photos.filter((p) => p.existing).map((p) => p.existing.id)));
      photos.filter((p) => p.file).forEach((p) => payload.append('photos', p.file, p.file.name));
      const response = await fetch(isEditing ? `/api/reviews/${eligibility.review.id}` : '/api/reviews', {
        method: isEditing ? 'PUT' : 'POST',
        headers: { Authorization: `Bearer ${user.sessionToken}` },
        body: payload,
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Your comment could not be submitted.');

      setForm(initialForm);
      setPhotos([]);
      setEditing(false);
      // Reviews are moderated: new and edited reviews appear on the site only after an admin publishes them.
      setStatus({
        type: 'success',
        message: isEditing
          ? 'Your review has been updated and will appear on the site again once it is approved.'
          : 'Thank you. Your review has been submitted and will appear on the site once it is approved.',
      });
      if (isEditing) onUpdated?.(data.review); else onCreated?.(data.review);
      loadEligibility();
    } catch (error) {
      setStatus({ type: 'error', message: error.message || 'Your comment could not be submitted.' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async () => {
    if (!eligibility?.review || !user) return;
    setDeleting(true);
    try {
      const response = await fetch(`/api/reviews/${eligibility.review.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${user.sessionToken}` },
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Your review could not be deleted.');
      onDeleted?.(eligibility.review.id);
      loadEligibility();
    } catch (error) {
      setStatus({ type: 'error', message: error.message || 'Your review could not be deleted.' });
    } finally {
      setDeleting(false);
    }
  };

  if (eligLoading || !eligibility) return null;

  if (eligibility.reason === 'not_authenticated') {
    return (
      <GateBlock
        eyebrow="Members only"
        title="Sign in to leave a review."
        body="Your review helps other customers choose with confidence."
        cta="Sign in"
        onCta={() => navigate('login')}
      />
    );
  }

  if (eligibility.reason === 'not_purchased') {
    return (
      <GateBlock
        eyebrow="Verified purchasers only"
        title="Only customers who purchased this product can leave a review."
        body="Once your order for this piece is confirmed, you'll be able to share your experience here."
      />
    );
  }

  if (eligibility.reason === 'already_reviewed' && !editing) {
    const review = eligibility.review;
    return (
      <section className="product-review-form product-review-form--own">
        <div className="product-review-form__heading">
          <div>
            <p className="product-review-form__eyebrow">Your review</p>
            <h3>You already reviewed this piece</h3>
          </div>
          <span className="product-review-own__badge">
            <Icon name="shieldCheck" size={14} strokeWidth={1.6} aria-hidden="true" />
            Verified Purchase
          </span>
        </div>
        {review.status !== 'published' && (
          <p className="product-review-form__status is-info" role="note">
            {review.status === 'pending'
              ? 'Awaiting approval. Only you can see this review until it is approved.'
              : 'This review is not shown on the site.'}
          </p>
        )}
        <p className="text-sm font-body font-light text-muted leading-relaxed mb-5">{review.body}</p>
        {review.photos?.length > 0 && (
          <div className="review-photos review-photos--own" aria-label="Your photos">
            {review.photos.map((photo) => (
              <ReviewPhotoImage key={photo.id} url={photo.url} token={user?.sessionToken} alt="Your review photo" />
            ))}
          </div>
        )}
        {status.message && (
          <p className={`product-review-form__status is-${status.type}`} role="status">{status.message}</p>
        )}
        <div className="flex gap-4 mt-2">
          <button type="button" onClick={startEdit} className="product-review-own__action" aria-label="Edit your review">
            Edit review
          </button>
          <button
            type="button"
            onClick={handleDelete}
            disabled={deleting}
            className="product-review-own__action product-review-own__action--danger"
            aria-label="Delete your review"
          >
            {deleting ? 'Deleting…' : 'Delete review'}
          </button>
        </div>
      </section>
    );
  }

  return (
    <form className="product-review-form" onSubmit={submit} noValidate>
      <div className="product-review-form__heading">
        <div>
          <p className="product-review-form__eyebrow">{editing ? 'Editing your review' : 'Join the conversation'}</p>
          <h3>{editing ? 'Update your comment' : 'Write a comment'}</h3>
        </div>
        <label className="product-review-form__rating">
          <span>Rating</span>
          <select name="rating" value={form.rating} onChange={update}>
            {[5, 4, 3, 2, 1].map((value) => (
              <option key={value} value={value}>{value} / 5</option>
            ))}
          </select>
        </label>
      </div>

      <label className="product-review-form__comment">
        <span>Comment</span>
        <textarea name="body" value={form.body} onChange={update} rows="5" maxLength="800" />
      </label>

      <div className="review-photo-picker">
        <div className="review-photo-picker__row">
          <button
            type="button"
            onClick={() => fileInput.current?.click()}
            disabled={photos.length >= MAX_PHOTOS || submitting}
            className="inline-flex items-center justify-center gap-2 w-full sm:w-auto min-h-[48px] border border-border px-6 py-3 text-[11px] font-mono uppercase tracking-widest text-fg hover:bg-fg/5 hover:border-accent disabled:opacity-50"
          >
            <Icon name="camera" size={16} strokeWidth={1.6} aria-hidden="true" />
            Add photos
          </button>
          <span className="review-photo-picker__hint">Up to 4 photos · JPEG, PNG or WEBP · max 8 MB each</span>
        </div>
        <input
          ref={fileInput}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          multiple
          hidden
          onChange={addPhotos}
        />
        {photos.length > 0 && (
          <ul className="review-photos review-photos--picker" aria-label="Selected photos">
            {photos.map((photo, index) => (
              <li key={photo.key} className="review-photo-picker__item">
                {photo.preview
                  ? <img src={photo.preview} alt={`Selected photo ${index + 1}`} className="review-photo" />
                  : <ReviewPhotoImage url={photo.existing.url} token={user?.sessionToken} alt={`Attached photo ${index + 1}`} />}
                <button
                  type="button"
                  className="review-photo-picker__remove"
                  onClick={() => removePhoto(photo.key)}
                  aria-label="Remove photo"
                  title="Remove photo"
                >
                  <Icon name="close" size={14} strokeWidth={2} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {status.message && (
        <p className={`product-review-form__status is-${status.type}`} role="status">
          {status.message}
        </p>
      )}

      <div className="flex flex-wrap gap-4 items-center mt-5">
        {/* Site primary button (same as the account pages' Save buttons); full width on phones. */}
        <button
          type="submit"
          disabled={submitting}
          className="btn-primary w-full sm:w-auto min-h-[48px] px-6 py-3 text-[11px] font-mono uppercase tracking-widest disabled:opacity-50"
        >
          {submitting ? 'Publishing…' : (editing ? 'Save changes' : 'Publish comment')}
        </button>
        {editing && (
          <button
            type="button"
            onClick={() => { setEditing(false); setForm(initialForm); setPhotos([]); setStatus({ type: '', message: '' }); }}
            className="product-review-own__action"
          >
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}
