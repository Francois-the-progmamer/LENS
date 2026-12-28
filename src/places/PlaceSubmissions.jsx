import { useEffect, useMemo, useState } from 'react';
import { ArrowRight, ArrowUpRight, LocateFixed, MapPin, Search, ShieldCheck, Star, Trash2, Upload } from 'lucide-react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router-dom';
import { usePlaceData } from '../data/PlaceDataContext';
import { findPlaceDuplicates } from '../data/placeSearch';
import { authErrorMessage, supabase } from '../lib/supabase';
import { fetchRatingCriteria } from '../lib/reviewService';

const correctionFields = [
  ['name', 'Official name'],
  ['description', 'Description'],
  ['address_line1', 'Street address'],
  ['neighbourhood', 'Neighbourhood'],
  ['locality', 'City or locality'],
  ['district', 'District'],
  ['region', 'Province or region'],
  ['country_name', 'Country name'],
  ['country_code', 'Country code'],
  ['time_zone', 'Time zone'],
  ['latitude', 'Latitude'],
  ['longitude', 'Longitude'],
  ['website_url', 'Official website'],
];
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const visitPeriods = [
  ['past-week', 'Within the past week'],
  ['past-month', 'Within the past month'],
  ['1-3-months', '1–3 months ago'],
  ['3-6-months', '3–6 months ago'],
  ['6-12-months', '6–12 months ago'],
  ['over-1-year', 'More than a year ago'],
];

export default function PlaceSubmissions({ mode = 'suggest' }) {
  const { id } = useParams();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const carriedReviewDraft = location.state?.reviewDraft;
  const { places, categories, subcategories, loading: placesLoading, error: placesError } = usePlaceData();
  const place = mode === 'correction' ? places.find((item) => item.id === id || item.slug === id) : null;
  const [values, setValues] = useState({
    name: searchParams.get('q') || '',
    categoryId: '',
    subcategoryId: '',
    description: '',
    alternateNames: '',
    address_line1: '',
    neighbourhood: '',
    locality: '',
    district: '',
    region: '',
    countryCode: 'RW',
    countryName: '',
    time_zone: '',
    latitude: '',
    longitude: '',
    websiteUrl: '',
    phone: '',
    email: '',
    evidenceUrl: '',
    operatingStatus: '',
    features: '',
  });
  const [duplicates, setDuplicates] = useState([]);
  const [duplicateChecked, setDuplicateChecked] = useState(false);
  const [checking, setChecking] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);
  const [submittedWithReview, setSubmittedWithReview] = useState(false);
  const [includeReview, setIncludeReview] = useState(Boolean(carriedReviewDraft) || searchParams.get('continue') === 'review');
  const [reviewTitle, setReviewTitle] = useState(carriedReviewDraft?.title || '');
  const [reviewBody, setReviewBody] = useState(carriedReviewDraft?.body || '');
  const [reviewRating, setReviewRating] = useState(Number(carriedReviewDraft?.rating) || 0);
  const [reviewVisitDate, setReviewVisitDate] = useState(carriedReviewDraft?.visitDate || '');
  const [reviewVisitPeriod, setReviewVisitPeriod] = useState(carriedReviewDraft?.visitPeriod || '');
  const [reviewCriteria, setReviewCriteria] = useState({});
  const [ratingCriteria, setRatingCriteria] = useState([]);
  const [photos, setPhotos] = useState([]);
  const [photoPreviews, setPhotoPreviews] = useState([]);
  const [locationMessage, setLocationMessage] = useState('');
  const [hoursEnabled, setHoursEnabled] = useState(false);
  const [weeklyHours, setWeeklyHours] = useState(() => weekdays.map((_, weekday) => ({
    weekday,
    schedule: '',
    opens_at: '',
    closes_at: '',
    closes_next_day: false,
  })));
  const children = useMemo(() => subcategories.filter((item) => item.parentId === values.categoryId), [subcategories, values.categoryId]);

  useEffect(() => {
    if (!supabase || !values.categoryId) {
      setRatingCriteria([]);
      setReviewCriteria({});
      return undefined;
    }
    let active = true;
    fetchRatingCriteria(values.categoryId).then((rows) => {
      if (active) setRatingCriteria(rows);
    }).catch(() => {
      if (active) setRatingCriteria([]);
    });
    return () => { active = false; };
  }, [values.categoryId]);

  useEffect(() => {
    const urls = photos.map((file) => URL.createObjectURL(file));
    setPhotoPreviews(urls);
    return () => urls.forEach((url) => URL.revokeObjectURL(url));
  }, [photos]);

  if (mode === 'correction' && placesLoading) return <div className="page-shell"><p role="status">Loading place…</p></div>;
  if (mode === 'correction' && placesError) return <div className="page-shell"><p className="form-error" role="alert">{placesError}</p></div>;
  if (mode === 'correction' && !place) return <div className="page-shell empty-state"><h2>Place not found.</h2><p>This listing may have been removed or is not available.</p><Link className="button button-dark" to="/explore">Explore places <ArrowRight size={15} /></Link></div>;

  const update = (key, value) => {
    setValues((current) => ({ ...current, [key]: value }));
    setError('');
    if (key === 'name' || key === 'categoryId' || key === 'locality' || key === 'countryCode') {
      setDuplicateChecked(false);
      setDuplicates([]);
    }
  };
  const updateDayHours = (weekday, key, value) => {
    setWeeklyHours((current) => current.map((day) => day.weekday === weekday ? { ...day, [key]: value } : day));
  };
  const useMyLocation = () => {
    if (!navigator.geolocation) {
      setLocationMessage('Location services are unavailable in this browser.');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        setValues((current) => ({
          ...current,
          latitude: coords.latitude.toFixed(6),
          longitude: coords.longitude.toFixed(6),
        }));
        setLocationMessage('Coordinates added from this device. You can adjust or remove them before submitting.');
      },
      () => setLocationMessage('Location access was denied or unavailable. Enter coordinates manually instead.'),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 300000 },
    );
  };
  const updatePhotos = (event) => {
    const files = Array.from(event.target.files || []);
    const valid = files.filter((file) => ['image/jpeg', 'image/png', 'image/webp'].includes(file.type) && file.size <= 15 * 1024 * 1024);
    if (valid.length !== files.length) setError('Use JPG, PNG or WebP photos smaller than 15 MB.');
    else setError('');
    setPhotos(valid.slice(0, 5));
  };

  const checkDuplicates = async () => {
    if (!values.name.trim()) {
      setError('Enter the official place name before checking for duplicates.');
      return;
    }
    setChecking(true);
    setError('');
    try {
      const found = await findPlaceDuplicates({
        name: values.name.trim(),
        categoryId: values.categoryId,
        locality: values.locality.trim(),
        countryCode: values.countryCode.trim(),
      });
      setDuplicates(found);
      setDuplicateChecked(true);
    } catch (requestError) {
      setError(requestError.message || 'Possible duplicates could not be checked.');
    } finally {
      setChecking(false);
    }
  };

  const submit = async (event) => {
    event.preventDefault();
    setSubmitting(true);
    setError('');
    try {
      if (!supabase) throw new Error('Place submissions require a configured LENS database.');
      const evidenceUrl = values.evidenceUrl.trim() || null;
      if (mode === 'suggest') {
        if (!values.locality.trim() && !values.address_line1.trim()) {
          throw new Error('Add a city or street address so the place can be located.');
        }
        if (Boolean(values.latitude) !== Boolean(values.longitude)) {
          throw new Error('Provide both latitude and longitude, or leave both blank.');
        }
        if (includeReview) {
          if (!reviewRating) throw new Error('Choose an overall rating for your review.');
          if (reviewTitle.trim().length < 4 || reviewTitle.trim().length > 90) {
            throw new Error('A review title must be between 4 and 90 characters.');
          }
          if (reviewBody.trim().length < 30 || reviewBody.trim().length > 1500) {
            throw new Error('Your experience must be between 30 and 1,500 characters.');
          }
          if (reviewVisitDate && reviewVisitPeriod) {
            throw new Error('Choose an exact visit date or an approximate period, not both.');
          }
        }
        if (!duplicateChecked) {
          const found = await findPlaceDuplicates({
            name: values.name.trim(),
            categoryId: values.categoryId,
            locality: values.locality.trim(),
            countryCode: values.countryCode.trim(),
          });
          setDuplicates(found);
          setDuplicateChecked(true);
          if (found.length) {
            setError('Review the similar listings above. If yours is different, submit again to continue.');
            return;
          }
        }
        const { data: suggestionId, error: insertError } = await supabase.rpc('submit_place_contribution', {
          place_data: {
            name: values.name.trim(),
            category_id: values.categoryId,
            subcategory_id: values.subcategoryId || null,
            description: values.description.trim(),
            alternate_names: values.alternateNames.split(/[\n,]/).map((name) => name.trim()).filter(Boolean),
            address_line1: values.address_line1.trim() || null,
            neighbourhood: values.neighbourhood.trim() || null,
            locality: values.locality.trim() || null,
            district: values.district.trim() || null,
            region: values.region.trim() || null,
            country_code: values.countryCode.trim().toUpperCase(),
            country_name: values.countryName.trim() || null,
            time_zone: values.time_zone.trim() || null,
            latitude: values.latitude ? Number(values.latitude) : null,
            longitude: values.longitude ? Number(values.longitude) : null,
            website_url: values.websiteUrl.trim() || null,
            phone: values.phone.trim() || null,
            email: values.email.trim() || null,
            evidence_url: evidenceUrl,
          },
          review_data: includeReview ? {
            title: reviewTitle.trim(),
            body: reviewBody.trim(),
            rating: reviewRating,
            visit_date: reviewVisitDate || null,
            visit_period: reviewVisitPeriod || null,
            criteria: reviewCriteria,
          } : null,
        });
        if (insertError) throw insertError;
        if (!suggestionId) throw new Error('The place submission could not be created.');

        if (photos.length) {
          const { data: authData, error: authError } = await supabase.auth.getUser();
          if (authError) throw authError;
          const userId = authData?.user?.id;
          if (!userId) throw new Error('Your place submission was saved, but photo upload requires an authenticated session.');
          for (const originalFile of photos) {
            const file = await optimizePlaceImage(originalFile);
            const extension = file.type === 'image/jpeg' ? 'jpg' : file.type.split('/')[1];
            const path = `${userId}/${suggestionId}/${crypto.randomUUID()}.${extension}`;
            const { data: uploadData, error: uploadError } = await supabase.storage.from('place-media').upload(path, file, {
              contentType: file.type,
              upsert: false,
            });
            if (uploadError) throw new Error(`Your place and review draft were saved, but a photo could not be uploaded: ${uploadError.message}`);
            const objectPath = uploadData?.path || path;
            const { error: metadataError } = await supabase.from('place_suggestion_media').insert({
              suggestion_id: suggestionId,
              uploaded_by: userId,
              object_path: objectPath,
              mime_type: file.type,
              byte_size: file.size,
              alt_text: `${values.name.trim()} community photo`,
            });
            if (metadataError) {
              await supabase.storage.from('place-media').remove([objectPath]);
              throw new Error(`Your place and review draft were saved, but photo details could not be stored: ${metadataError.message}`);
            }
          }
        }
        setSubmittedWithReview(includeReview);
      } else {
        if (Boolean(values.latitude?.trim()) !== Boolean(values.longitude?.trim())) {
          throw new Error('Provide both latitude and longitude, or leave both blank.');
        }
        const requestedChanges = {};
        for (const [key] of correctionFields) {
          if (values[key]?.trim()) requestedChanges[key] = key === 'latitude' || key === 'longitude' ? Number(values[key]) : values[key].trim();
        }
        if (hoursEnabled) {
          if (weeklyHours.some((day) => !day.schedule || (day.schedule === 'custom' && (!day.opens_at || !day.closes_at)))) {
            throw new Error('Choose a schedule for every weekday and enter both times for custom hours.');
          }
          requestedChanges.hours = weeklyHours.map((day) => ({
            weekday: day.weekday,
            is_closed: day.schedule === 'closed',
            all_day: day.schedule === 'all-day',
            opens_at: day.schedule === 'custom' ? day.opens_at : null,
            closes_at: day.schedule === 'custom' ? day.closes_at : null,
            closes_next_day: day.schedule === 'custom' && day.closes_next_day,
          }));
        }
        if (values.operatingStatus) requestedChanges.operating_status = values.operatingStatus;
        if (values.features.trim()) requestedChanges.features = values.features.split(',').map((feature) => feature.trim()).filter(Boolean);
        if (!Object.keys(requestedChanges).length) throw new Error('Add at least one factual change for the moderation team to review.');
        const { error: insertError } = await supabase.from('place_correction_requests').insert({
          place_id: place.id,
          requested_changes: requestedChanges,
          evidence_url: evidenceUrl,
        });
        if (insertError) throw insertError;
      }
      setSuccess(true);
    } catch (requestError) {
      setError(authErrorMessage(requestError));
    } finally {
      setSubmitting(false);
    }
  };

  const title = mode === 'correction' ? 'Suggest a factual correction.' : 'Add a place.';
  if (success) return <div className="page-shell submission-success">
    <div className="submitted-check"><ShieldCheck size={23} /></div>
    <p className="eyebrow">Received for review</p>
    <h1>{mode === 'correction' ? 'Thank you for helping us keep this listing accurate.' : 'Thank you for helping LENS grow.'}</h1>
    <p>{submittedWithReview
      ? 'Your place and review draft are linked in the moderation queue. The place must be approved first; the review will then receive its own policy review. Its rating will count only if the review is published.'
      : 'Your submission is in the moderation queue. It will not change a public listing until reviewed by the LENS team.'}</p>
    <Link className="button button-dark" to={mode === 'correction' ? `/places/${place.slug || place.id}` : '/explore'}>Continue exploring <ArrowRight size={15} /></Link>
  </div>;

  return <div className="page-shell place-submission-page">
    <div className="page-intro"><p className="eyebrow"><span className="eyebrow-line" /> A more complete directory</p><h1>{title}</h1><p>{mode === 'correction' ? <>Help us keep <b>{place.name}</b> accurate with a verifiable factual update. Reviews and ratings cannot be edited through this form.</> : 'Add a public-facing place that is missing. Check for duplicates, include the facts you know, and optionally share your experience in the same submission.'}</p></div>
    {!supabase && <div className="data-notice"><ShieldCheck size={16} /><p><b>Development preview.</b> You can explore this form with sample directory data, but duplicate checks and submission are unavailable. Nothing will be saved until LENS authentication and database services are configured.</p></div>}
    <div className="submission-policy-note"><ShieldCheck size={18} /><p>Suggestions provide factual listing information only. They do not grant an organization or its representatives control over public reviews, ratings or rankings.</p></div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <form className="place-submission-form" onSubmit={submit}>
      {mode === 'suggest' ? <>
        <label className="form-section"><span className="field-label">Official place name</span><input required maxLength={160} value={values.name} onChange={(event) => update('name', event.target.value)} autoComplete="organization" /></label>
        <div className="duplicate-check-row"><button type="button" className="button button-light" onClick={checkDuplicates} disabled={!supabase || checking || !values.name.trim()}><Search size={15} />{!supabase ? 'Duplicate check unavailable' : checking ? 'Checking…' : 'Check for duplicates'}</button><span>Check existing listings before submitting.</span></div>
        {duplicateChecked && <div className={`duplicate-results ${duplicates.length ? 'has-duplicates' : ''}`} role="status">{duplicates.length
          ? <><b>Similar listings found. Please check before continuing:</b>{duplicates.map((item) => <Link key={item.id} to={`/places/${item.slug || item.id}`}><MapPin size={14} /><span><b>{item.name}</b><small>{[item.category_name, item.locality, item.region, item.country_name].filter(Boolean).join(' · ')}</small></span><ArrowUpRight size={14} /></Link>)}<p>If this is genuinely a different place, continue and explain the distinction in your submission.</p></>
          : <p>No close matches found. Your suggestion will still be reviewed before publication.</p>}</div>}
        <label className="form-section"><span className="field-label">Category</span><select required value={values.categoryId} onChange={(event) => { update('categoryId', event.target.value); setValues((current) => ({ ...current, categoryId: event.target.value, subcategoryId: '' })); }}><option value="">Choose a category</option>{categories.map((item) => <option key={item.id || item.slug || item.name} value={item.id || item.slug || item.name}>{item.name}</option>)}</select></label>
        <label className="form-section"><span className="field-label">Subcategory <small>(optional)</small></span><select value={values.subcategoryId} disabled={!children.length} onChange={(event) => update('subcategoryId', event.target.value)}><option value="">Choose a subcategory</option>{children.map((item) => <option key={item.id || item.slug || item.name} value={item.id || item.slug || item.name}>{item.name}</option>)}</select></label>
        <label className="form-section"><span className="field-label">Description <small>(optional; only include verifiable facts)</small></span><textarea rows="4" maxLength={5000} value={values.description} onChange={(event) => update('description', event.target.value)} /></label>
        <label className="form-section"><span className="field-label">Other names or local spellings <small>(optional; one per line or comma-separated)</small></span><textarea rows="2" maxLength={2400} value={values.alternateNames} onChange={(event) => update('alternateNames', event.target.value)} /></label>
      </> : <div className="correction-place-summary"><MapPin size={17} /><div><b>{place.name}</b><span>{place.address || place.location || 'Address not provided'}</span></div></div>}

      {mode === 'suggest' ? <div className="submission-fields-grid">
        <label className="form-section"><span className="field-label">Street address <small>(optional)</small></span><input maxLength={160} value={values.address_line1} onChange={(event) => update('address_line1', event.target.value)} /></label>
        <label className="form-section"><span className="field-label">Neighbourhood <small>(optional)</small></span><input maxLength={100} value={values.neighbourhood} onChange={(event) => update('neighbourhood', event.target.value)} /></label>
        <label className="form-section"><span className="field-label">City or locality <small>(optional)</small></span><input maxLength={100} value={values.locality} onChange={(event) => update('locality', event.target.value)} /></label>
        {values.countryCode.trim().toUpperCase() === 'RW' ? <><label className="form-section"><span className="field-label">Province <small>(optional)</small></span><select value={values.region} onChange={(event) => { update('region', event.target.value); if (!RWANDA_DISTRICTS_BY_PROVINCE[event.target.value]?.includes(values.district)) update('district', ''); }}><option value="">Choose province</option>{RWANDA_PROVINCES.map((province) => <option key={province} value={province}>{province}</option>)}</select></label><label className="form-section"><span className="field-label">District <small>(optional)</small></span><select value={values.district} onChange={(event) => update('district', event.target.value)}><option value="">Choose district</option>{(RWANDA_DISTRICTS_BY_PROVINCE[values.region] || Object.values(RWANDA_DISTRICTS_BY_PROVINCE).flat()).map((district) => <option key={district} value={district}>{district}</option>)}</select></label></> : <><label className="form-section"><span className="field-label">District <small>(optional)</small></span><input maxLength={100} value={values.district} onChange={(event) => update('district', event.target.value)} /></label><label className="form-section"><span className="field-label">Province or region <small>(optional)</small></span><input maxLength={100} value={values.region} onChange={(event) => update('region', event.target.value)} /></label></>}
        <label className="form-section"><span className="field-label">Country code</span><input required minLength={2} maxLength={2} value={values.countryCode} onChange={(event) => update('countryCode', event.target.value.toUpperCase())} placeholder="RW" /></label>
        <label className="form-section"><span className="field-label">Country name <small>(optional)</small></span><input maxLength={100} value={values.countryName} onChange={(event) => update('countryName', event.target.value)} /></label>
        <label className="form-section"><span className="field-label">Time zone <small>(optional)</small></span><input maxLength={80} value={values.time_zone} onChange={(event) => update('time_zone', event.target.value)} placeholder="e.g. Africa/Kigali" /></label>
        <label className="form-section"><span className="field-label">Latitude <small>(optional)</small></span><input type="number" step="any" min="-90" max="90" value={values.latitude} onChange={(event) => update('latitude', event.target.value)} /></label>
        <label className="form-section"><span className="field-label">Longitude <small>(optional)</small></span><input type="number" step="any" min="-180" max="180" value={values.longitude} onChange={(event) => update('longitude', event.target.value)} /></label>
        <div className="submission-location-actions"><button type="button" className="text-link" onClick={useMyLocation}><LocateFixed size={15} /> Use my location</button>{locationMessage && <p role="status">{locationMessage}</p>}</div>
        <div className="form-section"><span className="field-label">Place photos <small>(optional, up to 5)</small></span><label className="photo-picker" htmlFor="place-photos"><Upload size={17} /> Add JPG, PNG or WebP photos, up to 15 MB each; images are optimized for faster loading<input id="place-photos" type="file" accept="image/jpeg,image/png,image/webp" capture="environment" multiple onChange={updatePhotos} /></label><small>Use genuine, unaltered photos of the building or place only; do not include people or visible faces. Submitted images are reviewed before publication.</small>{photoPreviews.length > 0 && <div className="review-preview-photos">{photoPreviews.map((url, index) => <div className="place-photo-preview" key={url}><img src={url} alt={`Selected place photo ${index + 1}`} /><button type="button" aria-label={`Remove selected place photo ${index + 1}`} onClick={() => setPhotos((current) => current.filter((_, photoIndex) => photoIndex !== index))}><Trash2 size={14} /></button></div>)}</div>}</div>
        <label className="form-section"><span className="field-label">Official website <small>(optional)</small></span><input type="url" pattern="https://.*" value={values.websiteUrl} onChange={(event) => update('websiteUrl', event.target.value)} placeholder="https://" /></label>
        <label className="form-section"><span className="field-label">Public phone number <small>(optional)</small></span><input type="tel" maxLength={100} value={values.phone} onChange={(event) => update('phone', event.target.value)} /></label>
        <label className="form-section"><span className="field-label">Public email <small>(optional)</small></span><input type="email" value={values.email} onChange={(event) => update('email', event.target.value)} /></label>
        <p className="field-note"><small>A city/locality or street address is required so reviewers can distinguish and locate the place.</small></p>
      </div> : <div className="submission-fields-grid">
        {correctionFields.map(([key, label]) => <label className="form-section" key={key}><span className="field-label">{label} <small>(leave blank if unchanged)</small></span><input type={key === 'latitude' || key === 'longitude' ? 'number' : 'text'} step={key === 'latitude' || key === 'longitude' ? 'any' : undefined} min={key === 'latitude' ? '-90' : key === 'longitude' ? '-180' : undefined} max={key === 'latitude' ? '90' : key === 'longitude' ? '180' : undefined} value={values[key] || ''} onChange={(event) => update(key, event.target.value)} /></label>)}
        <label className="form-section"><span className="field-label">Operating status</span><select value={values.operatingStatus} onChange={(event) => update('operatingStatus', event.target.value)}><option value="">No change</option><option value="open">Open</option><option value="temporarily_closed">Temporarily closed</option><option value="permanently_closed">Permanently closed</option><option value="unknown">Unknown</option></select></label>
        <label className="form-section"><span className="field-label">Features and amenities <small>(comma-separated; optional)</small></span><input value={values.features} onChange={(event) => update('features', event.target.value)} /></label>
        <fieldset className="hours-correction-fieldset">
          <legend>Weekly opening hours</legend>
          <label className="hours-correction-toggle"><input type="checkbox" checked={hoursEnabled} onChange={(event) => setHoursEnabled(event.target.checked)} /> Suggest a complete weekly schedule <small>Only include hours supported by a reliable source.</small></label>
          {hoursEnabled && <div className="weekly-hours-editor">{weeklyHours.map((day) => <div className="weekly-hours-row" key={day.weekday}><b>{weekdays[day.weekday]}</b><select aria-label={`${weekdays[day.weekday]} schedule`} required value={day.schedule} onChange={(event) => updateDayHours(day.weekday, 'schedule', event.target.value)}><option value="">Choose schedule</option><option value="custom">Set hours</option><option value="closed">Closed</option><option value="all-day">Open 24 hours</option></select>{day.schedule === 'custom' && <><label><span className="sr-only">{weekdays[day.weekday]} opens at</span><input type="time" required value={day.opens_at} onChange={(event) => updateDayHours(day.weekday, 'opens_at', event.target.value)} /></label><label><span className="sr-only">{weekdays[day.weekday]} closes at</span><input type="time" required value={day.closes_at} onChange={(event) => updateDayHours(day.weekday, 'closes_at', event.target.value)} /></label><label className="overnight-hours"><input type="checkbox" checked={day.closes_next_day} onChange={(event) => updateDayHours(day.weekday, 'closes_next_day', event.target.checked)} /> Next day</label></>}</div>)}</div>}
        </fieldset>
      </div>}
      {mode === 'suggest' && <fieldset className="submission-review-fieldset">
        <legend>Share your experience now <span>(optional)</span></legend>
        <label className="checkbox-field"><input type="checkbox" checked={includeReview} onChange={(event) => setIncludeReview(event.target.checked)} /><span>Write a review with this place submission</span></label>
        {includeReview && <div className="submission-review-fields">
          <fieldset className="form-section rating-field"><legend className="field-label">Your overall experience</legend><div className="rating-picker" role="radiogroup" aria-label="Overall experience rating">{[1, 2, 3, 4, 5].map((value) => <button key={value} type="button" className={reviewRating >= value ? 'active' : ''} aria-label={`${value} ${value === 1 ? 'star' : 'stars'}`} aria-checked={reviewRating === value} role="radio" onClick={() => setReviewRating(value)}><Star size={27} fill={reviewRating >= value ? 'currentColor' : 'none'} /></button>)}</div><small>{reviewRating ? `${reviewRating} out of 5 selected` : 'Select an overall rating.'}</small></fieldset>
          {ratingCriteria.length > 0 && <fieldset className="form-section criteria-field"><legend className="field-label">Rate the details <span>(optional)</span></legend>{ratingCriteria.map((criterion) => <div className="criterion-row" key={criterion.id}><span>{criterion.label}</span><div className="criterion-stars" role="radiogroup" aria-label={criterion.label}>{[1, 2, 3, 4, 5].map((value) => <button key={value} type="button" role="radio" aria-label={`${value} ${value === 1 ? 'star' : 'stars'}`} aria-checked={reviewCriteria[criterion.slug] === value} className={(reviewCriteria[criterion.slug] || 0) >= value ? 'active' : ''} onClick={() => setReviewCriteria((current) => ({ ...current, [criterion.slug]: value }))}><Star size={17} fill={(reviewCriteria[criterion.slug] || 0) >= value ? 'currentColor' : 'none'} /></button>)}</div></div>)}</fieldset>}
          <label className="form-section"><span className="field-label">Review title</span><input required minLength={4} maxLength={90} value={reviewTitle} onChange={(event) => setReviewTitle(event.target.value)} placeholder="Sum up your visit" /></label>
          <label className="form-section"><span className="field-label">Your experience</span><textarea required minLength={30} maxLength={1500} rows="5" value={reviewBody} onChange={(event) => setReviewBody(event.target.value)} placeholder="Share what happened during your own visit. Specific and honest feedback helps other people." /><div className="field-note"><small>Keep it relevant and based on your own experience.</small><small>{reviewBody.length}/1,500 characters</small></div></label>
          <div className="submission-fields-grid">
            <label className="form-section"><span className="field-label">When did you visit? <small>(optional)</small></span><input type="date" max={new Date().toISOString().slice(0, 10)} value={reviewVisitDate} disabled={Boolean(reviewVisitPeriod)} onChange={(event) => setReviewVisitDate(event.target.value)} /></label>
            <label className="form-section"><span className="field-label">Or choose an approximate period</span><select value={reviewVisitPeriod} disabled={Boolean(reviewVisitDate)} onChange={(event) => setReviewVisitPeriod(event.target.value)}><option value="">No visit period provided</option>{visitPeriods.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          </div>
          <label className="checkbox-field"><input type="checkbox" required /><span>I confirm this is my honest experience and I agree to the <Link to="/guidelines">Community Guidelines</Link>.</span></label>
          <p className="field-note"><small>The review remains private until the place is approved and the review separately passes policy moderation. Negative or critical feedback is not itself a reason for removal.</small></p>
        </div>}
      </fieldset>}
      <label className="form-section"><span className="field-label">Evidence link <small>(optional; use a public, credible source)</small></span><input type="url" pattern="https://.*" value={values.evidenceUrl} onChange={(event) => update('evidenceUrl', event.target.value)} placeholder="https://" /></label>
      <p className="field-note"><small>Submissions are private until reviewed. Do not include personal or sensitive information.</small></p>
      <div className="submission-actions"><button type="submit" className="button button-dark" disabled={!supabase || submitting}>{!supabase ? 'Submission unavailable in preview' : submitting ? 'Submitting…' : mode === 'correction' ? 'Submit correction' : includeReview ? 'Submit place and review' : 'Submit place suggestion'} <ArrowRight size={15} /></button><Link className="text-link" to={mode === 'correction' ? `/places/${place.slug || place.id}` : '/explore'}>Cancel</Link></div>
    </form>
  </div>;
}
