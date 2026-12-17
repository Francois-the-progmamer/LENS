import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, ShieldCheck, Star, Trash2, Upload } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { usePlaceData } from '../data/PlaceDataContext';
import { authErrorMessage, supabase } from '../lib/supabase';
import { fetchRatingCriteria, uploadReviewPhotos } from '../lib/reviewService';

const visitPeriods = [
  ['past-week', 'Within the past week'],
  ['past-month', 'Within the past month'],
  ['1-3-months', '1–3 months ago'],
  ['3-6-months', '3–6 months ago'],
  ['6-12-months', '6–12 months ago'],
  ['over-1-year', 'More than a year ago'],
];

export default function WriteReview() {
  const [searchParams] = useSearchParams();
  const { user, configured, role } = useAuth();
  const { places, loading: placesLoading, error: placesError } = usePlaceData();
  const formRef = useRef(null);
  const initialPlace = searchParams.get('place') || '';
  const editingId = searchParams.get('review') || '';
  const [placeId, setPlaceId] = useState('');
  const [reviewStatus, setReviewStatus] = useState('');
  const [rating, setRating] = useState(0);
  const [criteria, setCriteria] = useState({});
  const [ratingCriteria, setRatingCriteria] = useState([]);
  const [criteriaLoading, setCriteriaLoading] = useState(false);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [visitDate, setVisitDate] = useState('');
  const [visitPeriod, setVisitPeriod] = useState('');
  const [photos, setPhotos] = useState([]);
  const [photoCount, setPhotoCount] = useState(0);
  const [photoPreviews, setPhotoPreviews] = useState([]);
  const [editLoading, setEditLoading] = useState(Boolean(editingId));
  const [previewOpen, setPreviewOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const [submitted, setSubmitted] = useState('');
  const [resultPlace, setResultPlace] = useState(null);

  const selectedPlace = useMemo(() => places.find((place) => place.id === placeId), [places, placeId]);
  const canEdit = !['moderator', 'administrator'].includes(role)
    && (!reviewStatus || ['pending', 'published'].includes(reviewStatus));

  useEffect(() => {
    if (!placeId && initialPlace && !editingId) {
      const match = places.find((place) => place.slug === initialPlace || place.id === initialPlace || place.name === initialPlace);
      if (match) setPlaceId(match.id);
    }
  }, [places, initialPlace, placeId, editingId]);

  useEffect(() => {
    if (!editingId || !configured || !user) { setEditLoading(false); return undefined; }
    let active = true;
    setEditLoading(true);
    supabase.from('reviews')
      .select('id,place_id,title,body,overall_rating,visit_date,visit_period,status,ratings:review_ratings(rating,criterion:rating_criteria!review_ratings_criterion_id_fkey(slug)),media:review_media!review_media_review_id_fkey(object_path,status)')
      .eq('id', editingId)
      .eq('author_id', user.id)
      .maybeSingle()
      .then(({ data, error: loadError }) => {
        if (loadError) throw loadError;
        if (!data) throw new Error('This review is not available to your account.');
        if (!active) return;
        setPlaceId(data.place_id);
        setReviewStatus(data.status);
        setTitle(data.title);
        setBody(data.body);
        setRating(data.overall_rating);
        setVisitDate(data.visit_date || '');
        setVisitPeriod(data.visit_period || '');
        setPhotoCount((data.media || []).length);
        setCriteria(Object.fromEntries((data.ratings || [])
          .filter((item) => item.criterion?.slug !== 'overall')
          .map((item) => [item.criterion.slug, item.rating])));
        setError('');
      })
      .catch((loadError) => { if (active) setError(loadError.message || 'This review could not be loaded.'); })
      .finally(() => { if (active) setEditLoading(false); });
    return () => { active = false; };
  }, [configured, editingId, user?.id]);

  useEffect(() => {
    if (!selectedPlace?.categoryId || !supabase) {
      setRatingCriteria([]);
      return undefined;
    }
    let active = true;
    setCriteriaLoading(true);
    fetchRatingCriteria(selectedPlace.categoryId, { includeInactive: Boolean(editingId) })
      .then((criteriaRows) => { if (active) setRatingCriteria(criteriaRows); })
      .catch((loadError) => { if (active) setError(loadError.message || 'Review criteria could not be loaded.'); })
      .finally(() => { if (active) setCriteriaLoading(false); });
    return () => { active = false; };
  }, [editingId, selectedPlace?.categoryId]);

  useEffect(() => {
    const urls = photos.map((file) => URL.createObjectURL(file));
    setPhotoPreviews(urls);
    return () => urls.forEach((url) => URL.revokeObjectURL(url));
  }, [photos]);

  const validateDraft = () => {
    if (!placeId) { setError('Choose a place before continuing.'); return false; }
    if (!rating) { setError('Choose an overall experience rating to continue.'); return false; }
    if (title.trim().length < 4 || title.trim().length > 90) { setError('A review title must be between 4 and 90 characters.'); return false; }
    if (body.trim().length < 30 || body.trim().length > 1500) { setError('Your experience must be between 30 and 1,500 characters.'); return false; }
    if (visitDate && visitPeriod) { setError('Choose an exact visit date or an approximate period, not both.'); return false; }
    if (photos.length + photoCount > 5) { setError('A review can include up to five photos in total.'); return false; }
    setError('');
    return true;
  };

  const openPreview = () => {
    if (formRef.current && !formRef.current.reportValidity()) return;
    if (validateDraft()) setPreviewOpen(true);
  };

  const submit = async (event) => {
    event.preventDefault();
    if (!validateDraft()) { setPreviewOpen(false); return; }
    if (!supabase) {
      setError('Development preview only: this review was not submitted. Configure LENS authentication and database services before contributing.');
      return;
    }
    if (!selectedPlace) { setError('The selected place is no longer available. Choose another place.'); return; }
    if (editingId && !canEdit) { setError('This review is closed to edits under its current moderation status.'); return; }

    setSubmitting(true);
    setError('');
    setSubmitted('');
    setResultPlace(selectedPlace);
    const reviewArguments = {
      review_title: title.trim(),
      review_body: body.trim(),
      experience_rating: rating,
      date_visited: visitDate || null,
      criteria,
      review_visit_period: visitPeriod || null,
    };

    try {
      let reviewId = editingId;
      if (editingId) {
        const { error: editError } = await supabase.rpc('edit_review', {
          target_review_id: editingId,
          ...reviewArguments,
        });
        if (editError) throw editError;
      } else {
        const { data, error: submissionError } = await supabase.rpc('submit_review', {
          target_place_id: placeId,
          ...reviewArguments,
        });
        if (submissionError) throw submissionError;
        reviewId = data;
      }

      let photoMessage = '';
      if (photos.length) {
        try {
          await uploadReviewPhotos(reviewId, user.id, photos);
        } catch (photoError) {
          photoMessage = ` The review was saved, but one or more photos could not be attached: ${photoError.message}`;
        }
      }
      setSubmitted(`${editingId ? 'Your updated review has been returned to moderation. It will be public again after approval.' : 'Your review was submitted for LENS moderation. It will not be public until approved.'}${photoMessage}`);
    } catch (requestError) {
      setError(authErrorMessage(requestError));
    } finally {
      setSubmitting(false);
    }
  };

  const deleteReview = async () => {
    if (!editingId || deleting || !window.confirm('Delete this review? This cannot be undone.')) return;
    setDeleting(true);
    setError('');
    try {
      const { data: paths, error: deleteError } = await supabase.rpc('delete_own_review', {
        target_review_id: editingId,
      });
      if (deleteError) throw deleteError;
      setSubmitted('Your review has been deleted.');
      if (paths?.length) {
        const { error: cleanupError } = await supabase.storage.from('review-media').remove(paths);
        if (cleanupError) {
          setSubmitted('Your review has been deleted, but its photo files could not all be removed. Please contact LENS support.');
        }
      }
    } catch (requestError) {
      setError(authErrorMessage(requestError));
    } finally {
      setDeleting(false);
    }
  };

  const updateCriterion = (slug, value) => setCriteria((current) => ({ ...current, [slug]: value }));
  const updatePhotos = (event) => {
    const files = Array.from(event.target.files || []);
    const availableSlots = Math.max(0, 5 - photoCount);
    setPhotos(files.slice(0, availableSlots));
    setError(files.length > availableSlots ? `Only ${availableSlots} additional photo${availableSlots === 1 ? '' : 's'} can be attached to this review.` : '');
  };

  if (editLoading || placesLoading) return <div className="form-page page-shell"><p role="status">Loading your review…</p></div>;

  return <div className="form-page page-shell">
    <div className="form-intro"><p className="eyebrow"><span className="eyebrow-line" /> Pass it on</p><h1>Your experience<br /><em>can help someone.</em></h1><p>Tell us what it was really like. A useful review is honest, specific and grounded in your own visit.</p><div className="review-integrity"><ShieldCheck size={17} /><p>Reviews are published only after community policy checks. A business connection never grants control over reviews or ratings.</p></div></div>
    {!supabase && <div className="data-notice"><ShieldCheck size={16} /><p><b>Development preview.</b> Sample places and form previews are available, but no account or review will be created until LENS authentication and database services are configured.</p></div>}
    {submitted ? <div className="submitted-panel"><div className="submitted-check"><Check size={24} /></div><p className="eyebrow">{editingId && submitted.startsWith('Your review has been deleted') ? 'Review deleted' : 'Thank you for sharing'}</p><h2>{submitted.startsWith('Your review has been deleted') ? 'Your review is removed.' : editingId ? 'Your review is back in moderation.' : 'Your experience is in the queue.'}</h2><p>{submitted}</p><Link className="button button-dark" to={resultPlace ? `/places/${resultPlace.slug || resultPlace.id}` : '/contributions'}>Keep exploring <ArrowRight size={16} /></Link></div> :
      ['moderator', 'administrator'].includes(role) ? <div className="submitted-panel"><div className="submitted-check"><ShieldCheck size={22} /></div><p className="eyebrow">Platform independence</p><h2>Staff accounts don’t submit public reviews.</h2><p>Only ordinary public member accounts can contribute customer reviews. Moderator and administrator access does not include review privileges.</p><Link className="button button-light" to="/explore">Explore places <ArrowRight size={16} /></Link></div> :
      <form className="review-form" ref={formRef} onSubmit={submit}>
        {previewOpen ? <section className="review-preview" aria-labelledby="review-preview-heading">
          <p className="eyebrow">Preview · not public yet</p><h2 id="review-preview-heading">{title.trim()}</h2><p className="review-preview-place">{selectedPlace?.name} · {selectedPlace?.location || selectedPlace?.category}</p><p className="review-preview-rating" aria-label={`${rating} out of 5 stars`}>{'★'.repeat(rating)}{'☆'.repeat(5 - rating)} <b>{rating}/5</b></p><p className="review-preview-body">{body.trim()}</p>
          {(visitDate || visitPeriod) && <p className="review-transparency">{visitDate ? `Visited ${visitDate}` : visitPeriods.find(([value]) => value === visitPeriod)?.[1]}</p>}
          {Object.keys(criteria).length > 0 && <div className="review-criteria">{ratingCriteria.filter((item) => criteria[item.slug]).map((item) => <span key={item.slug}>{item.label}: <b>{criteria[item.slug]}/5</b></span>)}</div>}
          {(photoPreviews.length > 0 || photoCount > 0) && <div className="review-preview-photos">{photoPreviews.map((url) => <img src={url} alt="Selected photo preview" key={url} />)}{photoCount > 0 && <small>{photoCount} existing photo{photoCount === 1 ? '' : 's'} will remain attached.</small>}</div>}
          <p className="review-preview-note"><ShieldCheck size={15} /> This review will be checked against the Community Guidelines before it becomes public.</p>
          {!supabase && <p className="form-error" role="status">Development preview only. No account or review is being created.</p>}
          <div className="review-preview-actions"><button type="button" className="button button-light" onClick={() => setPreviewOpen(false)}><ArrowLeft size={15} /> Back to edit</button><button className="button button-dark submit-review" type="submit" disabled={!supabase || submitting || !canEdit}>{!supabase ? 'Submission unavailable in preview' : submitting ? 'Submitting…' : editingId ? 'Save changes for review' : 'Submit for moderation'} <ArrowRight size={16} /></button></div>
        </section> : <>
          <div className="form-section"><label className="field-label" htmlFor="review-place">Which place did you visit?</label><select id="review-place" name="place" value={placeId} onChange={(event) => { setPlaceId(event.target.value); setCriteria({}); }} required disabled={Boolean(editingId) || placesLoading || Boolean(placesError)}><option value="">{placesLoading ? 'Loading places…' : 'Choose a published place'}</option>{places.map((place) => <option key={place.id} value={place.id}>{place.name} · {place.location || place.category}</option>)}</select>{placesError && <small className="form-error">{placesError}</small>}{!placesLoading && !placesError && places.length === 0 && <small>No published places are available yet.</small>}{!editingId && <Link className="text-link add-place-review-link" to="/suggest-place?continue=review" state={user ? { reviewDraft: { title, body, rating, visitDate, visitPeriod } } : undefined}>Can’t find the place? Add it and write a review <ArrowRight size={14} /></Link>}</div>
          {editingId && reviewStatus && !canEdit && <p className="form-error" role="alert">This review cannot be edited while its moderation status is “{reviewStatus}”.</p>}
          <fieldset className="form-section rating-field"><legend className="field-label">How was your experience overall?</legend><div className="rating-picker" role="radiogroup" aria-label="Overall experience rating">{[1, 2, 3, 4, 5].map((value) => <button key={value} type="button" className={rating >= value ? 'active' : ''} aria-label={`${value} ${value === 1 ? 'star' : 'stars'}`} aria-checked={rating === value} role="radio" onClick={() => setRating(value)}><Star size={30} fill={rating >= value ? 'currentColor' : 'none'} /></button>)}</div><small>{rating ? `${rating} out of 5 selected` : 'Select an overall rating.'}</small></fieldset>
          <fieldset className="form-section criteria-field"><legend className="field-label">Rate the details <span>(optional)</span></legend>{criteriaLoading ? <small role="status">Loading criteria for this place…</small> : ratingCriteria.length ? ratingCriteria.map((criterion) => <div className="criterion-row" key={criterion.id}><span>{criterion.label}{!criterion.is_active && <small className="criterion-inactive">No longer offered</small>}</span><div className="criterion-stars" role="radiogroup" aria-label={criterion.label}>{[1, 2, 3, 4, 5].map((value) => <button key={value} type="button" role="radio" aria-label={`${value} ${value === 1 ? 'star' : 'stars'}`} aria-checked={criteria[criterion.slug] === value} className={(criteria[criterion.slug] || 0) >= value ? 'active' : ''} disabled={!criterion.is_active} onClick={() => updateCriterion(criterion.slug, value)}><Star size={17} fill={(criteria[criterion.slug] || 0) >= value ? 'currentColor' : 'none'} /></button>)}</div></div>) : <small>No category-specific criteria are configured yet; an overall rating is enough.</small>}</fieldset>
          <div className="form-section"><label className="field-label" htmlFor="review-title">Give your review a title</label><input id="review-title" name="title" value={title} onChange={(event) => setTitle(event.target.value)} required minLength="4" maxLength="90" placeholder="Sum up your visit in a few words" /></div>
          <div className="form-section"><label className="field-label" htmlFor="review-story">Tell us about your experience</label><textarea id="review-story" name="story" value={body} onChange={(event) => setBody(event.target.value)} required minLength="30" maxLength="1500" rows="6" placeholder="What should someone know before they go? Think about what stood out, what was useful, or what you wish you’d known." /><div className="field-note"><small>Keep it kind, relevant and based on your own experience.</small><small>{body.length}/1,500 characters</small></div></div>
          <div className="form-section"><label className="field-label" htmlFor="visit-date">When did you visit?</label><input id="visit-date" type="date" name="visit_date" value={visitDate} max={new Date().toISOString().slice(0, 10)} disabled={Boolean(visitPeriod)} onChange={(event) => setVisitDate(event.target.value)} /><label className="field-label visit-period-label" htmlFor="visit-period">Or choose an approximate period <span>(optional)</span></label><select id="visit-period" name="visit_period" value={visitPeriod} disabled={Boolean(visitDate)} onChange={(event) => setVisitPeriod(event.target.value)}><option value="">No visit date provided</option>{visitPeriods.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select><small>Share only the detail you’re comfortable providing.</small></div>
          <div className="form-section"><label className="field-label" htmlFor="review-photos">Add photos <span>(optional, up to 5)</span></label><label className="photo-picker" htmlFor="review-photos"><Upload size={17} /> Add original JPG, PNG or WebP photos, up to 8 MB each<input id="review-photos" type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={updatePhotos} /></label><small>Share genuine, unaltered photos of the building or place only; do not include people or visible faces. Images are reviewed before publication.</small>{(photoCount > 0 || photos.length > 0) && <small>{photoCount + photos.length} of 5 photos attached{photoCount > 0 ? ` · ${photoCount} already on this review` : ''}</small>}{photoPreviews.length > 0 && <div className="review-preview-photos">{photoPreviews.map((url) => <img src={url} alt="Selected review photo" key={url} />)}</div>}</div>
          <label className="checkbox-field"><input type="checkbox" required /><span>I confirm this is my honest experience and I agree to the <Link to="/guidelines">Community Guidelines</Link>.</span></label>
          {error && <p className="form-error" role="alert">{error}</p>}
          {editingId && <button className="review-delete-button" type="button" onClick={deleteReview} disabled={deleting || !canEdit}><Trash2 size={15} /> {deleting ? 'Deleting…' : 'Delete this review'}</button>}
          <button className="button button-light submit-review" type="button" onClick={openPreview} disabled={placesLoading || Boolean(placesError) || !places.length || !canEdit}>Preview your review <ArrowRight size={16} /></button>
          <p className="form-privacy"><ShieldCheck size={15} /> Only published reviews are publicly visible.</p>
        </>}
      </form>}
  </div>;
}
