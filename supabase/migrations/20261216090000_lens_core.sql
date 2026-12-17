create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

alter default privileges in schema public
  revoke all on tables from anon, authenticated;
alter default privileges in schema public
  revoke all on sequences from anon, authenticated;

create table public.roles (
  role text primary key check (role in ('registered_user', 'moderator', 'administrator')),
  display_name text not null,
  created_at timestamptz not null default now()
);

insert into public.roles (role, display_name) values
  ('registered_user', 'Registered user'),
  ('moderator', 'Moderator'),
  ('administrator', 'Administrator')
on conflict (role) do nothing;

create table public.permissions (
  permission text primary key,
  description text not null
);

insert into public.permissions (permission, description) values
  ('review.create', 'Submit an experience for community moderation'),
  ('review.interact', 'Vote, report and comment on published reviews'),
  ('place.save', 'Save places and manage personal collections'),
  ('profile.manage', 'Manage the current user profile and preferences'),
  ('moderation.review', 'Review community reports and moderate content'),
  ('platform.manage', 'Manage platform data, roles and permissions')
on conflict (permission) do nothing;

create table public.role_permissions (
  role text not null references public.roles(role) on delete cascade,
  permission text not null references public.permissions(permission) on delete cascade,
  primary key (role, permission)
);

insert into public.role_permissions (role, permission)
select 'registered_user', permission from public.permissions
where permission in ('review.create', 'review.interact', 'place.save', 'profile.manage')
on conflict do nothing;

insert into public.role_permissions (role, permission)
select 'moderator', permission from public.permissions
where permission in ('review.create', 'review.interact', 'place.save', 'profile.manage', 'moderation.review')
on conflict do nothing;

insert into public.role_permissions (role, permission)
select 'administrator', permission from public.permissions
on conflict do nothing;

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  handle text not null unique check (handle = lower(handle) and handle ~ '^[a-z0-9][a-z0-9_-]{2,29}$'),
  display_name text not null check (char_length(display_name) between 1 and 80),
  bio text not null default '' check (char_length(bio) <= 500),
  avatar_path text,
  is_public boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.user_roles (
  user_id uuid not null references public.profiles(id) on delete cascade,
  role text not null references public.roles(role) on delete restrict,
  assigned_by uuid references auth.users(id) on delete set null,
  assigned_at timestamptz not null default now(),
  primary key (user_id, role)
);
create index user_roles_role_idx on public.user_roles(role, user_id);

create table public.place_categories (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text not null unique check (char_length(name) between 2 and 60),
  icon_key text not null default 'Ellipsis',
  theme_key text not null default 'blue' check (theme_key in ('rose', 'blue', 'sage', 'amber')),
  sort_order smallint not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

insert into public.place_categories (slug, name, icon_key, theme_key, sort_order) values
  ('eat-drink', 'Eat & drink', 'Utensils', 'rose', 1),
  ('stay', 'Stay', 'BedDouble', 'blue', 2),
  ('health', 'Health', 'HeartPulse', 'sage', 3),
  ('learn', 'Learn', 'GraduationCap', 'amber', 4),
  ('shop', 'Shop', 'ShoppingBag', 'rose', 5),
  ('explore', 'Explore', 'Compass', 'blue', 6),
  ('get-around', 'Get around', 'Bus', 'sage', 7),
  ('more', 'More places', 'Ellipsis', 'amber', 8)
on conflict (slug) do nothing;

create table public.places (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text not null check (char_length(name) between 2 and 160),
  category_id uuid not null references public.place_categories(id) on delete restrict,
  description text not null default '' check (char_length(description) <= 5000),
  website_url text check (website_url is null or website_url ~ '^https://'),
  cover_image_url text check (cover_image_url is null or cover_image_url ~ '^https://'),
  status text not null default 'draft' check (status in ('draft', 'published', 'suspended', 'archived')),
  created_by uuid references auth.users(id) on delete set null,
  published_by uuid references auth.users(id) on delete set null,
  verified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index places_category_status_idx on public.places(category_id, status);
create index places_name_search_idx on public.places using gin (to_tsvector('simple', name || ' ' || description));

create table public.place_addresses (
  id uuid primary key default gen_random_uuid(),
  place_id uuid not null unique references public.places(id) on delete cascade,
  address_line1 text not null check (char_length(address_line1) between 2 and 160),
  address_line2 text check (address_line2 is null or char_length(address_line2) <= 160),
  locality text not null check (char_length(locality) between 1 and 100),
  region text check (region is null or char_length(region) <= 100),
  postal_code text check (postal_code is null or char_length(postal_code) <= 20),
  country_code char(2) not null check (country_code = upper(country_code)),
  latitude numeric(9,6) check (latitude between -90 and 90),
  longitude numeric(9,6) check (longitude between -180 and 180),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((latitude is null) = (longitude is null))
);
create index place_addresses_country_locality_idx on public.place_addresses(country_code, locality);
create index place_addresses_coordinates_idx on public.place_addresses(latitude, longitude);

create table public.place_contacts (
  id uuid primary key default gen_random_uuid(),
  place_id uuid not null references public.places(id) on delete cascade,
  kind text not null check (kind in ('phone', 'email', 'website', 'social', 'other')),
  value text not null check (char_length(value) between 2 and 500),
  is_public boolean not null default false,
  created_at timestamptz not null default now(),
  unique (place_id, kind, value)
);
create index place_contacts_place_public_idx on public.place_contacts(place_id, is_public);

create table public.rating_criteria (
  id uuid primary key default gen_random_uuid(),
  category_id uuid references public.place_categories(id) on delete cascade,
  slug text not null check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  label text not null check (char_length(label) between 2 and 60),
  is_active boolean not null default true,
  sort_order smallint not null default 0,
  unique (category_id, slug)
);
create unique index rating_criteria_global_slug_idx on public.rating_criteria(slug) where category_id is null;

insert into public.rating_criteria (category_id, slug, label, sort_order) values
  (null, 'overall', 'Overall experience', 1),
  (null, 'service', 'Service and care', 2),
  (null, 'value', 'Value for money', 3),
  (null, 'accessibility', 'Accessibility', 4)
on conflict do nothing;

create table public.reviews (
  id uuid primary key default gen_random_uuid(),
  place_id uuid not null references public.places(id) on delete restrict,
  author_id uuid references public.profiles(id) on delete set null,
  title text not null check (char_length(title) between 4 and 90),
  body text not null check (char_length(body) between 30 and 1500),
  overall_rating smallint not null check (overall_rating between 1 and 5),
  visit_date date check (visit_date is null or visit_date <= current_date),
  status text not null default 'pending' check (status in ('pending', 'published', 'rejected', 'hidden')),
  moderation_note text check (moderation_note is null or char_length(moderation_note) <= 1000),
  moderated_by uuid references auth.users(id) on delete set null,
  published_at timestamptz,
  helpful_count integer not null default 0 check (helpful_count >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index reviews_author_place_unique_idx on public.reviews(author_id, place_id) where author_id is not null;
create index reviews_place_published_idx on public.reviews(place_id, published_at desc) where status = 'published';
create index reviews_author_created_idx on public.reviews(author_id, created_at desc);
create index reviews_moderation_queue_idx on public.reviews(created_at) where status = 'pending';

create table public.review_ratings (
  review_id uuid not null references public.reviews(id) on delete cascade,
  criterion_id uuid not null references public.rating_criteria(id) on delete restrict,
  rating smallint not null check (rating between 1 and 5),
  created_at timestamptz not null default now(),
  primary key (review_id, criterion_id)
);
create index review_ratings_criterion_idx on public.review_ratings(criterion_id, rating);

create table public.review_media (
  id uuid primary key default gen_random_uuid(),
  review_id uuid not null references public.reviews(id) on delete cascade,
  uploaded_by uuid references public.profiles(id) on delete set null,
  object_path text not null unique,
  mime_type text not null check (mime_type in ('image/jpeg', 'image/png', 'image/webp')),
  byte_size integer not null check (byte_size between 1 and 8388608),
  status text not null default 'pending' check (status in ('pending', 'published', 'hidden')),
  created_at timestamptz not null default now()
);
create index review_media_review_status_idx on public.review_media(review_id, status);

create table public.review_votes (
  id uuid primary key default gen_random_uuid(),
  review_id uuid not null references public.reviews(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (review_id, user_id)
);
create index review_votes_user_idx on public.review_votes(user_id, created_at desc);

create table public.comments (
  id uuid primary key default gen_random_uuid(),
  review_id uuid not null references public.reviews(id) on delete cascade,
  parent_id uuid references public.comments(id) on delete cascade,
  author_id uuid references public.profiles(id) on delete set null,
  body text not null check (char_length(body) between 2 and 1000),
  status text not null default 'pending' check (status in ('pending', 'published', 'hidden', 'removed')),
  moderated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index comments_review_status_idx on public.comments(review_id, created_at) where status = 'published';
create index comments_author_created_idx on public.comments(author_id, created_at desc);

create table public.saved_places (
  user_id uuid not null references auth.users(id) on delete cascade,
  place_id uuid not null references public.places(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, place_id)
);
create index saved_places_place_idx on public.saved_places(place_id);

create table public.collections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  description text not null default '' check (char_length(description) <= 300),
  is_public boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, name)
);
create index collections_user_created_idx on public.collections(user_id, created_at desc);

create table public.collection_items (
  collection_id uuid not null references public.collections(id) on delete cascade,
  place_id uuid not null references public.places(id) on delete cascade,
  added_at timestamptz not null default now(),
  primary key (collection_id, place_id)
);
create index collection_items_place_idx on public.collection_items(place_id);

create table public.reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid not null references auth.users(id) on delete cascade,
  review_id uuid references public.reviews(id) on delete cascade,
  place_id uuid references public.places(id) on delete cascade,
  comment_id uuid references public.comments(id) on delete cascade,
  reason text not null check (reason in ('misleading', 'harassment', 'conflict_of_interest', 'privacy', 'spam', 'safety', 'other')),
  details text not null check (char_length(details) between 10 and 1200),
  created_at timestamptz not null default now(),
  check (num_nonnulls(review_id, place_id, comment_id) = 1)
);
create unique index reports_review_reporter_unique_idx on public.reports(reporter_id, review_id) where review_id is not null;
create unique index reports_place_reporter_unique_idx on public.reports(reporter_id, place_id) where place_id is not null;
create unique index reports_comment_reporter_unique_idx on public.reports(reporter_id, comment_id) where comment_id is not null;
create index reports_reporter_created_idx on public.reports(reporter_id, created_at desc);

create table public.moderation_cases (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null unique references public.reports(id) on delete cascade,
  status text not null default 'open' check (status in ('open', 'in_review', 'resolved', 'dismissed')),
  assigned_to uuid references auth.users(id) on delete set null,
  resolution text check (resolution is null or char_length(resolution) <= 1000),
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index moderation_cases_queue_idx on public.moderation_cases(status, created_at);

create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('review_published', 'review_moderation', 'comment_reply', 'place_update', 'security')),
  title text not null check (char_length(title) between 1 and 120),
  body text not null check (char_length(body) <= 500),
  target_path text check (target_path is null or (target_path like '/%' and target_path not like '//%' and position(chr(92) in target_path) = 0)),
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index notifications_user_unread_idx on public.notifications(user_id, created_at desc) where read_at is null;

create table public.notification_preferences (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email_review_updates boolean not null default true,
  email_replies boolean not null default true,
  email_place_updates boolean not null default false,
  product_announcements boolean not null default false,
  updated_at timestamptz not null default now()
);

create table public.contribution_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete set null,
  event_type text not null check (event_type in ('review_published', 'place_correction_accepted')),
  review_id uuid references public.reviews(id) on delete set null,
  place_id uuid references public.places(id) on delete set null,
  created_at timestamptz not null default now()
);
create unique index contribution_review_unique_idx on public.contribution_events(user_id, event_type, review_id) where review_id is not null;
create index contribution_user_created_idx on public.contribution_events(user_id, created_at desc);

create table public.achievements (
  id text primary key check (id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text not null check (char_length(name) between 2 and 80),
  description text not null check (char_length(description) between 2 and 300),
  created_at timestamptz not null default now()
);
insert into public.achievements (id, name, description) values
  ('first-review', 'First perspective', 'Published your first community review.'),
  ('five-reviews', 'A thoughtful regular', 'Published five community reviews.'),
  ('ten-reviews', 'A trusted voice', 'Published ten community reviews.')
on conflict (id) do nothing;

create table public.user_achievements (
  user_id uuid not null references auth.users(id) on delete cascade,
  achievement_id text not null references public.achievements(id) on delete cascade,
  awarded_at timestamptz not null default now(),
  primary key (user_id, achievement_id)
);
create index user_achievements_awarded_idx on public.user_achievements(user_id, awarded_at desc);

create table public.place_correction_requests (
  id uuid primary key default gen_random_uuid(),
  place_id uuid not null references public.places(id) on delete cascade,
  requester_id uuid not null references auth.users(id) on delete cascade,
  requested_changes jsonb not null check (
    jsonb_typeof(requested_changes) = 'object'
    and requested_changes <> '{}'::jsonb
    and requested_changes - array['name', 'description', 'website_url', 'address_line1', 'address_line2', 'locality', 'region', 'postal_code', 'country_code', 'latitude', 'longitude', 'phone', 'email', 'hours']::text[] = '{}'::jsonb
    and octet_length(requested_changes::text) <= 8192
  ),
  evidence_url text check (evidence_url is null or evidence_url ~ '^https://'),
  status text not null default 'pending' check (status in ('pending', 'accepted', 'rejected')),
  reviewed_by uuid references auth.users(id) on delete set null,
  review_note text check (review_note is null or char_length(review_note) <= 1000),
  created_at timestamptz not null default now(),
  reviewed_at timestamptz
);
create index place_correction_queue_idx on public.place_correction_requests(status, created_at);
create index place_correction_requester_idx on public.place_correction_requests(requester_id, created_at desc);

create table public.place_verification_history (
  id uuid primary key default gen_random_uuid(),
  place_id uuid not null references public.places(id) on delete cascade,
  changed_by uuid references auth.users(id) on delete set null,
  source text not null check (source in ('correction', 'administrative_review', 'scheduled_check')),
  changes jsonb not null check (jsonb_typeof(changes) = 'object'),
  created_at timestamptz not null default now()
);
create index place_verification_history_place_idx on public.place_verification_history(place_id, created_at desc);

create table public.audit_logs (
  id bigint generated always as identity primary key,
  actor_id uuid references auth.users(id) on delete set null,
  action text not null,
  entity_type text not null,
  entity_id text,
  changed_fields text[] not null default '{}',
  created_at timestamptz not null default now()
);
create index audit_logs_entity_idx on public.audit_logs(entity_type, entity_id, created_at desc);
create index audit_logs_actor_idx on public.audit_logs(actor_id, created_at desc);

create table public.security_events (
  id bigint generated always as identity primary key,
  actor_id uuid references auth.users(id) on delete set null,
  event_type text not null check (char_length(event_type) between 2 and 80),
  details jsonb not null default '{}'::jsonb check (jsonb_typeof(details) = 'object'),
  created_at timestamptz not null default now()
);
create index security_events_type_created_idx on public.security_events(event_type, created_at desc);

create table private.write_rate_limit_events (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  action text not null,
  created_at timestamptz not null default now()
);
create index write_rate_limit_events_lookup_idx on private.write_rate_limit_events(user_id, action, created_at desc);
revoke all on private.write_rate_limit_events from public, anon, authenticated;

create function public.current_user_has_role(required_role text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.user_roles
    where user_id = (select auth.uid())
      and role = required_role
  );
$$;

create function public.user_email_is_verified()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from auth.users
    where id = (select auth.uid())
      and email_confirmed_at is not null
  );
$$;

revoke all on function public.current_user_has_role(text) from public, anon;
revoke all on function public.user_email_is_verified() from public, anon;
grant execute on function public.current_user_has_role(text) to authenticated;
grant execute on function public.current_user_has_role(text) to anon;
grant execute on function public.user_email_is_verified() to authenticated;

create function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create function public.handle_new_auth_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  base_handle text;
  user_display_name text;
begin
  user_display_name := left(trim(coalesce(new.raw_user_meta_data ->> 'display_name', split_part(coalesce(new.email, 'LENS member'), '@', 1))), 80);
  if user_display_name = '' then
    user_display_name := 'LENS member';
  end if;

  base_handle := lower(regexp_replace(coalesce(new.raw_user_meta_data ->> 'handle', split_part(coalesce(new.email, 'member'), '@', 1)), '[^a-zA-Z0-9_-]', '', 'g'));
  base_handle := left(base_handle, 22);
  if char_length(base_handle) < 3 then
    base_handle := 'member';
  end if;

  insert into public.profiles (id, handle, display_name)
  values (new.id, base_handle || '-' || left(new.id::text, 6), user_display_name)
  on conflict (id) do nothing;

  insert into public.user_roles (user_id, role)
  values (new.id, 'registered_user')
  on conflict do nothing;

  insert into public.notification_preferences (user_id)
  values (new.id)
  on conflict do nothing;
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_auth_user();

create function public.enforce_write_rate_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := auth.uid();
  action_name text := tg_argv[0];
  action_limit integer := tg_argv[1]::integer;
  action_window interval := tg_argv[2]::interval;
  current_count integer;
begin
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

create function public.log_audit_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  old_data jsonb;
  new_data jsonb;
  changed text[];
  entity_key text;
begin
  if tg_op <> 'INSERT' then old_data := to_jsonb(old); end if;
  if tg_op <> 'DELETE' then new_data := to_jsonb(new); end if;

  select coalesce(array_agg(key order by key), '{}') into changed
  from (
    select coalesce(old_item.key, new_item.key) as key
    from jsonb_each(coalesce(old_data, '{}'::jsonb)) old_item
    full join jsonb_each(coalesce(new_data, '{}'::jsonb)) new_item using (key)
    where old_item.value is distinct from new_item.value
  ) changed_values;

  entity_key := coalesce(
    new_data ->> 'id',
    old_data ->> 'id',
    new_data ->> 'user_id',
    old_data ->> 'user_id',
    new_data ->> 'place_id',
    old_data ->> 'place_id'
  );

  insert into public.audit_logs (actor_id, action, entity_type, entity_id, changed_fields)
  values (auth.uid(), lower(tg_op), tg_table_name, entity_key, changed);

  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

create function public.protect_review_update()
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
      or new.helpful_count is distinct from old.helpful_count then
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
    or new.visit_date is distinct from old.visit_date;

  new.helpful_count := old.helpful_count;
  new.moderated_by := old.moderated_by;
  new.moderation_note := old.moderation_note;
  new.published_at := case when content_changed then null else old.published_at end;
  new.status := case when content_changed and old.status = 'published' then 'pending' else old.status end;
  return new;
end;
$$;

create function public.check_comment_parent()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  parent_review uuid;
  parent_parent uuid;
begin
  if new.parent_id is null then return new; end if;
  select review_id, parent_id into parent_review, parent_parent
  from public.comments
  where id = new.parent_id;
  if parent_review is null or parent_review <> new.review_id or parent_parent is not null then
    raise exception using errcode = '23514', message = 'comment_replies_must_target_a_root_comment_on_the_same_review';
  end if;
  return new;
end;
$$;

create function public.check_review_vote()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  review_author uuid;
  review_status text;
begin
  select author_id, status into review_author, review_status
  from public.reviews where id = new.review_id;
  if review_status is distinct from 'published' then
    raise exception using errcode = '23514', message = 'only_published_reviews_can_receive_votes';
  end if;
  if review_author = new.user_id then
    raise exception using errcode = '23514', message = 'authors_cannot_vote_on_their_own_reviews';
  end if;
  if new.user_id is distinct from auth.uid() then
    raise exception using errcode = '42501', message = 'vote_owner_must_match_authenticated_user';
  end if;
  return new;
end;
$$;

create function public.validate_review_rating_criterion()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  criterion_category uuid;
  review_category uuid;
begin
  select category_id into criterion_category
  from public.rating_criteria
  where id = new.criterion_id and is_active;
  if not found then
    raise exception using errcode = '23503', message = 'active_rating_criterion_required';
  end if;

  select p.category_id into review_category
  from public.reviews r
  join public.places p on p.id = r.place_id
  where r.id = new.review_id;
  if not found or (criterion_category is not null and criterion_category <> review_category) then
    raise exception using errcode = '23514', message = 'rating_criterion_does_not_match_review_place';
  end if;
  return new;
end;
$$;

create function public.update_review_helpful_count()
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
    select count(*)::integer from public.review_votes where review_id = target_review_id
  )
  where id = target_review_id;
  perform set_config('lens.system_review_update', 'off', true);
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

create function public.sync_review_overall_rating()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.review_ratings rr
  set rating = new.overall_rating
  from public.rating_criteria rc
  where rr.review_id = new.id
    and rr.criterion_id = rc.id
    and rc.slug = 'overall'
    and rc.category_id is null;
  return new;
end;
$$;

create function public.after_review_moderation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if current_setting('lens.system_review_update', true) = 'on' then
    if new.id is distinct from old.id
      or new.place_id is distinct from old.place_id
      or new.author_id is distinct from old.author_id
      or new.title is distinct from old.title
      or new.body is distinct from old.body
      or new.overall_rating is distinct from old.overall_rating
      or new.visit_date is distinct from old.visit_date
      or new.status is distinct from old.status then
      raise exception using errcode = '42501', message = 'invalid_internal_review_update';
    end if;
    return new;
  end if;
  if new.status = 'published' and old.status is distinct from 'published' and new.author_id is not null then
    insert into public.contribution_events (user_id, event_type, review_id, place_id)
    values (new.author_id, 'review_published', new.id, new.place_id)
    on conflict do nothing;

    insert into public.notifications (user_id, kind, title, body, target_path)
    values (new.author_id, 'review_published', 'Your review is published', 'Your experience is now visible to the LENS community.', '/places/' || (select slug from public.places where id = new.place_id));

    insert into public.user_achievements (user_id, achievement_id)
    select new.author_id, achievement.id
    from public.achievements achievement
    where (achievement.id = 'first-review' and (
      select count(*) from public.contribution_events
      where user_id = new.author_id and event_type = 'review_published'
    ) >= 1)
    or (achievement.id = 'five-reviews' and (
      select count(*) from public.contribution_events
      where user_id = new.author_id and event_type = 'review_published'
    ) >= 5)
    or (achievement.id = 'ten-reviews' and (
      select count(*) from public.contribution_events
      where user_id = new.author_id and event_type = 'review_published'
    ) >= 10)
    on conflict do nothing;
  elsif new.status in ('rejected', 'hidden') and old.status is distinct from new.status and new.author_id is not null then
    insert into public.notifications (user_id, kind, title, body, target_path)
    values (new.author_id, 'review_moderation', 'There is an update on your review', coalesce(new.moderation_note, 'A moderator reviewed your contribution.'), '/profile');
  end if;
  return new;
end;
$$;

create function public.open_moderation_case_for_report()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.moderation_cases (report_id) values (new.id);
  return new;
end;
$$;

create function public.apply_accepted_place_correction()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  changes jsonb := new.requested_changes;
  address_id uuid;
begin
  if new.status <> 'accepted' or old.status = 'accepted' then return new; end if;

  if changes ? 'name' then
    update public.places set name = changes ->> 'name' where id = new.place_id;
  end if;
  if changes ? 'description' then
    update public.places set description = changes ->> 'description' where id = new.place_id;
  end if;
  if changes ? 'website_url' then
    update public.places set website_url = nullif(changes ->> 'website_url', '') where id = new.place_id;
  end if;

  select id into address_id from public.place_addresses where place_id = new.place_id;
  if address_id is not null then
    update public.place_addresses set
      address_line1 = coalesce(changes ->> 'address_line1', address_line1),
      address_line2 = case when changes ? 'address_line2' then nullif(changes ->> 'address_line2', '') else address_line2 end,
      locality = coalesce(changes ->> 'locality', locality),
      region = case when changes ? 'region' then nullif(changes ->> 'region', '') else region end,
      postal_code = case when changes ? 'postal_code' then nullif(changes ->> 'postal_code', '') else postal_code end,
      country_code = coalesce(upper(changes ->> 'country_code'), country_code),
      latitude = case when changes ? 'latitude' then (changes ->> 'latitude')::numeric else latitude end,
      longitude = case when changes ? 'longitude' then (changes ->> 'longitude')::numeric else longitude end
    where id = address_id;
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

  update public.places set verified_at = now() where id = new.place_id;
  insert into public.place_verification_history (place_id, changed_by, source, changes)
  values (new.place_id, auth.uid(), 'correction', changes);
  insert into public.contribution_events (user_id, event_type, place_id)
  values (new.requester_id, 'place_correction_accepted', new.place_id);
  return new;
end;
$$;

create function public.submit_review(
  target_place_id uuid,
  review_title text,
  review_body text,
  experience_rating smallint,
  date_visited date default null,
  criteria jsonb default '{}'::jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  author uuid := auth.uid();
  new_review_id uuid;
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
  if not exists (select 1 from public.places where id = target_place_id and status = 'published') then
    raise exception using errcode = '23503', message = 'published_place_not_found';
  end if;
  if criteria is null or jsonb_typeof(criteria) <> 'object' or octet_length(criteria::text) > 1024 then
    raise exception using errcode = '22023', message = 'invalid_rating_criteria';
  end if;

  insert into public.reviews (place_id, author_id, title, body, overall_rating, visit_date, status)
  values (target_place_id, author, trim(review_title), trim(review_body), experience_rating, date_visited, 'pending')
  returning id into new_review_id;

  select id into criterion_id from public.rating_criteria
  where slug = 'overall' and category_id is null and is_active;
  if criterion_id is null then
    raise exception using errcode = 'P0001', message = 'overall_rating_criterion_missing';
  end if;
  insert into public.review_ratings (review_id, criterion_id, rating)
  values (new_review_id, criterion_id, experience_rating);

  for criterion in
    select key, value from jsonb_each(criteria)
  loop
    if criterion.key = 'overall' then continue; end if;
    if (criterion.value #>> '{}') is null or (criterion.value #>> '{}') !~ '^[1-5]$' then
      raise exception using errcode = '22023', message = 'rating_values_must_be_between_1_and_5';
    end if;
    select id into criterion_id from public.rating_criteria
    where slug = criterion.key and category_id is null and is_active;
    if criterion_id is null then
      raise exception using errcode = '22023', message = 'unknown_rating_criterion';
    end if;
    insert into public.review_ratings (review_id, criterion_id, rating)
    values (new_review_id, criterion_id, (criterion.value #>> '{}')::smallint);
  end loop;

  return new_review_id;
end;
$$;

create function public.set_user_role(target_user_id uuid, target_role text, enable_role boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.current_user_has_role('administrator') then
    raise exception using errcode = '42501', message = 'administrator_role_required';
  end if;
  if target_role not in ('registered_user', 'moderator', 'administrator') then
    raise exception using errcode = '22023', message = 'unsupported_platform_role';
  end if;
  if target_user_id = auth.uid() and target_role = 'administrator' and not enable_role then
    raise exception using errcode = '22023', message = 'cannot_remove_own_administrator_role';
  end if;

  if enable_role then
    insert into public.user_roles (user_id, role, assigned_by)
    values (target_user_id, target_role, auth.uid())
    on conflict (user_id, role) do nothing;
  else
    delete from public.user_roles where user_id = target_user_id and role = target_role;
  end if;
end;
$$;

revoke all on function public.submit_review(uuid, text, text, smallint, date, jsonb) from public, anon;
revoke all on function public.set_user_role(uuid, text, boolean) from public, anon;
grant execute on function public.submit_review(uuid, text, text, smallint, date, jsonb) to authenticated;
grant execute on function public.set_user_role(uuid, text, boolean) to authenticated;

create trigger profiles_touch_updated_at before update on public.profiles
  for each row execute function public.touch_updated_at();
create trigger places_touch_updated_at before update on public.places
  for each row execute function public.touch_updated_at();
create trigger place_addresses_touch_updated_at before update on public.place_addresses
  for each row execute function public.touch_updated_at();
create trigger reviews_touch_updated_at before update on public.reviews
  for each row execute function public.touch_updated_at();
create trigger reviews_protect_update before update on public.reviews
  for each row execute function public.protect_review_update();
create trigger reviews_rate_limit before insert on public.reviews
  for each row execute function public.enforce_write_rate_limit('review.submit', '5', '1 day');
create trigger reviews_moderation_side_effects after update of status on public.reviews
  for each row when (old.status is distinct from new.status)
  execute function public.after_review_moderation();
create trigger reviews_sync_overall_rating after update of overall_rating on public.reviews
  for each row when (old.overall_rating is distinct from new.overall_rating)
  execute function public.sync_review_overall_rating();

create trigger reports_rate_limit before insert on public.reports
  for each row execute function public.enforce_write_rate_limit('report.create', '10', '1 day');
create trigger reports_open_case after insert on public.reports
  for each row execute function public.open_moderation_case_for_report();
create trigger review_votes_rate_limit before insert on public.review_votes
  for each row execute function public.enforce_write_rate_limit('review.vote', '100', '1 day');
create trigger review_votes_validate before insert on public.review_votes
  for each row execute function public.check_review_vote();
create trigger review_ratings_validate before insert or update on public.review_ratings
  for each row execute function public.validate_review_rating_criterion();
create trigger review_votes_count_insert after insert on public.review_votes
  for each row execute function public.update_review_helpful_count();
create trigger review_votes_count_delete after delete on public.review_votes
  for each row execute function public.update_review_helpful_count();
create trigger comments_rate_limit before insert on public.comments
  for each row execute function public.enforce_write_rate_limit('comment.create', '20', '1 day');
create trigger comments_validate_parent before insert or update of parent_id, review_id on public.comments
  for each row execute function public.check_comment_parent();
create trigger place_corrections_rate_limit before insert on public.place_correction_requests
  for each row execute function public.enforce_write_rate_limit('place.correction', '5', '1 day');
create trigger place_corrections_apply after update of status on public.place_correction_requests
  for each row when (old.status is distinct from new.status)
  execute function public.apply_accepted_place_correction();

create trigger audit_user_roles after insert or update or delete on public.user_roles
  for each row execute function public.log_audit_change();
create trigger audit_places after insert or update or delete on public.places
  for each row execute function public.log_audit_change();
create trigger audit_reviews after insert or update or delete on public.reviews
  for each row execute function public.log_audit_change();
create trigger audit_moderation_cases after insert or update or delete on public.moderation_cases
  for each row execute function public.log_audit_change();
create trigger audit_place_corrections after insert or update or delete on public.place_correction_requests
  for each row execute function public.log_audit_change();

alter table public.roles enable row level security;
alter table public.permissions enable row level security;
alter table public.role_permissions enable row level security;
alter table public.profiles enable row level security;
alter table public.user_roles enable row level security;
alter table public.place_categories enable row level security;
alter table public.places enable row level security;
alter table public.place_addresses enable row level security;
alter table public.place_contacts enable row level security;
alter table public.rating_criteria enable row level security;
alter table public.reviews enable row level security;
alter table public.review_ratings enable row level security;
alter table public.review_media enable row level security;
alter table public.review_votes enable row level security;
alter table public.comments enable row level security;
alter table public.saved_places enable row level security;
alter table public.collections enable row level security;
alter table public.collection_items enable row level security;
alter table public.reports enable row level security;
alter table public.moderation_cases enable row level security;
alter table public.notifications enable row level security;
alter table public.notification_preferences enable row level security;
alter table public.contribution_events enable row level security;
alter table public.achievements enable row level security;
alter table public.user_achievements enable row level security;
alter table public.place_correction_requests enable row level security;
alter table public.place_verification_history enable row level security;
alter table public.audit_logs enable row level security;
alter table public.security_events enable row level security;

revoke all on all tables in schema public from anon, authenticated;
grant usage on schema public to anon, authenticated;
grant select on public.place_categories, public.places, public.place_addresses, public.place_contacts,
  public.rating_criteria, public.reviews, public.review_ratings, public.review_media, public.comments,
  public.achievements, public.contribution_events, public.user_achievements to anon, authenticated;
grant insert, update, delete on public.place_categories, public.places, public.place_addresses,
  public.place_contacts, public.rating_criteria to authenticated;
grant update, delete on public.reviews to authenticated;
grant select on public.profiles to anon, authenticated;
grant update on public.profiles to authenticated;
grant select on public.user_roles to authenticated;
grant insert, delete on public.review_votes to authenticated;
grant select, insert, delete on public.saved_places to authenticated;
grant select, insert, update, delete on public.collections, public.collection_items to authenticated;
grant select, insert on public.reports to authenticated;
grant select, update on public.moderation_cases to authenticated;
grant select on public.notifications to authenticated;
grant update (read_at) on public.notifications to authenticated;
grant select, insert, update on public.notification_preferences to authenticated;
grant select, insert, update, delete on public.review_media to authenticated;
grant insert, update, delete on public.comments to authenticated;
grant select, insert, update on public.place_correction_requests to authenticated;
grant select on public.place_verification_history to authenticated;
grant select on public.audit_logs, public.security_events, public.roles, public.permissions, public.role_permissions to authenticated;
grant usage, select on sequence public.audit_logs_id_seq, public.security_events_id_seq to authenticated;

create policy "Active categories are public"
  on public.place_categories for select to anon, authenticated using (is_active or public.current_user_has_role('administrator'));
create policy "Published places are public"
  on public.places for select to anon, authenticated
  using (status = 'published' or public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));
create policy "Administrators manage places"
  on public.places for all to authenticated
  using (public.current_user_has_role('administrator'))
  with check (public.current_user_has_role('administrator'));
create policy "Published place addresses are public"
  on public.place_addresses for select to anon, authenticated
  using (exists (select 1 from public.places p where p.id = place_id and p.status = 'published')
    or public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));
create policy "Administrators manage place addresses"
  on public.place_addresses for all to authenticated
  using (public.current_user_has_role('administrator'))
  with check (public.current_user_has_role('administrator'));
create policy "Public contacts on published places are visible"
  on public.place_contacts for select to anon, authenticated
  using (is_public and exists (select 1 from public.places p where p.id = place_id and p.status = 'published')
    or public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));
create policy "Administrators manage place contacts"
  on public.place_contacts for all to authenticated
  using (public.current_user_has_role('administrator'))
  with check (public.current_user_has_role('administrator'));
create policy "Active rating criteria are public"
  on public.rating_criteria for select to anon, authenticated
  using (is_active or public.current_user_has_role('administrator'));
create policy "Administrators manage categories"
  on public.place_categories for all to authenticated
  using (public.current_user_has_role('administrator'))
  with check (public.current_user_has_role('administrator'));
create policy "Administrators manage rating criteria"
  on public.rating_criteria for all to authenticated
  using (public.current_user_has_role('administrator'))
  with check (public.current_user_has_role('administrator'));

create policy "Public profiles and own profile are visible"
  on public.profiles for select to anon, authenticated
  using (is_public or id = (select auth.uid())
    or public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));
create policy "Users update only their own profile"
  on public.profiles for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

create policy "Users and administrators can view assigned roles"
  on public.user_roles for select to authenticated
  using (user_id = (select auth.uid()) or public.current_user_has_role('administrator'));

create policy "Published reviews and permitted owners are visible"
  on public.reviews for select to anon, authenticated
  using (status = 'published' or author_id = (select auth.uid())
    or public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));
create policy "Authors edit their own reviews"
  on public.reviews for update to authenticated
  using (author_id = (select auth.uid()))
  with check (author_id = (select auth.uid()));
create policy "Moderators and administrators moderate reviews"
  on public.reviews for update to authenticated
  using (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'))
  with check (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));
create policy "Authors delete only pending reviews"
  on public.reviews for delete to authenticated
  using (author_id = (select auth.uid()) and status = 'pending');
create policy "Moderators and administrators remove reviews"
  on public.reviews for delete to authenticated
  using (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));

create policy "Review ratings follow review visibility"
  on public.review_ratings for select to anon, authenticated
  using (exists (
    select 1 from public.reviews r where r.id = review_id
      and (r.status = 'published' or r.author_id = (select auth.uid())
        or public.current_user_has_role('moderator') or public.current_user_has_role('administrator'))
  ));
create policy "Review media follows review visibility"
  on public.review_media for select to anon, authenticated
  using (status = 'published' and exists (select 1 from public.reviews r where r.id = review_id and r.status = 'published')
    or uploaded_by = (select auth.uid())
    or public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));
create policy "Authors attach media to their own reviews"
  on public.review_media for insert to authenticated
  with check (uploaded_by = (select auth.uid()) and exists (
    select 1 from public.reviews r where r.id = review_id and r.author_id = (select auth.uid()) and r.status = 'pending'
  ));
create policy "Authors remove media from pending reviews"
  on public.review_media for delete to authenticated
  using (uploaded_by = (select auth.uid()) and exists (
    select 1 from public.reviews r where r.id = review_id and r.author_id = (select auth.uid()) and r.status = 'pending'
  ));
create policy "Moderators manage review media"
  on public.review_media for all to authenticated
  using (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'))
  with check (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));

create policy "Users vote only as themselves"
  on public.review_votes for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy "Users remove only their own votes"
  on public.review_votes for delete to authenticated
  using (user_id = (select auth.uid()));

create policy "Published comments are public"
  on public.comments for select to anon, authenticated
  using (status = 'published' or author_id = (select auth.uid())
    or public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));
create policy "Verified users submit comments for moderation"
  on public.comments for insert to authenticated
  with check (author_id = (select auth.uid()) and status = 'pending' and public.user_email_is_verified()
    and exists (select 1 from public.reviews r where r.id = review_id and r.status = 'published'));
create policy "Authors edit pending comments"
  on public.comments for update to authenticated
  using (author_id = (select auth.uid()) and status = 'pending')
  with check (author_id = (select auth.uid()) and status = 'pending');
create policy "Authors delete pending comments"
  on public.comments for delete to authenticated
  using (author_id = (select auth.uid()) and status = 'pending');
create policy "Moderators manage comments"
  on public.comments for all to authenticated
  using (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'))
  with check (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));

create policy "Users manage their saved places"
  on public.saved_places for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));
create policy "Users manage their collections"
  on public.collections for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));
create policy "Users manage items in their collections"
  on public.collection_items for all to authenticated
  using (exists (select 1 from public.collections c where c.id = collection_id and c.user_id = (select auth.uid())))
  with check (exists (select 1 from public.collections c where c.id = collection_id and c.user_id = (select auth.uid())));

create policy "Users create reports as themselves"
  on public.reports for insert to authenticated
  with check (reporter_id = (select auth.uid()) and public.user_email_is_verified());
create policy "Reporters see own reports"
  on public.reports for select to authenticated
  using (reporter_id = (select auth.uid()));
create policy "Moderators review reports"
  on public.reports for select to authenticated
  using (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));

create policy "Moderators access moderation cases"
  on public.moderation_cases for select to authenticated
  using (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));
create policy "Moderators update moderation cases"
  on public.moderation_cases for update to authenticated
  using (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'))
  with check (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));

create policy "Users read their notifications"
  on public.notifications for select to authenticated using (user_id = (select auth.uid()));
create policy "Users mark their notifications read"
  on public.notifications for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));
create policy "Users manage their notification preferences"
  on public.notification_preferences for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

create policy "Public contributions for public profiles"
  on public.contribution_events for select to anon, authenticated
  using (user_id = (select auth.uid()) or (
    event_type = 'review_published'
    and exists (select 1 from public.profiles p where p.id = user_id and p.is_public)
    and exists (select 1 from public.reviews r where r.id = review_id and r.status = 'published')
  ));
create policy "Achievements are public"
  on public.achievements for select to anon, authenticated using (true);
create policy "Public achievements for public profiles"
  on public.user_achievements for select to anon, authenticated
  using (user_id = (select auth.uid()) or exists (
    select 1 from public.profiles p where p.id = user_id and p.is_public
  ));

create policy "Verified users submit place corrections"
  on public.place_correction_requests for insert to authenticated
  with check (requester_id = (select auth.uid()) and status = 'pending' and public.user_email_is_verified());
create policy "Requesters read their corrections"
  on public.place_correction_requests for select to authenticated
  using (requester_id = (select auth.uid()));
create policy "Moderators review corrections"
  on public.place_correction_requests for select to authenticated
  using (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));
create policy "Moderators update corrections"
  on public.place_correction_requests for update to authenticated
  using (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'))
  with check (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));
create policy "Moderators read verification history"
  on public.place_verification_history for select to authenticated
  using (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));

create policy "Administrators read audit logs"
  on public.audit_logs for select to authenticated using (public.current_user_has_role('administrator'));
create policy "Administrators read security events"
  on public.security_events for select to authenticated using (public.current_user_has_role('administrator'));
create policy "Administrators read roles"
  on public.roles for select to authenticated using (public.current_user_has_role('administrator'));
create policy "Administrators read permissions"
  on public.permissions for select to authenticated using (public.current_user_has_role('administrator'));
create policy "Administrators read role permissions"
  on public.role_permissions for select to authenticated using (public.current_user_has_role('administrator'));

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('review-media', 'review-media', false, 8388608, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

create policy "Verified authors upload media only to their own reviews"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'review-media'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and (storage.foldername(name))[2] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and public.user_email_is_verified()
    and exists (
      select 1 from public.reviews r
      where r.id = ((storage.foldername(name))[2])::uuid
        and r.author_id = (select auth.uid())
        and r.status = 'pending'
    )
  );
create policy "Published review media is readable"
  on storage.objects for select to anon, authenticated
  using (
    bucket_id = 'review-media'
    and exists (
      select 1 from public.review_media m
      join public.reviews r on r.id = m.review_id
      where m.object_path = name and m.status = 'published' and r.status = 'published'
    )
    or bucket_id = 'review-media'
      and (storage.foldername(name))[1] = (select auth.uid())::text
  );
create policy "Authors delete their pending review media"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'review-media'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and exists (
      select 1 from public.reviews r
      where r.id = ((storage.foldername(name))[2])::uuid
        and r.author_id = (select auth.uid())
        and r.status = 'pending'
    )
  );
create policy "Moderators manage review media objects"
  on storage.objects for all to authenticated
  using (bucket_id = 'review-media' and (public.current_user_has_role('moderator') or public.current_user_has_role('administrator')))
  with check (bucket_id = 'review-media' and (public.current_user_has_role('moderator') or public.current_user_has_role('administrator')));
