alter table public.reports
  drop constraint reports_reason_check,
  add constraint reports_reason_check check (reason in (
    'misleading', 'harassment', 'conflict_of_interest', 'privacy', 'spam',
    'safety', 'fake_or_suspicious', 'personal_information', 'impersonation',
    'irrelevant', 'misleading_photograph', 'other'
  )),
  add column evidence_url text check (evidence_url is null or evidence_url ~ '^https://'),
  add column additional_information text check (
    additional_information is null or char_length(additional_information) <= 1200
  ),
  add column additional_information_at timestamptz;

alter table public.moderation_cases
  drop constraint moderation_cases_status_check,
  add constraint moderation_cases_status_check
    check (status in ('open', 'in_review', 'awaiting_information', 'resolved', 'dismissed'));

alter table public.audit_logs add column reason text;

create table public.moderation_actions (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid references auth.users(id) on delete set null,
  subject_user_id uuid references auth.users(id) on delete set null,
  action text not null check (action in (
    'publish_review', 'remove_review', 'restore_review', 'moderate_comment',
    'resolve_report', 'dismiss_report', 'request_information', 'accept_listing',
    'reject_listing', 'warn_user', 'restrict_user', 'resolve_appeal', 'update_setting',
    'grant_role', 'revoke_role', 'manage_category', 'manage_rating_criterion', 'update_place',
    'report_followup', 'manage_guidelines', 'restore_comment'
  )),
  target_type text not null check (target_type in (
    'review', 'comment', 'report', 'place_suggestion', 'place_correction',
    'account', 'restriction', 'appeal', 'setting', 'role', 'category',
    'rating_criterion', 'place', 'policy'
  )),
  target_id text,
  violation text,
  reason text not null check (char_length(btrim(reason)) between 10 and 1200),
  details jsonb not null default '{}'::jsonb check (jsonb_typeof(details) = 'object'),
  created_at timestamptz not null default now()
);
create index moderation_actions_target_idx
  on public.moderation_actions(target_type, target_id, created_at desc);
create index moderation_actions_actor_idx
  on public.moderation_actions(actor_id, created_at desc);

create table public.user_restrictions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  action_id uuid not null unique references public.moderation_actions(id) on delete restrict,
  restriction_type text not null check (restriction_type in ('temporary', 'permanent')),
  starts_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid references auth.users(id) on delete set null,
  check ((restriction_type = 'temporary' and expires_at is not null)
    or (restriction_type = 'permanent' and expires_at is null))
);
create index user_restrictions_active_idx
  on public.user_restrictions(user_id, starts_at, expires_at) where revoked_at is null;

create table public.moderation_appeals (
  id uuid primary key default gen_random_uuid(),
  action_id uuid not null references public.moderation_actions(id) on delete restrict,
  appellant_id uuid not null references auth.users(id) on delete cascade,
  appeal_reason text not null check (char_length(btrim(appeal_reason)) between 20 and 2000),
  evidence_url text check (evidence_url is null or evidence_url ~ '^https://'),
  status text not null default 'pending' check (status in ('pending', 'accepted', 'rejected')),
  decision_note text check (decision_note is null or char_length(decision_note) <= 1200),
  decided_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
create unique index moderation_appeals_one_pending_idx
  on public.moderation_appeals(action_id, appellant_id) where status = 'pending';
create index moderation_appeals_queue_idx on public.moderation_appeals(status, created_at);

create table public.platform_settings (
  setting_key text primary key check (setting_key in (
    'review_submissions_enabled', 'reports_enabled', 'moderation_response_target_hours'
  )),
  setting_value jsonb not null,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);
insert into public.platform_settings(setting_key, setting_value) values
  ('review_submissions_enabled', 'true'::jsonb),
  ('reports_enabled', 'true'::jsonb),
  ('moderation_response_target_hours', '72'::jsonb)
on conflict (setting_key) do nothing;

create table public.community_guidelines (
  id boolean primary key default true check (id),
  body text not null check (char_length(btrim(body)) between 100 and 15000),
  version integer not null default 1 check (version > 0),
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);
insert into public.community_guidelines(id, body, version) values (
  true,
  'Share honest, first-hand experiences and be clear about what you personally observed.' || E'\n\n' ||
  'Be specific and useful. Respect privacy: do not publish personal contact details or identifying information about private individuals.' || E'\n\n' ||
  'Disagreement and critical feedback are welcome. Harassment, threats, hate, discrimination, intimidation, spam, impersonation and deliberately misleading content are not.' || E'\n\n' ||
  'Do not buy or sell reviews, coordinate rating campaigns, impersonate others or conceal material conflicts of interest. A business or institutional affiliation never grants review, rating, ranking or moderation control.' || E'\n\n' ||
  'A negative rating, critical opinion, disagreement, embarrassment or reputational impact is not a policy violation and is never sufficient grounds to remove a review.' || E'\n\n' ||
  'Reports are assessed against these published rules and supporting evidence. Moderators may request more information, dismiss unsupported reports, or remove content only for a documented violation. Members may appeal moderation actions through the LENS appeals process.',
  1
) on conflict (id) do nothing;

create table public.community_guideline_history (
  id bigint generated always as identity primary key,
  version integer not null unique,
  body text not null,
  changed_by uuid references auth.users(id) on delete set null,
  reason text not null,
  created_at timestamptz not null default now()
);
insert into public.community_guideline_history(version, body, reason)
select version, body, 'Initial published community guideline version.'
from public.community_guidelines
on conflict (version) do nothing;

alter table public.moderation_actions enable row level security;
alter table public.user_restrictions enable row level security;
alter table public.moderation_appeals enable row level security;
alter table public.platform_settings enable row level security;
alter table public.community_guidelines enable row level security;
alter table public.community_guideline_history enable row level security;

grant select on public.moderation_actions, public.user_restrictions,
  public.moderation_appeals, public.platform_settings to authenticated;
grant select on public.community_guidelines to anon, authenticated;
grant select on public.community_guideline_history to authenticated;

create policy "Staff can inspect moderation action history"
  on public.moderation_actions for select to authenticated
  using (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));
create policy "Staff can inspect account restrictions"
  on public.user_restrictions for select to authenticated
  using (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));
create policy "Appellants and staff can inspect appeals"
  on public.moderation_appeals for select to authenticated
  using (appellant_id = (select auth.uid())
    or public.current_user_has_role('moderator') or public.current_user_has_role('administrator'));
create policy "Administrators can inspect platform settings"
  on public.platform_settings for select to authenticated
  using (public.current_user_has_role('administrator'));
create policy "Current community guidelines are public"
  on public.community_guidelines for select to anon, authenticated using (true);
create policy "Administrators can inspect guideline history"
  on public.community_guideline_history for select to authenticated
  using (public.current_user_has_role('administrator'));

create function public.reject_immutable_audit_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception using errcode = '42501', message = 'audit_records_are_immutable';
end;
$$;
create trigger audit_logs_immutable
  before update or delete on public.audit_logs
  for each row execute function public.reject_immutable_audit_change();
create trigger moderation_actions_immutable
  before update or delete on public.moderation_actions
  for each row execute function public.reject_immutable_audit_change();
create trigger community_guideline_history_immutable
  before update or delete on public.community_guideline_history
  for each row execute function public.reject_immutable_audit_change();

create or replace function public.log_audit_change()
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
    new_data ->> 'id', old_data ->> 'id',
    new_data ->> 'user_id', old_data ->> 'user_id',
    new_data ->> 'place_id', old_data ->> 'place_id'
  );
  insert into public.audit_logs (actor_id, action, entity_type, entity_id, changed_fields, reason)
  values (
    auth.uid(), lower(tg_op), tg_table_name, entity_key, changed,
    nullif(current_setting('lens.audit_reason', true), '')
  );
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

create function public.user_has_active_restriction(target_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.user_restrictions restriction
    where restriction.user_id = target_user_id
      and restriction.revoked_at is null
      and restriction.starts_at <= now()
      and (restriction.expires_at is null or restriction.expires_at > now())
  );
$$;

create function public.guard_restricted_contribution()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is not null and public.user_has_active_restriction(auth.uid()) then
    raise exception using errcode = '42501', message = 'account_temporarily_restricted';
  end if;
  if tg_table_name = 'reports' and exists (
    select 1 from public.platform_settings
    where setting_key = 'reports_enabled' and setting_value = 'false'::jsonb
  ) then
    raise exception using errcode = '55000', message = 'reporting_temporarily_disabled';
  end if;
  if tg_table_name = 'reviews' and exists (
    select 1 from public.platform_settings
    where setting_key = 'review_submissions_enabled' and setting_value = 'false'::jsonb
  ) then
    raise exception using errcode = '55000', message = 'review_submissions_temporarily_disabled';
  end if;
  return new;
end;
$$;
create trigger reports_restriction_guard before insert on public.reports
  for each row execute function public.guard_restricted_contribution();
create trigger reviews_restriction_guard before insert on public.reviews
  for each row execute function public.guard_restricted_contribution();
create trigger comments_restriction_guard before insert on public.comments
  for each row execute function public.guard_restricted_contribution();
create trigger corrections_restriction_guard before insert on public.place_correction_requests
  for each row execute function public.guard_restricted_contribution();
create trigger suggestions_restriction_guard before insert on public.place_suggestions
  for each row execute function public.guard_restricted_contribution();

create function public.guard_review_removal()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'))
    and new.status is distinct from old.status
    and new.status in ('hidden', 'rejected')
    and (
      current_setting('lens.moderation_decision', true) <> 'on'
      or coalesce(current_setting('lens.moderation_violation', true), '') not in (
        'harassment', 'spam', 'privacy', 'impersonation', 'misleading_content',
        'conflict_of_interest', 'irrelevant', 'other_policy_violation'
      )
      or char_length(btrim(coalesce(new.moderation_note, ''))) < 10
    ) then
    raise exception using errcode = '42501', message = 'content_removal_requires_documented_policy_violation';
  end if;
  return new;
end;
$$;
create trigger reviews_moderation_guard before update of status on public.reviews
  for each row execute function public.guard_review_removal();

create function public.guard_comment_removal()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (public.current_user_has_role('moderator') or public.current_user_has_role('administrator'))
    and new.status is distinct from old.status
    and new.status in ('hidden', 'removed')
    and current_setting('lens.moderation_decision', true) is distinct from 'on' then
    raise exception using errcode = '42501', message = 'comment_removal_requires_documented_decision';
  end if;
  return new;
end;
$$;
create trigger comments_moderation_guard before update of status on public.comments
  for each row execute function public.guard_comment_removal();

create function public.decide_comment(
  target_comment_id uuid,
  decision text,
  decision_reason text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_author_id uuid;
  new_action_id uuid;
begin
  if not (public.current_user_has_role('moderator') or public.current_user_has_role('administrator')) then
    raise exception using errcode = '42501', message = 'moderator_role_required';
  end if;
  if decision not in ('publish', 'remove')
    or char_length(btrim(coalesce(decision_reason, ''))) < 10 then
    raise exception using errcode = '22023', message = 'valid_comment_decision_required';
  end if;
  select author_id into target_author_id from public.comments
  where id = target_comment_id for update;
  if not found then raise exception using errcode = 'P0002', message = 'comment_not_found'; end if;
  perform set_config('lens.moderation_decision', 'on', true);
  perform set_config('lens.audit_reason', btrim(decision_reason), true);
  update public.comments set status = case decision when 'publish' then 'published' else 'removed' end,
    moderated_by = auth.uid()
  where id = target_comment_id;
  insert into public.moderation_actions(
    actor_id, subject_user_id, action, target_type, target_id, reason, details
  ) values (
    auth.uid(), target_author_id, 'moderate_comment', 'comment',
    target_comment_id::text, btrim(decision_reason), jsonb_build_object('decision', decision)
  ) returning id into new_action_id;
  return new_action_id;
end;
$$;

create function public.record_review_decision(
  target_review_id uuid,
  decision text,
  policy_violation text,
  decision_reason text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_review public.reviews%rowtype;
  resulting_status text;
  action_id uuid;
begin
  if not (public.current_user_has_role('moderator') or public.current_user_has_role('administrator')) then
    raise exception using errcode = '42501', message = 'moderator_role_required';
  end if;
  if decision not in ('publish', 'remove', 'restore') then
    raise exception using errcode = '22023', message = 'unsupported_review_decision';
  end if;
  if char_length(btrim(coalesce(decision_reason, ''))) < 10 then
    raise exception using errcode = '22023', message = 'moderation_reason_required';
  end if;
  if decision = 'remove' and (
    policy_violation is null or policy_violation not in (
      'harassment', 'spam', 'privacy', 'impersonation', 'misleading_content',
      'conflict_of_interest', 'irrelevant', 'other_policy_violation'
    )
  ) then
    raise exception using errcode = '22023', message = 'content_removal_requires_policy_violation';
  end if;
  select * into target_review from public.reviews where id = target_review_id for update;
  if not found then raise exception using errcode = 'P0002', message = 'review_not_found'; end if;
  resulting_status := case
    when decision = 'publish' or decision = 'restore' then 'published'
    when target_review.status = 'published' then 'hidden'
    else 'rejected'
  end;
  perform set_config('lens.moderation_decision', 'on', true);
  perform set_config('lens.moderation_violation', coalesce(policy_violation, ''), true);
  perform set_config('lens.audit_reason', btrim(decision_reason), true);
  update public.reviews
  set status = resulting_status, moderation_note = btrim(decision_reason)
  where id = target_review_id;
  insert into public.moderation_actions(
    actor_id, subject_user_id, action, target_type, target_id, violation, reason
  ) values (
    auth.uid(), target_review.author_id,
    case decision when 'publish' then 'publish_review' when 'restore' then 'restore_review' else 'remove_review' end,
    'review', target_review_id::text, case when decision = 'remove' then policy_violation else null end,
    btrim(decision_reason)
  ) returning id into action_id;
  return action_id;
end;
$$;

create function public.decide_moderation_case(
  target_case_id uuid,
  decision text,
  decision_reason text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_report_id uuid;
  reporter_id uuid;
  action_name text;
begin
  if not (public.current_user_has_role('moderator') or public.current_user_has_role('administrator')) then
    raise exception using errcode = '42501', message = 'moderator_role_required';
  end if;
  if decision not in ('resolve', 'dismiss', 'request_information') then
    raise exception using errcode = '22023', message = 'unsupported_case_decision';
  end if;
  if char_length(btrim(coalesce(decision_reason, ''))) < 10 then
    raise exception using errcode = '22023', message = 'moderation_reason_required';
  end if;
  select moderation_case.report_id, report.reporter_id
    into target_report_id, reporter_id
  from public.moderation_cases moderation_case
  join public.reports report on report.id = moderation_case.report_id
  where moderation_case.id = target_case_id
    and moderation_case.status in ('open', 'in_review', 'awaiting_information')
  for update of moderation_case;
  if not found then raise exception using errcode = 'P0002', message = 'open_moderation_case_not_found'; end if;

  perform set_config('lens.audit_reason', btrim(decision_reason), true);
  update public.moderation_cases set
    status = case decision
      when 'resolve' then 'resolved'
      when 'dismiss' then 'dismissed'
      else 'awaiting_information'
    end,
    resolution = btrim(decision_reason),
    resolved_at = case when decision in ('resolve', 'dismiss') then now() else null end
  where id = target_case_id;

  action_name := case decision
    when 'resolve' then 'resolve_report'
    when 'dismiss' then 'dismiss_report'
    else 'request_information'
  end;
  insert into public.moderation_actions(actor_id, action, target_type, target_id, reason)
  values (auth.uid(), action_name, 'report', target_report_id::text, btrim(decision_reason));
  insert into public.notifications(user_id, kind, title, body, target_path, related_id)
  values (
    reporter_id, 'security',
    case when decision = 'request_information' then 'More information is requested' else 'Your report was reviewed' end,
    left(btrim(decision_reason), 500), '/appeals', target_report_id
  );
end;
$$;

create function public.respond_to_report(target_report_id uuid, response_text text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or char_length(btrim(coalesce(response_text, ''))) not between 10 and 1200 then
    raise exception using errcode = '22023', message = 'valid_report_information_required';
  end if;
  update public.reports report set
    additional_information = btrim(response_text),
    additional_information_at = now()
  where report.id = target_report_id
    and report.reporter_id = auth.uid()
    and exists (
      select 1 from public.moderation_cases moderation_case
      where moderation_case.report_id = report.id
        and moderation_case.status = 'awaiting_information'
    );
  if not found then raise exception using errcode = '42501', message = 'report_information_not_requested'; end if;
  update public.moderation_cases set status = 'in_review'
  where report_id = target_report_id and status = 'awaiting_information';
  insert into public.moderation_actions(actor_id, subject_user_id, action, target_type, target_id, reason)
  values (auth.uid(), auth.uid(), 'report_followup', 'report', target_report_id::text, btrim(response_text));
end;
$$;

create function public.issue_account_action(
  target_user_id uuid,
  action_type text,
  action_reason text,
  restriction_hours integer default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_action_id uuid;
  new_restriction_id uuid;
begin
  if not (public.current_user_has_role('moderator') or public.current_user_has_role('administrator')) then
    raise exception using errcode = '42501', message = 'moderator_role_required';
  end if;
  if target_user_id is null or target_user_id = auth.uid()
    or action_type not in ('warn_user', 'restrict_user') then
    raise exception using errcode = '22023', message = 'invalid_account_action';
  end if;
  if char_length(btrim(coalesce(action_reason, ''))) < 10 then
    raise exception using errcode = '22023', message = 'moderation_reason_required';
  end if;
  if action_type = 'restrict_user' and restriction_hours is not null
    and restriction_hours not between 1 and 8760 then
    raise exception using errcode = '22023', message = 'restriction_duration_out_of_range';
  end if;
  insert into public.moderation_actions(
    actor_id, subject_user_id, action, target_type, target_id, reason, details
  ) values (
    auth.uid(), target_user_id, action_type,
    case when action_type = 'warn_user' then 'account' else 'restriction' end,
    target_user_id::text, btrim(action_reason),
    jsonb_build_object('restriction_hours', restriction_hours)
  ) returning id into new_action_id;

  if action_type = 'restrict_user' then
    insert into public.user_restrictions(user_id, action_id, restriction_type, expires_at)
    values (
      target_user_id, new_action_id,
      case when restriction_hours is null then 'permanent' else 'temporary' end,
      case when restriction_hours is null then null else now() + make_interval(hours => restriction_hours) end
    ) returning id into new_restriction_id;
  end if;
  insert into public.notifications(user_id, kind, title, body, target_path, related_id)
  values (
    target_user_id, 'security',
    case when action_type = 'warn_user' then 'A moderation warning was issued' else 'An account restriction was issued' end,
    left(btrim(action_reason), 500), '/appeals', new_action_id
  );
  return new_action_id;
end;
$$;

create function public.submit_moderation_appeal(
  target_action_id uuid,
  appeal_text text,
  evidence_link text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  action_row public.moderation_actions%rowtype;
  new_appeal_id uuid;
begin
  if auth.uid() is null or char_length(btrim(coalesce(appeal_text, ''))) not between 20 and 2000 then
    raise exception using errcode = '22023', message = 'appeal_reason_required';
  end if;
  if evidence_link is not null and evidence_link !~ '^https://' then
    raise exception using errcode = '22023', message = 'appeal_evidence_must_use_https';
  end if;
  select * into action_row from public.moderation_actions
  where id = target_action_id and subject_user_id = auth.uid()
    and (
      action in ('remove_review', 'warn_user', 'restrict_user')
      or (
        action = 'moderate_comment'
        and details ->> 'decision' = 'remove'
        and exists (
          select 1 from public.comments comment
          where comment.id::text = moderation_actions.target_id
            and comment.status in ('removed', 'hidden')
        )
      )
    )
  for share;
  if not found then raise exception using errcode = '42501', message = 'appeal_action_not_found'; end if;

  insert into public.moderation_appeals(action_id, appellant_id, appeal_reason, evidence_url)
  values (target_action_id, auth.uid(), btrim(appeal_text), evidence_link)
  returning id into new_appeal_id;
  return new_appeal_id;
end;
$$;

create function public.decide_moderation_appeal(
  target_appeal_id uuid,
  decision text,
  decision_reason text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  appeal_row public.moderation_appeals%rowtype;
  action_row public.moderation_actions%rowtype;
  restriction_id uuid;
begin
  if not (public.current_user_has_role('moderator') or public.current_user_has_role('administrator')) then
    raise exception using errcode = '42501', message = 'moderator_role_required';
  end if;
  if decision not in ('accepted', 'rejected')
    or char_length(btrim(coalesce(decision_reason, ''))) < 10 then
    raise exception using errcode = '22023', message = 'valid_appeal_decision_required';
  end if;
  select * into appeal_row from public.moderation_appeals
  where id = target_appeal_id and status = 'pending' for update;
  if not found then raise exception using errcode = 'P0002', message = 'pending_appeal_not_found'; end if;
  select * into action_row from public.moderation_actions where id = appeal_row.action_id;
  if action_row.actor_id = auth.uid() then
    raise exception using errcode = '42501', message = 'appeal_reviewer_must_be_independent';
  end if;

  perform set_config('lens.audit_reason', btrim(decision_reason), true);
  update public.moderation_appeals set
    status = decision, decision_note = btrim(decision_reason),
    decided_by = auth.uid(), decided_at = now()
  where id = target_appeal_id;

  if decision = 'accepted' and action_row.action = 'restrict_user' then
    select id into restriction_id from public.user_restrictions
    where action_id = action_row.id;
    if restriction_id is not null then
      update public.user_restrictions set revoked_at = now(), revoked_by = auth.uid()
      where id = restriction_id and revoked_at is null;
    end if;
  elsif decision = 'accepted' and action_row.action = 'remove_review' then
    perform public.record_review_decision(
      action_row.target_id::uuid, 'restore', null, btrim(decision_reason)
    );
  elsif decision = 'accepted' and action_row.action = 'moderate_comment'
    and action_row.details ->> 'decision' = 'remove' then
    perform set_config('lens.moderation_decision', 'on', true);
    update public.comments set status = 'published', moderated_by = auth.uid()
    where id = action_row.target_id::uuid and status in ('removed', 'hidden');
    insert into public.moderation_actions(
      actor_id, subject_user_id, action, target_type, target_id, reason
    ) values (
      auth.uid(), appeal_row.appellant_id, 'restore_comment',
      'comment', action_row.target_id, btrim(decision_reason)
    );
  end if;

  insert into public.moderation_actions(
    actor_id, subject_user_id, action, target_type, target_id, reason, details
  ) values (
    auth.uid(), appeal_row.appellant_id, 'resolve_appeal',
    'appeal', target_appeal_id::text, btrim(decision_reason),
    jsonb_build_object('decision', decision, 'related_action_id', appeal_row.action_id)
  );
  insert into public.notifications(user_id, kind, title, body, target_path, related_id)
  values (
    appeal_row.appellant_id, 'security',
    case when decision = 'accepted' then 'Your appeal was accepted' else 'Your appeal was reviewed' end,
    left(btrim(decision_reason), 500), '/appeals', target_appeal_id
  );
end;
$$;

create function public.decide_listing_submission(
  submission_type text,
  submission_id uuid,
  decision text,
  decision_reason text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_name text;
  target_type text;
  action_name text;
begin
  if not (public.current_user_has_role('moderator') or public.current_user_has_role('administrator')) then
    raise exception using errcode = '42501', message = 'moderator_role_required';
  end if;
  if submission_type not in ('place_suggestion', 'place_correction')
    or decision not in ('accepted', 'rejected')
    or char_length(btrim(coalesce(decision_reason, ''))) < 10 then
    raise exception using errcode = '22023', message = 'valid_listing_decision_required';
  end if;
  perform set_config('lens.audit_reason', btrim(decision_reason), true);
  if submission_type = 'place_suggestion' then
    update public.place_suggestions set status = decision, review_note = btrim(decision_reason)
    where id = submission_id and status = 'pending'
    returning candidate_name, requester_id into target_name, target_type;
  else
    update public.place_correction_requests set status = decision, review_note = btrim(decision_reason)
    where id = submission_id and status = 'pending'
    returning place_id::text, requester_id::text into target_name, target_type;
  end if;
  if target_name is null then raise exception using errcode = 'P0002', message = 'pending_listing_submission_not_found'; end if;
  action_name := case when decision = 'accepted' then 'accept_listing' else 'reject_listing' end;
  insert into public.moderation_actions(
    actor_id, subject_user_id, action, target_type, target_id, reason,
    details
  ) values (
    auth.uid(), case when submission_type = 'place_suggestion' then target_type::uuid else target_type::uuid end,
    action_name, submission_type, submission_id::text, btrim(decision_reason),
    jsonb_build_object('listing_label', target_name)
  );
end;
$$;

create function public.set_user_role_with_reason(
  target_user_id uuid,
  target_role text,
  enable_role boolean,
  action_reason text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.current_user_has_role('administrator') then
    raise exception using errcode = '42501', message = 'administrator_role_required';
  end if;
  if char_length(btrim(coalesce(action_reason, ''))) < 10 then
    raise exception using errcode = '22023', message = 'administrative_reason_required';
  end if;
  perform set_config('lens.audit_reason', btrim(action_reason), true);
  perform set_config('lens.role_change_reason', btrim(action_reason), true);
  perform public.set_user_role(target_user_id, target_role, enable_role);
  insert into public.moderation_actions(
    actor_id, subject_user_id, action, target_type, target_id, reason, details
  ) values (
    auth.uid(), target_user_id, case when enable_role then 'grant_role' else 'revoke_role' end,
    'role', target_user_id::text, btrim(action_reason), jsonb_build_object('role', target_role)
  );
end;
$$;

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

create function public.set_platform_setting(
  setting_key text,
  setting_value jsonb,
  action_reason text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.current_user_has_role('administrator') then
    raise exception using errcode = '42501', message = 'administrator_role_required';
  end if;
  if char_length(btrim(coalesce(action_reason, ''))) < 10 then
    raise exception using errcode = '22023', message = 'administrative_reason_required';
  end if;
  if setting_key in ('review_submissions_enabled', 'reports_enabled')
    and jsonb_typeof(setting_value) <> 'boolean' then
    raise exception using errcode = '22023', message = 'setting_value_must_be_boolean';
  end if;
  if setting_key = 'moderation_response_target_hours'
    and (jsonb_typeof(setting_value) <> 'number'
      or (setting_value #>> '{}')::integer not between 1 and 720) then
    raise exception using errcode = '22023', message = 'response_target_out_of_range';
  end if;
  if setting_key not in (
    'review_submissions_enabled', 'reports_enabled', 'moderation_response_target_hours'
  ) then
    raise exception using errcode = '22023', message = 'unsupported_platform_setting';
  end if;
  perform set_config('lens.audit_reason', btrim(action_reason), true);
  insert into public.platform_settings(setting_key, setting_value, updated_by)
  values (setting_key, setting_value, auth.uid())
  on conflict on constraint platform_settings_pkey do update
  set setting_value = excluded.setting_value, updated_by = excluded.updated_by, updated_at = now();
  insert into public.moderation_actions(
    actor_id, action, target_type, target_id, reason, details
  ) values (
    auth.uid(), 'update_setting', 'setting', setting_key, btrim(action_reason),
    jsonb_build_object('value', setting_value)
  );
end;
$$;
create trigger platform_settings_audit after insert or update on public.platform_settings
  for each row execute function public.log_audit_change();
create trigger categories_audit after insert or update or delete on public.place_categories
  for each row execute function public.log_audit_change();
create trigger rating_criteria_audit after insert or update or delete on public.rating_criteria
  for each row execute function public.log_audit_change();
create trigger community_guidelines_audit after update on public.community_guidelines
  for each row execute function public.log_audit_change();

create function public.update_community_guidelines(guidelines_body text, action_reason text)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  next_version integer;
begin
  if not public.current_user_has_role('administrator') then
    raise exception using errcode = '42501', message = 'administrator_role_required';
  end if;
  if char_length(btrim(coalesce(guidelines_body, ''))) not between 100 and 15000
    or char_length(btrim(coalesce(action_reason, ''))) < 10 then
    raise exception using errcode = '22023', message = 'valid_guidelines_and_reason_required';
  end if;
  select version + 1 into next_version from public.community_guidelines where id;
  perform set_config('lens.audit_reason', btrim(action_reason), true);
  update public.community_guidelines
  set body = btrim(guidelines_body), version = next_version,
    updated_by = auth.uid(), updated_at = now()
  where id;
  insert into public.community_guideline_history(version, body, changed_by, reason)
  values (next_version, btrim(guidelines_body), auth.uid(), btrim(action_reason));
  insert into public.moderation_actions(actor_id, action, target_type, target_id, reason)
  values (auth.uid(), 'manage_guidelines', 'policy', 'community-guidelines', btrim(action_reason));
  return next_version;
end;
$$;

create function public.create_place_category(
  category_name text,
  category_slug text,
  category_parent_id uuid,
  action_reason text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_category_id uuid;
  parent_icon text;
  parent_theme text;
  next_order smallint;
begin
  if not public.current_user_has_role('administrator') then
    raise exception using errcode = '42501', message = 'administrator_role_required';
  end if;
  if char_length(btrim(coalesce(action_reason, ''))) < 10 then
    raise exception using errcode = '22023', message = 'administrative_reason_required';
  end if;
  if category_parent_id is not null then
    select icon_key, theme_key into parent_icon, parent_theme
    from public.place_categories where id = category_parent_id and is_active and parent_id is null;
    if not found then raise exception using errcode = '22023', message = 'active_root_category_required'; end if;
  end if;
  select coalesce(max(sort_order), 0) + 1 into next_order
  from public.place_categories where parent_id is not distinct from category_parent_id;
  perform set_config('lens.audit_reason', btrim(action_reason), true);
  insert into public.place_categories(
    parent_id, name, slug, icon_key, theme_key, sort_order, is_active
  ) values (
    category_parent_id, btrim(category_name), lower(btrim(category_slug)),
    coalesce(parent_icon, 'Ellipsis'), coalesce(parent_theme, 'blue'), next_order, true
  ) returning id into new_category_id;
  insert into public.moderation_actions(actor_id, action, target_type, target_id, reason)
  values (auth.uid(), 'manage_category', 'category', new_category_id::text, btrim(action_reason));
  return new_category_id;
end;
$$;

create function public.set_place_category_active(
  target_category_id uuid,
  active boolean,
  action_reason text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.current_user_has_role('administrator') then
    raise exception using errcode = '42501', message = 'administrator_role_required';
  end if;
  if char_length(btrim(coalesce(action_reason, ''))) < 10 then
    raise exception using errcode = '22023', message = 'administrative_reason_required';
  end if;
  perform set_config('lens.audit_reason', btrim(action_reason), true);
  update public.place_categories set is_active = active where id = target_category_id;
  if not found then raise exception using errcode = 'P0002', message = 'category_not_found'; end if;
  insert into public.moderation_actions(actor_id, action, target_type, target_id, reason)
  values (auth.uid(), 'manage_category', 'category', target_category_id::text, btrim(action_reason));
end;
$$;

create function public.create_rating_criterion(
  target_category_id uuid,
  criterion_label text,
  criterion_slug text,
  action_reason text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_criterion_id uuid;
  next_order smallint;
begin
  if not public.current_user_has_role('administrator') then
    raise exception using errcode = '42501', message = 'administrator_role_required';
  end if;
  if char_length(btrim(coalesce(action_reason, ''))) < 10 then
    raise exception using errcode = '22023', message = 'administrative_reason_required';
  end if;
  if not exists (
    select 1 from public.place_categories
    where id = target_category_id and is_active and parent_id is null
  ) then raise exception using errcode = '22023', message = 'active_root_category_required'; end if;
  select coalesce(max(sort_order), 1) + 1 into next_order
  from public.rating_criteria where category_id = target_category_id;
  perform set_config('lens.audit_reason', btrim(action_reason), true);
  insert into public.rating_criteria(category_id, slug, label, sort_order, is_active)
  values (target_category_id, lower(btrim(criterion_slug)), btrim(criterion_label), next_order, true)
  returning id into new_criterion_id;
  insert into public.moderation_actions(actor_id, action, target_type, target_id, reason)
  values (auth.uid(), 'manage_rating_criterion', 'rating_criterion', new_criterion_id::text, btrim(action_reason));
  return new_criterion_id;
end;
$$;

create function public.set_rating_criterion_active(
  target_criterion_id uuid,
  active boolean,
  action_reason text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.current_user_has_role('administrator') then
    raise exception using errcode = '42501', message = 'administrator_role_required';
  end if;
  if char_length(btrim(coalesce(action_reason, ''))) < 10 then
    raise exception using errcode = '22023', message = 'administrative_reason_required';
  end if;
  perform set_config('lens.audit_reason', btrim(action_reason), true);
  update public.rating_criteria set is_active = active where id = target_criterion_id;
  if not found then raise exception using errcode = 'P0002', message = 'rating_criterion_not_found'; end if;
  insert into public.moderation_actions(actor_id, action, target_type, target_id, reason)
  values (auth.uid(), 'manage_rating_criterion', 'rating_criterion', target_criterion_id::text, btrim(action_reason));
end;
$$;

create function public.set_place_status(
  target_place_id uuid,
  target_status text,
  action_reason text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.current_user_has_role('administrator') then
    raise exception using errcode = '42501', message = 'administrator_role_required';
  end if;
  if target_status not in ('draft', 'published', 'suspended', 'archived')
    or char_length(btrim(coalesce(action_reason, ''))) < 10 then
    raise exception using errcode = '22023', message = 'valid_place_status_and_reason_required';
  end if;
  perform set_config('lens.audit_reason', btrim(action_reason), true);
  update public.places set status = target_status, published_by = case
    when target_status = 'published' then auth.uid()
    else published_by
  end where id = target_place_id;
  if not found then raise exception using errcode = 'P0002', message = 'place_not_found'; end if;
  insert into public.moderation_actions(actor_id, action, target_type, target_id, reason)
  values (auth.uid(), 'update_place', 'place', target_place_id::text, btrim(action_reason));
end;
$$;

create function public.get_admin_dashboard_metrics()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  result jsonb;
begin
  if not public.current_user_has_role('administrator') then
    raise exception using errcode = '42501', message = 'administrator_role_required';
  end if;
  select jsonb_build_object(
    'new_accounts_30d', (select count(*) from auth.users where created_at >= now() - interval '30 days'),
    'active_contributors_30d', (
      select count(distinct actor_id) from (
        select review.author_id as actor_id from public.reviews review
          where review.created_at >= now() - interval '30 days' and review.author_id is not null
        union
        select comment.author_id from public.comments comment
          where comment.created_at >= now() - interval '30 days' and comment.author_id is not null
      ) contributors
    ),
    'reviews_submitted_30d', (
      select count(*) from public.reviews where created_at >= now() - interval '30 days'
    ),
    'published_places', (select count(*) from public.places where status = 'published'),
    'reports_awaiting_review', (
      select count(*) from public.moderation_cases
      where status in ('open', 'in_review', 'awaiting_information')
    ),
    'suspicious_activity_alerts', (
      select count(*) from public.moderation_cases moderation_case
      join public.reports report on report.id = moderation_case.report_id
      where moderation_case.status in ('open', 'in_review')
        and report.reason in ('fake_or_suspicious', 'impersonation', 'spam')
    ),
    'median_moderation_response_hours', (
      select round((percentile_cont(0.5) within group (
        order by extract(epoch from (moderation_case.resolved_at - moderation_case.created_at)) / 3600
      ))::numeric, 1)
      from public.moderation_cases moderation_case
      where moderation_case.resolved_at is not null
    ),
    'generated_at', now()
  ) into result;
  return result;
end;
$$;

create function public.get_own_appealable_actions()
returns table (
  id uuid,
  action text,
  target_type text,
  target_id text,
  reason text,
  created_at timestamptz,
  target_label text
)
language sql
stable
security definer
set search_path = ''
as $$
  select action_row.id, action_row.action, action_row.target_type,
    action_row.target_id, action_row.reason, action_row.created_at,
    case
      when action_row.target_type = 'review' then (
        select review.title from public.reviews review where review.id::text = action_row.target_id
      )
      when action_row.target_type = 'comment' then (
        select 'Comment: ' || left(comment.body, 80)
        from public.comments comment where comment.id::text = action_row.target_id
      )
      when action_row.action = 'restrict_user' then 'Account restriction'
      else 'Account warning'
    end
  from public.moderation_actions action_row
  where action_row.subject_user_id = (select auth.uid())
    and (
      action_row.action in ('remove_review', 'warn_user', 'restrict_user')
      or (
        action_row.action = 'moderate_comment'
        and action_row.details ->> 'decision' = 'remove'
        and exists (
          select 1 from public.comments comment
          where comment.id::text = action_row.target_id and comment.status in ('removed', 'hidden')
        )
      )
    )
    and not exists (
      select 1 from public.moderation_appeals appeal
      where appeal.action_id = action_row.id and appeal.status = 'pending'
    )
  order by action_row.created_at desc
$$;

create function public.get_own_report_followups()
returns table (
  id uuid,
  reason text,
  details text,
  additional_information text,
  requested_information text,
  created_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select report.id, report.reason, report.details, report.additional_information,
    moderation_case.resolution, report.created_at
  from public.reports report
  join public.moderation_cases moderation_case on moderation_case.report_id = report.id
  where report.reporter_id = (select auth.uid())
    and moderation_case.status = 'awaiting_information'
  order by report.created_at
$$;

revoke all on function public.user_has_active_restriction(uuid) from public, anon, authenticated;
revoke all on function public.guard_restricted_contribution() from public, anon, authenticated;
revoke all on function public.guard_review_removal() from public, anon, authenticated;
revoke all on function public.guard_comment_removal() from public, anon, authenticated;
revoke all on function public.reject_immutable_audit_change() from public, anon, authenticated;
revoke all on function public.record_review_decision(uuid, text, text, text) from public, anon;
revoke all on function public.decide_comment(uuid, text, text) from public, anon;
revoke all on function public.decide_moderation_case(uuid, text, text) from public, anon;
revoke all on function public.respond_to_report(uuid, text) from public, anon;
revoke all on function public.issue_account_action(uuid, text, text, integer) from public, anon;
revoke all on function public.submit_moderation_appeal(uuid, text, text) from public, anon;
revoke all on function public.decide_moderation_appeal(uuid, text, text) from public, anon;
revoke all on function public.decide_listing_submission(text, uuid, text, text) from public, anon;
revoke all on function public.set_user_role_with_reason(uuid, text, boolean, text) from public, anon;
revoke all on function public.set_platform_setting(text, jsonb, text) from public, anon;
revoke all on function public.get_admin_dashboard_metrics() from public, anon;
revoke all on function public.get_own_appealable_actions() from public, anon;
revoke all on function public.get_own_report_followups() from public, anon;
revoke all on function public.create_place_category(text, text, uuid, text) from public, anon;
revoke all on function public.set_place_category_active(uuid, boolean, text) from public, anon;
revoke all on function public.create_rating_criterion(uuid, text, text, text) from public, anon;
revoke all on function public.set_rating_criterion_active(uuid, boolean, text) from public, anon;
revoke all on function public.set_place_status(uuid, text, text) from public, anon;
revoke all on function public.update_community_guidelines(text, text) from public, anon;
grant execute on function public.record_review_decision(uuid, text, text, text) to authenticated;
grant execute on function public.decide_comment(uuid, text, text) to authenticated;
grant execute on function public.decide_moderation_case(uuid, text, text) to authenticated;
grant execute on function public.respond_to_report(uuid, text) to authenticated;
grant execute on function public.issue_account_action(uuid, text, text, integer) to authenticated;
grant execute on function public.submit_moderation_appeal(uuid, text, text) to authenticated;
grant execute on function public.decide_moderation_appeal(uuid, text, text) to authenticated;
grant execute on function public.decide_listing_submission(text, uuid, text, text) to authenticated;
grant execute on function public.set_user_role_with_reason(uuid, text, boolean, text) to authenticated;
grant execute on function public.set_platform_setting(text, jsonb, text) to authenticated;
grant execute on function public.get_admin_dashboard_metrics() to authenticated;
grant execute on function public.get_own_appealable_actions() to authenticated;
grant execute on function public.get_own_report_followups() to authenticated;
grant execute on function public.create_place_category(text, text, uuid, text) to authenticated;
grant execute on function public.set_place_category_active(uuid, boolean, text) to authenticated;
grant execute on function public.create_rating_criterion(uuid, text, text, text) to authenticated;
grant execute on function public.set_rating_criterion_active(uuid, boolean, text) to authenticated;
grant execute on function public.set_place_status(uuid, text, text) to authenticated;
grant execute on function public.update_community_guidelines(text, text) to authenticated;

revoke update on public.moderation_cases, public.comments,
  public.place_suggestions, public.place_correction_requests from authenticated;
revoke update (status, moderation_note) on public.reviews from authenticated;
revoke insert, update, delete on public.place_categories, public.rating_criteria from authenticated;
revoke update on public.places from authenticated;
revoke insert, update, delete on public.community_guidelines, public.community_guideline_history from anon, authenticated;
