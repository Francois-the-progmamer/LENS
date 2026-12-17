create table public.profile_locations (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  general_location text not null default '' check (char_length(general_location) <= 120),
  share_location boolean not null default false,
  updated_at timestamptz not null default now()
);
alter table public.profile_locations enable row level security;
grant select, insert, update, delete on public.profile_locations to authenticated;
create policy "Users manage their own profile location"
  on public.profile_locations for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

create function public.update_own_profile_settings(
  target_display_name text,
  target_handle text,
  target_bio text,
  target_is_public boolean,
  target_general_location text,
  target_share_location boolean
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'authentication_required';
  end if;
  update public.profiles
  set display_name = target_display_name,
      handle = lower(target_handle),
      bio = target_bio,
      is_public = target_is_public
  where id = (select auth.uid());
  if not found then
    raise exception using errcode = 'P0002', message = 'profile_not_found';
  end if;
  insert into public.profile_locations(user_id, general_location, share_location)
  values ((select auth.uid()), coalesce(target_general_location, ''), coalesce(target_share_location, false))
  on conflict (user_id) do update
  set general_location = excluded.general_location,
      share_location = excluded.share_location,
      updated_at = now();
end;
$$;
revoke all on function public.update_own_profile_settings(text, text, text, boolean, text, boolean) from public, anon;
grant execute on function public.update_own_profile_settings(text, text, text, boolean, text, boolean) to authenticated;

create function public.get_public_profile_location(target_user_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when (profile.is_public or profile.id = (select auth.uid())) and location.share_location
    then location.general_location
    else null
  end
  from public.profiles profile
  left join public.profile_locations location on location.user_id = profile.id
  where profile.id = target_user_id
$$;
revoke all on function public.get_public_profile_location(uuid) from public;
grant execute on function public.get_public_profile_location(uuid) to anon, authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('profile-photos', 'profile-photos', false, 5242880, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update set public = false, file_size_limit = 5242880,
  allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp'];
create policy "Public members can read visible profile photos"
  on storage.objects for select to anon, authenticated
  using (
    bucket_id = 'profile-photos'
    and exists (
      select 1 from public.profiles profile
      where profile.id::text = (storage.foldername(name))[1]
        and (profile.is_public or profile.id = (select auth.uid()))
    )
  );
create policy "Members upload only their own profile photos"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'profile-photos'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );
create policy "Members update only their own profile photos"
  on storage.objects for update to authenticated
  using (bucket_id = 'profile-photos' and (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id = 'profile-photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "Members delete only their own profile photos"
  on storage.objects for delete to authenticated
  using (bucket_id = 'profile-photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

alter table public.saved_places
  add column private_note text not null default '' check (char_length(private_note) <= 1000);
grant update (private_note) on public.saved_places to authenticated;
create trigger collections_touch_updated_at before update on public.collections
  for each row execute function public.touch_updated_at();
create policy "Anyone can view public collections"
  on public.collections for select to anon, authenticated
  using (is_public);
create policy "Anyone can view items in public collections"
  on public.collection_items for select to anon, authenticated
  using (exists (
    select 1 from public.collections collection
    where collection.id = collection_id and collection.is_public
  ));
grant select on public.collections, public.collection_items to anon;
drop policy "Public contributions for public profiles" on public.contribution_events;
create policy "Public contributions for public profiles"
  on public.contribution_events for select to anon, authenticated
  using (
    user_id = (select auth.uid())
    or (
      exists (select 1 from public.profiles profile where profile.id = user_id and profile.is_public)
      and (
        (event_type = 'review_published' and exists (
          select 1 from public.reviews review where review.id = review_id and review.status = 'published'
        ))
        or (event_type = 'place_correction_accepted' and exists (
          select 1 from public.places place where place.id = contribution_events.place_id and place.status = 'published'
        ))
      )
    )
  );

create table public.profile_follows (
  follower_id uuid not null references auth.users(id) on delete cascade,
  followed_id uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (follower_id, followed_id),
  check (follower_id <> followed_id)
);
create index profile_follows_followed_idx on public.profile_follows(followed_id, created_at desc);
alter table public.profile_follows enable row level security;
grant select, insert, delete on public.profile_follows to authenticated;
create trigger profile_follows_rate_limit before insert on public.profile_follows
  for each row execute function public.enforce_write_rate_limit('profile.follow', '100', '1 day');
create policy "Members read their own follows"
  on public.profile_follows for select to authenticated
  using (follower_id = (select auth.uid()));
create policy "Members follow public profiles"
  on public.profile_follows for insert to authenticated
  with check (
    follower_id = (select auth.uid())
    and public.user_email_is_verified()
    and exists (select 1 from public.profiles profile where profile.id = followed_id and profile.is_public)
  );
create policy "Members unfollow profiles"
  on public.profile_follows for delete to authenticated
  using (follower_id = (select auth.uid()));

create function public.get_contributor_stats(target_user_id uuid)
returns table (
  review_count bigint,
  places_reviewed bigint,
  helpful_contributions bigint,
  followers_count bigint,
  following_count bigint,
  joined_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    (select count(*) from public.reviews review
      where review.author_id = profile.id and review.status = 'published'),
    (select count(distinct review.place_id) from public.reviews review
      where review.author_id = profile.id and review.status = 'published'),
    (select coalesce(sum(review.helpful_count), 0) from public.reviews review
      where review.author_id = profile.id and review.status = 'published'),
    (select count(*) from public.profile_follows follow where follow.followed_id = profile.id),
    (select count(*) from public.profile_follows follow where follow.follower_id = profile.id),
    profile.created_at
  from public.profiles profile
  where profile.id = target_user_id
    and (profile.is_public or profile.id = (select auth.uid()))
$$;
revoke all on function public.get_contributor_stats(uuid) from public;
grant execute on function public.get_contributor_stats(uuid) to anon, authenticated;

alter table public.notification_preferences
  add column in_app_helpful_votes boolean not null default true,
  add column in_app_replies boolean not null default true,
  add column in_app_follows boolean not null default true;
alter table public.notifications
  add column related_id uuid;
alter table public.notifications drop constraint notifications_kind_check;
alter table public.notifications add constraint notifications_kind_check
  check (kind in ('review_published', 'review_moderation', 'comment_reply', 'place_update', 'security', 'helpful_vote', 'new_follower'));
create unique index notifications_social_event_unique_idx
  on public.notifications(user_id, kind, related_id)
  where related_id is not null and kind in ('helpful_vote', 'comment_reply', 'new_follower');

create function public.notify_helpful_review_vote()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare review_author uuid;
begin
  select review.author_id into review_author
  from public.reviews review
  where review.id = new.review_id and review.status = 'published';
  if review_author is null or review_author = new.user_id then return new; end if;
  if coalesce((select preference.in_app_helpful_votes from public.notification_preferences preference where preference.user_id = review_author), true) then
    insert into public.notifications(user_id, kind, title, body, target_path, related_id)
    values (review_author, 'helpful_vote', 'Someone found your review helpful', 'A community member marked your experience as helpful.', '/profile', new.review_id)
    on conflict do nothing;
  end if;
  return new;
end;
$$;
create trigger review_votes_notify_author after insert on public.review_votes
  for each row execute function public.notify_helpful_review_vote();

create function public.notify_profile_follow()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare display_name text;
begin
  select profile.display_name into display_name
  from public.profiles profile where profile.id = new.follower_id;
  if coalesce((select preference.in_app_follows from public.notification_preferences preference where preference.user_id = new.followed_id), true) then
    insert into public.notifications(user_id, kind, title, body, target_path, related_id)
    values (new.followed_id, 'new_follower', 'A contributor followed you',
      coalesce(display_name, 'A LENS member') || ' is following your public contributions.',
      '/profile/' || coalesce((select handle from public.profiles where id = new.follower_id), 'community'),
      new.follower_id)
    on conflict do nothing;
  end if;
  return new;
end;
$$;
create trigger profile_follows_notify after insert on public.profile_follows
  for each row execute function public.notify_profile_follow();

create function public.notify_comment_reply()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare parent_author uuid;
begin
  if new.status <> 'published' or new.parent_id is null
    or (tg_op = 'UPDATE' and old.status = 'published') then
    return new;
  end if;
  select parent.author_id into parent_author
  from public.comments parent where parent.id = new.parent_id;
  if parent_author is null or parent_author = new.author_id then return new; end if;
  if coalesce((select preference.in_app_replies from public.notification_preferences preference where preference.user_id = parent_author), true) then
    insert into public.notifications(user_id, kind, title, body, target_path, related_id)
    values (parent_author, 'comment_reply', 'Someone replied to your conversation',
      'A reply to your comment is now visible.', '/places/' || coalesce(
        (select place.slug from public.reviews review join public.places place on place.id = review.place_id where review.id = new.review_id),
        ''
      ), new.id)
    on conflict do nothing;
  end if;
  return new;
end;
$$;
create trigger comments_notify_parent after insert or update of status on public.comments
  for each row execute function public.notify_comment_reply();

insert into public.achievements(id, name, description) values
  ('detailed-perspective', 'Detailed perspective', 'Shared a published review with substantial, specific context.'),
  ('category-explorer', 'Across the map', 'Reviewed places in three or more different categories.'),
  ('helpful-contributor', 'Helpful voice', 'Your published reviews have been marked helpful at least ten times.'),
  ('photo-contributor', 'Visual storyteller', 'Shared at least three photos approved with published reviews.'),
  ('factual-helper', 'Careful contributor', 'Had three factual place corrections accepted by the LENS team.')
on conflict (id) do nothing;

create function public.award_contribution_achievements(target_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if target_user_id is null then return; end if;
  insert into public.user_achievements(user_id, achievement_id)
  select target_user_id, achievement.id
  from public.achievements achievement
  where (achievement.id = 'detailed-perspective' and exists (
      select 1 from public.reviews review
      where review.author_id = target_user_id and review.status = 'published' and char_length(review.body) >= 300
    ))
    or (achievement.id = 'category-explorer' and (
      select count(distinct place.category_id)
      from public.reviews review join public.places place on place.id = review.place_id
      where review.author_id = target_user_id and review.status = 'published'
    ) >= 3)
    or (achievement.id = 'helpful-contributor' and (
      select coalesce(sum(review.helpful_count), 0)
      from public.reviews review
      where review.author_id = target_user_id and review.status = 'published'
    ) >= 10)
    or (achievement.id = 'photo-contributor' and (
      select count(*)
      from public.review_media media join public.reviews review on review.id = media.review_id
      where review.author_id = target_user_id and review.status = 'published' and media.status = 'published'
    ) >= 3)
    or (achievement.id = 'factual-helper' and (
      select count(*) from public.place_correction_requests correction
      where correction.requester_id = target_user_id and correction.status = 'accepted'
    ) >= 3)
  on conflict do nothing;
end;
$$;
revoke all on function public.award_contribution_achievements(uuid) from public, anon, authenticated;

create function public.award_review_achievements()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status = 'published' and new.author_id is not null then
    perform public.award_contribution_achievements(new.author_id);
  end if;
  return new;
end;
$$;
create trigger reviews_award_extended_achievements after update of status on public.reviews
  for each row when (new.status = 'published' and old.status is distinct from new.status)
  execute function public.award_review_achievements();

create function public.award_helpful_review_achievements()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.helpful_count > old.helpful_count then
    perform public.award_contribution_achievements(new.author_id);
  end if;
  return new;
end;
$$;
create trigger reviews_award_helpful_achievements after update of helpful_count on public.reviews
  for each row when (new.helpful_count > old.helpful_count)
  execute function public.award_helpful_review_achievements();

create function public.award_media_achievements()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare author uuid;
begin
  if new.status = 'published' and old.status is distinct from new.status then
    select review.author_id into author from public.reviews review where review.id = new.review_id;
    perform public.award_contribution_achievements(author);
  end if;
  return new;
end;
$$;
create trigger review_media_award_achievements after update of status on public.review_media
  for each row execute function public.award_media_achievements();

create function public.award_correction_achievements()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.status = 'accepted' and old.status is distinct from new.status then
    perform public.award_contribution_achievements(new.requester_id);
  end if;
  return new;
end;
$$;
create trigger corrections_award_achievements after update of status on public.place_correction_requests
  for each row execute function public.award_correction_achievements();
