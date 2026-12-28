import { useEffect, useState } from 'react';
import { CheckCircle2, ImagePlus, Plus } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../auth/AuthContext';
import { RWANDA_DISTRICTS_BY_PROVINCE, RWANDA_PROVINCES } from '../data/rwandaLocations';
import { optimizePlaceImage } from '../lib/imageOptimization';

const apiBase = (import.meta.env.VITE_MONGO_API_URL || '/api').replace(/\/$/, '');

async function request(path, options = {}) {
  const { data: { session } = {} } = await supabase.auth.getSession();
  const headers = { ...(options.headers || {}) };
  if (session?.access_token) headers.Authorization = `Bearer ${session.access_token}`;
  const response = await fetch(`${apiBase}${path}`, { ...options, headers, credentials: 'include' });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.message || `Request failed (${response.status}).`);
  return payload;
}

export default function StaffPlacesPage() {
  const { role } = useAuth();
  const [categories, setCategories] = useState([]);
  const [places, setPlaces] = useState([]);
  const [placeId, setPlaceId] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [form, setForm] = useState({ name: '', description: '', category_id: '', address_line1: '', locality: '', district: '', region: '', website_url: '', phone: '', email: '', price_level: '', operating_status: 'unknown', features: '', latitude: '', longitude: '' });
  const [photo, setPhoto] = useState(null);
  const [altText, setAltText] = useState('');
  const [initialPhoto, setInitialPhoto] = useState(null);
const [initialPhotoAltText, setInitialPhotoAltText] = useState('');
  const [selectedPlace, setSelectedPlace] = useState(null);

  useEffect(() => {
    Promise.all([request('/categories'), request('/places?status=published&limit=200')])
      .then(([categoryRows, placeRows]) => { setCategories(categoryRows); setPlaces(placeRows); })
      .catch((loadError) => setError(loadError.message));
  }, []);

  useEffect(() => {
    if (!placeId) { setSelectedPlace(null); return; }
    request(`/places/${placeId}`).then(setSelectedPlace).catch(() => setSelectedPlace(null));
  }, [placeId]);

  const removePhoto = async (photoId) => {
    if (role !== 'administrator' || !placeId || !window.confirm('Remove this photo from the place?')) return;
    setBusy(true); setError(''); setMessage('');
    try { await request(`/admin/places/${placeId}/photos/${encodeURIComponent(photoId)}`, { method: 'DELETE' }); const refreshed = await request(`/places/${placeId}`); setSelectedPlace(refreshed); setMessage('Photo removed.'); window.dispatchEvent(new Event('lens:places-updated')); }
    catch (requestError) { setError(requestError.message); }
    finally { setBusy(false); }
  };

  const update = (key, value) => setForm((current) => ({ ...current, [key]: value, ...(key === 'region' && !RWANDA_DISTRICTS_BY_PROVINCE[value]?.includes(current.district) ? { district: '' } : {}) }));

  const createPlace = async (event) => {
  event.preventDefault();
  setBusy(true); setError(''); setMessage('');
  let uploadedPath = '';

  try {
    let initialPhotoData = null;

    if (initialPhoto) {
      if (initialPhotoAltText.trim().length < 4) {
        throw new Error('Add a photo description of at least 4 characters.');
      }

      const { data: { session } = {} } = await supabase.auth.getSession();
      const body = new FormData();
      body.append('file', await optimizePlaceImage(initialPhoto));

      const uploadResponse = await fetch(`${apiBase}/uploads/place-media`, {
        method: 'POST',
        body,
        credentials: 'include',
        headers: session?.access_token
          ? { Authorization: `Bearer ${session.access_token}` }
          : {},
      });

      const uploaded = await uploadResponse.json().catch(() => ({}));
      if (!uploadResponse.ok) {
        throw new Error(uploaded.message || 'Initial photo upload failed.');
      }

      uploadedPath = uploaded.path;
      initialPhotoData = {
        object_path: uploaded.path,
        alt_text: initialPhotoAltText.trim(),
      };
    }

    const placePayload = {
      ...form,
      features: form.features.split(',').map((item) => item.trim()).filter(Boolean),
      ...(initialPhotoData ? { initial_photo: initialPhotoData } : {}),
    };

    const result = await request('/staff/places', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ place: placePayload }),
    });

    setPlaceId(result.id);
    setPlaces((current) => [
      { id: result.id, name: form.name, slug: result.slug },
      ...current,
    ]);
    setMessage(`${form.name} is now published.`);
    window.dispatchEvent(new Event('lens:places-updated'));

    setForm({
      name: '', description: '', category_id: '', address_line1: '',
      locality: '', district: '', region: '', website_url: '',
      phone: '', email: '', price_level: '', operating_status: 'unknown',
      features: '', latitude: '', longitude: '',
    });
    setInitialPhoto(null);
    setInitialPhotoAltText('');
    event.target.reset();
  } catch (requestError) {
    if (uploadedPath) {
      try {
        await request('/uploads/place-media/remove', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paths: [uploadedPath] }),
        });
      } catch (cleanupError) {
        console.error('Could not clean up the unused initial photo:', cleanupError);
      }
    }
    setError(requestError.message);
  } finally {
    setBusy(false);
  }
};

  const uploadPhoto = async (event) => {
    event.preventDefault();
    if (!placeId || !photo) return;
    setBusy(true); setError(''); setMessage('');
    try {
      const { data: { session } = {} } = await supabase.auth.getSession();
      const body = new FormData(); body.append('file', await optimizePlaceImage(photo));
      const uploadResponse = await fetch(`${apiBase}/uploads/place-media`, { method: 'POST', body, credentials: 'include', headers: session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {} });
      const uploaded = await uploadResponse.json().catch(() => ({}));
      if (!uploadResponse.ok) throw new Error(uploaded.message || 'Photo upload failed.');
      await request(`/staff/places/${placeId}/photos`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ object_path: uploaded.path, alt_text: altText, is_cover: true }) });
      setMessage('Photo published and set as the place cover image.');
      window.dispatchEvent(new Event('lens:places-updated')); setPhoto(null); setAltText('');
      setSelectedPlace(await request(`/places/${placeId}`));
      event.target.reset();
    } catch (requestError) { setError(requestError.message); }
    finally { setBusy(false); }
  };

  return <section className="page-shell admin-page">
    <p className="eyebrow">LENS operations</p>
    <h1>Place management</h1>
    <p className="settings-note">Administrators and moderators can create and publish place listings. Only the general public can submit community reviews.</p>
    {message && <p className="auth-status-banner" role="status"><CheckCircle2 size={17} /> {message}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <form className="category-create-form" onSubmit={createPlace}>
      <h2><Plus size={18} /> Publish a place</h2>
      <label className="form-section"><span className="field-label">Place name</span><input required minLength={2} maxLength={160} value={form.name} onChange={(e) => update('name', e.target.value)} /></label>
      <label className="form-section"><span className="field-label">Description</span><textarea maxLength={5000} rows={4} value={form.description} onChange={(e) => update('description', e.target.value)} /></label>
      <label className="form-section"><span className="field-label">Category</span><select value={form.category_id} onChange={(e) => update('category_id', e.target.value)}><option value="">Choose category (optional)</option>{categories.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <label className="form-section"><span className="field-label">Address</span><input maxLength={240} value={form.address_line1} onChange={(e) => update('address_line1', e.target.value)} /></label>
      <div className="form-grid"><label className="form-section"><span className="field-label">Locality / Sector / Town</span><input value={form.locality} onChange={(e) => update('locality', e.target.value)} /></label><label className="form-section"><span className="field-label">District</span><select required value={form.district} onChange={(e) => update('district', e.target.value)}><option value="">Choose district</option>{(RWANDA_DISTRICTS_BY_PROVINCE[form.region] || Object.values(RWANDA_DISTRICTS_BY_PROVINCE).flat()).map((district) => <option key={district} value={district}>{district}</option>)}</select></label><label className="form-section"><span className="field-label">Province / Region</span><select required value={form.region} onChange={(e) => update('region', e.target.value)}><option value="">Choose province</option>{RWANDA_PROVINCES.map((province) => <option key={province} value={province}>{province}</option>)}</select></label></div>
      <div className="form-grid"><label className="form-section"><span className="field-label">Public phone (optional)</span><input type="tel" value={form.phone} onChange={(e) => update('phone', e.target.value)} /></label><label className="form-section"><span className="field-label">Public email (optional)</span><input type="email" value={form.email} onChange={(e) => update('email', e.target.value)} /></label></div>
      <div className="form-grid"><label className="form-section"><span className="field-label">Latitude (optional)</span><input type="number" step="any" min="-90" max="90" value={form.latitude} onChange={(e) => update('latitude', e.target.value)} /></label><label className="form-section"><span className="field-label">Longitude (optional)</span><input type="number" step="any" min="-180" max="180" value={form.longitude} onChange={(e) => update('longitude', e.target.value)} /></label></div>
      <label className="form-section"><span className="field-label">Website (optional)</span><input type="url" value={form.website_url} onChange={(e) => update('website_url', e.target.value)} /></label>
      <div className="form-grid"><label className="form-section"><span className="field-label">Price level</span><select value={form.price_level} onChange={(e) => update('price_level', e.target.value)}><option value="">Not specified</option><option value="1">Budget</option><option value="2">Moderate</option><option value="3">Expensive</option><option value="4">Premium</option></select></label><label className="form-section"><span className="field-label">Operating status</span><select value={form.operating_status} onChange={(e) => update('operating_status', e.target.value)}><option value="unknown">Unknown</option><option value="open">Open</option><option value="temporarily_closed">Temporarily closed</option><option value="permanently_closed">Permanently closed</option></select></label></div>
      <label className="form-section">
  <span className="field-label">Features (comma-separated)</span>
  <input
    value={form.features}
    onChange={(e) => update('features', e.target.value)}
    placeholder="e.g. wheelchair access, parking, Wi-Fi"
  />
</label>

<label className="form-section">
  <span className="field-label">Initial place photo (optional)</span>
  <input
    type="file"
    accept="image/jpeg,image/png,image/webp"
    onChange={(e) => setInitialPhoto(e.target.files?.[0] || null)}
  />
</label>

<label className="form-section">
  <span className="field-label">Photo description</span>
  <input
    type="text"
    minLength={4}
    maxLength={240}
    value={initialPhotoAltText}
    onChange={(e) => setInitialPhotoAltText(e.target.value)}
    placeholder="Describe the photo (required if a photo is selected)"
  />
</label>

<button className="button button-dark" disabled={busy}>
  {busy ? 'Publishing…' : 'Publish place immediately'} <Plus size={15} />
</button>
    </form>
    {role === 'administrator' && <form className="category-create-form" onSubmit={uploadPhoto}>
      <h2><ImagePlus size={18} /> Add or replace a place photo</h2>
      <label className="form-section"><span className="field-label">Published place</span><select required value={placeId} onChange={(e) => { setPlaceId(e.target.value); }}><option value="">Choose a published place</option>{places.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <p className="settings-note">Only administrators can add, replace or remove photos on published places.</p>
      {selectedPlace?.photos?.length > 0 && <div className="review-photos">{selectedPlace.photos.map((item) => <article key={item.object_path}><img src={item.object_path} alt={item.alt_text || selectedPlace.name} loading="lazy" />{item.is_cover && <b>Cover</b>}{['staff', 'administrator'].includes(role) && <button type="button" className="text-link" disabled={busy} onClick={() => void removePhoto(item.id || item.object_path)}>Remove photo</button>}</article>)}</div>}
      <label className="form-section"><span className="field-label">Photo</span><input type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => setPhoto(e.target.files?.[0] || null)} /></label>
      <label className="form-section"><span className="field-label">Photo description</span><input required minLength={4} maxLength={240} value={altText} onChange={(e) => setAltText(e.target.value)} placeholder="Describe what the photo shows" /></label>
      <button className="button button-dark" disabled={busy || !photo}>{busy ? 'Uploading…' : 'Publish cover photo'} <ImagePlus size={15} /></button>
        </form>}
  </section>;
}
