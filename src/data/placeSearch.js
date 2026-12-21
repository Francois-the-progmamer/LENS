import { supabase } from '../lib/supabase';
import { categories as localCategories, isPreviewDataSource } from '../data';

const categoryImageByName = new Map(localCategories.map((c) => [c.name, c.image]));

function dedupeParts(parts) {
  const seen = new Set();
  return parts.filter(Boolean).filter((part) => {
    const key = String(part).trim().toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function formatOpeningHours(row) {
  if (!row.opening_hours_verified_at || !Array.isArray(row.opening_hours) || !row.opening_hours.length) return '';
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const allDayEveryday = row.opening_hours.length === 7 && row.opening_hours.every((h) => h.all_day && !h.is_closed);
  if (allDayEveryday) return 'Open 24 hours daily';
  return row.opening_hours.map((item) => {
    const day = weekdays[item.weekday] || '';
    if (item.is_closed) return `${day}: Closed`;
    if (item.all_day) return `${day}: 24h`;
    return `${day}: ${item.opens_at?.slice(0, 5) || ''}–${item.closes_at?.slice(0, 5) || ''}${item.closes_next_day ? ' (+1)' : ''}`;
  }).join(' · ');
}

function placeFromSearchRow(row) {
  const isPreviewRow = row.is_preview === true || isPreviewDataSource(row.data_source);
  const contacts = row.contacts || [];
  const primaryPhoto = (row.photos || []).find((photo) => photo.is_cover) || (row.photos || [])[0];
  const photoUrl = primaryPhoto?.source_url
    || (primaryPhoto?.object_path?.startsWith('/') ? primaryPhoto.object_path : '')
    || (primaryPhoto?.object_path ? supabase.storage.from('place-media').getPublicUrl(primaryPhoto.object_path).data.publicUrl : '');
  const categoryFallback = categoryImageByName.get(row.category_name) || '/assets/kigali-buildings.svg';
  const coverImageUrl = row.cover_image_url || photoUrl || '';
  const addressParts = dedupeParts([
    row.address_line1,
    row.address_line2,
    row.neighbourhood,
    row.locality,
    row.district,
    row.region,
    row.country_name || row.country_code,
  ]);
  const locationParts = dedupeParts([
    row.neighbourhood,
    row.locality,
    row.region,
    row.country_name || row.country_code,
  ]);

  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    categoryId: row.category_id,
    category: row.category_name || 'Other places',
    categorySlug: row.category_slug,
    subcategory: row.subcategory_name || '',
    subcategorySlug: row.subcategory_slug || '',
    location: locationParts.join(', '),
    address: addressParts.join(', '),
    description: row.description || '',
    image: categoryFallback,
    coverImageUrl,
    imageAlt: primaryPhoto?.alt_text || row.name,
    imageIsRepresentative: !coverImageUrl,
    tags: row.features || [],
    hours: formatOpeningHours(row),
    phone: contacts.find((contact) => contact.kind === 'phone')?.value || '',
    email: contacts.find((contact) => contact.kind === 'email')?.value || '',
    website: contacts.find((contact) => contact.kind === 'website')?.value || row.website_url || '',
    latitude: row.latitude === null ? null : Number(row.latitude),
    longitude: row.longitude === null ? null : Number(row.longitude),
    averageRating: row.average_rating === null ? null : Number(row.average_rating),
    reviewCount: Number(row.review_count || 0),
    ratingDistribution: row.rating_distribution || {},
    priceLevel: row.price_level,
    operatingStatus: row.operating_status,
    verificationStatus: isPreviewRow ? 'unverified' : (row.verification_status || 'unverified'),
    dataSource: row.data_source,
    distanceKm: row.distance_km,
    lastReviewedAt: row.last_reviewed_at,
    photoPath: primaryPhoto?.object_path || '',
    isPreview: isPreviewRow,
  };
}

export async function searchPlaces({
  query,
  filters,
  sort,
  latitude,
  longitude,
  page = 0,
  pageSize = 12,
}) {
  if (!supabase) throw new Error('Place search requires a configured LENS database.');
  const { data, error } = await supabase.rpc('search_places', {
    search_query: query || null,
    filters,
    sort_by: sort,
    origin_latitude: latitude,
    origin_longitude: longitude,
    page_size: pageSize,
    page_offset: page * pageSize,
  });
  if (error) throw error;

  const rows = data || [];
  let matchesByPlace = new Map();
  if (query?.trim() && rows.length) {
    const { data: matches, error: matchError } = await supabase.rpc('search_place_review_matches', {
      target_place_ids: rows.map((row) => row.id),
      search_query: query.trim(),
    });
    if (matchError) throw matchError;
    matchesByPlace = new Map((matches || []).map((match) => [match.place_id, {
      type: match.match_type,
      excerpt: match.excerpt,
    }]));
  }

  return {
    places: rows.map((row) => ({
      ...placeFromSearchRow(row),
      searchMatch: matchesByPlace.get(row.id) || null,
    })),
    totalCount: Number(rows[0]?.total_count || 0),
  };
}

export async function suggestPlaces(query) {
  if (!supabase || query.trim().length < 2) return [];
  const { data, error } = await supabase.rpc('suggest_places', {
    search_query: query.trim(),
    max_results: 6,
  });
  if (error) throw error;
  return data || [];
}

export async function findPlaceDuplicates({ name, categoryId, locality, countryCode }) {
  if (!supabase) throw new Error('Place suggestions require a configured LENS database.');
  const { data, error } = await supabase.rpc('find_place_duplicates', {
    candidate_name: name,
    candidate_category_id: categoryId || null,
    candidate_locality: locality || null,
    candidate_country_code: countryCode || null,
    candidate_address: null,
    candidate_latitude: null,
    candidate_longitude: null,
    exclude_place_id: null,
    max_results: 5,
  });
  if (error) throw error;
  return data || [];
}
