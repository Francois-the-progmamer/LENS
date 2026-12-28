-- Dedicated place-management staff role.
-- Staff can create/publish place records but do not receive moderation permissions.

alter table public.roles drop constraint if exists roles_role_check;
alter table public.roles add constraint roles_role_check
  check (role in ('registered_user', 'staff', 'moderator', 'administrator'));

insert into public.roles (role, display_name)
values ('staff', 'Place management staff')
on conflict (role) do update set display_name = excluded.display_name;

create or replace function public.set_user_role(target_user_id uuid, target_role text, enable_role boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.current_user_has_role('administrator') then
    raise exception using errcode = '42501', message = 'administrator_role_required';
  end if;
  if char_length(btrim(coalesce(current_setting('lens.role_change_reason', true), ''))) < 10 then
    raise exception using errcode = '42501', message = 'administrative_reason_required';
  end if;
  if target_role not in ('registered_user', 'staff', 'moderator', 'administrator') then
    raise exception using errcode = '22023', message = 'unsupported_platform_role';
  end if;
  if target_user_id = auth.uid() and target_role = 'administrator' and not enable_role then
    raise exception using errcode = '22023', message = 'cannot_remove_own_administrator_role';
  end if;
  if enable_role then
    if target_role = 'staff' then
      delete from public.user_roles where user_id = target_user_id and role = 'moderator';
    elsif target_role = 'moderator' then
      delete from public.user_roles where user_id = target_user_id and role = 'staff';
    end if;
    insert into public.user_roles (user_id, role, assigned_by)
    values (target_user_id, target_role, auth.uid())
    on conflict (user_id, role) do nothing;
  else
    delete from public.user_roles where user_id = target_user_id and role = target_role;
  end if;
end;
$$;

-- The RPC is SECURITY DEFINER; enforce the staff review prohibition at table level too.
create or replace function private.prevent_staff_review_creation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.current_user_has_role('staff') then
    raise exception using errcode = '42501', message = 'place_management_staff_cannot_create_reviews';
  end if;
  return new;
end;
$$;

revoke all on function private.prevent_staff_review_creation() from public, anon, authenticated;
drop trigger if exists reviews_block_place_staff_insert on public.reviews;
create trigger reviews_block_place_staff_insert
  before insert on public.reviews
  for each row execute function private.prevent_staff_review_creation();

-- Staff may manage places, but must never modify or delete reviews.
create or replace function private.prevent_staff_review_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.current_user_has_role('staff') then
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

drop trigger if exists reviews_block_place_staff_update on public.reviews;
create trigger reviews_block_place_staff_update
  before update on public.reviews
  for each row execute function private.prevent_staff_review_mutation();

drop trigger if exists reviews_block_place_staff_delete on public.reviews;
create trigger reviews_block_place_staff_delete
  before delete on public.reviews
  for each row execute function private.prevent_staff_review_mutation();
-- Staff are not public contributors, even when their account retains registered_user.
create or replace function private.prevent_staff_public_place_submission()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.current_user_has_role('staff') then
    raise exception using errcode = '42501', message = 'place_management_staff_cannot_submit_public_place_contributions';
  end if;
  return new;
end;
$$;

revoke all on function private.prevent_staff_public_place_submission() from public, anon, authenticated;
drop trigger if exists place_suggestions_block_place_staff_insert on public.place_suggestions;
create trigger place_suggestions_block_place_staff_insert
  before insert on public.place_suggestions
  for each row execute function private.prevent_staff_public_place_submission();
