alter table public.place_suggestions
  add column review_criteria jsonb not null default '{}'::jsonb,
  add constraint place_suggestions_review_criteria_valid check (
    jsonb_typeof(review_criteria) = 'object'
    and octet_length(review_criteria::text) <= 1024
  );

create table public.place_suggestion_media (
  id uuid primary key default gen_random_uuid(),
  suggestion_id uuid not null references public.place_suggestions(id) on delete cascade,
  uploaded_by uuid not null references public.profiles(id) on delete cascade,
  object_path text not null unique,
  mime_type text not null check (mime_type in ('image/jpeg', 'image/png', 'image/webp')),
  byte_size integer not null check (byte_size between 1 and 15728640),
  alt_text text not null check (char_length(btrim(alt_text)) between 4 and 240),
  status text not null default 'pending' check (status in ('pending', 'published', 'rejected')),
  created_at timestamptz not null default now()
);
create index place_suggestion_media_queue_idx
  on public.place_suggestion_media(suggestion_id, status);

alter table public.place_suggestion_media enable row level security;
revoke all on public.place_suggestion_media from anon, authenticated;
grant select, insert, delete on public.place_suggestion_media to authenticated;

create policy "Members read their own pending place photos"
  on public.place_suggestion_media for select to authenticated
  using (
    uploaded_by = (select auth.uid())
    or public.current_user_has_role('moderator')
    or public.current_user_has_role('administrator')
  );
create policy "Members attach photos to their pending place submissions"
  on public.place_suggestion_media for insert to authenticated
  with check (
    uploaded_by = (select auth.uid())
    and public.user_email_is_verified()
    and exists (
      select 1
      from public.place_suggestions suggestion
      where suggestion.id = suggestion_id
        and suggestion.requester_id = (select auth.uid())
        and suggestion.status = 'pending'
    )
  );
create policy "Members remove photos from their pending place submissions"
  on public.place_suggestion_media for delete to authenticated
  using (
    uploaded_by = (select auth.uid())
    and exists (
      select 1
      from public.place_suggestions suggestion
      where suggestion.id = suggestion_id
        and suggestion.requester_id = (select auth.uid())
        and suggestion.status = 'pending'
    )
  );
create policy "Moderators manage place submission photos"
  on public.place_suggestion_media for all to authenticated
  using (
    public.current_user_has_role('moderator')
    or public.current_user_has_role('administrator')
  )
  with check (
    public.current_user_has_role('moderator')
    or public.current_user_has_role('administrator')
  );

create policy "Members upload pending place photos"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'place-media'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and (storage.foldername(name))[2] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and public.user_email_is_verified()
  );
create policy "Members remove their pending place photo objects"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'place-media'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and exists (
      select 1
      from public.place_suggestion_media media
      join public.place_suggestions suggestion on suggestion.id = media.suggestion_id
      where media.object_path = name
        and media.uploaded_by = (select auth.uid())
        and suggestion.status = 'pending'
        and suggestion.requester_id = (select auth.uid())
    )
  );

create or replace function public.submit_place_contribution(place_data jsonb, review_data jsonb default null)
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
  review_criteria jsonb := '{}'::jsonb;
  suggestion_id uuid;
  input_item jsonb;
  criterion_key text;
  criterion_value text;
  criterion_id uuid;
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
  if nullif(place_data ->> 'email', '') is not null
    and (place_data ->> 'email') !~* '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$' then
    raise exception using errcode = '22023', message = 'invalid_public_email';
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
  end if;

  if review_data is not null and jsonb_typeof(review_data -> 'criteria') = 'object' then
    review_criteria := review_data -> 'criteria';
  end if;

  insert into public.place_suggestions (
    candidate_name, category_id, subcategory_id, description, website_url,
    evidence_url, address_line1, neighbourhood, locality, district, region,
    country_code, country_name, time_zone, latitude, longitude, phone, email,
    alternate_names, review_title, review_body, review_rating, review_visit_date,
    review_visit_period, review_criteria, requester_id
  ) values (
    place_name, category_id, subcategory_id, left(btrim(coalesce(place_data ->> 'description', '')), 5000),
    nullif(btrim(place_data ->> 'website_url'), ''), nullif(btrim(place_data ->> 'evidence_url'), ''),
    address_line1, nullif(btrim(place_data ->> 'neighbourhood'), ''), locality,
    nullif(btrim(place_data ->> 'district'), ''), nullif(btrim(place_data ->> 'region'), ''),
    country_code, nullif(btrim(place_data ->> 'country_name'), ''), nullif(btrim(place_data ->> 'time_zone'), ''),
    latitude, longitude, nullif(btrim(place_data ->> 'phone'), ''), nullif(btrim(place_data ->> 'email'), ''),
    alternate_names, review_title, review_body, review_rating, review_visit_date,
    review_visit_period, review_criteria, actor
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
    or new.review_criteria is distinct from old.review_criteria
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
  criterion record;
  criterion_id uuid;
  photo record;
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
    status, created_by, published_by, verification_status, data_source, data_source_url, last_verified_at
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
      new_place_id, coalesce(new.address_line1, new.locality, new.region, new.country_name, new.country_code),
      new.address_line2, new.neighbourhood, coalesce(new.locality, new.region, new.country_name, new.country_code),
      new.district, new.region, new.postal_code, new.country_code, new.country_name,
      new.time_zone, new.latitude, new.longitude
    );
  end if;
  if new.phone is not null then
    insert into public.place_contacts (place_id, kind, value, is_public) values (new_place_id, 'phone', new.phone, true);
  end if;
  if new.email is not null then
    insert into public.place_contacts (place_id, kind, value, is_public) values (new_place_id, 'email', new.email, true);
  end if;

  for photo in
    select * from public.place_suggestion_media
    where suggestion_id = new.id and status = 'pending'
    order by created_at
  loop
    insert into public.place_media (
      place_id, object_path, alt_text, is_cover, status, created_by
    ) values (
      new_place_id, photo.object_path,
      photo.alt_text, not exists (
        select 1 from public.place_media where place_id = new_place_id and status = 'published'
      ), 'published', new.requester_id
    );
  end loop;
  update public.place_suggestion_media set status = 'published'
  where suggestion_id = new.id and status = 'pending';

  if new.review_title is not null then
    if public.user_has_active_restriction(new.requester_id) then
      raise exception using errcode = '42501', message = 'contributor_account_restricted';
    end if;
    insert into public.reviews (
      place_id, author_id, title, body, overall_rating, visit_date, visit_period, status, origin_suggestion_id
    ) values (
      new_place_id, new.requester_id, new.review_title, new.review_body,
      new.review_rating, new.review_visit_date, new.review_visit_period, 'pending', new.id
    ) returning id into review_id;
    select id into overall_criterion_id
    from public.rating_criteria
    where slug = 'overall' and category_id is null and is_active;
    if overall_criterion_id is null then
      raise exception using errcode = 'P0001', message = 'overall_rating_criterion_missing';
    end if;
    insert into public.review_ratings (review_id, criterion_id, rating)
    values (review_id, overall_criterion_id, new.review_rating);
    for criterion in select key, value from jsonb_each(new.review_criteria)
    loop
      if criterion.key = 'overall' then continue; end if;
      if (criterion.value #>> '{}') is null or (criterion.value #>> '{}') !~ '^[1-5]$' then
        raise exception using errcode = '22023', message = 'rating_values_must_be_between_1_and_5';
      end if;
      select id into criterion_id
      from public.rating_criteria
      where slug = criterion.key and is_active
        and (category_id = new.category_id or category_id = new.subcategory_id or category_id is null)
      order by (category_id = new.category_id) desc, (category_id = new.subcategory_id) desc
      limit 1;
      if criterion_id is not null then
        insert into public.review_ratings (review_id, criterion_id, rating)
        values (review_id, criterion_id, (criterion.value #>> '{}')::smallint);
      end if;
    end loop;
  end if;
  new.created_place_id := new_place_id;
  insert into public.place_verification_history (place_id, changed_by, source, changes)
  values (new_place_id, auth.uid(), 'administrative_review',
    jsonb_build_object('name', new.candidate_name, 'category_id', new.category_id, 'source', 'community_suggestion'));
  return new;
end;
$$;
