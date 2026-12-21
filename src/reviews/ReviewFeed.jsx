import { useCallback, useEffect, useState } from 'react';
import { ArrowRight, Flag, MessageCircle, Share2, Star, ThumbsDown, ThumbsUp } from 'lucide-react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { authErrorMessage, supabase } from '../lib/supabase';
import { fetchPlaceReviewById, fetchPlaceReviewComments, fetchPlaceReviews } from '../lib/reviewService';
import { copyShareLink, getReviewShareUrl, getSocialShareUrl } from '../lib/share';
import { hideUnavailableImage } from '../lib/images';

const visitPeriods = {
  'past-week': 'Within the past week',
  'past-month': 'Within the past month',
  '1-3-months': '1–3 months ago',
  '3-6-months': '3–6 months ago',
  '6-12-months': '6–12 months ago',
  'over-1-year': 'More than a year ago',
};

function visitLabel(review) {
  if (review.visit_date) {
    const visitDate = new Date(`${review.visit_date.slice(0, 10)}T12:00:00`);
    return `Visited ${visitDate.toLocaleDateString(undefined, { year: 'numeric', month: 'long' })}`;
  }
  return visitPeriods[review.visit_period] || '';
}

function CommentReport({ commentId }) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (event) => {
    event.preventDefault();
    if (!user) {
      const next = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      navigate(`/sign-in?next=${encodeURIComponent(next)}`);
      return;
    }
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const form = new FormData(event.currentTarget);
      const { error: reportError } = await supabase.from('reports').insert({
        reporter_id: user.id,
        comment_id: commentId,
        reason: form.get('reason'),
        details: String(form.get('details') || '').trim(),
        evidence_url: String(form.get('evidence_url') || '').trim() || null,
      });
      if (reportError) throw reportError;
      setFeedback('Your report was sent to LENS moderators.');
      setOpen(false);
    } catch (reportError) {
      setError(authErrorMessage(reportError));
    } finally {
      setBusy(false);
    }
  };
  return <div className="comment-report"><button className="text-link" type="button" aria-expanded={open} onClick={() => setOpen((current) => !current)}>Report comment</button>{feedback && <span className="inline-feedback" role="status">{feedback}</span>}{error && <span className="form-error" role="alert">{error}</span>}{open && <form className="report-form" onSubmit={submit}><label>Reason<select name="reason" required><option value="fake_or_suspicious">Fake or suspicious</option><option value="harassment">Harassment or abusive language</option><option value="spam">Spam or advertising</option><option value="personal_information">Personal information exposure</option><option value="impersonation">Impersonation</option><option value="irrelevant">Irrelevant content</option><option value="other">Other policy concern</option></select></label><label>What should moderators know?<textarea name="details" minLength="10" maxLength="1200" required rows="2" /></label><label>Evidence link (optional)<input name="evidence_url" type="url" pattern="https://.*" placeholder="https://" /></label><button className="button button-dark" type="submit" disabled={busy}>{busy ? 'Sending…' : 'Send report'} <ArrowRight size={14} /></button></form>}</div>;
}

function buildCommentThreads(comments) {
  const nodes = new Map(comments.map((comment) => [comment.id, { ...comment, replies: [] }]));
  const roots = [];
  for (const comment of comments) {
    const node = nodes.get(comment.id);
    const parent = comment.parent_id ? nodes.get(comment.parent_id) : null;
    if (comment.parent_id) {
      if (parent) parent.replies.push(node);
    } else roots.push(node);
  }
  return roots;
}

function DiscussionComment({ comment, reviewAuthorId, isReviewAuthor, onReply }) {
  return <article className={comment.parent_id ? 'discussion-reply' : 'discussion-comment'}>
    <p><b>{comment.author?.display_name || 'Former LENS member'}</b>{comment.author_id === reviewAuthorId && reviewAuthorId && <span className="review-author-badge">Review author</span>}<time dateTime={comment.created_at}>{new Date(comment.created_at).toLocaleDateString()}</time></p>
    <p>{comment.body}</p>
    <div className="discussion-actions"><button className="text-link" type="button" onClick={() => onReply(comment)}>{isReviewAuthor ? 'Reply as review author' : 'Reply'}</button><CommentReport commentId={comment.id} /></div>
    {comment.replies.map((reply) => <DiscussionComment key={reply.id} comment={reply} reviewAuthorId={reviewAuthorId} isReviewAuthor={isReviewAuthor} onReply={onReply} />)}
  </article>;
}

function ReviewCard({ review, discussionError = '' }) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [vote, setVote] = useState(null);
  const [voteCounts, setVoteCounts] = useState({ like: review.helpful_count || 0, dislike: review.dislike_count || 0 });
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [reportOpen, setReportOpen] = useState(false);
  const [commentsOpen, setCommentsOpen] = useState(true);
  const [commentsError, setCommentsError] = useState(discussionError);
  const [commentMessage, setCommentMessage] = useState('');
  const [commentDraft, setCommentDraft] = useState('');
  const [replyingTo, setReplyingTo] = useState('');
  const [commentBusy, setCommentBusy] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [shareFeedback, setShareFeedback] = useState('');
  const comments = review.comments || [];
  const reviewAuthor = Boolean(user && review.author_id === user.id);
  const reviewShareUrl = getReviewShareUrl({ pathname: window.location.pathname, reviewId: review.id });

  useEffect(() => { setCommentsError(discussionError); }, [discussionError]);

  useEffect(() => {
    if (!user || !supabase) { setVote(null); return undefined; }
    let active = true;
    supabase.rpc('get_review_vote', { target_review_id: review.id })
      .then(({ data, error }) => {
        if (error) throw error;
        if (active) setVote(data || null);
      })
      .catch((error) => { if (active) setFeedback(error.message || 'Your reaction could not be loaded.'); });
    return () => { active = false; };
  }, [review.id, user?.id]);

  useEffect(() => {
    setVoteCounts({ like: review.helpful_count || 0, dislike: review.dislike_count || 0 });
  }, [review.id, review.helpful_count, review.dislike_count]);

  const setReviewReaction = async (nextVote) => {
    if (!user) {
      const next = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      navigate(`/sign-in?next=${encodeURIComponent(next)}`);
      return;
    }
    setBusy(true);
    setFeedback('');
    try {
      const selectedVote = vote === nextVote ? null : nextVote;
      const { data, error } = await supabase.rpc('set_review_vote', {
        target_review_id: review.id,
        target_vote: selectedVote,
      });
      if (error) throw error;
      setVote(data.vote_type || null);
      setVoteCounts({ like: data.like_count, dislike: data.dislike_count });
    } catch (error) {
      setFeedback(authErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const submitReport = async (event) => {
    event.preventDefault();
    if (!user) {
      const next = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      navigate(`/sign-in?next=${encodeURIComponent(next)}`);
      return;
    }
    setBusy(true);
    setFeedback('');
    try {
      const form = new FormData(event.currentTarget);
      const { error } = await supabase.from('reports').insert({
        reporter_id: user.id,
        review_id: review.id,
        reason: form.get('reason'),
        details: String(form.get('details') || '').trim(),
        evidence_url: String(form.get('evidence_url') || '').trim() || null,
      });
      if (error) throw error;
      setFeedback('Thank you. Your report has been sent to the moderation queue.');
      setReportOpen(false);
    } catch (error) {
      setFeedback(authErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const shareReview = async () => {
    setShareOpen((current) => !current);
    setShareFeedback('');
  };

  const toggleComments = async () => {
    setCommentsOpen((current) => !current);
  };

  const submitComment = async (event) => {
    event.preventDefault();
    if (!user) {
      const next = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      navigate(`/sign-in?next=${encodeURIComponent(next)}`);
      return;
    }
    setCommentBusy(true);
    setCommentsError('');
    setCommentMessage('');
    try {
      const { error } = await supabase.from('comments').insert({
        review_id: review.id,
        parent_id: replyingTo || null,
        author_id: user.id,
        body: commentDraft.trim(),
      });
      if (error) throw error;
      setCommentDraft('');
      setReplyingTo('');
      setCommentMessage('Your comment is awaiting moderator review. It will appear here after approval.');
    } catch (error) {
      setCommentsError(authErrorMessage(error));
    } finally {
      setCommentBusy(false);
    }
  };

  const visited = visitLabel(review);
  return <article className="public-review" id={`review-${review.id}`}>
    <div className="review-summary"><div className="review-avatar">{review.author?.display_name?.slice(0, 1).toUpperCase() || 'L'}</div><div><h3><Link to={review.author?.handle ? `/profile/${review.author.handle}` : '/community'}>{review.author?.display_name || 'Former LENS member'}</Link></h3><p>{new Date(review.published_at).toLocaleDateString(undefined, { year: 'numeric', month: 'long' })}</p></div><div className="review-score" aria-label={`${review.overall_rating} out of 5`}><Star size={15} fill="currentColor" />{review.overall_rating}</div></div>
    <h4>{review.title}</h4>
    <p className="review-body">{review.body}</p>
    {(visited || review.edited_at) && <p className="review-transparency">{[visited, review.edited_at ? 'Edited' : ''].filter(Boolean).join(' · ')}</p>}
    {review.ratings?.length > 1 && <div className="review-criteria">{review.ratings.filter((item) => item.criterion?.slug !== 'overall').map((item) => <span key={item.criterion.slug}>{item.criterion.label}: <b>{item.rating}/5</b></span>)}</div>}
    {review.media?.length > 0 && <div className="review-photos">{review.media.map((photo) => <img key={photo.id} src={photo.url} alt="Photo shared with this review" loading="lazy" onError={hideUnavailableImage} />)}</div>}
    <div className="review-actions">
      <button type="button" className={`review-action ${vote === 'like' ? 'selected' : ''}`} onClick={() => void setReviewReaction('like')} disabled={busy || review.author_id === user?.id} aria-pressed={vote === 'like'}><ThumbsUp size={14} /> Like ({voteCounts.like})</button>
      <button type="button" className={`review-action ${vote === 'dislike' ? 'selected' : ''}`} onClick={() => void setReviewReaction('dislike')} disabled={busy || review.author_id === user?.id} aria-pressed={vote === 'dislike'}><ThumbsDown size={14} /> Dislike ({voteCounts.dislike})</button>
      <button type="button" className="review-action" onClick={() => setReportOpen(!reportOpen)} aria-expanded={reportOpen}><Flag size={14} /> Report</button>
      <button type="button" className="review-action" onClick={() => void toggleComments()} aria-expanded={commentsOpen}><MessageCircle size={14} /> {commentsOpen ? 'Hide discussion' : `Discussion (${comments.length})`}</button>
      <div className="review-share">
        <button type="button" className="review-action" onClick={shareReview} aria-expanded={shareOpen} aria-controls={`review-share-${review.id}`}><Share2 size={14} /> Share</button>
        {shareOpen && <div className="review-share-menu" id={`review-share-${review.id}`} role="group" aria-label="Share this review">
          {reviewShareUrl ? <>
            <a href={getSocialShareUrl('whatsapp', { text: `A community experience on LENS: ${review.title}`, url: reviewShareUrl })} target="_blank" rel="noopener noreferrer">WhatsApp</a>
            <a href={getSocialShareUrl('telegram', { text: `A community experience on LENS: ${review.title}`, url: reviewShareUrl })} target="_blank" rel="noopener noreferrer">Telegram</a>
            <a href={getSocialShareUrl('x', { text: `A community experience on LENS: ${review.title}`, url: reviewShareUrl })} target="_blank" rel="noopener noreferrer">X</a>
            <button type="button" onClick={() => {
              void copyShareLink(reviewShareUrl)
                .then(() => setShareFeedback('Public review link copied. Paste it into Instagram to share there.'))
                .catch((error) => setShareFeedback(error.message || 'The review link could not be copied.'));
            }}>Copy link for Instagram</button>
            <a href="https://www.instagram.com/" target="_blank" rel="noopener noreferrer" onClick={() => {
              void copyShareLink(reviewShareUrl)
                .then(() => setShareFeedback('Link copied. Paste it into Instagram; Instagram does not support direct web-share links.'))
                .catch((error) => setShareFeedback(error.message || 'Copy the review link shown below before sharing on Instagram.'));
            }}>Open Instagram</a>
            <label className="review-share-link"><span>Review link</span><input readOnly value={reviewShareUrl} onFocus={(event) => event.target.select()} /></label>
          </> : <p className="share-unavailable" role="status">Public sharing requires the deployed HTTPS address in VITE_PUBLIC_SITE_URL. Local and private-network links are not shareable.</p>}
          {shareFeedback && <p className="inline-feedback" role="status">{shareFeedback}</p>}
        </div>}
      </div>
      {review.author_id === user?.id && <Link className="review-action" to={`/write-review?review=${encodeURIComponent(review.id)}`}>Edit review</Link>}
    </div>
    {feedback && <p className="inline-feedback" role="status">{feedback}</p>}
    {commentsOpen && <div className="review-discussion">
      <h5>Community discussion <span>({comments.length})</span></h5>
      {commentsError && <p className="form-error" role="alert">{commentsError}</p>}
      {commentMessage && <p className="inline-feedback" role="status">{commentMessage}</p>}
      {buildCommentThreads(comments).map((comment) => <DiscussionComment key={comment.id} comment={comment} reviewAuthorId={review.author_id} isReviewAuthor={reviewAuthor} onReply={(target) => { setReplyingTo(target.id); setCommentsError(''); setCommentMessage(''); }} />)}
      {!commentsError && !comments.length && <p>No approved discussion yet. Add a question or share helpful context.</p>}
      <form className="discussion-form" onSubmit={submitComment}>
        <label><span className="field-label">{replyingTo ? (reviewAuthor ? 'Reply as the review creator' : 'Write a reply') : 'Add to the discussion'}</span><textarea value={commentDraft} onChange={(event) => setCommentDraft(event.target.value)} minLength="2" maxLength="1000" required rows="3" placeholder="Keep it relevant, specific and respectful." /></label>
        {replyingTo && <button className="text-link" type="button" onClick={() => setReplyingTo('')}>Cancel reply</button>}
        <button className="button button-dark" type="submit" disabled={commentBusy}>{commentBusy ? 'Sending…' : user ? (reviewAuthor && replyingTo ? 'Submit creator reply for review' : 'Submit for review') : 'Sign in to comment'} <ArrowRight size={14} /></button>
      </form>
    </div>}
    {reportOpen && <form className="report-form" onSubmit={submitReport}><label>Reason<select name="reason" required><option value="fake_or_suspicious">Fake or suspicious review</option><option value="harassment">Harassment or abusive language</option><option value="spam">Spam or advertising</option><option value="personal_information">Personal information exposure</option><option value="impersonation">Impersonation</option><option value="irrelevant">Irrelevant content</option><option value="misleading_photograph">Misleading photograph</option><option value="other">Other policy concern</option></select></label><label>What should moderators know?<textarea name="details" minLength="10" maxLength="1200" required rows="3" /></label><label>Evidence link (optional)<input name="evidence_url" type="url" pattern="https://.*" placeholder="https://" /></label><button type="submit" className="button button-dark" disabled={busy}>Send report <ArrowRight size={14} /></button></form>}
  </article>;
}

export default function ReviewFeed({ placeId, placeSlug = '' }) {
  const { configured } = useAuth();
  const location = useLocation();
  const [reviews, setReviews] = useState([]);
  const [totalCount, setTotalCount] = useState(0);
  const [sort, setSort] = useState('recent');
  const [rating, setRating] = useState('');
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(Boolean(configured));
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [discussionError, setDiscussionError] = useState('');
  const [targetReviewError, setTargetReviewError] = useState('');
  const targetReviewId = location.hash.startsWith('#review-') ? location.hash.slice('#review-'.length) : '';

  useEffect(() => {
    if (!configured) { setLoading(false); return undefined; }
    let active = true;
    setLoading(true);
    setError('');
    setDiscussionError('');
    setReviews([]);
    setPage(0);
    fetchPlaceReviews(placeId, { sort, rating })
      .then(async ({ reviews: nextReviews, totalCount: count }) => {
        let discussions = [];
        let nextDiscussionError = '';
        try {
          discussions = await fetchPlaceReviewComments(nextReviews.map((review) => review.id));
        } catch (loadError) {
          nextDiscussionError = loadError.message || 'Public discussions could not be loaded.';
        }
        if (!active) return;
        const byReview = new Map();
        for (const comment of discussions) {
          const group = byReview.get(comment.review_id) || [];
          group.push(comment);
          byReview.set(comment.review_id, group);
        }
        const pageReviews = nextReviews.map((review) => ({ ...review, comments: byReview.get(review.id) || [] }));
        setReviews((current) => {
          const currentTarget = current.find((review) => review.id === targetReviewId);
          return currentTarget && !pageReviews.some((review) => review.id === currentTarget.id)
            ? [...pageReviews, currentTarget]
            : pageReviews;
        });
        setDiscussionError(nextDiscussionError);
        setTotalCount(count);
        setPage(1);
      })
      .catch((loadError) => {
        if (active) { setReviews([]); setError(loadError.message || 'Public reviews could not be loaded.'); }
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [configured, placeId, rating, sort]);

  useEffect(() => {
    if (!configured || !targetReviewId) return undefined;
    let active = true;
    setTargetReviewError('');
    fetchPlaceReviewById(placeId, targetReviewId)
      .then(async (review) => {
        if (!review) {
          if (active) setTargetReviewError('This review is not available for this place.');
          return;
        }
        let comments = [];
        try {
          comments = await fetchPlaceReviewComments([review.id]);
        } catch (loadError) {
          if (active) setDiscussionError(loadError.message || 'The review discussion could not be loaded.');
        }
        if (!active) return;
        setReviews((current) => current.some((item) => item.id === review.id)
          ? current.map((item) => item.id === review.id ? { ...review, comments } : item)
          : [...current, { ...review, comments }]);
        setTargetReviewError('');
      })
      .catch((loadError) => {
        if (active) setTargetReviewError(loadError.message || 'This shared review could not be loaded.');
      });
    return () => { active = false; };
  }, [configured, placeId, rating, sort, targetReviewId]);

  useEffect(() => {
    if (!targetReviewId || !reviews.some((review) => review.id === targetReviewId)) return undefined;
    const frame = window.requestAnimationFrame(() => {
      document.getElementById(`review-${targetReviewId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [reviews, targetReviewId]);

  const loadMore = useCallback(async () => {
    setLoadingMore(true);
    setError('');
    try {
      const result = await fetchPlaceReviews(placeId, { sort, rating, page });
      let discussions = [];
      try {
        discussions = await fetchPlaceReviewComments(result.reviews.map((review) => review.id));
        setDiscussionError('');
      } catch (loadError) {
        setDiscussionError(loadError.message || 'Public discussions could not be loaded.');
      }
      const byReview = new Map();
      for (const comment of discussions) {
        const group = byReview.get(comment.review_id) || [];
        group.push(comment);
        byReview.set(comment.review_id, group);
      }
      const reviewsWithComments = result.reviews.map((review) => ({ ...review, comments: byReview.get(review.id) || [] }));
      setReviews((current) => {
        const existingIds = new Set(current.map((review) => review.id));
        return [...current, ...reviewsWithComments.filter((review) => !existingIds.has(review.id))];
      });
      setPage((current) => current + 1);
    } catch (loadError) {
      setError(loadError.message || 'More reviews could not be loaded.');
    } finally {
      setLoadingMore(false);
    }
  }, [page, placeId, rating, sort]);

  return <section className="review-feed" aria-labelledby="review-feed-heading">
    <div className="review-feed-heading"><div><p className="eyebrow">From the community</p><h2 id="review-feed-heading">Real experiences.</h2></div>{configured && <span>{totalCount} published {totalCount === 1 ? 'review' : 'reviews'}</span>}</div>
    {configured && totalCount > 0 && <div className="review-feed-controls"><label>Sort by<select value={sort} onChange={(event) => setSort(event.target.value)}><option value="recent">Most recent</option><option value="helpful">Most helpful</option><option value="highest">Highest rated</option><option value="lowest">Lowest rated</option></select></label><label>Rating<select value={rating} onChange={(event) => setRating(event.target.value)}><option value="">All ratings</option>{[5, 4, 3, 2, 1].map((value) => <option key={value} value={value}>{value} {value === 1 ? 'star' : 'stars'}</option>)}</select></label></div>}
    {loading && <p role="status">Loading public reviews…</p>}
    {error && <p className="inline-feedback" role="alert">{error}</p>}
    {targetReviewError && <p className="inline-feedback" role="alert">{targetReviewError}</p>}
    {!loading && !error && reviews.length === 0 && <div className="reviews-empty"><div className="reviews-icon"><MessageCircle size={20} /></div><div><h3>{configured ? 'The community’s view is still to come.' : 'Reviews are not connected in this preview.'}</h3><p>{configured ? 'There are no published member reviews for this place yet. Pending submissions remain private until reviewed by LENS moderators.' : 'Enable the LENS backend to accept and display community reviews.'}</p>{configured && <Link className="text-link" to={`/write-review?place=${encodeURIComponent(placeSlug || placeId)}`}>Share an experience <ArrowRight size={15} /></Link>}</div></div>}
    {reviews.map((review) => <ReviewCard key={review.id} review={review} discussionError={discussionError} />)}
    {!loading && reviews.length < totalCount && <button className="button button-light review-load-more" type="button" onClick={loadMore} disabled={loadingMore}>{loadingMore ? 'Loading…' : 'Load more reviews'} <ArrowRight size={14} /></button>}
  </section>;
}
