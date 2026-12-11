-- Admin-adjustable weekly meeting limit per department.
-- Row '*' is the default for every department; a department row overrides it.
-- weekly_limit null = no limit (unlimited). With no rows at all the default is 5.
create table if not exists public.department_limits (
  department   text primary key check (department = lower(btrim(department)) and department <> ''),
  weekly_limit int check (weekly_limit between 1 and 1000),
  updated_at   timestamptz not null default now()
);
alter table public.department_limits enable row level security;
drop policy if exists "admins read limits" on public.department_limits;
create policy "admins read limits" on public.department_limits for select to authenticated using (public.is_admin());
revoke all on public.department_limits from anon;
grant select on public.department_limits to authenticated;
grant select, insert, update, delete on public.department_limits to service_role;

create or replace function public.department_weekly_limit(p_department text)
returns int
language plpgsql stable security definer set search_path = public as $$
declare v int;
begin
  select weekly_limit into v from public.department_limits where department = lower(btrim(p_department));
  if found then return v; end if;
  select weekly_limit into v from public.department_limits where department = '*';
  if found then return v; end if;
  return 5;
end $$;

-- p_department '*' = default for all departments. p_limit null = unlimited.
create or replace function public.set_department_limit(p_department text, p_limit int)
returns void
language plpgsql security definer set search_path = public as $$
declare k text := lower(btrim(coalesce(p_department, '')));
begin
  if not public.is_admin() then raise exception 'Not authorized.' using errcode = '42501'; end if;
  if k = '' then raise exception 'Department is required.'; end if;
  if p_limit is not null and (p_limit < 1 or p_limit > 1000) then raise exception 'The limit must be between 1 and 1000, or no limit.'; end if;
  insert into public.department_limits (department, weekly_limit) values (k, p_limit)
    on conflict (department) do update set weekly_limit = excluded.weekly_limit, updated_at = now();
  perform public.log_admin_action(null, 'set_limit', jsonb_build_object('department', k, 'weekly_limit', p_limit));
end $$;

create or replace function public.remove_department_limit(p_department text)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Not authorized.' using errcode = '42501'; end if;
  delete from public.department_limits where department = lower(btrim(p_department)) and department <> '*';
  perform public.log_admin_action(null, 'remove_limit', jsonb_build_object('department', lower(btrim(p_department))));
end $$;

revoke all on function public.department_weekly_limit(text), public.set_department_limit(text, int), public.remove_department_limit(text) from public;
grant execute on function public.set_department_limit(text, int), public.remove_department_limit(text) to authenticated;

create or replace function public.submit_reservation(
  p_requestor_name text, p_requestor_email text, p_job_position text, p_department text,
  p_meeting_title text, p_meeting_description text,
  p_meeting_date date, p_start_time time, p_end_time time,
  p_attendees text[], p_session_id text, p_ip inet, p_user_agent text, p_admin_email text
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_now   timestamp := now() at time zone 'Asia/Manila';
  v_id    uuid;
  v_email text;
  v_att   text[];
  v_limit int;
  email_re constant text := '^[^@\s]+@[^@\s]+\.[^@\s]+$';
begin
  p_requestor_email := lower(btrim(p_requestor_email));
  select coalesce(array_agg(distinct lower(btrim(e))), '{}') into v_att
    from unnest(coalesce(p_attendees, '{}')) e where btrim(e) <> '';

  if coalesce(p_session_id, '') !~ '^[A-Za-z0-9-]{16,64}$' then
    raise exception 'Invalid session. Please reload the page.';
  end if;
  if char_length(btrim(coalesce(p_requestor_name, ''))) < 2 then raise exception 'Full name is required.'; end if;
  if p_requestor_email !~* email_re then raise exception 'Requestor email address is invalid.'; end if;
  if btrim(coalesce(p_job_position, '')) = '' then raise exception 'Position is required.'; end if;
  if btrim(coalesce(p_department, '')) = '' then raise exception 'Department is required.'; end if;
  if char_length(btrim(coalesce(p_meeting_title, ''))) < 3 then raise exception 'Meeting title must be at least 3 characters.'; end if;
  if btrim(coalesce(p_meeting_description, '')) = '' then raise exception 'Meeting description is required.'; end if;
  if p_meeting_date is null or p_start_time is null or p_end_time is null then raise exception 'Meeting date and times are required.'; end if;
  if p_end_time <= p_start_time then raise exception 'End time must be later than the start time.'; end if;
  if p_start_time < time '07:00' or p_end_time > time '19:00' then
    raise exception 'Reservations must be between 7:00 AM and 7:00 PM.';
  end if;
  if p_meeting_date + p_start_time < v_now then raise exception 'The selected start time has already passed.'; end if;
  if p_meeting_date > v_now::date + 180 then raise exception 'Reservations can only be made up to 180 days ahead.'; end if;
  if cardinality(v_att) = 0 then raise exception 'Add at least one attendee email address.'; end if;
  if cardinality(v_att) > 50 then raise exception 'A maximum of 50 attendees is allowed.'; end if;
  foreach v_email in array v_att loop
    if v_email !~* email_re then raise exception 'Invalid attendee email: %', v_email; end if;
  end loop;

  -- Weekly limit per department (Mon–Sun of the meeting date), set by the admin; null = no limit.
  -- The lock makes two simultaneous requests from one department wait for each other.
  v_limit := public.department_weekly_limit(p_department);
  if v_limit is not null then
    perform pg_advisory_xact_lock(hashtext('dept-week:' || lower(btrim(p_department))));
    if (select count(*) from public.reservations
        where lower(btrim(department)) = lower(btrim(p_department)) and status in ('pending', 'approved')
          and date_trunc('week', meeting_date) = date_trunc('week', p_meeting_date)) >= v_limit then
      raise exception 'The % department already has % meeting(s) booked for the week of %. The limit is % per week.',
        btrim(p_department), v_limit, to_char(date_trunc('week', p_meeting_date), 'FMMonth FMDD'), v_limit;
    end if;
  end if;

  -- Rate limiting / anti-spam.
  if (select count(*) from public.reservations
      where anon_session_id = p_session_id and created_at > now() - interval '1 hour') >= 3 then
    raise exception 'Too many requests from this device. Please try again later.' using errcode = 'P0429';
  end if;
  if p_ip is not null and (select count(*) from public.reservations
      where ip_address = p_ip and created_at > now() - interval '1 hour') >= 20 then
    raise exception 'Too many requests from this network. Please try again later.' using errcode = 'P0429';
  end if;

  insert into public.reservations (requestor_name, requestor_email, job_position, department,
    meeting_title, meeting_description, meeting_date, start_time, end_time,
    anon_session_id, ip_address, user_agent)
  values (btrim(p_requestor_name), p_requestor_email, btrim(p_job_position), btrim(p_department),
    btrim(p_meeting_title), btrim(p_meeting_description), p_meeting_date, p_start_time, p_end_time,
    p_session_id, p_ip, left(p_user_agent, 300))
  returning id into v_id;

  insert into public.meeting_attendees (reservation_id, attendee_email)
    select v_id, unnest(v_att);

  -- The requestor is told the request is pending. Attendees get nothing until it is approved.
  insert into public.email_logs (reservation_id, recipient_email, email_type)
    values (v_id, p_requestor_email, 'pending_requestor');
  if coalesce(p_admin_email, '') <> '' then
    insert into public.email_logs (reservation_id, recipient_email, email_type)
      values (v_id, lower(p_admin_email), 'admin_new_request');
  end if;
  return v_id;
exception when exclusion_violation then
  raise exception 'This time slot overlaps another reservation. Please choose a different time.' using errcode = 'P0409';
end $$;
