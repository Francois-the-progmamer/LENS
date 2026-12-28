-- Authorize review aggregate updates only while the trusted vote-count trigger runs.
-- A user-settable GUC is not an authorization boundary: authenticated clients can
-- set arbitrary custom GUC values through their database session.
create table if not exists private.review_vote_count_update_capabilities (
  backend_pid integer not null,
  transaction_id bigint not null,
  review_id uuid not null,
  primary key (backend_pid, transaction_id, review_id)
);

revoke all on table private.review_vote_count_update_capabilities
  from public, anon, authenticated;

create or replace function private.review_vote_count_update_authorized(target_review_id uuid)
returns boolean
language sql
volatile
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from private.review_vote_count_update_capabilities capability
    where capability.backend_pid = pg_backend_pid()
      and capability.transaction_id = txid_current()
      and capability.review_id = target_review_id
  );
$$;

revoke all on function private.review_vote_count_update_authorized(uuid)
  from public, anon, authenticated;

-- Replace the old GUC-based bypass with the transaction-scoped capability.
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
  if private.review_vote_count_update_authorized(old.id) then
    if (to_jsonb(new) - 'helpful_count' - 'dislike_count')
      is distinct from (to_jsonb(old) - 'helpful_count' - 'dislike_count') then
      raise exception using errcode = '42501', message = 'invalid_internal_review_vote_count_update';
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

create or replace function public.protect_review_dislike_count()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not private.review_vote_count_update_authorized(old.id)
    or (to_jsonb(new) - 'helpful_count' - 'dislike_count')
      is distinct from (to_jsonb(old) - 'helpful_count' - 'dislike_count') then
    new.dislike_count := old.dislike_count;
  end if;
  return new;
end;
$$;

create or replace function public.update_review_helpful_count()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_review_id uuid;
  capability_created boolean := false;
begin
  if tg_op = 'DELETE' then
    target_review_id := old.review_id;
  else
    target_review_id := new.review_id;
  end if;

  insert into private.review_vote_count_update_capabilities (backend_pid, transaction_id, review_id)
  values (pg_backend_pid(), txid_current(), target_review_id)
  on conflict do nothing;
  capability_created := found;

  update public.reviews
  set helpful_count = (
        select count(*)::integer from public.review_votes
        where review_id = target_review_id and vote_type = 'like'
      ),
      dislike_count = (
        select count(*)::integer from public.review_votes
        where review_id = target_review_id and vote_type = 'dislike'
      )
  where id = target_review_id;

  if capability_created then
    delete from private.review_vote_count_update_capabilities
    where backend_pid = pg_backend_pid()
      and transaction_id = txid_current()
      and review_id = target_review_id;
  end if;

  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

-- Trigger functions are not application RPCs. Only their owning triggers invoke them.
revoke all on function public.update_review_helpful_count() from public, anon, authenticated;
revoke all on function public.protect_review_update() from public, anon, authenticated;
revoke all on function public.protect_review_dislike_count() from public, anon, authenticated;

create or replace function private.prevent_staff_review_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.current_user_has_role('staff') then
    if tg_op = 'UPDATE'
      and private.review_vote_count_update_authorized(old.id)
      and (to_jsonb(new) - 'helpful_count' - 'dislike_count')
        is not distinct from (to_jsonb(old) - 'helpful_count' - 'dislike_count') then
      return new;
    end if;

    raise exception using
      errcode = '42501',
      message = 'place_management_staff_cannot_modify_reviews';
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;

  return new;
end;
$$;

revoke all on function private.prevent_staff_review_mutation()
  from public, anon, authenticated;
