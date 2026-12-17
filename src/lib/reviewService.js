import { supabase } from './supabase';

const reviewPageSize = 10;
const publicReviewFields = 'id,place_id,title,body,overall_rating,visit_date,visit_period,edited_at,helpful_count,dislike_count,published_at,author_id,author:profiles!reviews_author_id_fkey(handle,display_name),ratings:review_ratings(rating,criterion:rating_criteria!review_ratings_criterion_id_fkey(slug,label)),media:review_media!review_media_review_id_fkey(id,object_path,mime_type,status)';

async function hydrateReview(review) {
  const media = await Promise.all((review.media || [])
    .filter((item) => item.status === 'published')
    .map(async (item) => {
      const { data: signed, error: signedError } = await supabase.storage
        .from('review-media')
        .createSignedUrl(item.object_path, 60 * 30);
      if (signedError) throw signedError;
      return { ...item, url: signed.signedUrl };
    }));
  return {
    ...review,
    author: Array.isArray(review.author) ? (review.author[0] || null) : review.author,
    media,
  };
}

export async function fetchPlaceReviews(placeId, { sort = 'recent', rating = '', page = 0 } = {}) {
  let query = supabase
    .from('reviews')
    .select(publicReviewFields, { count: 'exact' })
    .eq('place_id', placeId)
    .eq('status', 'published');

  if (rating) query = query.eq('overall_rating', Number(rating));
  if (sort === 'helpful') query = query.order('helpful_count', { ascending: false });
  if (sort === 'highest') query = query.order('overall_rating', { ascending: false });
  if (sort === 'lowest') query = query.order('overall_rating', { ascending: true });
  query = query.order('published_at', { ascending: false })
    .range(page * reviewPageSize, (page + 1) * reviewPageSize - 1);

  const { data, error, count } = await query;
  if (error) throw error;

  const reviews = await Promise.all((data || []).map(hydrateReview));
  return { reviews, totalCount: count || 0 };
}

export async function fetchPlaceReviewById(placeId, reviewId) {
  const { data, error } = await supabase
    .from('reviews')
    .select(publicReviewFields)
    .eq('place_id', placeId)
    .eq('id', reviewId)
    .eq('status', 'published')
    .maybeSingle();
  if (error) throw error;
  return data ? hydrateReview(data) : null;
}

export async function fetchPlaceReviewComments(reviewIds) {
  if (!reviewIds.length) return [];
  const { data, error } = await supabase.from('comments')
    .select('id,review_id,parent_id,author_id,body,created_at,author:profiles!comments_author_id_fkey(handle,display_name)')
    .in('review_id', reviewIds)
    .eq('status', 'published')
    .order('created_at', { ascending: true })
    .range(0, 499);
  if (error) throw error;
  return data || [];
}

export async function fetchPlaceCriterionSummaries(placeId) {
  const { data, error } = await supabase
    .from('review_criterion_summaries')
    .select('criterion_id,slug,label,average_rating,review_count')
    .eq('place_id', placeId)
    .order('label');
  if (error) throw error;
  return data || [];
}

export async function fetchRatingCriteria(categoryId, { includeInactive = false } = {}) {
  let query = supabase
    .from('rating_criteria')
    .select('id,category_id,slug,label,sort_order,is_active')
    .neq('slug', 'overall')
    .order('sort_order')
    .order('label');

  if (!includeInactive) query = query.eq('is_active', true);
  if (categoryId) query = query.eq('category_id', categoryId);
  else query = query.is('category_id', null);

  const { data, error } = await query;
  if (error) throw error;
  if (data?.length || !categoryId) return data || [];

  let fallbackQuery = supabase
    .from('rating_criteria')
    .select('id,category_id,slug,label,sort_order,is_active')
    .neq('slug', 'overall')
    .is('category_id', null)
    .order('sort_order')
    .order('label');
  if (!includeInactive) fallbackQuery = fallbackQuery.eq('is_active', true);
  const { data: fallback, error: fallbackError } = await fallbackQuery;
  if (fallbackError) throw fallbackError;
  return fallback || [];
}

export async function fetchUserReviews(userId, includePending = false) {
  let query = supabase
    .from('reviews')
    .select('id,place_id,title,body,overall_rating,visit_date,visit_period,edited_at,helpful_count,status,published_at,created_at')
    .eq('author_id', userId)
    .order('created_at', { ascending: false });

  if (!includePending) query = query.eq('status', 'published');
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

export async function uploadReviewPhotos(reviewId, userId, files) {
  const allowedTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
  if (files.length > 5) throw new Error('You can attach up to five photos to a review.');

  const uploaded = [];
  for (const file of files) {
    if (!allowedTypes.has(file.type)) throw new Error('Use JPG, PNG or WebP images only.');
    if (file.size < 1 || file.size > 8 * 1024 * 1024) throw new Error('Each photo must be smaller than 8 MB.');

    const extension = file.type === 'image/jpeg' ? 'jpg' : file.type.split('/')[1];
    const path = `${userId}/${reviewId}/${crypto.randomUUID()}.${extension}`;
    const { data: uploadData, error: uploadError } = await supabase.storage
      .from('review-media')
      .upload(path, file, { contentType: file.type, upsert: false });
    if (uploadError) throw uploadError;
    const objectPath = uploadData?.path || path;

    const { error: metadataError } = await supabase.from('review_media').insert({
      review_id: reviewId,
      uploaded_by: userId,
      object_path: objectPath,
      mime_type: file.type,
      byte_size: file.size,
    });
    if (metadataError) {
      const { error: cleanupError } = await supabase.storage.from('review-media').remove([objectPath]);
      if (cleanupError) {
        throw new Error(`Photo metadata could not be saved and cleanup failed: ${metadataError.message}; ${cleanupError.message}`);
      }
      throw metadataError;
    }
    uploaded.push(objectPath);
  }
  return uploaded;
}
