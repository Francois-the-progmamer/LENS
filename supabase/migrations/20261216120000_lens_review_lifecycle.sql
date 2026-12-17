alter table public.reviews
  add column visit_period text check (
    visit_period is null or visit_period in (
      'past-week', 'past-month', '1-3-months', '3-6-months',
      '6-12-months', 'over-1-year'
    )
  ),
  add column edited_at timestamptz,
  add constraint reviews_visit_period_exclusive check (
    visit_date is null or visit_period is null
  );

insert into public.rating_criteria (category_id, slug, label, sort_order)
select category.id, criterion.slug, criterion.label, criterion.sort_order
from (values
  ('eat-drink', 'food-quality', 'Food quality', 2),
  ('eat-drink', 'service', 'Service', 3),
  ('eat-drink', 'cleanliness', 'Cleanliness', 4),
  ('eat-drink', 'atmosphere', 'Atmosphere', 5),
  ('eat-drink', 'value', 'Value for money', 6),
  ('stay', 'room-quality', 'Room quality', 2),
  ('stay', 'cleanliness', 'Cleanliness', 3),
  ('stay', 'staff-experience', 'Staff experience', 4),
  ('stay', 'location', 'Location', 5),
  ('stay', 'value', 'Value for money', 6),
  ('health', 'waiting-time', 'Waiting time', 2),
  ('health', 'cleanliness', 'Cleanliness', 3),
  ('health', 'communication', 'Communication', 4),
  ('health', 'staff-professionalism', 'Staff professionalism', 5),
  ('health', 'patient-experience', 'Overall patient experience', 6),
  ('learn', 'teaching-learning', 'Teaching and learning', 2),
  ('learn', 'facilities', 'Facilities', 3),
  ('learn', 'administration', 'Administration', 4),
  ('learn', 'communication', 'Communication', 5),
  ('learn', 'student-support', 'Student support', 6),
  ('shop', 'product-quality', 'Product quality', 2),
  ('shop', 'customer-service', 'Customer service', 3),
  ('shop', 'pricing', 'Pricing', 4),
  ('shop', 'product-availability', 'Product availability', 5),
  ('shop', 'overall-experience', 'Overall experience', 6),
  ('explore', 'accessibility', 'Accessibility', 2),
  ('explore', 'facilities', 'Facilities and upkeep', 3),
  ('explore', 'visitor-information', 'Visitor information', 4),
  ('explore', 'value', 'Value for money', 5),
  ('get-around', 'reliability', 'Reliability', 2),
  ('get-around', 'safety', 'Safety', 3),
  ('get-around', 'cleanliness', 'Cleanliness', 4),
  ('get-around', 'accessibility', 'Accessibility', 5),
  ('get-around', 'value', 'Value for money', 6),
  ('more', 'accessibility', 'Accessibility', 2),
  ('more', 'service-efficiency', 'Service efficiency', 3),
  ('more', 'communication', 'Communication', 4),
  ('more', 'staff-interaction', 'Staff interaction', 5),
  ('more', 'overall-service', 'Overall service experience', 6)
) as criterion(category_slug, slug, label, sort_order)
join public.place_categories category on category.slug = criterion.category_slug
on conflict (category_id, slug) do nothing;

create index review_ratings_review_criterion_idx
  on public.review_ratings(review_id, criterion_id);

create view public.review_criterion_summaries
with (security_invoker = true)
as
select
  review.place_id,
  criterion.id as criterion_id,
  criterion.slug,
  criterion.label,
  round(avg(rating.rating)::numeric, 2) as average_rating,
  count(*)::bigint as review_count
from public.review_ratings rating
join public.rating_criteria criterion on criterion.id = rating.criterion_id
join public.reviews review on review.id = rating.review_id
where review.status = 'published'
  and criterion.slug <> 'overall'
group by review.place_id, criterion.id, criterion.slug, criterion.label;

revoke all on public.review_criterion_summaries from anon, authenticated;
grant select on public.review_criterion_summaries to anon, authenticated;

drop policy "Active rating criteria are public" on public.rating_criteria;
create policy "Active and historically used rating criteria are visible"
  on public.rating_criteria for select to anon, authenticated
  using (
    is_active
    or public.current_user_has_role('administrator')
    or exists (
      select 1
      from public.review_ratings rating
      join public.reviews review on review.id = rating.review_id
      where rating.criterion_id = id
        and (review.status = 'published' or review.author_id = (select auth.uid()))
    )
  );

create policy "Rating criteria definitions are public"
  on public.rating_criteria for select to anon, authenticated
  using (true);

create or replace function public.protect_review_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  is_moderator boolean := public.current_user_has_role('moderator') or public.current_user_has_role('administrator');
  content_changed boolean;
begin
  if current_setting('lens.system_review_update', true) = 'on' then
    if new.id is distinct from old.id
      or new.place_id is distinct from old.place_id
      or new.author_id is distinct from old.author_id
      or new.title is distinct from old.title
      or new.body is distinct from old.body
      or new.overall_rating is distinct from old.overall_rating
      or new.visit_date is distinct from old.visit_date
      or new.visit_period is distinct from old.visit_period
      or new.status is distinct from old.status then
      raise exception using errcode = '42501', message = 'invalid_internal_review_update';
    end if;
    return new;
  end if;

  if is_moderator then
    if new.id is distinct from old.id
      or new.place_id is distinct from old.place_id
      or new.author_id is distinct from old.author_id
      or new.title is distinct from old.title
      or new.body is distinct from old.body
      or new.overall_rating is distinct from old.overall_rating
      or new.visit_date is distinct from old.visit_date
      or new.visit_period is distinct from old.visit_period
      or new.helpful_count is distinct from old.helpful_count
      or new.edited_at is distinct from old.edited_at then
      raise exception using errcode = '42501', message = 'moderators_cannot_change_review_content';
    end if;
    new.moderated_by := auth.uid();
    if new.status = 'published' and old.status <> 'published' then
      new.published_at := now();
    elsif new.status <> 'published' then
      new.published_at := null;
    end if;
    return new;
  end if;

  if auth.uid() is null or old.author_id is distinct from auth.uid() then
    raise exception using errcode = '42501', message = 'not_review_author';
  end if;
  if new.author_id is distinct from old.author_id or new.place_id is distinct from old.place_id then
    raise exception using errcode = '42501', message = 'review_identity_is_immutable';
  end if;

  content_changed := new.title is distinct from old.title
    or new.body is distinct from old.body
    or new.overall_rating is distinct from old.overall_rating
    or new.visit_date is distinct from old.visit_date
    or new.visit_period is distinct from old.visit_period;

  new.helpful_count := old.helpful_count;
  new.moderated_by := old.moderated_by;
  new.moderation_note := old.moderation_note;
  new.edited_at := case when content_changed then now() else old.edited_at end;
  new.published_at := case when content_changed then null else old.published_at end;
  new.status := case when content_changed and old.status = 'published' then 'pending' else old.status end;
  return new;
end;
$$;

drop function public.submit_review(uuid, text, text, smallint, date, jsonb);

create function public.submit_review(
  target_place_id uuid,
  review_title text,
  review_body text,
  experience_rating smallint,
  date_visited date default null,
  criteria jsonb default '{}'::jsonb,
  review_visit_period text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  author uuid := auth.uid();
  new_review_id uuid;
  place_category_id uuid;
  criterion record;
  criterion_id uuid;
begin
  if author is null then
    raise exception using errcode = '42501', message = 'authentication_required';
  end if;
  if not public.user_email_is_verified() then
    raise exception using errcode = '42501', message = 'verified_email_required';
  end if;
  if not public.current_user_has_role('registered_user') then
    raise exception using errcode = '42501', message = 'registered_user_role_required';
  end if;
  if public.current_user_has_role('moderator') or public.current_user_has_role('administrator') then
    raise exception using errcode = '42501', message = 'platform_staff_cannot_submit_public_reviews';
  end if;
  select category_id into place_category_id from public.places
  where id = target_place_id and status = 'published';
  if not found then
    raise exception using errcode = '23503', message = 'published_place_not_found';
  end if;
  if criteria is null or jsonb_typeof(criteria) <> 'object' or octet_length(criteria::text) > 1024 then
    raise exception using errcode = '22023', message = 'invalid_rating_criteria';
  end if;

  insert into public.reviews (
    place_id, author_id, title, body, overall_rating, visit_date, visit_period, status
  )
  values (
    target_place_id, author, trim(review_title), trim(review_body),
    experience_rating, date_visited, review_visit_period, 'pending'
  )
  returning id into new_review_id;

  select id into criterion_id from public.rating_criteria
  where slug = 'overall' and category_id is null and is_active;
  if criterion_id is null then
    raise exception using errcode = 'P0001', message = 'overall_rating_criterion_missing';
  end if;
  insert into public.review_ratings (review_id, criterion_id, rating)
  values (new_review_id, criterion_id, experience_rating);

  for criterion in select key, value from jsonb_each(criteria)
  loop
    if criterion.key = 'overall' then continue; end if;
    if (criterion.value #>> '{}') is null or (criterion.value #>> '{}') !~ '^[1-5]$' then
      raise exception using errcode = '22023', message = 'rating_values_must_be_between_1_and_5';
    end if;
    select id into criterion_id
    from public.rating_criteria
    where slug = criterion.key and is_active
      and (category_id = place_category_id or category_id is null)
    order by (category_id = place_category_id) desc
    limit 1;
    if criterion_id is null then
      raise exception using errcode = '22023', message = 'unknown_rating_criterion';
    end if;
    insert into public.review_ratings (review_id, criterion_id, rating)
    values (new_review_id, criterion_id, (criterion.value #>> '{}')::smallint);
  end loop;

  return new_review_id;
end;
$$;

create function public.edit_review(
  target_review_id uuid,
  review_title text,
  review_body text,
  experience_rating smallint,
  date_visited date default null,
  criteria jsonb default '{}'::jsonb,
  review_visit_period text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  author uuid := auth.uid();
  target_place_id uuid;
  place_category_id uuid;
  target_status text;
  criterion record;
  criterion_id uuid;
  criterion_active boolean;
  existing_criterion_ids uuid[];
begin
  if author is null then
    raise exception using errcode = '42501', message = 'authentication_required';
  end if;
  if not public.user_email_is_verified() or not public.current_user_has_role('registered_user') then
    raise exception using errcode = '42501', message = 'verified_registered_user_required';
  end if;
  if public.current_user_has_role('moderator') or public.current_user_has_role('administrator') then
    raise exception using errcode = '42501', message = 'platform_staff_cannot_edit_public_reviews';
  end if;
  if criteria is null or jsonb_typeof(criteria) <> 'object' or octet_length(criteria::text) > 1024 then
    raise exception using errcode = '22023', message = 'invalid_rating_criteria';
  end if;

  select review.place_id, review.status, place.category_id
  into target_place_id, target_status, place_category_id
  from public.reviews review
  join public.places place on place.id = review.place_id
  where review.id = target_review_id and review.author_id = author
  for update of review;
  if not found then
    raise exception using errcode = '42501', message = 'review_not_owned_by_current_user';
  end if;
  if target_status not in ('pending', 'published') then
    raise exception using errcode = '42501', message = 'review_cannot_be_edited_in_current_status';
  end if;

  select coalesce(array_agg(rating.criterion_id), '{}') into existing_criterion_ids
  from public.review_ratings rating
  where rating.review_id = target_review_id;

  update public.reviews set
    title = trim(review_title),
    body = trim(review_body),
    overall_rating = experience_rating,
    visit_date = date_visited,
    visit_period = review_visit_period
  where id = target_review_id;

  delete from public.review_ratings existing_rating
  where existing_rating.review_id = target_review_id
    and existing_rating.criterion_id <> (
      select id from public.rating_criteria
      where category_id is null and slug = 'overall'
    )
    and exists (
      select 1 from public.rating_criteria active_criterion
      where active_criterion.id = existing_rating.criterion_id
        and active_criterion.is_active
    );

  for criterion in select key, value from jsonb_each(criteria)
  loop
    if criterion.key = 'overall' then continue; end if;
    if (criterion.value #>> '{}') is null or (criterion.value #>> '{}') !~ '^[1-5]$' then
      raise exception using errcode = '22023', message = 'rating_values_must_be_between_1_and_5';
    end if;
    select id, is_active into criterion_id, criterion_active
    from public.rating_criteria
    where slug = criterion.key
      and (is_active or id = any(existing_criterion_ids))
      and (category_id = place_category_id or category_id is null)
    order by (category_id = place_category_id) desc
    limit 1;
    if criterion_id is null then
      raise exception using errcode = '22023', message = 'unknown_rating_criterion';
    end if;
    if not criterion_active then continue; end if;
    insert into public.review_ratings (review_id, criterion_id, rating)
    values (target_review_id, criterion_id, (criterion.value #>> '{}')::smallint);
  end loop;
end;
$$;

create function public.delete_own_review(target_review_id uuid)
returns text[]
language plpgsql
security definer
set search_path = ''
as $$
declare
  author uuid := auth.uid();
  target_status text;
  media_paths text[];
begin
  if author is null then
    raise exception using errcode = '42501', message = 'authentication_required';
  end if;
  select status into target_status
  from public.reviews
  where id = target_review_id and author_id = author
  for update;
  if not found then
    raise exception using errcode = '42501', message = 'review_not_owned_by_current_user';
  end if;
  if target_status not in ('pending', 'published') then
    raise exception using errcode = '42501', message = 'review_cannot_be_deleted_in_current_status';
  end if;

  select coalesce(array_agg(object_path), '{}') into media_paths
  from public.review_media
  where review_id = target_review_id and uploaded_by = author;
  delete from public.reviews where id = target_review_id;
  return media_paths;
end;
$$;

create function public.has_voted_on_review(target_review_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select auth.uid() is not null and exists (
    select 1 from public.review_votes
    where review_id = target_review_id and user_id = auth.uid()
  );
$$;

create function public.enforce_review_photo_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_count integer;
begin
  perform 1 from public.reviews
  where id = new.review_id
  for update;
  if not found then
    raise exception using errcode = '23503', message = 'review_not_found';
  end if;
  select count(*) into current_count
  from public.review_media
  where review_id = new.review_id;
  if current_count >= 5 then
    raise exception using errcode = '23514', message = 'review_photo_limit_reached';
  end if;
  return new;
end;
$$;

create trigger review_media_limit
  before insert on public.review_media
  for each row execute function public.enforce_review_photo_limit();

create trigger reviews_edit_rate_limit
  before update of title, body, overall_rating, visit_date, visit_period on public.reviews
  for each row execute function public.enforce_write_rate_limit('review.edit', '10', '1 day');

create function public.sync_review_media_status()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  media_status text;
begin
  media_status := case new.status
    when 'published' then 'published'
    when 'hidden' then 'hidden'
    when 'rejected' then 'hidden'
    else 'pending'
  end;
  update public.review_media
  set status = media_status
  where review_id = new.id and status is distinct from media_status;
  return new;
end;
$$;

create trigger reviews_sync_media_status
  after update on public.reviews
  for each row when (old.status is distinct from new.status)
  execute function public.sync_review_media_status();

revoke all on function public.submit_review(uuid, text, text, smallint, date, jsonb, text) from public, anon;
revoke all on function public.edit_review(uuid, text, text, smallint, date, jsonb, text) from public, anon;
revoke all on function public.delete_own_review(uuid) from public, anon;
revoke all on function public.has_voted_on_review(uuid) from public, anon;
grant execute on function public.submit_review(uuid, text, text, smallint, date, jsonb, text) to authenticated;
grant execute on function public.edit_review(uuid, text, text, smallint, date, jsonb, text) to authenticated;
grant execute on function public.delete_own_review(uuid) to authenticated;
grant execute on function public.has_voted_on_review(uuid) to authenticated;

revoke update, delete on public.reviews from authenticated;
grant update (status, moderation_note) on public.reviews to authenticated;

drop policy "Authors delete only pending reviews" on public.reviews;
drop policy "Moderators and administrators remove reviews" on public.reviews;

drop policy "Authors delete their pending review media" on storage.objects;
create policy "Authors delete only their own review media objects"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'review-media'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

create policy "Moderators can inspect review media in the queue"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'review-media'
    and (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'))
    and exists (
      select 1
      from public.review_media media
      join public.reviews review on review.id = media.review_id
      where media.object_path = name
        and review.status in ('pending', 'published')
    )
  );
