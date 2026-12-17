create extension if not exists pg_trgm with schema extensions;
grant usage on schema extensions to anon, authenticated;
grant execute on function extensions.similarity(text, text) to anon, authenticated;

alter table public.place_categories
  add column parent_id uuid references public.place_categories(id) on delete restrict,
  add column description text not null default '' check (char_length(description) <= 500),
  add column updated_at timestamptz not null default now();

create function public.check_category_parent()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  parent_parent_id uuid;
begin
  if new.parent_id is null then return new; end if;
  if new.id is not null and new.parent_id = new.id then
    raise exception using errcode = '23514', message = 'category_cannot_parent_itself';
  end if;
  select parent_id into parent_parent_id
  from public.place_categories
  where id = new.parent_id;
  if not found or parent_parent_id is not null then
    raise exception using errcode = '23514', message = 'categories_support_one_subcategory_level';
  end if;
  return new;
end;
$$;

create trigger place_categories_parent_check
  before insert or update of parent_id on public.place_categories
  for each row execute function public.check_category_parent();

with subcategories(parent_slug, slug, name, icon_key, theme_key, sort_order) as (
  values
    ('eat-drink', 'restaurants', 'Restaurants', 'Utensils', 'rose', 1),
    ('eat-drink', 'cafes', 'Cafés', 'Utensils', 'rose', 2),
    ('eat-drink', 'bakeries', 'Bakeries', 'Utensils', 'rose', 3),
    ('eat-drink', 'food-services', 'Food services', 'Utensils', 'rose', 4),
    ('stay', 'hotels', 'Hotels', 'BedDouble', 'blue', 1),
    ('stay', 'guesthouses', 'Guesthouses', 'BedDouble', 'blue', 2),
    ('stay', 'lodges', 'Lodges', 'BedDouble', 'blue', 3),
    ('stay', 'other-accommodation', 'Other accommodation', 'BedDouble', 'blue', 4),
    ('health', 'hospitals', 'Hospitals', 'HeartPulse', 'sage', 1),
    ('health', 'clinics', 'Clinics', 'HeartPulse', 'sage', 2),
    ('health', 'pharmacies', 'Pharmacies', 'HeartPulse', 'sage', 3),
    ('health', 'health-services', 'Other health services', 'HeartPulse', 'sage', 4),
    ('learn', 'schools', 'Schools', 'GraduationCap', 'amber', 1),
    ('learn', 'colleges', 'Colleges', 'GraduationCap', 'amber', 2),
    ('learn', 'universities', 'Universities', 'GraduationCap', 'amber', 3),
    ('learn', 'training-centres', 'Training centres', 'GraduationCap', 'amber', 4),
    ('shop', 'shops', 'Shops', 'ShoppingBag', 'rose', 1),
    ('shop', 'supermarkets', 'Supermarkets', 'ShoppingBag', 'rose', 2),
    ('shop', 'shopping-centres', 'Shopping centres', 'ShoppingBag', 'rose', 3),
    ('explore', 'tourist-attractions', 'Tourist attractions', 'Compass', 'blue', 1),
    ('explore', 'parks-outdoors', 'Parks and outdoor spaces', 'Compass', 'blue', 2),
    ('explore', 'cultural-historical', 'Cultural and historical places', 'Compass', 'blue', 3),
    ('get-around', 'transport-services', 'Transport services', 'Bus', 'sage', 1),
    ('get-around', 'transport-terminals', 'Transport terminals', 'Bus', 'sage', 2),
    ('more', 'entertainment', 'Entertainment venues', 'Ellipsis', 'amber', 1),
    ('more', 'events', 'Events', 'Ellipsis', 'amber', 2),
    ('more', 'public-institutions', 'Public institutions', 'Ellipsis', 'amber', 3),
    ('more', 'government-offices', 'Government offices', 'Ellipsis', 'amber', 4),
    ('more', 'sports-facilities', 'Sports facilities', 'Ellipsis', 'amber', 5),
    ('more', 'religious-institutions', 'Religious institutions', 'Ellipsis', 'amber', 6),
    ('more', 'professional-services', 'Professional services', 'Ellipsis', 'amber', 7),
    ('more', 'everyday-services', 'Everyday services', 'Ellipsis', 'amber', 8),
    ('more', 'other-places', 'Other public-facing places', 'Ellipsis', 'amber', 9)
)
insert into public.place_categories (parent_id, slug, name, icon_key, theme_key, sort_order)
select parent.id, child.slug, child.name, child.icon_key, child.theme_key, child.sort_order
from subcategories child
join public.place_categories parent on parent.slug = child.parent_slug
on conflict (slug) do nothing;

alter table public.places
  add column subcategory_id uuid references public.place_categories(id) on delete restrict,
  add column price_level smallint check (price_level between 1 and 4),
  add column features text[] not null default '{}'
    check (cardinality(features) <= 50 and array_position(features, null) is null),
  add column operating_status text not null default 'unknown'
    check (operating_status in ('unknown', 'open', 'temporarily_closed', 'permanently_closed')),
  add column data_source text not null default 'unverified'
    check (char_length(data_source) between 2 and 80),
  add column data_source_url text check (data_source_url is null or data_source_url ~ '^https://'),
  add column verification_status text not null default 'unverified'
    check (verification_status in ('unverified', 'verified', 'disputed')),
  add column last_verified_at timestamptz,
  add column opening_hours_verified_at timestamptz;

alter table public.place_addresses
  alter column address_line1 drop not null,
  alter column locality drop not null,
  add column country_name text check (country_name is null or char_length(country_name) <= 100),
  add column district text check (district is null or char_length(district) <= 100),
  add column neighbourhood text check (neighbourhood is null or char_length(neighbourhood) <= 100),
  add column time_zone text check (time_zone is null or char_length(time_zone) <= 80);

create index places_name_trgm_idx on public.places using gin (name extensions.gin_trgm_ops);
create index places_description_trgm_idx on public.places using gin (description extensions.gin_trgm_ops);
create index place_categories_name_trgm_idx on public.place_categories using gin (name extensions.gin_trgm_ops);
create index place_addresses_neighbourhood_trgm_idx on public.place_addresses using gin (neighbourhood extensions.gin_trgm_ops);
create index place_addresses_locality_trgm_idx on public.place_addresses using gin (locality extensions.gin_trgm_ops);
create index place_addresses_district_trgm_idx on public.place_addresses using gin (district extensions.gin_trgm_ops);
create index place_addresses_region_trgm_idx on public.place_addresses using gin (region extensions.gin_trgm_ops);
create index place_addresses_address_line1_trgm_idx on public.place_addresses using gin (address_line1 extensions.gin_trgm_ops);

create function public.check_place_category_tree()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  category_parent_id uuid;
begin
  select parent_id into category_parent_id
  from public.place_categories
  where id = new.category_id and is_active;
  if not found or category_parent_id is not null then
    raise exception using errcode = '23514', message = 'place_category_must_be_active_root';
  end if;
  if new.subcategory_id is not null and not exists (
    select 1 from public.place_categories
    where id = new.subcategory_id and parent_id = new.category_id and is_active
  ) then
    raise exception using errcode = '23514', message = 'place_subcategory_must_belong_to_category';
  end if;
  return new;
end;
$$;

create trigger places_category_tree_check
  before insert or update of category_id, subcategory_id on public.places
  for each row execute function public.check_place_category_tree();

create table public.place_opening_hours (
  id uuid primary key default gen_random_uuid(),
  place_id uuid not null references public.places(id) on delete cascade,
  weekday smallint not null check (weekday between 0 and 6),
  is_closed boolean not null default false,
  all_day boolean not null default false,
  opens_at time,
  closes_at time,
  closes_next_day boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (place_id, weekday),
  check (
    (is_closed and not all_day and opens_at is null and closes_at is null and not closes_next_day)
    or (not is_closed and all_day and opens_at is null and closes_at is null and not closes_next_day)
    or (not is_closed and not all_day and opens_at is not null and closes_at is not null)
  )
);
create index place_opening_hours_place_idx on public.place_opening_hours(place_id, weekday);

create table public.place_media (
  id uuid primary key default gen_random_uuid(),
  place_id uuid not null references public.places(id) on delete cascade,
  object_path text not null unique,
  alt_text text not null check (char_length(alt_text) between 4 and 240),
  source_url text check (source_url is null or source_url ~ '^https://'),
  is_cover boolean not null default false,
  status text not null default 'published' check (status in ('pending', 'published', 'rejected')),
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create unique index place_media_one_cover_idx on public.place_media(place_id) where is_cover and status = 'published';
create index place_media_public_idx on public.place_media(place_id, created_at) where status = 'published';

create view public.place_rating_summaries
with (security_invoker = true)
as
select
  place_id,
  round(avg(overall_rating)::numeric, 2) as average_rating,
  count(*)::bigint as review_count,
  count(*) filter (where overall_rating = 1)::integer as rating_1_count,
  count(*) filter (where overall_rating = 2)::integer as rating_2_count,
  count(*) filter (where overall_rating = 3)::integer as rating_3_count,
  count(*) filter (where overall_rating = 4)::integer as rating_4_count,
  count(*) filter (where overall_rating = 5)::integer as rating_5_count,
  max(published_at) as last_reviewed_at
from public.reviews
where status = 'published'
group by place_id;

create function public.is_place_open(target_place_id uuid, at_time timestamptz default now())
returns boolean
language plpgsql
stable
set search_path = ''
as $$
declare
  place_status text;
  hours_verified timestamptz;
  place_timezone text;
  local_time timestamp;
  current_day integer;
  current_clock time;
  previous_day integer;
begin
  select p.operating_status, p.opening_hours_verified_at, a.time_zone
  into place_status, hours_verified, place_timezone
  from public.places p
  left join public.place_addresses a on a.place_id = p.id
  where p.id = target_place_id and p.status = 'published';

  if not found or place_status = 'unknown' or hours_verified is null or place_timezone is null then
    return null;
  end if;
  if place_status in ('temporarily_closed', 'permanently_closed') then return false; end if;
  if (select count(*) from public.place_opening_hours h where h.place_id = target_place_id) <> 7 then
    return null;
  end if;

  local_time := at_time at time zone place_timezone;
  current_day := extract(dow from local_time)::integer;
  current_clock := local_time::time;
  previous_day := (current_day + 6) % 7;

  return exists (
    select 1
    from public.place_opening_hours h
    where h.place_id = target_place_id
      and (
        (h.weekday = current_day and not h.is_closed and (
          h.all_day
          or (h.opens_at <= current_clock and (h.closes_next_day or current_clock < h.closes_at))
        ))
        or (h.weekday = previous_day and not h.is_closed and h.closes_next_day and current_clock < h.closes_at)
      )
  );
end;
$$;

create function public.search_places(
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
  if (origin_latitude is null) <> (origin_longitude is null)
    or (origin_latitude is not null and (origin_latitude not between -90 and 90 or origin_longitude not between -180 and 180)) then
    raise exception using errcode = '22023', message = 'invalid_origin_coordinates';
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
      concat_ws(' ', p.name, root.name, sub.name, p.description, a.address_line1, a.address_line2,
        a.neighbourhood, a.locality, a.district, a.region, a.country_name, a.country_code) as search_document,
      case when query_text is null then 0::real else greatest(
        ts_rank(
          to_tsvector('simple', concat_ws(' ', p.name, root.name, sub.name, p.description,
            a.address_line1, a.address_line2, a.neighbourhood, a.locality, a.district, a.region, a.country_name, a.country_code)),
          websearch_to_tsquery('simple', query_text)
        ),
        extensions.similarity(lower(p.name), lower(query_text)),
        extensions.similarity(lower(coalesce(a.locality, '')), lower(query_text)),
        extensions.similarity(lower(coalesce(a.district, '')), lower(query_text)),
        extensions.similarity(lower(coalesce(a.region, '')), lower(query_text))
      ) end as relevance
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
          a.address_line1, a.address_line2, a.neighbourhood, a.locality, a.district, a.region, a.country_name, a.country_code))
          @@ websearch_to_tsquery('simple', query_text)
        or p.name ilike '%' || query_text || '%'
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
        or greatest(
          extensions.similarity(lower(p.name), lower(query_text)),
          extensions.similarity(lower(coalesce(a.locality, '')), lower(query_text)),
          extensions.similarity(lower(coalesce(a.district, '')), lower(query_text)),
          extensions.similarity(lower(coalesce(a.region, '')), lower(query_text))
        ) >= 0.28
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

create function public.suggest_places(search_query text, max_results integer default 6)
returns table (id uuid, slug text, name text, category_name text, subcategory_name text, locality text, district text, region text, country_name text)
language sql
stable
set search_path = ''
as $$
  select result.id, result.slug, result.name, result.category_name, result.subcategory_name,
    result.locality, result.district, result.region, result.country_name
  from public.search_places(search_query, '{}'::jsonb, 'relevance', null, null,
    greatest(1, least(max_results, 10)), 0) result;
$$;

create function public.find_place_duplicates(
  candidate_name text,
  candidate_category_id uuid default null,
  candidate_locality text default null,
  candidate_country_code text default null,
  candidate_address text default null,
  candidate_latitude double precision default null,
  candidate_longitude double precision default null,
  exclude_place_id uuid default null,
  max_results integer default 8
)
returns table (id uuid, slug text, name text, category_name text, locality text, region text, country_name text, address_line1 text, similarity_score real)
language sql
stable
set search_path = ''
as $$
  select p.id, p.slug, p.name, category.name, address.locality, address.region,
    address.country_name, address.address_line1,
    greatest(
      extensions.similarity(lower(p.name), lower(candidate_name)),
      extensions.similarity(lower(coalesce(address.address_line1, '')), lower(coalesce(candidate_address, '')))
    ) as similarity_score
  from public.places p
  join public.place_categories category on category.id = p.category_id
  left join public.place_addresses address on address.place_id = p.id
  where p.status = 'published'
    and (exclude_place_id is null or p.id <> exclude_place_id)
    and (candidate_category_id is null or p.category_id = candidate_category_id or p.subcategory_id = candidate_category_id)
    and (candidate_country_code is null or address.country_code = upper(candidate_country_code))
    and (candidate_locality is null or lower(coalesce(address.locality, '')) = lower(candidate_locality))
    and (
      extensions.similarity(lower(p.name), lower(candidate_name)) >= 0.35
      or (candidate_address is not null and lower(coalesce(address.address_line1, '')) = lower(candidate_address))
      or (candidate_latitude is not null and address.latitude is not null and
        extensions.similarity(lower(p.name), lower(candidate_name)) >= 0.2
        and 6371 * 2 * asin(sqrt(
          power(sin(radians(address.latitude::double precision - candidate_latitude) / 2), 2)
          + cos(radians(candidate_latitude)) * cos(radians(address.latitude::double precision))
          * power(sin(radians(address.longitude::double precision - candidate_longitude) / 2), 2)
        )) <= 0.1)
    )
  order by similarity_score desc, p.name
  limit greatest(1, least(max_results, 20));
$$;

create table public.place_suggestions (
  id uuid primary key default gen_random_uuid(),
  candidate_name text not null check (char_length(btrim(candidate_name)) between 2 and 160),
  category_id uuid not null references public.place_categories(id) on delete restrict,
  subcategory_id uuid references public.place_categories(id) on delete restrict,
  description text not null default '' check (char_length(description) <= 5000),
  website_url text check (website_url is null or website_url ~ '^https://'),
  evidence_url text check (evidence_url is null or evidence_url ~ '^https://'),
  address_line1 text check (address_line1 is null or char_length(address_line1) <= 160),
  address_line2 text check (address_line2 is null or char_length(address_line2) <= 160),
  neighbourhood text check (neighbourhood is null or char_length(neighbourhood) <= 100),
  locality text check (locality is null or char_length(locality) <= 100),
  district text check (district is null or char_length(district) <= 100),
  region text check (region is null or char_length(region) <= 100),
  postal_code text check (postal_code is null or char_length(postal_code) <= 20),
  country_code char(2) not null check (country_code = upper(country_code)),
  country_name text check (country_name is null or char_length(country_name) <= 100),
  time_zone text check (time_zone is null or char_length(time_zone) <= 80),
  latitude numeric(9,6) check (latitude between -90 and 90),
  longitude numeric(9,6) check (longitude between -180 and 180),
  phone text check (phone is null or char_length(phone) <= 100),
  email text check (email is null or email ~* '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'),
  requester_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'rejected')),
  reviewed_by uuid references auth.users(id) on delete set null,
  review_note text check (review_note is null or char_length(review_note) <= 1000),
  created_place_id uuid references public.places(id) on delete set null,
  duplicate_key text not null,
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  check ((latitude is null) = (longitude is null))
);
create unique index place_suggestions_pending_dedupe_idx
  on public.place_suggestions(duplicate_key) where status = 'pending';
create index place_suggestions_queue_idx on public.place_suggestions(status, created_at);
create index place_suggestions_requester_idx on public.place_suggestions(requester_id, created_at desc);

create function public.check_place_suggestion()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  category_parent_id uuid;
begin
  select parent_id into category_parent_id from public.place_categories
  where id = new.category_id and is_active;
  if not found or category_parent_id is not null then
    raise exception using errcode = '23514', message = 'suggestion_category_must_be_active_root';
  end if;
  if new.subcategory_id is not null and not exists (
    select 1 from public.place_categories
    where id = new.subcategory_id and parent_id = new.category_id and is_active
  ) then
    raise exception using errcode = '23514', message = 'suggestion_subcategory_must_match_category';
  end if;

  new.duplicate_key := md5(
    lower(regexp_replace(btrim(new.candidate_name), '[^[:alnum:]]+', ' ', 'g'))
    || ':' || new.country_code || ':' || lower(coalesce(new.locality, ''))
  );

  if exists (
    select 1 from public.places p
    join public.place_addresses a on a.place_id = p.id
    where p.status = 'published'
      and a.country_code = new.country_code
      and (new.locality is null or lower(coalesce(a.locality, '')) = lower(new.locality))
      and (
        lower(regexp_replace(btrim(p.name), '[^[:alnum:]]+', ' ', 'g')) =
          lower(regexp_replace(btrim(new.candidate_name), '[^[:alnum:]]+', ' ', 'g'))
        or (new.address_line1 is not null and lower(coalesce(a.address_line1, '')) = lower(new.address_line1)
          and extensions.similarity(lower(p.name), lower(new.candidate_name)) >= 0.35)
        or (new.latitude is not null and a.latitude is not null
          and extensions.similarity(lower(p.name), lower(new.candidate_name)) >= 0.35
          and 6371 * 2 * asin(sqrt(
            power(sin(radians(a.latitude::double precision - new.latitude::double precision) / 2), 2)
            + cos(radians(new.latitude::double precision)) * cos(radians(a.latitude::double precision))
            * power(sin(radians(a.longitude::double precision - new.longitude::double precision) / 2), 2)
          )) <= 0.1)
      )
  ) then
    raise exception using errcode = '23505', message = 'possible_duplicate_place';
  end if;
  return new;
end;
$$;

create function public.lock_place_suggestion_review()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if not (public.current_user_has_role('moderator') or public.current_user_has_role('administrator')) then
    raise exception using errcode = '42501', message = 'moderator_role_required';
  end if;
  if old.status <> 'pending' or new.status not in ('accepted', 'rejected') then
    raise exception using errcode = '22023', message = 'place_suggestion_already_reviewed';
  end if;
  if new.id is distinct from old.id
    or new.candidate_name is distinct from old.candidate_name
    or new.category_id is distinct from old.category_id
    or new.subcategory_id is distinct from old.subcategory_id
    or new.description is distinct from old.description
    or new.website_url is distinct from old.website_url
    or new.evidence_url is distinct from old.evidence_url
    or new.address_line1 is distinct from old.address_line1
    or new.address_line2 is distinct from old.address_line2
    or new.neighbourhood is distinct from old.neighbourhood
    or new.locality is distinct from old.locality
    or new.district is distinct from old.district
    or new.region is distinct from old.region
    or new.postal_code is distinct from old.postal_code
    or new.country_code is distinct from old.country_code
    or new.country_name is distinct from old.country_name
    or new.time_zone is distinct from old.time_zone
    or new.latitude is distinct from old.latitude
    or new.longitude is distinct from old.longitude
    or new.phone is distinct from old.phone
    or new.email is distinct from old.email
    or new.requester_id is distinct from old.requester_id
    or new.duplicate_key is distinct from old.duplicate_key
    or (new.created_place_id is distinct from old.created_place_id and new.status <> 'accepted') then
    raise exception using errcode = '42501', message = 'place_suggestion_content_is_immutable';
  end if;
  new.reviewed_by := auth.uid();
  new.reviewed_at := now();
  return new;
end;
$$;

create function public.create_place_from_suggestion()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_place_id uuid := gen_random_uuid();
  generated_slug text;
begin
  if new.status <> 'accepted' or old.status = 'accepted' then return new; end if;
  if exists (
    select 1 from public.places p
    join public.place_addresses a on a.place_id = p.id
    where p.status = 'published' and a.country_code = new.country_code
      and (new.locality is null or lower(coalesce(a.locality, '')) = lower(new.locality))
      and lower(regexp_replace(btrim(p.name), '[^[:alnum:]]+', ' ', 'g')) =
        lower(regexp_replace(btrim(new.candidate_name), '[^[:alnum:]]+', ' ', 'g'))
  ) then
    raise exception using errcode = '23505', message = 'possible_duplicate_place';
  end if;

  generated_slug := trim(both '-' from regexp_replace(lower(new.candidate_name), '[^a-z0-9]+', '-', 'g'));
  if generated_slug = '' then generated_slug := 'place'; end if;
  generated_slug := left(generated_slug, 130) || '-' || left(new_place_id::text, 8);

  insert into public.places (
    id, slug, name, category_id, subcategory_id, description, website_url,
    status, created_by, published_by, verification_status,
    data_source, data_source_url, last_verified_at
  ) values (
    new_place_id, generated_slug, btrim(new.candidate_name), new.category_id, new.subcategory_id,
    btrim(new.description), new.website_url, 'published', new.requester_id, auth.uid(),
    'unverified', 'community_suggestion', coalesce(new.evidence_url, new.website_url), null
  );

  if new.address_line1 is not null or new.locality is not null or new.latitude is not null then
    insert into public.place_addresses (
      place_id, address_line1, address_line2, neighbourhood, locality, district, region,
      postal_code, country_code, country_name, time_zone, latitude, longitude
    ) values (
      new_place_id, new.address_line1, new.address_line2, new.neighbourhood, new.locality,
      new.district, new.region, new.postal_code, new.country_code, new.country_name,
      new.time_zone, new.latitude, new.longitude
    );
  end if;
  if new.phone is not null then
    insert into public.place_contacts (place_id, kind, value, is_public)
      values (new_place_id, 'phone', new.phone, true);
  end if;
  if new.email is not null then
    insert into public.place_contacts (place_id, kind, value, is_public)
      values (new_place_id, 'email', new.email, true);
  end if;

  new.created_place_id := new_place_id;
  insert into public.place_verification_history (place_id, changed_by, source, changes)
  values (new_place_id, auth.uid(), 'administrative_review',
    jsonb_build_object('name', new.candidate_name, 'category_id', new.category_id, 'source', 'community_suggestion'));
  return new;
end;
$$;

create or replace function public.apply_accepted_place_correction()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  changes jsonb := new.requested_changes;
  address_id uuid;
  hour_entry jsonb;
begin
  if new.status <> 'accepted' or old.status = 'accepted' then return new; end if;
  if changes ? 'hours' then
    if jsonb_typeof(changes -> 'hours') <> 'array'
      or jsonb_array_length(changes -> 'hours') <> 7
      or (select count(distinct value ->> 'weekday') from jsonb_array_elements(changes -> 'hours')) <> 7 then
      raise exception using errcode = '22023', message = 'correction_hours_require_seven_distinct_weekdays';
    end if;
    for hour_entry in select value from jsonb_array_elements(changes -> 'hours') loop
      if coalesce((hour_entry ->> 'weekday') !~ '^[0-6]$', true)
        or jsonb_typeof(hour_entry -> 'is_closed') is distinct from 'boolean'
        or jsonb_typeof(hour_entry -> 'all_day') is distinct from 'boolean'
        or jsonb_typeof(hour_entry -> 'closes_next_day') is distinct from 'boolean' then
        raise exception using errcode = '22023', message = 'correction_hours_entry_is_invalid';
      end if;
      if (hour_entry ->> 'is_closed')::boolean then
        if (hour_entry ->> 'all_day')::boolean
          or nullif(hour_entry ->> 'opens_at', '') is not null
          or nullif(hour_entry ->> 'closes_at', '') is not null
          or (hour_entry ->> 'closes_next_day')::boolean then
          raise exception using errcode = '22023', message = 'closed_day_cannot_have_opening_times';
        end if;
      elsif (hour_entry ->> 'all_day')::boolean then
        if nullif(hour_entry ->> 'opens_at', '') is not null
          or nullif(hour_entry ->> 'closes_at', '') is not null
          or (hour_entry ->> 'closes_next_day')::boolean then
          raise exception using errcode = '22023', message = 'all_day_schedule_cannot_have_opening_times';
        end if;
      elsif coalesce((hour_entry ->> 'opens_at') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$', true)
        or coalesce((hour_entry ->> 'closes_at') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$', true) then
        raise exception using errcode = '22023', message = 'opening_times_must_use_twenty_four_hour_format';
      end if;
      insert into public.place_opening_hours (
        place_id, weekday, is_closed, all_day, opens_at, closes_at, closes_next_day
      ) values (
        new.place_id, (hour_entry ->> 'weekday')::smallint,
        (hour_entry ->> 'is_closed')::boolean, (hour_entry ->> 'all_day')::boolean,
        nullif(hour_entry ->> 'opens_at', '')::time, nullif(hour_entry ->> 'closes_at', '')::time,
        (hour_entry ->> 'closes_next_day')::boolean
      )
      on conflict (place_id, weekday) do update set
        is_closed = excluded.is_closed,
        all_day = excluded.all_day,
        opens_at = excluded.opens_at,
        closes_at = excluded.closes_at,
        closes_next_day = excluded.closes_next_day,
        updated_at = now();
    end loop;
    update public.places set
      opening_hours_verified_at = now(),
      operating_status = case when operating_status = 'unknown' then 'open' else operating_status end
    where id = new.place_id;
  end if;

  update public.places set
    name = case when changes ? 'name' then changes ->> 'name' else name end,
    description = case when changes ? 'description' then changes ->> 'description' else description end,
    website_url = case when changes ? 'website_url' then nullif(changes ->> 'website_url', '') else website_url end,
    subcategory_id = case when changes ? 'subcategory_id' then nullif(changes ->> 'subcategory_id', '')::uuid else subcategory_id end,
    price_level = case when changes ? 'price_level' then nullif(changes ->> 'price_level', '')::smallint else price_level end,
    features = case when changes ? 'features' then array(select jsonb_array_elements_text(changes -> 'features')) else features end,
    operating_status = case when changes ? 'operating_status' then changes ->> 'operating_status' else operating_status end,
    data_source_url = case when changes ? 'data_source_url' then nullif(changes ->> 'data_source_url', '') else data_source_url end,
    verification_status = 'verified',
    verified_at = now(),
    last_verified_at = now()
  where id = new.place_id;

  select id into address_id from public.place_addresses where place_id = new.place_id;
  if address_id is not null then
    update public.place_addresses set
      address_line1 = case when changes ? 'address_line1' then nullif(changes ->> 'address_line1', '') else address_line1 end,
      address_line2 = case when changes ? 'address_line2' then nullif(changes ->> 'address_line2', '') else address_line2 end,
      neighbourhood = case when changes ? 'neighbourhood' then nullif(changes ->> 'neighbourhood', '') else neighbourhood end,
      locality = case when changes ? 'locality' then nullif(changes ->> 'locality', '') else locality end,
      district = case when changes ? 'district' then nullif(changes ->> 'district', '') else district end,
      region = case when changes ? 'region' then nullif(changes ->> 'region', '') else region end,
      postal_code = case when changes ? 'postal_code' then nullif(changes ->> 'postal_code', '') else postal_code end,
      country_code = case when changes ? 'country_code' then upper(changes ->> 'country_code') else country_code end,
      country_name = case when changes ? 'country_name' then nullif(changes ->> 'country_name', '') else country_name end,
      time_zone = case when changes ? 'time_zone' then nullif(changes ->> 'time_zone', '') else time_zone end,
      latitude = case when changes ? 'latitude' then nullif(changes ->> 'latitude', '')::numeric else latitude end,
      longitude = case when changes ? 'longitude' then nullif(changes ->> 'longitude', '')::numeric else longitude end
    where id = address_id;
  elsif changes ?| array['address_line1', 'neighbourhood', 'locality', 'district', 'region', 'country_code', 'country_name', 'time_zone', 'latitude', 'longitude'] then
    insert into public.place_addresses (
      place_id, address_line1, locality, country_code, address_line2, neighbourhood, district, region,
      postal_code, country_name, time_zone, latitude, longitude
    ) values (
      new.place_id, nullif(changes ->> 'address_line1', ''), nullif(changes ->> 'locality', ''),
      upper(nullif(changes ->> 'country_code', '')), nullif(changes ->> 'address_line2', ''),
      nullif(changes ->> 'neighbourhood', ''), nullif(changes ->> 'district', ''),
      nullif(changes ->> 'region', ''), nullif(changes ->> 'postal_code', ''),
      nullif(changes ->> 'country_name', ''), nullif(changes ->> 'time_zone', ''),
      nullif(changes ->> 'latitude', '')::numeric, nullif(changes ->> 'longitude', '')::numeric
    );
  end if;

  if changes ? 'phone' then
    delete from public.place_contacts where place_id = new.place_id and kind = 'phone';
    if nullif(changes ->> 'phone', '') is not null then
      insert into public.place_contacts (place_id, kind, value, is_public)
      values (new.place_id, 'phone', changes ->> 'phone', true);
    end if;
  end if;
  if changes ? 'email' then
    delete from public.place_contacts where place_id = new.place_id and kind = 'email';
    if nullif(changes ->> 'email', '') is not null then
      insert into public.place_contacts (place_id, kind, value, is_public)
      values (new.place_id, 'email', changes ->> 'email', true);
    end if;
  end if;

  insert into public.place_verification_history (place_id, changed_by, source, changes)
  values (new.place_id, auth.uid(), 'correction', changes);
  insert into public.contribution_events (user_id, event_type, place_id)
  values (new.requester_id, 'place_correction_accepted', new.place_id);
  return new;
end;
$$;

alter table public.place_correction_requests
  drop constraint place_correction_requests_requested_changes_check,
  add constraint place_correction_requests_requested_changes_check check (
    jsonb_typeof(requested_changes) = 'object'
    and requested_changes <> '{}'::jsonb
    and requested_changes - array[
      'name', 'description', 'website_url', 'data_source_url', 'subcategory_id',
      'price_level', 'features', 'operating_status', 'address_line1', 'address_line2',
      'neighbourhood', 'locality', 'district', 'region', 'postal_code', 'country_code',
      'country_name', 'time_zone', 'latitude', 'longitude', 'phone', 'email', 'hours'
    ]::text[] = '{}'::jsonb
    and octet_length(requested_changes::text) <= 8192
  );

create function public.lock_place_correction_review()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if not (public.current_user_has_role('moderator') or public.current_user_has_role('administrator')) then
    raise exception using errcode = '42501', message = 'moderator_role_required';
  end if;
  if old.status <> 'pending' or new.status not in ('accepted', 'rejected') then
    raise exception using errcode = '22023', message = 'place_correction_already_reviewed';
  end if;
  if new.id is distinct from old.id
    or new.place_id is distinct from old.place_id
    or new.requester_id is distinct from old.requester_id
    or new.requested_changes is distinct from old.requested_changes
    or new.evidence_url is distinct from old.evidence_url then
    raise exception using errcode = '42501', message = 'place_correction_content_is_immutable';
  end if;
  new.reviewed_by := auth.uid();
  new.reviewed_at := now();
  return new;
end;
$$;

create trigger place_suggestions_validate
  before insert on public.place_suggestions
  for each row execute function public.check_place_suggestion();
create trigger place_suggestions_review_guard
  before update on public.place_suggestions
  for each row execute function public.lock_place_suggestion_review();
create trigger place_suggestions_rate_limit
  before insert on public.place_suggestions
  for each row execute function public.enforce_write_rate_limit('place.suggestion', '5', '1 day');
create trigger place_suggestions_apply
  before update of status on public.place_suggestions
  for each row when (old.status is distinct from new.status)
  execute function public.create_place_from_suggestion();
create trigger place_corrections_review_guard
  before update on public.place_correction_requests
  for each row execute function public.lock_place_correction_review();

create trigger place_opening_hours_touch_updated_at
  before update on public.place_opening_hours
  for each row execute function public.touch_updated_at();

create trigger audit_place_suggestions
  after insert or update or delete on public.place_suggestions
  for each row execute function public.log_audit_change();

alter table public.place_opening_hours enable row level security;
alter table public.place_media enable row level security;
alter table public.place_suggestions enable row level security;

revoke all on public.place_opening_hours, public.place_media, public.place_suggestions,
  public.place_rating_summaries from anon, authenticated;
grant select on public.place_opening_hours, public.place_media, public.place_rating_summaries to anon, authenticated;
grant insert, update, delete on public.place_opening_hours, public.place_media to authenticated;
grant select, insert on public.place_suggestions to authenticated;
grant update (status, review_note, reviewed_by, reviewed_at) on public.place_suggestions to authenticated;
revoke update on public.place_correction_requests from authenticated;
grant update (status, review_note, reviewed_by, reviewed_at) on public.place_correction_requests to authenticated;

create policy "Opening hours for published places are public"
  on public.place_opening_hours for select to anon, authenticated
  using (exists (select 1 from public.places p where p.id = place_id and p.status = 'published'));
create policy "Administrators manage place opening hours"
  on public.place_opening_hours for all to authenticated
  using (public.current_user_has_role('administrator'))
  with check (public.current_user_has_role('administrator'));

create policy "Published photos for published places are public"
  on public.place_media for select to anon, authenticated
  using (status = 'published' and exists (
    select 1 from public.places p where p.id = place_id and p.status = 'published'
  ));
create policy "Administrators manage place photos"
  on public.place_media for all to authenticated
  using (public.current_user_has_role('administrator'))
  with check (public.current_user_has_role('administrator'));

create policy "Members submit place suggestions for moderation"
  on public.place_suggestions for insert to authenticated
  with check (
    requester_id = (select auth.uid())
    and status = 'pending'
    and public.user_email_is_verified()
  );
create policy "Members read their place suggestions"
  on public.place_suggestions for select to authenticated
  using (requester_id = (select auth.uid()));
create policy "Moderators review place suggestions"
  on public.place_suggestions for select to authenticated
  using (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));
create policy "Moderators update place suggestions"
  on public.place_suggestions for update to authenticated
  using (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'))
  with check (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('place-media', 'place-media', true, 15728640, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

create policy "Public images for published place listings"
  on storage.objects for select to anon, authenticated
  using (
    bucket_id = 'place-media'
    and exists (
      select 1 from public.place_media m
      join public.places p on p.id = m.place_id
      where m.object_path = name and m.status = 'published' and p.status = 'published'
    )
  );
create policy "Administrators manage place image objects"
  on storage.objects for all to authenticated
  using (bucket_id = 'place-media' and public.current_user_has_role('administrator'))
  with check (bucket_id = 'place-media' and public.current_user_has_role('administrator'));

revoke all on function public.search_places(text, jsonb, text, double precision, double precision, integer, integer)
  from public, anon, authenticated;
revoke all on function public.suggest_places(text, integer) from public, anon, authenticated;
revoke all on function public.find_place_duplicates(text, uuid, text, text, text, double precision, double precision, uuid, integer)
  from public, anon, authenticated;
revoke all on function public.is_place_open(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.search_places(text, jsonb, text, double precision, double precision, integer, integer) to anon, authenticated;
grant execute on function public.suggest_places(text, integer) to anon, authenticated;
grant execute on function public.find_place_duplicates(text, uuid, text, text, text, double precision, double precision, uuid, integer) to anon, authenticated;
grant execute on function public.is_place_open(uuid, timestamptz) to anon, authenticated;

