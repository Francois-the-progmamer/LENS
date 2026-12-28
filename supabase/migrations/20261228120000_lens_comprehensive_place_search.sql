-- Extend public place search to cover every published descriptive and structured choice field.
-- Existing category, subcategory, location, country, rating, price, feature, open-now, and radius filters remain intact.

create index if not exists places_features_search_idx
  on public.places using gin (to_tsvector('simple', array_to_string(features, ' ')));
create index if not exists place_contacts_search_idx
  on public.place_contacts using gin (to_tsvector('simple', concat_ws(' ', kind, value)))
  where is_public;
create index if not exists place_opening_hours_search_idx
  on public.place_opening_hours using gin (to_tsvector('simple', concat_ws(' ', weekday::text, opens_at::text, closes_at::text,
    case when is_closed then 'closed' when all_day then 'open all day' else 'open' end)));

create or replace function public.search_places(
  search_query text default null,
  filters jsonb default '{}'::jsonb,
  sort_by text default 'relevance',
  origin_latitude double precision default null,
  origin_longitude double precision default null,
  page_size integer default 20,
  page_offset integer default 0
)
returns table (
  id uuid,
  slug text,
  name text,
  description text,
  website_url text,
  category_id uuid,
  category_slug text,
  category_name text,
  subcategory_id uuid,
  subcategory_slug text,
  subcategory_name text,
  country_code text,
  country_name text,
  region text,
  district text,
  locality text,
  neighbourhood text,
  address_line1 text,
  address_line2 text,
  postal_code text,
  time_zone text,
  latitude numeric,
  longitude numeric,
  contacts jsonb,
  opening_hours jsonb,
  cover_image_url text,
  photos jsonb,
  average_rating numeric,
  review_count bigint,
  rating_distribution jsonb,
  last_reviewed_at timestamptz,
  price_level smallint,
  features text[],
  operating_status text,
  verification_status text,
  data_source text,
  data_source_url text,
  created_at timestamptz,
  updated_at timestamptz,
  distance_km double precision,
  total_count bigint
)
language plpgsql
stable
set search_path = ''
as $$
declare
  query_text text := nullif(btrim(search_query), '');
  query_english tsquery;
  query_simple tsquery;
  requested_open boolean;
  min_rating numeric;
  min_reviews integer;
  max_distance double precision;
  feature_filters text[];
begin
  if filters is null or jsonb_typeof(filters) <> 'object' then
    raise exception using errcode = '22023', message = 'filters_must_be_an_object';
  end if;
  if page_size < 1 or page_size > 50 or page_offset < 0 or page_offset > 10000 then
    raise exception using errcode = '22023', message = 'invalid_search_pagination';
  end if;
  if query_text is not null and char_length(query_text) > 200 then
    raise exception using errcode = '22023', message = 'search_query_too_long';
  end if;
  if (origin_latitude is null) <> (origin_longitude is null)
    or (origin_latitude is not null and (origin_latitude not between -90 and 90 or origin_longitude not between -180 and 180)) then
    raise exception using errcode = '22023', message = 'invalid_origin_coordinates';
  end if;

  if query_text is not null then
    query_english := websearch_to_tsquery('english', query_text);
    query_simple := websearch_to_tsquery('simple', query_text);
  end if;
  min_rating := nullif(filters ->> 'min_rating', '')::numeric;
  min_reviews := nullif(filters ->> 'min_reviews', '')::integer;
  max_distance := nullif(filters ->> 'radius_km', '')::double precision;
  requested_open := nullif(filters ->> 'open_now', '')::boolean;
  feature_filters := case
    when jsonb_typeof(filters -> 'features') = 'array'
      then array(select jsonb_array_elements_text(filters -> 'features'))
    else '{}'::text[]
  end;
  if min_rating is not null and min_rating not between 1 and 5 then
    raise exception using errcode = '22023', message = 'minimum_rating_out_of_range';
  end if;
  if min_reviews is not null and min_reviews < 0 then
    raise exception using errcode = '22023', message = 'minimum_review_count_out_of_range';
  end if;
  if max_distance is not null and (max_distance <= 0 or origin_latitude is null) then
    raise exception using errcode = '22023', message = 'distance_filter_requires_valid_origin';
  end if;
  if sort_by not in ('relevance', 'highest-rated', 'most-reviewed', 'recently-reviewed', 'distance') then
    raise exception using errcode = '22023', message = 'unsupported_place_sort';
  end if;
  if sort_by = 'distance' and origin_latitude is null then
    raise exception using errcode = '22023', message = 'distance_sort_requires_valid_origin';
  end if;

  return query
  with base as (
    select
      p.id,
      p.slug,
      p.name,
      p.description,
      p.website_url,
      p.category_id,
      root.slug as category_slug,
      root.name as category_name,
      p.subcategory_id,
      sub.slug as subcategory_slug,
      sub.name as subcategory_name,
      a.country_code::text as country_code,
      a.country_name,
      a.region,
      a.district,
      a.locality,
      a.neighbourhood,
      a.address_line1,
      a.address_line2,
      a.postal_code,
      a.time_zone,
      a.latitude,
      a.longitude,
      coalesce(contact_data.items, '[]'::jsonb) as contacts,
      coalesce(hours_data.items, '[]'::jsonb) as opening_hours,
      p.cover_image_url,
      coalesce(photo_data.items, '[]'::jsonb) as photos,
      rating.average_rating,
      coalesce(rating.review_count, 0)::bigint as review_count,
      jsonb_build_object(
        '1', coalesce(rating.rating_1_count, 0),
        '2', coalesce(rating.rating_2_count, 0),
        '3', coalesce(rating.rating_3_count, 0),
        '4', coalesce(rating.rating_4_count, 0),
        '5', coalesce(rating.rating_5_count, 0)
      ) as rating_distribution,
      rating.last_reviewed_at,
      p.price_level,
      p.features,
      p.operating_status,
      p.verification_status,
      p.data_source,
      p.data_source_url,
      p.created_at,
      p.updated_at,
      case when origin_latitude is not null and a.latitude is not null then
        6371 * 2 * asin(sqrt(
          power(sin(radians(a.latitude::double precision - origin_latitude) / 2), 2)
          + cos(radians(origin_latitude)) * cos(radians(a.latitude::double precision))
          * power(sin(radians(a.longitude::double precision - origin_longitude) / 2), 2)
        ))
      else null end as distance_km,
      case
        when query_text is null then 0::real
        when lower(p.name) = lower(query_text) then 130::real
        when p.name ilike query_text || '%' then 120::real
        when p.name ilike '%' || query_text || '%' then 115::real
        when exists (
          select 1 from unnest(p.alternate_names) as alternatives(alternate_name)
          where lower(alternatives.alternate_name) = lower(query_text)
            or alternatives.alternate_name ilike query_text || '%'
        ) or p.alternate_names @> array[query_text] then 110::real
        when exists (
          select 1 from unnest(p.alternate_names) as alternatives(alternate_name)
          where to_tsvector('english', alternatives.alternate_name) @@ query_english
            or to_tsvector('simple', alternatives.alternate_name) @@ query_simple
        ) then 105::real
        when to_tsvector('english', p.name) @@ query_english
          or to_tsvector('simple', p.name) @@ query_simple then 100::real
        when root.name ilike '%' || query_text || '%' or sub.name ilike '%' || query_text || '%' then 90::real
        when concat_ws(' ', a.neighbourhood, a.locality, a.district, a.region, a.country_name, a.country_code)
          ilike '%' || query_text || '%' then 80::real
        when to_tsvector('english', p.description) @@ query_english
          or to_tsvector('simple', p.description) @@ query_simple
          or p.description ilike '%' || query_text || '%' then 60::real
        when to_tsvector('simple', array_to_string(p.features, ' ')) @@ query_simple
          or exists (select 1 from public.place_contacts c where c.place_id = p.id and c.is_public
            and to_tsvector('simple', concat_ws(' ', c.kind, c.value)) @@ query_simple)
          or exists (select 1 from public.place_opening_hours h where h.place_id = p.id
            and to_tsvector('simple', concat_ws(' ', h.weekday::text, h.opens_at::text, h.closes_at::text,
              case when h.is_closed then 'closed' when h.all_day then 'open all day' else 'open' end)) @@ query_simple)
          or to_tsvector('simple', concat_ws(' ', p.price_level::text, p.operating_status, p.verification_status)) @@ query_simple then 55::real
        when exists (
          select 1 from public.reviews r
          where r.place_id = p.id and r.status = 'published'
            and (
              to_tsvector('english', coalesce(r.title, '') || ' ' || coalesce(r.body, '')) @@ query_english
              or to_tsvector('simple', coalesce(r.title, '') || ' ' || coalesce(r.body, '')) @@ query_simple
            )
        ) then 40::real
        when exists (
          select 1
          from public.comments c
          join public.reviews r on r.id = c.review_id
          where r.place_id = p.id and r.status = 'published' and c.status = 'published'
            and (
              to_tsvector('english', c.body) @@ query_english
              or to_tsvector('simple', c.body) @@ query_simple
            )
        ) then 30::real
        else greatest(
          20::real + extensions.similarity(lower(p.name), lower(query_text)),
          coalesce((
            select max(20::real + extensions.similarity(lower(alternate_name), lower(query_text)))
            from unnest(p.alternate_names) as alternatives(alternate_name)
            where lower(alternatives.alternate_name) <> ''
          ), 0::real),
          0::real
        )
      end as relevance
    from public.places p
    join public.place_categories root on root.id = p.category_id
    left join public.place_categories sub on sub.id = p.subcategory_id
    left join public.place_addresses a on a.place_id = p.id
    left join public.place_rating_summaries rating on rating.place_id = p.id
    left join lateral (
      select jsonb_agg(jsonb_build_object('kind', c.kind, 'value', c.value) order by c.kind, c.value) as items
      from public.place_contacts c where c.place_id = p.id and c.is_public
    ) contact_data on true
    left join lateral (
      select jsonb_agg(jsonb_build_object('weekday', h.weekday, 'is_closed', h.is_closed,
        'all_day', h.all_day, 'opens_at', h.opens_at, 'closes_at', h.closes_at,
        'closes_next_day', h.closes_next_day) order by h.weekday) as items
      from public.place_opening_hours h where h.place_id = p.id
    ) hours_data on true
    left join lateral (
      select jsonb_agg(jsonb_build_object('object_path', m.object_path, 'alt_text', m.alt_text,
        'source_url', m.source_url, 'is_cover', m.is_cover) order by m.is_cover desc, m.created_at) as items
      from public.place_media m where m.place_id = p.id and m.status = 'published'
    ) photo_data on true
    where p.status = 'published'
      and (query_text is null
        or to_tsvector('simple', concat_ws(' ', p.name, root.name, sub.name, p.description,
          array_to_string(p.alternate_names, ' '), array_to_string(p.features, ' '),
          a.address_line1, a.address_line2, a.neighbourhood, a.locality, a.district, a.region, a.country_name, a.country_code,
          p.price_level::text, p.operating_status, p.verification_status,
          (select string_agg(concat_ws(' ', c.kind, c.value), ' ') from public.place_contacts c where c.place_id = p.id and c.is_public),
          (select string_agg(concat_ws(' ', h.weekday::text, h.opens_at::text, h.closes_at::text,
            case when h.is_closed then 'closed' when h.all_day then 'open all day' else 'open' end), ' ')
            from public.place_opening_hours h where h.place_id = p.id))) @@ query_simple
        or to_tsvector('simple', concat_ws(' ', p.name, root.name, sub.name, p.description,
          a.address_line1, a.address_line2, a.neighbourhood, a.locality, a.district, a.region, a.country_name, a.country_code))
          @@ query_simple
        or to_tsvector('english', concat_ws(' ', p.name, root.name, sub.name, p.description,
          a.address_line1, a.address_line2, a.neighbourhood, a.locality, a.district, a.region, a.country_name, a.country_code))
          @@ query_english
        or p.name ilike '%' || query_text || '%'
        or exists (select 1 from unnest(p.alternate_names) as alternatives(alternate_name)
          where alternatives.alternate_name ilike '%' || query_text || '%'
            or extensions.similarity(lower(alternatives.alternate_name), lower(query_text)) >= 0.28)
        or p.alternate_names @> array[query_text]
        or exists (
          select 1 from unnest(p.alternate_names) as alternatives(alternate_name)
          where to_tsvector('english', alternatives.alternate_name) @@ query_english
            or to_tsvector('simple', alternatives.alternate_name) @@ query_simple
        )
        or root.name ilike '%' || query_text || '%'
        or sub.name ilike '%' || query_text || '%'
        or p.description ilike '%' || query_text || '%'
        or a.address_line1 ilike '%' || query_text || '%'
        or a.address_line2 ilike '%' || query_text || '%'
        or a.neighbourhood ilike '%' || query_text || '%'
        or a.locality ilike '%' || query_text || '%'
        or a.district ilike '%' || query_text || '%'
        or a.region ilike '%' || query_text || '%'
        or a.country_name ilike '%' || query_text || '%'
        or a.country_code ilike '%' || query_text || '%'
        or to_tsvector('simple', array_to_string(p.features, ' ')) @@ query_simple
        or exists (select 1 from unnest(p.features) as feature(value) where feature.value ilike '%' || query_text || '%')
        or exists (select 1 from public.place_contacts c where c.place_id = p.id and c.is_public
          and (to_tsvector('english', concat_ws(' ', c.kind, c.value)) @@ query_english
            or to_tsvector('simple', concat_ws(' ', c.kind, c.value)) @@ query_simple
            or concat_ws(' ', c.kind, c.value) ilike '%' || query_text || '%'))
        or exists (select 1 from public.place_opening_hours h where h.place_id = p.id
          and (to_tsvector('simple', concat_ws(' ', h.weekday::text, h.opens_at::text, h.closes_at::text,
            case when h.is_closed then 'closed' when h.all_day then 'open all day' else 'open' end)) @@ query_simple
            or concat_ws(' ', h.weekday::text, h.opens_at::text, h.closes_at::text,
              case when h.is_closed then 'closed' when h.all_day then 'open all day' else 'open' end)
              ilike '%' || query_text || '%'))
        or to_tsvector('simple', concat_ws(' ', p.price_level::text, p.operating_status, p.verification_status)) @@ query_simple
        or concat_ws(' ', p.price_level::text, p.operating_status, p.verification_status) ilike '%' || query_text || '%'
        or greatest(
          extensions.similarity(lower(p.name), lower(query_text)),
          extensions.similarity(lower(coalesce(a.locality, '')), lower(query_text)),
          extensions.similarity(lower(coalesce(a.district, '')), lower(query_text)),
          extensions.similarity(lower(coalesce(a.region, '')), lower(query_text))
        ) >= 0.28
        or exists (
          select 1 from public.reviews r
          where r.place_id = p.id and r.status = 'published'
            and (
              to_tsvector('english', coalesce(r.title, '') || ' ' || coalesce(r.body, '')) @@ query_english
              or to_tsvector('simple', coalesce(r.title, '') || ' ' || coalesce(r.body, '')) @@ query_simple
            )
        )
        or exists (
          select 1
          from public.comments c
          join public.reviews r on r.id = c.review_id
          where r.place_id = p.id and r.status = 'published' and c.status = 'published'
            and (
              to_tsvector('english', c.body) @@ query_english
              or to_tsvector('simple', c.body) @@ query_simple
            )
        )
      )
      and (nullif(filters ->> 'category', '') is null
        or root.slug = filters ->> 'category' or sub.slug = filters ->> 'category')
      and (nullif(filters ->> 'subcategory', '') is null or sub.slug = filters ->> 'subcategory')
      and (nullif(filters ->> 'location', '') is null or concat_ws(' ', a.neighbourhood, a.locality,
        a.district, a.region, a.country_name, a.country_code, a.address_line1, a.address_line2)
        ilike '%' || (filters ->> 'location') || '%')
      and (nullif(filters ->> 'country', '') is null or a.country_code ilike filters ->> 'country'
        or a.country_name ilike '%' || (filters ->> 'country') || '%')
      and (min_rating is null or rating.average_rating >= min_rating)
      and (min_reviews is null or coalesce(rating.review_count, 0) >= min_reviews)
      and (sort_by <> 'highest-rated' or coalesce(rating.review_count, 0) >= 3)
      and (nullif(filters ->> 'price_level', '') is null or p.price_level = (filters ->> 'price_level')::smallint)
      and (cardinality(feature_filters) = 0 or p.features @> feature_filters)
      and (max_distance is null or (a.latitude is not null and
        6371 * 2 * asin(sqrt(
          power(sin(radians(a.latitude::double precision - origin_latitude) / 2), 2)
          + cos(radians(origin_latitude)) * cos(radians(a.latitude::double precision))
          * power(sin(radians(a.longitude::double precision - origin_longitude) / 2), 2)
        )) <= max_distance))
      and (requested_open is null or (
        p.operating_status <> 'unknown'
        and p.opening_hours_verified_at is not null
        and (case
          when requested_open then public.is_place_open(p.id) is true
          else p.operating_status in ('temporarily_closed', 'permanently_closed')
            or public.is_place_open(p.id) is false
        end)
      ))
  ),
  counted as (
    select base.*, count(*) over () as result_count from base
  )
  select
    counted.id, counted.slug, counted.name, counted.description, counted.website_url, counted.category_id,
    counted.category_slug, counted.category_name, counted.subcategory_id, counted.subcategory_slug,
    counted.subcategory_name, counted.country_code, counted.country_name, counted.region, counted.district,
    counted.locality, counted.neighbourhood, counted.address_line1, counted.address_line2, counted.postal_code,
    counted.time_zone, counted.latitude, counted.longitude, counted.contacts, counted.opening_hours,
    counted.cover_image_url, counted.photos, counted.average_rating, counted.review_count,
    counted.rating_distribution, counted.last_reviewed_at, counted.price_level, counted.features,
    counted.operating_status, counted.verification_status, counted.data_source, counted.data_source_url,
    counted.created_at, counted.updated_at, counted.distance_km, counted.result_count
  from counted
  order by
    case when sort_by = 'relevance' then counted.relevance end desc,
    case when sort_by = 'highest-rated' then counted.average_rating end desc nulls last,
    case when sort_by = 'most-reviewed' then counted.review_count end desc,
    case when sort_by = 'recently-reviewed' then counted.last_reviewed_at end desc nulls last,
    case when sort_by = 'distance' then counted.distance_km end asc nulls last,
    counted.name
  limit page_size offset page_offset;
end;
$$;
