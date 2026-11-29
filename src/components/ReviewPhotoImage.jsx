import { useEffect, useState } from 'react';

// A review photo that may still be private (review not published yet): it is
// fetched with the viewer's own sign-in token (the review's author or the
// admin) and shown as a data: URL — data: is allowed by the site's
// Content-Security-Policy (img-src 'self' data:), blob: is not.
// Published photos load the same way; without a token only published photos load.
const cache = new Map();

export default function ReviewPhotoImage({ url, token, alt = '', className = '', onClick }) {
  const key = `${url}|${token || ''}`;
  const [src, setSrc] = useState(() => cache.get(key) || null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (cache.has(key)) { setSrc(cache.get(key)); return undefined; }
    let cancelled = false;
    setFailed(false);
    fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} })
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error('not available'))))
      .then((blob) => new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      }))
      .then((dataUrl) => { cache.set(key, dataUrl); if (!cancelled) setSrc(dataUrl); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [key, url, token]);

  if (failed) return <span className={`review-photo review-photo--missing ${className}`} aria-label="Photo unavailable" />;
  if (!src) return <span className={`review-photo review-photo--loading ${className}`} aria-busy="true" />;
  const img = <img src={src} alt={alt} className={`review-photo ${className}`} loading="lazy" decoding="async" />;
  return onClick ? <button type="button" className="review-photo__button" onClick={() => onClick(src)}>{img}</button> : img;
}
