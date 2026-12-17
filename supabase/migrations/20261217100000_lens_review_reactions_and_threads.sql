alter table public.reviews
  add column dislike_count integer not null default 0 check (dislike_count >= 0);

alter table public.review_votes
  add column vote_type text not null default 'like'
  constraint review_votes_vote_type_check check (vote_type in ('like', 'dislike'));

select set_config('lens.system_review_update', 'on', true);
update public.reviews review
set helpful_count = (
      select count(*)::integer from public.review_votes vote
      where vote.review_id = review.id and vote.vote_type = 'like'
    ),
    dislike_count = (
      select count(*)::integer from public.review_votes vote
      where vote.review_id = review.id and vote.vote_type = 'dislike'
    );
select set_config('lens.system_review_update', 'off', true);

create or replace function public.protect_review_dislike_count()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_setting('lens.system_review_update', true) is distinct from 'on' then
    new.dislike_count := old.dislike_count;
  end if;
  return new;
end;
$$;

create trigger reviews_protect_dislike_count
  before update on public.reviews
  for each row execute function public.protect_review_dislike_count();

create or replace function public.update_review_helpful_count()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_review_id uuid;
begin
  if tg_op = 'DELETE' then
    target_review_id := old.review_id;
  else
    target_review_id := new.review_id;
  end if;

  perform set_config('lens.system_review_update', 'on', true);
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
  perform set_config('lens.system_review_update', 'off', true);
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

drop trigger review_votes_count_insert on public.review_votes;
drop trigger review_votes_count_delete on public.review_votes;
create trigger review_votes_count_insert after insert on public.review_votes
  for each row execute function public.update_review_helpful_count();
create trigger review_votes_count_delete after delete on public.review_votes
  for each row execute function public.update_review_helpful_count();
create trigger review_votes_count_update after update of vote_type on public.review_votes
  for each row execute function public.update_review_helpful_count();

drop trigger review_votes_validate on public.review_votes;
create trigger review_votes_validate before insert or update on public.review_votes
  for each row execute function public.check_review_vote();
create trigger review_votes_rate_limit_update before update of vote_type on public.review_votes
  for each row execute function public.enforce_write_rate_limit('review.vote', '100', '1 day');

drop trigger review_votes_notify_author on public.review_votes;
create trigger review_votes_notify_author after insert on public.review_votes
  for each row when (new.vote_type = 'like')
  execute function public.notify_helpful_review_vote();
create trigger review_votes_notify_author_update after update of vote_type on public.review_votes
  for each row when (new.vote_type = 'like')
  execute function public.notify_helpful_review_vote();

create or replace function public.check_comment_parent()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  parent_review uuid;
  parent_status text;
  ancestor_depth integer;
  contains_cycle boolean;
begin
  if new.parent_id is null then return new; end if;
  select review_id, status into parent_review, parent_status
  from public.comments
  where id = new.parent_id;
  if parent_review is null or parent_review <> new.review_id or parent_status <> 'published' then
    raise exception using errcode = '23514', message = 'comment_replies_must_target_a_published_comment_on_the_same_review';
  end if;

  with recursive ancestors(comment_id, parent_id, depth) as (
    select id, parent_id, 1 from public.comments where id = new.parent_id
    union all
    select parent.id, parent.parent_id, ancestors.depth + 1
    from public.comments parent
    join ancestors on parent.id = ancestors.parent_id
    where ancestors.depth < 9
  )
  select coalesce(max(depth), 0), coalesce(bool_or(comment_id = new.id), false)
  into ancestor_depth, contains_cycle
  from ancestors;
  if ancestor_depth >= 8 or contains_cycle then
    raise exception using errcode = '23514', message = 'comment_reply_depth_limit_or_cycle';
  end if;
  return new;
end;
$$;

drop trigger comments_validate_parent on public.comments;
create trigger comments_validate_parent before insert or update of parent_id, review_id, status on public.comments
  for each row execute function public.check_comment_parent();

grant update (vote_type) on public.review_votes to authenticated;
create policy "Users change only their own votes"
  on public.review_votes for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

create function public.get_review_vote(target_review_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select vote.vote_type
  from public.review_votes vote
  where auth.uid() is not null
    and vote.review_id = target_review_id
    and vote.user_id = auth.uid();
$$;

create function public.set_review_vote(target_review_id uuid, target_vote text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  viewer_id uuid := auth.uid();
  review_author uuid;
  review_status text;
begin
  if viewer_id is null then
    raise exception using errcode = '42501', message = 'sign_in_to_react';
  end if;
  if target_vote is not null and target_vote not in ('like', 'dislike') then
    raise exception using errcode = '22023', message = 'vote_must_be_like_or_dislike';
  end if;
  select author_id, status into review_author, review_status
  from public.reviews
  where id = target_review_id;
  if review_status is distinct from 'published' then
    raise exception using errcode = '23514', message = 'only_published_reviews_can_receive_votes';
  end if;
  if review_author = viewer_id then
    raise exception using errcode = '23514', message = 'authors_cannot_vote_on_their_own_reviews';
  end if;

  if target_vote is null then
    delete from public.review_votes
    where review_id = target_review_id and user_id = viewer_id;
  else
    insert into public.review_votes (review_id, user_id, vote_type)
    values (target_review_id, viewer_id, target_vote)
    on conflict (review_id, user_id) do update
      set vote_type = excluded.vote_type
      where public.review_votes.vote_type is distinct from excluded.vote_type;
  end if;

  return jsonb_build_object(
    'vote_type', target_vote,
    'like_count', (select count(*)::integer from public.review_votes where review_id = target_review_id and vote_type = 'like'),
    'dislike_count', (select count(*)::integer from public.review_votes where review_id = target_review_id and vote_type = 'dislike')
  );
end;
$$;

revoke all on function public.get_review_vote(uuid) from public, anon;
revoke all on function public.set_review_vote(uuid, text) from public, anon;
grant execute on function public.get_review_vote(uuid) to authenticated;
grant execute on function public.set_review_vote(uuid, text) to authenticated;
