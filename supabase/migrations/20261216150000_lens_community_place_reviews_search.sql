alter table public.places
  add column alternate_names text[] not null default '{}',
  add constraint places_alternate_names_limit check (cardinality(alternate_names) <= 20);

alter table public.place_suggestions
  add column alternate_names text[] not null default '{}',
  add column review_title text,
  add column review_body text,
  add column review_rating smallint,
  add column review_visit_date date,
  add column review_visit_period text,
  add constraint place_suggestions_alternate_names_limit check (cardinality(alternate_names) <= 20),
  add constraint place_suggestions_review_draft_valid check (
    (
      review_title is null
      and review_body is null
      and review_rating is null
      and review_visit_date is null
      and review_visit_period is null
    )
    or (
      review_title is not null
      and char_length(btrim(review_title)) between 4 and 90
      and review_body is not null
      and char_length(btrim(review_body)) between 30 and 1500
      and review_rating between 1 and 5
      and (review_visit_date is null or review_visit_date <= current_date)
      and (review_visit_date is null or review_visit_period is null)
      and (review_visit_period is null or review_visit_period in (
        'past-week', 'past-month', '1-3-months', '3-6-months',
        '6-12-months', 'over-1-year'
      ))
    )
  );

alter table public.reviews
  add column origin_suggestion_id uuid references public.place_suggestions(id) on delete set null;
create unique index reviews_origin_suggestion_unique_idx
  on public.reviews(origin_suggestion_id) where origin_suggestion_id is not null;

create index reviews_published_english_search_idx
  on public.reviews using gin (to_tsvector('english', coalesce(title, '') || ' ' || coalesce(body, '')))
  where status = 'published';
create index reviews_published_simple_search_idx
  on public.reviews using gin (to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(body, '')))
  where status = 'published';
create index comments_published_english_search_idx
  on public.comments using gin (to_tsvector('english', body))
  where status = 'published';
create index comments_published_simple_search_idx
  on public.comments using gin (to_tsvector('simple', body))
  where status = 'published';
create index places_alternate_names_gin_idx
  on public.places using gin (alternate_names);

create function public.check_place_suggestion_alternate_names()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1
    from public.places p
    join public.place_addresses a on a.place_id = p.id
    cross join lateral unnest(array[new.candidate_name] || new.alternate_names) as proposed(proposed_name)
    where p.status = 'published'
      and a.country_code = new.country_code
      and (new.locality is null or lower(coalesce(a.locality, '')) = lower(new.locality))
      and (
        lower(regexp_replace(btrim(proposed.proposed_name), '[^[:alnum:]]+', ' ', 'g')) =
          lower(regexp_replace(btrim(p.name), '[^[:alnum:]]+', ' ', 'g'))
        or exists (
          select 1
          from unnest(p.alternate_names) as existing(existing_name)
          where lower(regexp_replace(btrim(proposed.proposed_name), '[^[:alnum:]]+', ' ', 'g')) =
            lower(regexp_replace(btrim(existing.existing_name), '[^[:alnum:]]+', ' ', 'g'))
        )
      )
  ) then
    raise exception using errcode = '23505', message = 'possible_duplicate_place';
  end if;
  return new;
end;
$$;

create trigger place_suggestions_validate_alternate_names
  before insert on public.place_suggestions
  for each row execute function public.check_place_suggestion_alternate_names();

create function public.submit_place_contribution(place_data jsonb, review_data jsonb default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  place_name text;
  category_id uuid;
  subcategory_id uuid;
  address_line1 text;
  locality text;
  country_code text;
  latitude numeric;
  longitude numeric;
  alternate_names text[] := '{}';
  review_title text;
  review_body text;
  review_rating smallint;
  review_visit_date date;
  review_visit_period text;
  suggestion_id uuid;
  input_item jsonb;
begin
  if actor is null then
    raise exception using errcode = '42501', message = 'authentication_required';
  end if;
  if not public.user_email_is_verified() or not public.current_user_has_role('registered_user') then
    raise exception using errcode = '42501', message = 'verified_registered_user_required';
  end if;
  if public.current_user_has_role('moderator') or public.current_user_has_role('administrator') then
    raise exception using errcode = '42501', message = 'platform_staff_cannot_submit_public_place_contributions';
  end if;
  if public.user_has_active_restriction(actor) then
    raise exception using errcode = '42501', message = 'account_temporarily_restricted';
  end if;
  if place_data is null or jsonb_typeof(place_data) <> 'object' or octet_length(place_data::text) > 16000 then
    raise exception using errcode = '22023', message = 'invalid_place_submission';
  end if;
  if review_data is not null and jsonb_typeof(review_data) = 'null' then
    review_data := null;
  end if;
  if review_data is not null and (
    jsonb_typeof(review_data) <> 'object' or octet_length(review_data::text) > 5000
  ) then
    raise exception using errcode = '22023', message = 'invalid_review_draft';
  end if;

  place_name := btrim(coalesce(place_data ->> 'name', ''));
  if char_length(place_name) not between 2 and 160 then
    raise exception using errcode = '22023', message = 'place_name_length_invalid';
  end if;
  if coalesce(place_data ->> 'category_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception using errcode = '22023', message = 'place_category_required';
  end if;
  category_id := (place_data ->> 'category_id')::uuid;
  if nullif(place_data ->> 'subcategory_id', '') is not null then
    if place_data ->> 'subcategory_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception using errcode = '22023', message = 'invalid_place_subcategory';
    end if;
    subcategory_id := (place_data ->> 'subcategory_id')::uuid;
  end if;
  address_line1 := nullif(btrim(place_data ->> 'address_line1'), '');
  locality := nullif(btrim(place_data ->> 'locality'), '');
  country_code := upper(btrim(coalesce(place_data ->> 'country_code', '')));
  if char_length(coalesce(address_line1, '')) > 160 or char_length(coalesce(locality, '')) > 100 then
    raise exception using errcode = '22023', message = 'place_location_length_invalid';
  end if;
  if address_line1 is null and locality is null then
    raise exception using errcode = '22023', message = 'place_address_or_locality_required';
  end if;
  if country_code !~ '^[A-Z]{2}$' then
    raise exception using errcode = '22023', message = 'valid_country_code_required';
  end if;
  if nullif(place_data ->> 'latitude', '') is not null
    and (place_data ->> 'latitude') !~ '^-?[0-9]+([.][0-9]+)?$' then
    raise exception using errcode = '22023', message = 'invalid_place_coordinates';
  end if;
  if nullif(place_data ->> 'longitude', '') is not null
    and (place_data ->> 'longitude') !~ '^-?[0-9]+([.][0-9]+)?$' then
    raise exception using errcode = '22023', message = 'invalid_place_coordinates';
  end if;
  if (nullif(place_data ->> 'latitude', '') is null) <> (nullif(place_data ->> 'longitude', '') is null) then
    raise exception using errcode = '22023', message = 'latitude_and_longitude_must_be_provided_together';
  end if;
  latitude := nullif(place_data ->> 'latitude', '')::numeric;
  longitude := nullif(place_data ->> 'longitude', '')::numeric;
  if latitude is not null and (latitude not between -90 and 90 or longitude not between -180 and 180) then
    raise exception using errcode = '22023', message = 'invalid_place_coordinates';
  end if;
  if nullif(place_data ->> 'website_url', '') is not null and (place_data ->> 'website_url') !~ '^https://' then
    raise exception using errcode = '22023', message = 'place_website_must_use_https';
  end if;
  if nullif(place_data ->> 'evidence_url', '') is not null and (place_data ->> 'evidence_url') !~ '^https://' then
    raise exception using errcode = '22023', message = 'place_evidence_must_use_https';
  end if;
  if char_length(coalesce(place_data ->> 'description', '')) > 5000
    or char_length(coalesce(place_data ->> 'neighbourhood', '')) > 100
    or char_length(coalesce(place_data ->> 'district', '')) > 100
    or char_length(coalesce(place_data ->> 'region', '')) > 100
    or char_length(coalesce(place_data ->> 'country_name', '')) > 100
    or char_length(coalesce(place_data ->> 'time_zone', '')) > 80
    or char_length(coalesce(place_data ->> 'website_url', '')) > 500
    or char_length(coalesce(place_data ->> 'evidence_url', '')) > 500
    or char_length(coalesce(place_data ->> 'phone', '')) > 100
    or char_length(coalesce(place_data ->> 'email', '')) > 254 then
    raise exception using errcode = '22023', message = 'place_submission_field_too_long';
  end if;
  if nullif(place_data ->> 'email', '') is not null
    and (place_data ->> 'email') !~* '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$' then
    raise exception using errcode = '22023', message = 'invalid_public_email';
  end if;
  if jsonb_typeof(place_data -> 'alternate_names') not in ('array', 'null')
    and place_data ? 'alternate_names' then
    raise exception using errcode = '22023', message = 'alternate_names_must_be_an_array';
  end if;
  if jsonb_typeof(place_data -> 'alternate_names') = 'array' then
    if jsonb_array_length(place_data -> 'alternate_names') > 20 then
      raise exception using errcode = '22023', message = 'too_many_alternate_names';
    end if;
    for input_item in select value from jsonb_array_elements(place_data -> 'alternate_names') loop
      if jsonb_typeof(input_item) <> 'string' or char_length(btrim(input_item #>> '{}')) not between 2 and 120 then
        raise exception using errcode = '22023', message = 'invalid_alternate_name';
      end if;
    end loop;
    select coalesce(array_agg(distinct btrim(value #>> '{}')), '{}')
      into alternate_names
      from jsonb_array_elements(place_data -> 'alternate_names');
  end if;

  if review_data is not null and review_data <> '{}'::jsonb then
    review_title := btrim(coalesce(review_data ->> 'title', ''));
    review_body := btrim(coalesce(review_data ->> 'body', ''));
    if char_length(review_title) not between 4 and 90 or char_length(review_body) not between 30 and 1500 then
      raise exception using errcode = '22023', message = 'review_title_or_body_length_invalid';
    end if;
    if coalesce(review_data ->> 'rating', '') !~ '^[1-5]$' then
      raise exception using errcode = '22023', message = 'review_rating_must_be_between_1_and_5';
    end if;
    review_rating := (review_data ->> 'rating')::smallint;
    if nullif(review_data ->> 'visit_date', '') is not null then
      if review_data ->> 'visit_date' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
        raise exception using errcode = '22023', message = 'invalid_review_visit_date';
      end if;
      review_visit_date := (review_data ->> 'visit_date')::date;
      if review_visit_date > current_date then
        raise exception using errcode = '22023', message = 'review_visit_date_cannot_be_in_the_future';
      end if;
    end if;
    review_visit_period := nullif(review_data ->> 'visit_period', '');
    if review_visit_date is not null and review_visit_period is not null then
      raise exception using errcode = '22023', message = 'choose_visit_date_or_period';
    end if;
    if review_visit_period is not null and review_visit_period not in (
      'past-week', 'past-month', '1-3-months', '3-6-months', '6-12-months', 'over-1-year'
    ) then
      raise exception using errcode = '22023', message = 'invalid_review_visit_period';
    end if;
    if exists (
      select 1 from public.platform_settings
      where setting_key = 'review_submissions_enabled' and setting_value = 'false'::jsonb
    ) then
      raise exception using errcode = '55000', message = 'review_submissions_temporarily_disabled';
    end if;
  end if;

  insert into public.place_suggestions (
    candidate_name, category_id, subcategory_id, description, website_url,
    evidence_url, address_line1, neighbourhood, locality, district, region,
    country_code, country_name, time_zone, latitude, longitude, phone, email,
    alternate_names, review_title, review_body, review_rating, review_visit_date,
    review_visit_period, requester_id
  ) values (
    place_name, category_id, subcategory_id,
    btrim(coalesce(place_data ->> 'description', '')),
    nullif(btrim(place_data ->> 'website_url'), ''),
    nullif(btrim(place_data ->> 'evidence_url'), ''),
    address_line1,
    nullif(btrim(place_data ->> 'neighbourhood'), ''),
    locality,
    nullif(btrim(place_data ->> 'district'), ''),
    nullif(btrim(place_data ->> 'region'), ''),
    country_code,
    nullif(btrim(place_data ->> 'country_name'), ''),
    nullif(btrim(place_data ->> 'time_zone'), ''),
    latitude, longitude,
    nullif(btrim(place_data ->> 'phone'), ''),
    nullif(btrim(place_data ->> 'email'), ''),
    alternate_names, review_title, review_body, review_rating, review_visit_date,
    review_visit_period, actor
  )
  returning id into suggestion_id;
  return suggestion_id;
end;
$$;

create or replace function public.lock_place_suggestion_review()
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
    or new.alternate_names is distinct from old.alternate_names
    or new.review_title is distinct from old.review_title
    or new.review_body is distinct from old.review_body
    or new.review_rating is distinct from old.review_rating
    or new.review_visit_date is distinct from old.review_visit_date
    or new.review_visit_period is distinct from old.review_visit_period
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

create or replace function public.create_place_from_suggestion()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_place_id uuid := gen_random_uuid();
  generated_slug text;
  review_id uuid;
  overall_criterion_id uuid;
begin
  if new.status <> 'accepted' or old.status = 'accepted' then return new; end if;
  if exists (
    select 1 from public.places p
    join public.place_addresses a on a.place_id = p.id
    cross join lateral unnest(array[new.candidate_name] || new.alternate_names) as proposed(proposed_name)
    where p.status = 'published' and a.country_code = new.country_code
      and (new.locality is null or lower(coalesce(a.locality, '')) = lower(new.locality))
      and exists (
        select 1
        from unnest(array[p.name] || p.alternate_names) as existing(existing_name)
        where lower(regexp_replace(btrim(existing.existing_name), '[^[:alnum:]]+', ' ', 'g')) =
          lower(regexp_replace(btrim(proposed.proposed_name), '[^[:alnum:]]+', ' ', 'g'))
      )
  ) then
    raise exception using errcode = '23505', message = 'possible_duplicate_place';
  end if;

  generated_slug := trim(both '-' from regexp_replace(lower(new.candidate_name), '[^a-z0-9]+', '-', 'g'));
  if generated_slug = '' then generated_slug := 'place'; end if;
  generated_slug := left(generated_slug, 130) || '-' || left(new_place_id::text, 8);

  insert into public.places (
    id, slug, name, alternate_names, category_id, subcategory_id, description, website_url,
    status, created_by, published_by, verification_status,
    data_source, data_source_url, last_verified_at
  ) values (
    new_place_id, generated_slug, btrim(new.candidate_name), new.alternate_names,
    new.category_id, new.subcategory_id, btrim(new.description), new.website_url,
    'published', new.requester_id, auth.uid(), 'unverified',
    'community_suggestion', coalesce(new.evidence_url, new.website_url), null
  );

  if new.address_line1 is not null or new.locality is not null or new.latitude is not null then
    insert into public.place_addresses (
      place_id, address_line1, address_line2, neighbourhood, locality, district, region,
      postal_code, country_code, country_name, time_zone, latitude, longitude
    ) values (
      new_place_id, coalesce(new.address_line1, new.locality, new.region, new.country_name, new.country_code), new.address_line2,
      new.neighbourhood, coalesce(new.locality, new.region, new.country_name, new.country_code), new.district, new.region,
      new.postal_code, new.country_code, new.country_name, new.time_zone, new.latitude, new.longitude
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

  if new.review_title is not null then
    if public.user_has_active_restriction(new.requester_id) then
      raise exception using errcode = '42501', message = 'contributor_account_restricted';
    end if;
    insert into public.reviews (
      place_id, author_id, title, body, overall_rating, visit_date, visit_period,
      status, origin_suggestion_id
    ) values (
      new_place_id, new.requester_id, new.review_title, new.review_body,
      new.review_rating, new.review_visit_date, new.review_visit_period,
      'pending', new.id
    )
    returning id into review_id;

    select id into overall_criterion_id
    from public.rating_criteria
    where slug = 'overall' and category_id is null and is_active;
    if overall_criterion_id is null then
      raise exception using errcode = 'P0001', message = 'overall_rating_criterion_missing';
    end if;
    insert into public.review_ratings (review_id, criterion_id, rating)
    values (review_id, overall_criterion_id, new.review_rating);
  end if;

  new.created_place_id := new_place_id;
  insert into public.place_verification_history (place_id, changed_by, source, changes)
  values (new_place_id, auth.uid(), 'administrative_review',
    jsonb_build_object('name', new.candidate_name, 'category_id', new.category_id, 'source', 'community_suggestion'));
  return new;
end;
$$;

create or replace function public.enforce_write_rate_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid;
  action_name text := tg_argv[0];
  action_limit integer := tg_argv[1]::integer;
  action_window interval := tg_argv[2]::interval;
  current_count integer;
begin
  current_user_id := auth.uid();
  if tg_table_name = 'reviews' then
    current_user_id := new.author_id;
  end if;
  if current_user_id is null then
    raise exception using errcode = '42501', message = 'authentication_required';
  end if;

  perform pg_advisory_xact_lock(hashtext(current_user_id::text), hashtext(action_name));
  select count(*) into current_count
  from private.write_rate_limit_events
  where user_id = current_user_id
    and action = action_name
    and created_at > now() - action_window;

  if current_count >= action_limit then
    raise exception using errcode = 'P0001', message = 'rate_limit_exceeded';
  end if;

  insert into private.write_rate_limit_events (user_id, action)
  values (current_user_id, action_name);
  return new;
end;
$$;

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

create function public.search_place_review_matches(target_place_ids uuid[], search_query text)
returns table (place_id uuid, match_type text, excerpt text)
language plpgsql
stable
set search_path = ''
as $$
declare
  query_text text := nullif(btrim(search_query), '');
  query_english tsquery;
  query_simple tsquery;
begin
  if target_place_ids is null or cardinality(target_place_ids) > 50 then
    raise exception using errcode = '22023', message = 'invalid_search_place_ids';
  end if;
  if query_text is null or char_length(query_text) > 200 then
    return;
  end if;
  query_english := websearch_to_tsquery('english', query_text);
  query_simple := websearch_to_tsquery('simple', query_text);

  return query
  select distinct on (matches.place_id) matches.place_id, matches.match_type, matches.excerpt
  from (
    select
      r.place_id,
      'review'::text as match_type,
      left(regexp_replace(coalesce(r.body, ''), E'\\s+', ' ', 'g'), 180) as excerpt,
      greatest(
        ts_rank(to_tsvector('english', coalesce(r.title, '') || ' ' || coalesce(r.body, '')), query_english),
        ts_rank(to_tsvector('simple', coalesce(r.title, '') || ' ' || coalesce(r.body, '')), query_simple)
      ) as rank
    from public.reviews r
    join public.places p on p.id = r.place_id and p.status = 'published'
    where r.status = 'published'
      and r.place_id = any(target_place_ids)
      and (
        to_tsvector('english', coalesce(r.title, '') || ' ' || coalesce(r.body, '')) @@ query_english
        or to_tsvector('simple', coalesce(r.title, '') || ' ' || coalesce(r.body, '')) @@ query_simple
      )
    union all
    select
      r.place_id,
      'comment'::text as match_type,
      left(regexp_replace(c.body, E'\\s+', ' ', 'g'), 180) as excerpt,
      greatest(
        ts_rank(to_tsvector('english', c.body), query_english),
        ts_rank(to_tsvector('simple', c.body), query_simple)
      ) as rank
    from public.comments c
    join public.reviews r on r.id = c.review_id and r.status = 'published'
    join public.places p on p.id = r.place_id and p.status = 'published'
    where c.status = 'published'
      and r.place_id = any(target_place_ids)
      and (
        to_tsvector('english', c.body) @@ query_english
        or to_tsvector('simple', c.body) @@ query_simple
      )
  ) matches
  order by matches.place_id, matches.rank desc, matches.match_type;
end;
$$;

revoke all on function public.submit_place_contribution(jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.submit_place_contribution(jsonb, jsonb) to authenticated;
revoke insert on public.place_suggestions from authenticated;
revoke all on function public.search_place_review_matches(uuid[], text) from public, anon, authenticated;
grant execute on function public.search_place_review_matches(uuid[], text) to anon, authenticated;
