import { useCallback, useEffect, useState } from 'react';
import { ArrowRight, ArrowUpRight, Check, FolderTree, Plus, ShieldCheck, Star, X, Clock3, Activity, Settings, RotateCcw } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { authErrorMessage, supabase } from '../lib/supabase';
import { hideUnavailableImage } from '../lib/images';

function ReviewModerationQueue() {
  const [reviews, setReviews] = useState([]);
  const [comments, setComments] = useState([]);
  const [reports, setReports] = useState([]);
  const [placeSuggestions, setPlaceSuggestions] = useState([]);
  const [placeCorrections, setPlaceCorrections] = useState([]);
  const [appeals, setAppeals] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState('');
  const [message, setMessage] = useState('');
  const [reviewDecision, setReviewDecision] = useState(null);

  const loadQueue = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [reviewResult, commentResult, reportResult, suggestionResult, correctionResult, appealsResult] = await Promise.all([
        supabase.from('reviews')
          .select('id,title,body,overall_rating,created_at,author:profiles!reviews_author_id_fkey(handle,display_name),place:places!reviews_place_id_fkey(slug,name),media:review_media!review_media_review_id_fkey(object_path,mime_type)')
          .eq('status', 'pending').order('created_at', { ascending: true }).limit(100),
        supabase.from('comments')
          .select('id,body,created_at,review:reviews!comments_review_id_fkey(title),author:profiles!comments_author_id_fkey(display_name)')
          .eq('status', 'pending').order('created_at', { ascending: true }).limit(100),
        supabase.from('moderation_cases')
          .select('id,status,created_at,resolution,report:reports!moderation_cases_report_id_fkey(id,reason,details,evidence_url,additional_information,review_id,place_id,comment_id,review:reviews!reports_review_id_fkey(id,title,body,overall_rating,author_id),place:places!reports_place_id_fkey(name),comment:comments!reports_comment_id_fkey(body))')
          .in('status', ['open', 'in_review', 'awaiting_information']).order('created_at', { ascending: true }).limit(100),
        supabase.from('place_suggestions')
          .select('id,candidate_name,description,website_url,evidence_url,address_line1,locality,district,region,country_code,country_name,created_at,category:place_categories!place_suggestions_category_id_fkey(name),subcategory:place_categories!place_suggestions_subcategory_id_fkey(name),media:place_suggestion_media(object_path,alt_text,mime_type)')
          .eq('status', 'pending').order('created_at', { ascending: true }).limit(100),
        supabase.from('place_correction_requests')
          .select('id,requested_changes,evidence_url,created_at,place:places!place_correction_requests_place_id_fkey(name,slug)')
          .eq('status', 'pending').order('created_at', { ascending: true }).limit(100),
        supabase.from('moderation_appeals')
          .select('id,action_id,appellant_id,appeal_reason,evidence_url,created_at,action:moderation_actions!moderation_appeals_action_id_fkey(action,target_type,target_id,reason)')
          .eq('status', 'pending').order('created_at', { ascending: true }).limit(100),
      ]);
      const queryError = reviewResult.error || commentResult.error || reportResult.error || suggestionResult.error || correctionResult.error || appealsResult.error;
      if (queryError) throw queryError;
      const reviewRows = await Promise.all((reviewResult.data || []).map(async (review) => {
        const media = await Promise.all((review.media || []).map(async (item) => {
          const { data, error: signedError } = await supabase.storage
            .from('review-media')
            .createSignedUrl(item.object_path, 60 * 30);
          if (signedError) throw signedError;
          return { ...item, url: data.signedUrl };
        }));
        return { ...review, media };
      }));
      const suggestionRows = await Promise.all((suggestionResult.data || []).map(async (suggestion) => {
        const media = await Promise.all((suggestion.media || []).map(async (item) => {
          const { data, error: signedError } = await supabase.storage
            .from('place-media')
            .createSignedUrl(item.object_path, 60 * 30);
          if (signedError) throw signedError;
          return { ...item, url: data.signedUrl };
        }));
        return { ...suggestion, media };
      }));
      setReviews(reviewRows);
      setComments(commentResult.data || []);
      setReports(reportResult.data || []);
      setPlaceSuggestions(suggestionRows);
      setPlaceCorrections(correctionResult.data || []);
      setAppeals(appealsResult.data || []);
    } catch (loadError) {
      setError(loadError.message || 'The moderation queue could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadQueue(); }, [loadQueue]);

  const moderateReview = async (review, decision, violation, reason) => {
    setBusyId(review.id);
    setError('');
    setMessage('');
    const { error: updateError } = await supabase.rpc('record_review_decision', {
      target_review_id: review.id,
      decision,
      policy_violation: violation || null,
      decision_reason: reason.trim(),
    });
    if (updateError) setError(authErrorMessage(updateError));
    else {
      setMessage(`Review decision recorded. ${decision === 'remove' ? 'Removal' : 'Publication'} is in the moderation history.`);
      setReviewDecision(null);
      await loadQueue();
    }
    setBusyId('');
  };

  const moderateComment = async (comment, decision) => {
    setBusyId(comment.id);
    setError('');
    setMessage('');
    const reason = window.prompt(`Record the reason for this ${decision === 'publish' ? 'publication' : 'removal'} (at least 10 characters):`);
    if (reason === null) { setBusyId(''); return; }
    const { error: updateError } = await supabase.rpc('decide_comment', {
      target_comment_id: comment.id,
      decision,
      decision_reason: reason.trim(),
    });
    if (updateError) setError(authErrorMessage(updateError));
    else {
      setMessage(`Comment decision recorded.`);
      await loadQueue();
    }
    setBusyId('');
  };

  const resolveCase = async (moderationCase, decision) => {
    setBusyId(moderationCase.id);
    setError('');
    const prompts = {
      resolve: 'Record the evidence-based decision (at least 10 characters):',
      dismiss: 'Why is this report invalid or unsupported? (at least 10 characters):',
      request_information: 'What additional information should the reporter provide? (at least 10 characters):',
    };
    const reason = window.prompt(prompts[decision]);
    if (reason === null) { setBusyId(''); return; }
    const { error: updateError } = await supabase.rpc('decide_moderation_case', {
      target_case_id: moderationCase.id,
      decision,
      decision_reason: reason.trim(),
    });
    if (updateError) setError(authErrorMessage(updateError));
    else {
      setMessage('Moderation case updated.');
      await loadQueue();
    }
    setBusyId('');
  };

  const moderateListing = async (listing, submissionType, decision) => {
    setBusyId(listing.id);
    setError('');
    setMessage('');
    const note = window.prompt(`Record the evidence-based reason for this ${decision} decision (at least 10 characters):`);
    if (note === null) { setBusyId(''); return; }
    const { error: updateError } = await supabase.rpc('decide_listing_submission', {
      submission_type: submissionType,
      submission_id: listing.id,
      decision,
      decision_reason: note.trim(),
    });
    if (updateError) setError(authErrorMessage(updateError));
    else {
      setMessage(decision === 'accepted' ? 'Listing information was reviewed and applied.' : 'Listing request was rejected.');
      if (decision === 'accepted') window.dispatchEvent(new Event('lens:places-updated'));
      await loadQueue();
    }
    setBusyId('');
  };

  const decideAppeal = async (appeal, decision) => {
    const note = window.prompt(`Record the reason for ${decision === 'accepted' ? 'accepting' : 'rejecting'} this appeal (at least 10 characters):`);
    if (note === null) return;
    setBusyId(appeal.id);
    setError('');
    const { error: decisionError } = await supabase.rpc('decide_moderation_appeal', {
      target_appeal_id: appeal.id,
      decision,
      decision_reason: note.trim(),
    });
    if (decisionError) setError(authErrorMessage(decisionError));
    else {
      setMessage(`Appeal ${decision}.`);
      await loadQueue();
    }
    setBusyId('');
  };

  const issueAccountAction = async (subjectId, action) => {
    const reason = window.prompt(`Record the policy reason for this ${action === 'warn_user' ? 'warning' : 'restriction'} (at least 10 characters):`);
    if (reason === null) return;
    let hours = null;
    if (action === 'restrict_user') {
      const duration = window.prompt('Restriction duration in hours (1-8760), or leave blank for permanent:');
      if (duration === null) return;
      hours = duration.trim() ? Number(duration) : null;
      if (hours !== null && (!Number.isInteger(hours) || hours < 1 || hours > 8760)) {
        setError('Enter a whole number from 1 to 8760, or leave the duration blank for a permanent restriction.');
        return;
      }
    }
    setBusyId(subjectId);
    setError('');
    const { error: actionError } = await supabase.rpc('issue_account_action', {
      target_user_id: subjectId,
      action_type: action,
      action_reason: reason.trim(),
      restriction_hours: hours,
    });
    if (actionError) setError(authErrorMessage(actionError));
    else {
      setMessage(action === 'warn_user' ? 'Warning recorded.' : 'Account restriction recorded.');
      await loadQueue();
    }
    setBusyId('');
  };

  return <section className="moderation-section">
    <div className="section-heading"><div><p className="eyebrow">Community safety</p><h2>Review queue</h2></div><button className="button button-light" onClick={loadQueue}>Refresh <ArrowRight size={14} /></button></div>
    <p className="settings-note">Apply the published Community and Review Policies consistently. A low rating, negative experience, disagreement, embarrassment or reputational impact is never itself a policy violation. Approve only genuine place photos with no people or visible faces.</p>
    {error && <p className="form-error" role="alert">{error}</p>}{message && <p className="auth-feedback" role="status">{message}</p>}{loading && <p role="status">Loading moderator queueâ€¦</p>}
    <div className="moderation-list">{reviews.map((review) => <article className="moderation-card" key={review.id}>
      <div className="moderation-meta"><span>{review.place?.name || 'Unknown place'}</span><span>{review.author?.display_name || 'Former member'} Â· {new Date(review.created_at).toLocaleDateString()}</span></div>
      <h3>{review.title}</h3><div className="moderation-rating">Overall: {review.overall_rating}/5</div><p>{review.body}</p>
      {review.media.length > 0 && <div className="review-photos">{review.media.map((photo) => <img key={photo.object_path} src={photo.url} alt="Photo submitted with this review" loading="lazy" onError={hideUnavailableImage} />)}</div>}
      <div className="moderation-controls"><button className="button button-dark" disabled={busyId === review.id} onClick={() => setReviewDecision({ review, decision: 'publish' })}><Check size={15} /> Publish</button><button className="button button-danger" disabled={busyId === review.id} onClick={() => setReviewDecision({ review, decision: 'remove' })}><X size={15} /> Remove for policy violation</button></div>
      {reviewDecision?.review.id === review.id && <ReviewDecisionForm
        decision={reviewDecision.decision}
        busy={busyId === review.id}
        onCancel={() => setReviewDecision(null)}
        onSubmit={(violation, reason) => moderateReview(review, reviewDecision.decision, violation, reason)}
      />}
    </article>)}</div>
    {!loading && !reviews.length && <p className="settings-note">No submitted reviews are awaiting moderation.</p>}

    <div className="section-heading cases-heading"><div><p className="eyebrow">Community conversations</p><h2>Comments awaiting review</h2></div></div>
    {!loading && !comments.length && <p className="settings-note">There are no comments waiting for review.</p>}
    <div className="moderation-list">{comments.map((comment) => <article className="moderation-card" key={comment.id}><div className="moderation-meta"><span>{comment.review?.title || 'Review discussion'}</span><span>{comment.author?.display_name || 'Former member'} Â· {new Date(comment.created_at).toLocaleDateString()}</span></div><p>{comment.body}</p><div className="moderation-controls"><button className="button button-dark" disabled={busyId === comment.id} onClick={() => moderateComment(comment, 'publish')}><Check size={15} /> Publish</button><button className="button button-danger" disabled={busyId === comment.id} onClick={() => moderateComment(comment, 'remove')}><X size={15} /> Remove</button></div></article>)}</div>

    <div className="section-heading cases-heading"><div><p className="eyebrow">Member reports</p><h2>Open cases</h2></div></div>
    {!loading && !reports.length && <p className="settings-note">There are no open reports.</p>}
    <div className="moderation-list">{reports.map((item) => {
      const report = item.report;
      const target = report?.review?.title || report?.place?.name || report?.comment?.body || 'Community content';
      return <article className="moderation-card" key={item.id}>
        <div className="moderation-meta"><span>{report?.reason?.replaceAll('_', ' ')}</span><span>{item.status.replaceAll('_', ' ')} Â· {new Date(item.created_at).toLocaleDateString()}</span></div>
        <h3>{target}</h3>
        {report?.review?.body && <blockquote className="reported-content">{report.review.body}</blockquote>}
        <p><b>Report:</b> {report?.details}</p>
        {report?.additional_information && <p><b>Reporter follow-up:</b> {report.additional_information}</p>}
        {report?.evidence_url && <a className="text-link" href={report.evidence_url} target="_blank" rel="noreferrer">Review evidence <ArrowUpRight size={13} /></a>}
        {report?.review?.id && <><div className="moderation-controls"><button className="button button-danger" disabled={busyId === report.review.id} onClick={() => setReviewDecision({ review: report.review, decision: 'remove' })}>Review removal request</button></div>{reviewDecision?.review.id === report.review.id && <ReviewDecisionForm decision="remove" busy={busyId === report.review.id} onCancel={() => setReviewDecision(null)} onSubmit={(violation, reason) => moderateReview(report.review, 'remove', violation, reason)} />}</>}
        {report?.review?.author_id && <div className="moderation-controls"><button className="text-link" disabled={busyId === report.review.author_id} onClick={() => issueAccountAction(report.review.author_id, 'warn_user')}>Issue warning</button><button className="text-link" disabled={busyId === report.review.author_id} onClick={() => issueAccountAction(report.review.author_id, 'restrict_user')}>Restrict account</button></div>}
        <div className="moderation-controls"><button className="button button-dark" disabled={busyId === item.id} onClick={() => resolveCase(item, 'resolve')}>Resolve case <Check size={15} /></button><button className="button button-light" disabled={busyId === item.id} onClick={() => resolveCase(item, 'request_information')}>Request information</button><button className="button button-light" disabled={busyId === item.id} onClick={() => resolveCase(item, 'dismiss')}>Dismiss <X size={15} /></button></div>
      </article>;
    })}</div>

    <div className="section-heading cases-heading"><div><p className="eyebrow">Appeals</p><h2>Pending appeal decisions</h2></div></div>
    {!loading && !appeals.length && <p className="settings-note">There are no pending appeals.</p>}
    <div className="moderation-list">{appeals.map((appeal) => <article className="moderation-card" key={appeal.id}>
      <div className="moderation-meta"><span>{appeal.action?.action?.replaceAll('_', ' ')}</span><span>{new Date(appeal.created_at).toLocaleDateString()}</span></div>
      <p><b>Original decision:</b> {appeal.action?.reason}</p><p><b>Appeal:</b> {appeal.appeal_reason}</p>
      {appeal.evidence_url && <a className="text-link" href={appeal.evidence_url} target="_blank" rel="noreferrer">Review appeal evidence <ArrowUpRight size={13} /></a>}
      <div className="moderation-controls"><button className="button button-dark" disabled={busyId === appeal.id} onClick={() => decideAppeal(appeal, 'accepted')}>Accept appeal</button><button className="button button-light" disabled={busyId === appeal.id} onClick={() => decideAppeal(appeal, 'rejected')}>Reject appeal</button></div>
    </article>)}</div>

    <div className="section-heading cases-heading"><div><p className="eyebrow">Listing integrity</p><h2>Missing places</h2></div></div>
    <p className="settings-note">Check submitted photos for authenticity and relevance; images with people or visible faces must not be approved.</p>
    {!loading && !placeSuggestions.length && <p className="settings-note">There are no place suggestions waiting for review.</p>}
    <div className="moderation-list">{placeSuggestions.map((item) => <article className="moderation-card" key={item.id}><div className="moderation-meta"><span>{[item.category?.name, item.subcategory?.name].filter(Boolean).join(' Â· ')}</span><span>{new Date(item.created_at).toLocaleDateString()}</span></div><h3>{item.candidate_name}</h3><p>{[item.address_line1, item.locality, item.district, item.region, item.country_name || item.country_code].filter(Boolean).join(', ') || 'No address supplied'}</p>{item.description && <p>{item.description}</p>}{item.media?.length > 0 && <div className="review-photos">{item.media.map((photo) => <img key={photo.object_path} src={photo.url} alt={photo.alt_text || `Photo submitted for ${item.candidate_name}`} loading="lazy" onError={hideUnavailableImage} />)}</div>}{item.evidence_url && <a className="text-link" href={item.evidence_url} target="_blank" rel="noreferrer">Review evidence <ArrowUpRight size={13} /></a>}<div className="moderation-controls"><button className="button button-dark" disabled={busyId === item.id} onClick={() => moderateListing(item, 'place_suggestion', 'accepted')}><Check size={15} /> Approve listing</button><button className="button button-danger" disabled={busyId === item.id} onClick={() => moderateListing(item, 'place_suggestion', 'rejected')}><X size={15} /> Reject</button></div></article>)}</div>

    <div className="section-heading cases-heading"><div><p className="eyebrow">Listing corrections</p><h2>Factual updates</h2></div></div>
    {!loading && !placeCorrections.length && <p className="settings-note">There are no correction requests waiting for review.</p>}
    <div className="moderation-list">{placeCorrections.map((item) => <article className="moderation-card" key={item.id}><div className="moderation-meta"><span>{item.place?.name || 'Unknown place'}</span><span>{new Date(item.created_at).toLocaleDateString()}</span></div><pre className="correction-preview">{JSON.stringify(item.requested_changes, null, 2)}</pre>{item.evidence_url && <a className="text-link" href={item.evidence_url} target="_blank" rel="noreferrer">Review evidence <ArrowUpRight size={13} /></a>}<div className="moderation-controls"><button className="button button-dark" disabled={busyId === item.id} onClick={() => moderateListing(item, 'place_correction', 'accepted')}><Check size={15} /> Apply correction</button><button className="button button-danger" disabled={busyId === item.id} onClick={() => moderateListing(item, 'place_correction', 'rejected')}><X size={15} /> Reject</button></div></article>)}</div>
  </section>;
}

function ReviewDecisionForm({ decision, busy, onCancel, onSubmit }) {
  const [violation, setViolation] = useState('');
  const [reason, setReason] = useState('');
  return <form className="moderation-decision-form" onSubmit={(event) => {
    event.preventDefault();
    onSubmit(violation, reason);
  }}>
    <p>{decision === 'remove'
      ? 'Removal requires evidence of a published policy violation. Negative or critical opinions are protected.'
      : 'Record the policy check and context for this publication decision.'}</p>
    {decision === 'remove' && <label className="form-section"><span className="field-label">Policy violation</span><select required value={violation} onChange={(event) => setViolation(event.target.value)}><option value="">Select a rule</option><option value="harassment">Harassment or abuse</option><option value="spam">Spam or advertising</option><option value="privacy">Personal information exposure</option><option value="impersonation">Impersonation</option><option value="misleading_content">Demonstrably misleading content</option><option value="conflict_of_interest">Undisclosed conflict of interest</option><option value="irrelevant">Irrelevant content</option><option value="other_policy_violation">Other published policy violation</option></select></label>}
    <label className="form-section"><span className="field-label">Evidence and reason</span><textarea required minLength={10} maxLength={1200} rows={3} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Describe the specific evidence and applicable policy rule." /></label>
    <div className="moderation-controls"><button className="button button-dark" disabled={busy || reason.trim().length < 10 || (decision === 'remove' && !violation)}>{busy ? 'Recordingâ€¦' : 'Record decision'}</button><button type="button" className="button button-light" onClick={onCancel}>Cancel</button></div>
  </form>;
}

export function ModeratorDashboard() {
  return <div className="page-shell operations-page"><p className="eyebrow"><span className="eyebrow-line" /> Authorized moderator</p><h1>Community<br /><em>review & care.</em></h1><p className="collection-intro">Review submissions and reports according to LENS Community Guidelines. Business affiliations do not confer moderation access.</p><ReviewModerationQueue /></div>;
}

export function AppealsPage() {
  const { user } = useAuth();
  const [actions, setActions] = useState([]);
  const [followups, setFollowups] = useState([]);
  const [appeals, setAppeals] = useState([]);
  const [actionId, setActionId] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const load = useCallback(async () => {
    setLoading(true);
    const [actionResult, followupResult, appealResult] = await Promise.all([
      supabase.rpc('get_own_appealable_actions'),
      supabase.rpc('get_own_report_followups'),
      supabase.from('moderation_appeals')
        .select('id,action_id,appeal_reason,status,decision_note,created_at,decided_at')
        .eq('appellant_id', user.id).order('created_at', { ascending: false }).limit(50),
    ]);
    const queryError = actionResult.error || followupResult.error || appealResult.error;
    if (queryError) setError(queryError.message);
    else {
      setActions(actionResult.data || []);
      setFollowups(followupResult.data || []);
      setAppeals(appealResult.data || []);
      setError('');
    }
    setLoading(false);
  }, [user.id]);
  useEffect(() => { void load(); }, [load]);

  const submitAppeal = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    setMessage('');
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const { error: submitError } = await supabase.rpc('submit_moderation_appeal', {
      target_action_id: form.get('action_id'),
      appeal_text: String(form.get('appeal_reason') || '').trim(),
      evidence_link: String(form.get('evidence_url') || '').trim() || null,
    });
    if (submitError) setError(authErrorMessage(submitError));
    else {
      setMessage('Your appeal was submitted for an independent review.');
      formElement.reset();
      setActionId('');
      await load();
    }
    setBusy(false);
  };
  const sendFollowup = async (event, reportId) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    const responseText = String(new FormData(event.currentTarget).get('response') || '').trim();
    const { error: responseError } = await supabase.rpc('respond_to_report', {
      target_report_id: reportId,
      response_text: responseText,
    });
    if (responseError) setError(authErrorMessage(responseError));
    else { setMessage('Additional information sent to the moderation team.'); await load(); }
    setBusy(false);
  };
  return <div className="page-shell operations-page">
    <p className="eyebrow"><span className="eyebrow-line" /> Your moderation options</p><h1>Fair review.<br /><em>Clear process.</em></h1>
    <p className="collection-intro">Appeals are reviewed by an authorized moderator who did not make the original decision where possible. A listed business cannot appeal on a reviewerâ€™s behalf or request the removal of criticism merely because it is negative.</p>
    {error && <p className="form-error" role="alert">{error}</p>}{message && <p className="auth-feedback" role="status">{message}</p>}{loading && <p role="status">Loading your moderation optionsâ€¦</p>}
    {followups.length > 0 && <section className="category-management"><div className="section-heading"><div><p className="eyebrow">Reporter follow-up</p><h2>More information requested</h2></div></div>{followups.map((item) => <article className="moderation-card" key={item.id}><b>{item.reason.replaceAll('_', ' ')}</b><p>{item.requested_information}</p><p>{item.details}</p><form className="moderation-decision-form" onSubmit={(event) => void sendFollowup(event, item.id)}><label className="form-section"><span className="field-label">Additional information</span><textarea name="response" minLength={10} maxLength={1200} required rows={3} /></label><button className="button button-dark" disabled={busy}>Send information</button></form></article>)}</section>}
    <section className="category-management"><div className="section-heading"><div><p className="eyebrow">Appeal a moderation decision</p><h2>Submit an appeal</h2></div></div>
      {actions.length ? <form className="moderation-decision-form" onSubmit={submitAppeal}>
        <label className="form-section"><span className="field-label">Decision to appeal</span><select name="action_id" required value={actionId} onChange={(event) => setActionId(event.target.value)}><option value="">Choose a decision</option>{actions.map((action) => <option value={action.id} key={action.id}>{action.target_label} Â· {action.action.replaceAll('_', ' ')} Â· {new Date(action.created_at).toLocaleDateString()}</option>)}</select></label>
        <label className="form-section"><span className="field-label">Why should this decision be reconsidered?</span><textarea name="appeal_reason" minLength={20} maxLength={2000} required rows={5} /></label>
        <label className="form-section"><span className="field-label">Supporting evidence link (optional)</span><input name="evidence_url" type="url" pattern="https://.*" placeholder="https://" /></label>
        <button className="button button-dark" disabled={busy || !actionId}>Submit appeal <ArrowRight size={15} /></button>
      </form> : !loading && <p className="settings-note">There are no decisions currently eligible for appeal.</p>}
    </section>
    <section className="category-management"><div className="section-heading"><div><p className="eyebrow">Your submissions</p><h2>Appeal history</h2></div></div>
      {!appeals.length && !loading && <p className="settings-note">You have not submitted an appeal.</p>}
      <div className="admin-history-list">{appeals.map((appeal) => <article className="admin-history-entry" key={appeal.id}><time>{new Date(appeal.created_at).toLocaleString()}</time><b>{appeal.status.replaceAll('_', ' ')}</b><p>{appeal.appeal_reason}</p>{appeal.decision_note && <p><b>Decision:</b> {appeal.decision_note}</p>}</article>)}</div>
    </section>
  </div>;
}

async function aiDraftRequest(path, options = {}) {
  const { data: { session } = {} } = await supabase.auth.getSession();
  if (!session?.access_token) throw new Error('Please sign in again.');

  const apiBase = (import.meta.env.VITE_MONGO_API_URL || '/api').replace(/\/$/, '');
  const response = await fetch(`${apiBase}${path}`, {
    ...options,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.access_token}`,
      ...(options.headers || {}),
    },
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.message || `Request failed (${response.status}).`);
  return payload;
}

function AIPlaceDrafts() {
  const [drafts, setDrafts] = useState([]);
  const [selectedId, setSelectedId] = useState('');
  const [editJson, setEditJson] = useState('');
  const [savedEditJson, setSavedEditJson] = useState('');
  const [newJson, setNewJson] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const loadDrafts = useCallback(async () => {
    setLoading(true);
    try {
      const result = await aiDraftRequest('/admin/ai-place-drafts?status=pending');
      setDrafts(result.drafts || []);
      setError('');
    } catch (loadError) {
      setError(loadError.message || 'Could not load AI drafts.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDrafts();
  }, [loadDrafts]);

  const selectDraft = (draft) => {
    setSelectedId(draft.id);
    const serialized = JSON.stringify({
      ...draft.data,
      evidence: draft.evidence || [],
    }, null, 2);
    setEditJson(serialized);
    setSavedEditJson(serialized);
    setError('');
    setMessage('');
  };

  const createDraft = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const draft = JSON.parse(newJson);
      await aiDraftRequest('/admin/ai-place-drafts', {
        method: 'POST',
        body: JSON.stringify({ draft: { ...draft, model: 'qwen3:1.7b' } }),
      });
      setNewJson('');
      setMessage('AI draft submitted for administrator review.');
      await loadDrafts();
    } catch (createError) {
      setError(createError.message || 'Could not submit the draft. Check the JSON.');
    } finally {
      setBusy(false);
    }
  };

  const saveDraft = async () => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const draft = JSON.parse(editJson);
      await aiDraftRequest(`/admin/ai-place-drafts/${selectedId}`, {
        method: 'PATCH',
        body: JSON.stringify({ draft }),
      });
      const savedJson = JSON.stringify(draft, null, 2);
      setEditJson(savedJson);
      setSavedEditJson(savedJson);
      setMessage('Draft changes saved.');
      await loadDrafts();
    } catch (saveError) {
      setError(saveError.message || 'Could not save the draft. Check the JSON.');
    } finally {
      setBusy(false);
    }
  };

  const approveDraft = async () => {
    if (editJson !== savedEditJson) {
      setError('Save your edits before approving this draft.');
      return;
    }
    if (!window.confirm('Approve this draft and publish the place as unverified?')) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await aiDraftRequest(`/admin/ai-place-drafts/${selectedId}/approve`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setSelectedId('');
      setEditJson('');
      setMessage(`Place published successfully. Place ID: ${result.id}`);
      await loadDrafts();
    } catch (approveError) {
      setError(approveError.message || 'Could not approve the draft.');
    } finally {
      setBusy(false);
    }
  };

  const rejectDraft = async () => {
    const reason = window.prompt('Why are you rejecting this AI draft? (At least 10 characters)');
    if (reason === null) return;
    if (reason.trim().length < 10) {
      setError('Please enter a rejection reason of at least 10 characters.');
      return;
    }

    setBusy(true);
    setError('');
    setMessage('');
    try {
      await aiDraftRequest(`/admin/ai-place-drafts/${selectedId}/reject`, {
        method: 'POST',
        body: JSON.stringify({ reason: reason.trim() }),
      });
      setSelectedId('');
      setEditJson('');
      setMessage('AI draft rejected.');
      await loadDrafts();
    } catch (rejectError) {
      setError(rejectError.message || 'Could not reject the draft.');
    } finally {
      setBusy(false);
    }
  };

  const selectedDraft = drafts.find((draft) => draft.id === selectedId);

  return <section className="category-management">
    <div className="section-heading">
      <div>
        <p className="eyebrow">AI-assisted discovery</p>
        <h2>AI place drafts</h2>
      </div>
      <button type="button" className="text-link" onClick={() => void loadDrafts()} disabled={loading || busy}>
        Refresh
      </button>
    </div>

    <p className="settings-note">
      AI suggestions are not verified facts. Check the address, contact details and evidence before publishing.
      Approved places remain marked unverified.
    </p>

    {error && <p className="form-error" role="alert">{error}</p>}
    {message && <p className="auth-feedback" role="status">{message}</p>}

    <form className="moderation-decision-form" onSubmit={createDraft}>
      <label className="form-section">
        <span className="field-label">Submit a locally generated AI draft (JSON)</span>
        <textarea
          value={newJson}
          onChange={(event) => setNewJson(event.target.value)}
          rows={7}
          placeholder={'Paste the AI draft JSON here, including name, locality and evidence.'}
          required
        />
      </label>
      <button className="button button-dark" type="submit" disabled={busy || !newJson.trim()}>
        Submit draft for review
      </button>
    </form>

    <div className="admin-history-list">
      {loading && <p>Loading AI drafts...</p>}
      {!loading && drafts.length === 0 && <p className="settings-note">There are no pending AI drafts.</p>}

      {drafts.map((draft) => (
        <article className="admin-history-entry" key={draft.id}>
          <b>{draft.data?.name || 'Unnamed place'}</b>
          <p>{[draft.data?.locality, draft.data?.district, draft.data?.country_code].filter(Boolean).join(', ')}</p>
          <p>{draft.data?.description || 'No description provided.'}</p>
          <button type="button" className="text-link" onClick={() => selectDraft(draft)}>
            {selectedId === draft.id ? 'Currently selected' : 'Review and edit'}
          </button>
          {selectedId === draft.id && (
            <div className="moderation-decision-form">
              <label className="form-section">
                <span className="field-label">Edit draft information (JSON)</span>
                <textarea
                  value={editJson}
                  onChange={(event) => setEditJson(event.target.value)}
                  rows={14}
                  spellCheck={false}
                />
              </label>

              {draft.evidence?.length > 0 && (
                <div className="form-section">
                  <span className="field-label">Supporting evidence</span>
                  {draft.evidence.map((item, index) => (
                    <p key={`${draft.id}-evidence-${index}`}>
                      <a href={item.url} target="_blank" rel="noopener noreferrer">
                        {item.title || item.url}
                      </a>
                      {item.note && <span> — {item.note}</span>}
                    </p>
                  ))}
                </div>
              )}

              <button type="button" className="button button-dark" disabled={busy} onClick={() => void saveDraft()}>
                Save edits
              </button>
              {editJson !== savedEditJson && (
                <p className="settings-note">You have unsaved changes. Save edits before approving.</p>
              )}
              <button type="button" className="button button-dark" disabled={busy || editJson !== savedEditJson} onClick={() => void approveDraft()}>
                Approve and publish
              </button>
              <button type="button" className="text-link" disabled={busy} onClick={() => void rejectDraft()}>
                Reject draft
              </button>
            </div>
          )}
        </article>
      ))}
    </div>
  </section>;
}
export function AdminDashboard() {
  const { user } = useAuth();
  const [members, setMembers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busyId, setBusyId] = useState('');
  const [memberFilter, setMemberFilter] = useState('');

  const loadMembers = useCallback(async () => {
    setLoading(true);
    const { data, error: queryError } = await supabase.from('profiles')
      .select('id,handle,display_name,user_roles(role)')
      .order('created_at', { ascending: false }).limit(200);
    if (queryError) setError(queryError.message);
    else { setMembers(data || []); setError(''); }
    setLoading(false);
  }, []);
  useEffect(() => { void loadMembers(); }, [loadMembers]);

  const changeRole = async (member, role, enabled) => {
    setBusyId(member.id);
    setError('');
    setMessage('');
    const reason = window.prompt(`Why are you ${enabled ? 'granting' : 'removing'} the ${role.replaceAll('_', ' ')} role?`);
    if (reason === null) { setBusyId(''); return; }
    const { error: updateError } = await supabase.rpc('set_user_role_with_reason', {
      target_user_id: member.id,
      target_role: role,
      enable_role: enabled,
      action_reason: reason.trim(),
    });
    if (updateError) setError(authErrorMessage(updateError));
    else {
      setMessage(`${role.replaceAll('_', ' ')} ${enabled ? 'granted to' : 'removed from'} ${member.display_name}.`);
      await loadMembers();
    }
    setBusyId('');
  };

  const filteredMembers = members.filter((member) => `${member.display_name} ${member.handle} ${member.user_roles.map((item) => item.role).join(' ')}`.toLowerCase().includes(memberFilter.toLowerCase()));
  return <div className="page-shell operations-page"><p className="eyebrow"><span className="eyebrow-line" /> Platform administration</p><h1>Stewardship<br /><em>with boundaries.</em></h1><p className="collection-intro">Administrative access is reserved for explicitly assigned LENS staff. There is no business-owner or listing-owner role.</p><div className="admin-roles-note"><ShieldCheck size={19} /><p>Roles are assigned with a server-checked database function. A personâ€™s employment or ownership of a listed organisation does not grant contributor, moderator or administrative privileges.</p></div>
    <PlatformOverview />
    <PlatformConfiguration />
    <ModerationHistory />
    <CommunityGuidelinesManager />
    <PlaceDirectoryManager />
    <AIPlaceDrafts />
    <PlaceCategoryManager /><RatingCriteriaManager />{error && <p className="form-error" role="alert">{error}</p>}{message && <p className="auth-feedback" role="status">{message}</p>}{loading && <p role="status">Loading member rolesâ€¦</p>}
    <section className="category-management"><div className="section-heading"><div><p className="eyebrow">Access control</p><h2>User management</h2></div><ShieldCheck size={21} /></div><label className="form-section admin-filter"><span className="field-label">Filter by name, handle or role</span><input value={memberFilter} onChange={(event) => setMemberFilter(event.target.value)} placeholder="Search members" /></label>
    <div className="admin-member-list">{filteredMembers.map((member) => { const roles = member.user_roles.map((item) => item.role); return <article className="admin-member" key={member.id}><div><h2>{member.display_name}</h2><Link to={`/profile/${member.handle}`}>@{member.handle}</Link><div className="admin-role-list">{roles.map((role) => <span key={role}>{role.replaceAll('_', ' ')}</span>)}</div></div><div className="admin-role-actions">{['staff', 'moderator', 'administrator'].map((role) => <button key={role} className="text-link" type="button" disabled={busyId === member.id || (member.id === user.id && role === 'administrator' && roles.includes(role))} onClick={() => changeRole(member, role, !roles.includes(role))}>{roles.includes(role) ? `Remove ${role}` : `Grant ${role}`}</button>)}</div></article>; })}</div>
    </section>
    <div className="admin-footer"><p>Use privilege escalation only for verified LENS staff. Keep provider service keys out of the browser and audit role changes.</p><Link className="text-link" to="/moderation">Open moderation queue <ArrowRight size={14} /></Link></div>
  </div>;
}

function PlatformOverview() {
  const [metrics, setMetrics] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    supabase.rpc('get_admin_dashboard_metrics').then(({ data, error: resultError }) => {
      if (resultError) throw resultError;
      if (active) { setMetrics(data); setError(''); }
    }).catch((loadError) => { if (active) setError(loadError.message || 'Platform metrics could not be loaded.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  const cards = [
    ['New accounts Â· 30 days', 'new_accounts_30d'],
    ['Active contributors Â· 30 days', 'active_contributors_30d'],
    ['Reviews submitted Â· 30 days', 'reviews_submitted_30d'],
    ['Published places', 'published_places'],
    ['Reports awaiting review', 'reports_awaiting_review'],
    ['Suspicious activity alerts', 'suspicious_activity_alerts'],
  ];
  return <section className="category-management"><div className="section-heading"><div><p className="eyebrow">Live database totals</p><h2>Platform overview</h2></div><Activity size={21} /></div>
    {error && <p className="form-error" role="alert">{error}</p>}{loading && <p role="status">Loading live statisticsâ€¦</p>}
    {metrics && <div className="admin-metric-grid">{cards.map(([label, key]) => <article className="admin-metric" key={key}><span>{label}</span><b>{Number(metrics[key]).toLocaleString()}</b></article>)}
      <article className="admin-metric"><span>Median moderation response</span><b>{metrics.median_moderation_response_hours == null ? '—' : `${metrics.median_moderation_response_hours} h`}</b></article>
    </div>}
    <p className="settings-note">Metrics are calculated from stored platform records. No reviewer identities or private account details are included in these totals.</p>
  </section>;
}

function PlaceDirectoryManager() {
  const [places, setPlaces] = useState([]);
  const [filter, setFilter] = useState('');
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState('');
  const load = useCallback(async () => {
    const { data, error: loadError } = await supabase.from('places')
      .select('id,name,slug,status,updated_at,category:place_categories!places_category_id_fkey(name)')
      .order('updated_at', { ascending: false }).limit(500);
    if (loadError) setError(loadError.message);
    else { setPlaces(data || []); setError(''); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const updateStatus = async (place, status) => {
    const reason = window.prompt(`Why should â€œ${place.name}â€ be changed to ${status}?`);
    if (reason === null) return;
    setBusyId(place.id);
    setError('');
    const { error: updateError } = await supabase.rpc('set_place_status', {
      target_place_id: place.id,
      target_status: status,
      action_reason: reason.trim(),
    });
    if (updateError) setError(authErrorMessage(updateError));
    else { window.dispatchEvent(new Event('lens:places-updated')); await load(); }
    setBusyId('');
  };
  const filteredPlaces = places.filter((place) => `${place.name} ${place.slug} ${place.category?.name || ''} ${place.status}`.toLowerCase().includes(filter.toLowerCase()));
  return <section className="category-management"><div className="section-heading"><div><p className="eyebrow">Place directory</p><h2>Listing management</h2></div><Activity size={21} /></div>
    <p className="settings-note">Directory status changes are reason-recorded and audited. Review text, customer ratings and review visibility are not editable from listing management.</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <label className="form-section admin-filter"><span className="field-label">Filter place name, category or status</span><input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Search directory" /></label>
    <div className="admin-setting-list">{filteredPlaces.map((place) => <article className="admin-setting" key={place.id}><div><b>{place.name}</b><small>{place.category?.name || 'Uncategorized'} Â· /{place.slug} Â· {place.status}</small></div><select aria-label={`Set listing status for ${place.name}`} value={place.status} disabled={busyId === place.id} onChange={(event) => void updateStatus(place, event.target.value)}><option value="draft">Draft</option><option value="published">Published</option><option value="suspended">Suspended</option><option value="archived">Archived</option></select></article>)}</div>
    {!places.length && <p className="settings-note">No place records are available.</p>}
  </section>;
}

function PlatformConfiguration() {
  const [settings, setSettings] = useState([]);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState('');
  const load = useCallback(async () => {
    const { data, error: loadError } = await supabase.from('platform_settings').select('setting_key,setting_value,updated_at').order('setting_key');
    if (loadError) setError(loadError.message);
    else { setSettings(data || []); setError(''); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const updateSetting = async (setting) => {
    const nextValue = setting.setting_key === 'moderation_response_target_hours'
      ? Number(window.prompt('Set the moderation response target in hours (1â€“720):', String(setting.setting_value)))
      : !setting.setting_value;
    if (setting.setting_key === 'moderation_response_target_hours' && (!Number.isInteger(nextValue) || nextValue < 1 || nextValue > 720)) {
      setError('Enter a whole number between 1 and 720.');
      return;
    }
    const reason = window.prompt('Record why this platform setting is changing (at least 10 characters):');
    if (reason === null) return;
    setBusy(setting.setting_key);
    setError('');
    setMessage('');
    const { error: updateError } = await supabase.rpc('set_platform_setting', {
      setting_key: setting.setting_key,
      setting_value: nextValue,
      action_reason: reason.trim(),
    });
    if (updateError) setError(authErrorMessage(updateError));
    else { setMessage('Configuration updated and audit logged.'); await load(); }
    setBusy('');
  };
  return <section className="category-management"><div className="section-heading"><div><p className="eyebrow">Operational controls</p><h2>System configuration</h2></div><Settings size={21} /></div>
    {error && <p className="form-error" role="alert">{error}</p>}{message && <p className="auth-feedback" role="status">{message}</p>}
    <div className="admin-setting-list">{settings.map((setting) => <article className="admin-setting" key={setting.setting_key}><div><b>{setting.setting_key.replaceAll('_', ' ')}</b><small>Current value: {String(setting.setting_value).replaceAll('"', '')}</small></div><button className="button button-light" type="button" disabled={busy === setting.setting_key} onClick={() => updateSetting(setting)}>{busy === setting.setting_key ? 'Savingâ€¦' : 'Change setting'}</button></article>)}</div>
    <p className="settings-note">Disabling reports or review submissions takes effect at the database boundary, not only in the interface.</p>
  </section>;
}

function CommunityGuidelinesManager() {
  const [body, setBody] = useState('');
  const [version, setVersion] = useState(0);
  const [history, setHistory] = useState([]);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const [current, previous] = await Promise.all([
      supabase.from('community_guidelines').select('body,version').eq('id', true).single(),
      supabase.from('community_guideline_history').select('version,changed_by,reason,created_at').order('version', { ascending: false }).limit(20),
    ]);
    if (current.error || previous.error) setError((current.error || previous.error).message);
    else {
      setBody(current.data.body);
      setVersion(current.data.version);
      setHistory(previous.data || []);
      setError('');
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const save = async (event) => {
    event.preventDefault();
    const reason = window.prompt('Why are the public Community Guidelines changing?');
    if (reason === null) return;
    setBusy(true);
    setError('');
    setMessage('');
    const { data, error: saveError } = await supabase.rpc('update_community_guidelines', {
      guidelines_body: body,
      action_reason: reason.trim(),
    });
    if (saveError) setError(authErrorMessage(saveError));
    else {
      setVersion(data);
      setMessage(`Published Community Guidelines version ${data}. The previous version is retained.`);
      await load();
    }
    setBusy(false);
  };
  return <section className="category-management"><div className="section-heading"><div><p className="eyebrow">Public rules Â· version {version || '—'}</p><h2>Community guideline management</h2></div><ShieldCheck size={21} /></div>
    <p className="settings-note">Published changes are immediately visible on the public Guidelines page. Each version and its administrative reason is retained in history.</p>
    {error && <p className="form-error" role="alert">{error}</p>}{message && <p className="auth-feedback" role="status">{message}</p>}
    <form className="moderation-decision-form" onSubmit={save}><label className="form-section"><span className="field-label">Published guideline text</span><textarea required minLength={100} maxLength={15000} rows={12} value={body} onChange={(event) => setBody(event.target.value)} /></label><button className="button button-dark" disabled={busy || body.trim().length < 100}>{busy ? 'Publishingâ€¦' : 'Publish new version'}</button></form>
    <div className="admin-history-list">{history.map((item) => <article className="admin-history-entry" key={item.version}><time>{new Date(item.created_at).toLocaleString()}</time><b>Version {item.version}</b><p>{item.reason}</p></article>)}</div>
  </section>;
}

function ModerationHistory() {
  const [entries, setEntries] = useState([]);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    Promise.all([
      supabase.from('moderation_actions').select('id,actor_id,subject_user_id,action,target_type,target_id,reason,created_at').order('created_at', { ascending: false }).limit(50),
      supabase.from('audit_logs').select('id,actor_id,action,entity_type,entity_id,changed_fields,reason,created_at').order('created_at', { ascending: false }).limit(50),
    ]).then(([actions, audit]) => {
      if (actions.error || audit.error) throw actions.error || audit.error;
      const combined = [
        ...(actions.data || []).map((item) => ({ ...item, source: 'moderation' })),
        ...(audit.data || []).map((item) => ({ ...item, source: 'audit' })),
      ].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 60);
      if (active) { setEntries(combined); setError(''); }
    }).catch((loadError) => { if (active) setError(loadError.message || 'Administrative history could not be loaded.'); });
    return () => { active = false; };
  }, []);
  return <section className="category-management"><div className="section-heading"><div><p className="eyebrow">Append-only records</p><h2>Moderation & audit history</h2></div><Clock3 size={21} /></div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="admin-history-list">{entries.map((entry) => <article className="admin-history-entry" key={`${entry.source}-${entry.id}`}><time>{new Date(entry.created_at).toLocaleString()}</time><b>{entry.action.replaceAll('_', ' ')}</b><span>{entry.source === 'moderation' ? `${entry.target_type} Â· ${entry.target_id || '—'}` : `${entry.entity_type} Â· ${entry.entity_id || '—'}`}</span><p>{entry.reason || (entry.changed_fields || []).join(', ') || 'Recorded change'}</p><small>Actor: {entry.actor_id || 'system'}</small></article>)}</div>
    <p className="settings-note">Audit records are read-only to all application roles. Moderation decisions retain the decision maker, affected record, timestamp, changed fields and documented reason.</p>
  </section>;
}

function PlaceCategoryManager() {
  const [categories, setCategories] = useState([]);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [parentId, setParentId] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const loadCategories = useCallback(async () => {
    setLoading(true);
    const { data, error: loadError } = await supabase.from('place_categories')
      .select('id,parent_id,name,slug,icon_key,theme_key,sort_order,is_active')
      .order('sort_order').order('name');
    if (loadError) setError(loadError.message);
    else { setCategories(data || []); setError(''); }
    setLoading(false);
  }, []);
  useEffect(() => { void loadCategories(); }, [loadCategories]);

  const addCategory = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    setMessage('');
    const reason = window.prompt('Why is this place category being added?');
    if (reason === null) { setBusy(false); return; }
    const { error: insertError } = await supabase.rpc('create_place_category', {
      category_name: name.trim(),
      category_slug: slug.trim().toLowerCase(),
      category_parent_id: parentId || null,
      action_reason: reason.trim(),
    });
    if (insertError) setError(authErrorMessage(insertError));
    else {
      setName('');
      setSlug('');
      setMessage('Category added.');
      await loadCategories();
    }
    setBusy(false);
  };

  const toggleCategory = async (category) => {
    setBusy(true);
    setError('');
    const reason = window.prompt(`Why is this category being ${category.is_active ? 'deactivated' : 'activated'}?`);
    if (reason === null) { setBusy(false); return; }
    const { error: updateError } = await supabase.rpc('set_place_category_active', {
      target_category_id: category.id,
      active: !category.is_active,
      action_reason: reason.trim(),
    });
    if (updateError) setError(authErrorMessage(updateError));
    else await loadCategories();
    setBusy(false);
  };

  const roots = categories.filter((item) => !item.parent_id);
  return <section className="category-management"><div className="section-heading"><div><p className="eyebrow">Flexible discovery</p><h2>Place categories</h2></div><FolderTree size={21} /></div>
    <p className="settings-note">Administrators can add categories and one level of subcategories. Disabling a category removes it from public search without deleting listing history.</p>
    {error && <p className="form-error" role="alert">{error}</p>}{message && <p className="auth-feedback" role="status">{message}</p>}
    <form className="category-create-form" onSubmit={addCategory}><label className="form-section"><span className="field-label">Name</span><input required maxLength={100} value={name} onChange={(event) => setName(event.target.value)} placeholder="e.g. Community centres" /></label><label className="form-section"><span className="field-label">URL key</span><input required maxLength={100} pattern="[a-z0-9]+(-[a-z0-9]+)*" value={slug} onChange={(event) => setSlug(event.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))} placeholder="community-centres" /></label><label className="form-section"><span className="field-label">Parent category</span><select value={parentId} onChange={(event) => setParentId(event.target.value)}><option value="">Create a top-level category</option>{roots.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label><button className="button button-dark" disabled={busy}><Plus size={15} /> Add category</button></form>
    {loading ? <p role="status">Loading categoriesâ€¦</p> : <div className="managed-category-list">{roots.map((root) => <div className={`managed-category ${root.is_active ? '' : 'inactive'}`} key={root.id}><div><b>{root.name}</b><small>/{root.slug} Â· {root.is_active ? 'Active' : 'Hidden'}</small></div><button type="button" className="text-link" disabled={busy} onClick={() => toggleCategory(root)}>{root.is_active ? 'Deactivate' : 'Activate'}</button>{categories.filter((item) => item.parent_id === root.id).map((child) => <div className={`managed-category-child ${child.is_active ? '' : 'inactive'}`} key={child.id}><span>{child.name} <small>/{child.slug}</small></span><button type="button" className="text-link" disabled={busy || !root.is_active} onClick={() => toggleCategory(child)}>{child.is_active ? 'Deactivate' : 'Activate'}</button></div>)}</div>)}</div>}
  </section>;
}

function RatingCriteriaManager() {
  const [categories, setCategories] = useState([]);
  const [criteria, setCriteria] = useState([]);
  const [categoryId, setCategoryId] = useState('');
  const [label, setLabel] = useState('');
  const [slug, setSlug] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const loadCriteria = useCallback(async () => {
    setLoading(true);
    const [categoryResult, criteriaResult] = await Promise.all([
      supabase.from('place_categories').select('id,name,is_active').is('parent_id', null).eq('is_active', true).order('sort_order'),
      supabase.from('rating_criteria').select('id,category_id,slug,label,is_active,sort_order').order('sort_order').order('label'),
    ]);
    if (categoryResult.error || criteriaResult.error) {
      setError((categoryResult.error || criteriaResult.error).message);
    } else {
      setCategories(categoryResult.data || []);
      setCriteria(criteriaResult.data || []);
      setError('');
    }
    setLoading(false);
  }, []);

  useEffect(() => { void loadCriteria(); }, [loadCriteria]);

  const addCriterion = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    setMessage('');
    const reason = window.prompt('Why is this rating criterion being added?');
    if (reason === null) { setBusy(false); return; }
    const { error: insertError } = await supabase.rpc('create_rating_criterion', {
      target_category_id: categoryId,
      criterion_label: label.trim(),
      criterion_slug: slug.trim().toLowerCase(),
      action_reason: reason.trim(),
    });
    if (insertError) setError(authErrorMessage(insertError));
    else {
      setLabel('');
      setSlug('');
      setMessage('Rating criterion added.');
      await loadCriteria();
    }
    setBusy(false);
  };

  const toggleCriterion = async (criterion) => {
    setBusy(true);
    setError('');
    setMessage('');
    const reason = window.prompt(`Why is this rating criterion being ${criterion.is_active ? 'deactivated' : 'activated'}?`);
    if (reason === null) { setBusy(false); return; }
    const { error: updateError } = await supabase.rpc('set_rating_criterion_active', {
      target_criterion_id: criterion.id,
      active: !criterion.is_active,
      action_reason: reason.trim(),
    });
    if (updateError) setError(authErrorMessage(updateError));
    else await loadCriteria();
    setBusy(false);
  };

  return <section className="category-management rating-criteria-management"><div className="section-heading"><div><p className="eyebrow">Useful context</p><h2>Review rating criteria</h2></div><Star size={21} /></div>
    <p className="settings-note">Criteria are configurable by place category. Deactivating one keeps existing review history intact and stops it appearing in new submissions.</p>
    {error && <p className="form-error" role="alert">{error}</p>}{message && <p className="auth-feedback" role="status">{message}</p>}
    <form className="category-create-form" onSubmit={addCriterion}><label className="form-section"><span className="field-label">Place category</span><select required value={categoryId} onChange={(event) => setCategoryId(event.target.value)}><option value="">Choose category</option>{categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}</select></label><label className="form-section"><span className="field-label">Criterion label</span><input required minLength={2} maxLength={60} value={label} onChange={(event) => { setLabel(event.target.value); setSlug(event.target.value.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')); }} placeholder="e.g. Accessibility" /></label><label className="form-section"><span className="field-label">URL key</span><input required maxLength={60} pattern="[a-z0-9]+(-[a-z0-9]+)*" value={slug} onChange={(event) => setSlug(event.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-'))} placeholder="accessibility" /></label><button className="button button-dark" disabled={busy || !categoryId}><Plus size={15} /> Add criterion</button></form>
    {loading ? <p role="status">Loading rating criteriaâ€¦</p> : <div className="managed-category-list">{categories.map((category) => <div className="managed-category" key={category.id}><div><b>{category.name}</b></div>{criteria.filter((item) => item.category_id === category.id).map((criterion) => <div className={`managed-category-child ${criterion.is_active ? '' : 'inactive'}`} key={criterion.id}><span>{criterion.label} <small>/{criterion.slug} Â· {criterion.is_active ? 'Active' : 'Inactive'}</small></span><button type="button" className="text-link" disabled={busy} onClick={() => toggleCriterion(criterion)}>{criterion.is_active ? 'Deactivate' : 'Activate'}</button></div>)}</div>)}</div>}
  </section>;
}
