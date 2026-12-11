-- 1) GBF email directory (admin-managed) with a public search that never lists everything.
-- 2) Weekly limit: 5 active meetings per department per week.
-- 3) 30-minute reminder emails for approved meetings.
-- 4) Month overview for the public calendar.

create table if not exists public.directory (
  email      text primary key check (email = lower(email) and email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  full_name  text check (char_length(full_name) <= 120),
  department text check (char_length(department) <= 120),
  created_at timestamptz not null default now()
);
alter table public.directory enable row level security;
drop policy if exists "admins read directory" on public.directory;
create policy "admins read directory" on public.directory for select to authenticated using (public.is_admin());
revoke all on public.directory from anon;
grant select on public.directory to authenticated;
grant select, insert, update, delete on public.directory to service_role;

-- Search: at least 3 characters, at most 8 matches, so the whole list can't be read in one go.
create or replace function public.search_directory(q text)
returns table (email text, full_name text, department text)
language sql stable security definer set search_path = public as $$
  select d.email, d.full_name, d.department
  from public.directory d, (select replace(replace(replace(lower(btrim(coalesce(q, ''))), '\', '\\'), '%', '\%'), '_', '\_') as k) s
  where char_length(s.k) >= 3
    and (d.email like '%' || s.k || '%' or lower(d.full_name) like '%' || s.k || '%')
  order by (d.email like s.k || '%') desc, d.email
  limit 8;
$$;

create or replace function public.list_departments()
returns setof text
language sql stable security definer set search_path = public as $$
  select distinct btrim(department) from public.directory where coalesce(btrim(department), '') <> '' order by 1;
$$;

-- Admin import. p_rows = [{email, full_name?, department?}, ...]; p_replace removes everyone not in the list.
create or replace function public.import_directory(p_rows jsonb, p_replace boolean default false)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_added int; v_removed int := 0; v_total int;
begin
  if not public.is_admin() then raise exception 'Not authorized.' using errcode = '42501'; end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then raise exception 'The list is empty.'; end if;
  create temp table _dir on commit drop as
    select distinct on (lower(btrim(x->>'email'))) lower(btrim(x->>'email')) email,
           nullif(left(btrim(x->>'full_name'), 120), '') full_name, nullif(left(btrim(x->>'department'), 120), '') department
    from jsonb_array_elements(p_rows) x
    where lower(btrim(x->>'email')) ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$';
  if not exists (select 1 from _dir) then raise exception 'No valid email addresses found.'; end if;
  if p_replace then
    delete from public.directory where email not in (select email from _dir);
    get diagnostics v_removed = row_count;
  end if;
  insert into public.directory (email, full_name, department) select email, full_name, department from _dir
    on conflict (email) do update set full_name = coalesce(excluded.full_name, directory.full_name),
                                      department = coalesce(excluded.department, directory.department);
  get diagnostics v_added = row_count;
  select count(*) into v_total from public.directory;
  perform public.log_admin_action(null, 'directory_import',
    jsonb_build_object('saved', v_added, 'removed', v_removed, 'replace', p_replace));
  return jsonb_build_object('saved', v_added, 'removed', v_removed, 'total', v_total);
end $$;

-- Month overview: number of approved / pending meetings per day (no details).
create or replace function public.get_public_month(p_from date, p_to date)
returns table (meeting_date date, approved int, pending int)
language sql stable security definer set search_path = public as $$
  select r.meeting_date, count(*) filter (where r.status = 'approved')::int, count(*) filter (where r.status = 'pending')::int
  from public.reservations r
  where r.meeting_date between p_from and least(p_to, p_from + 62) and r.status in ('pending', 'approved')
  group by r.meeting_date order by 1;
$$;

alter table public.email_logs drop constraint if exists email_logs_email_type_check;
alter table public.email_logs add constraint email_logs_email_type_check check (email_type in
  ('admin_new_request', 'pending_requestor', 'approval_requestor', 'approval_attendee', 'rejection_requestor',
   'cancellation_requestor', 'cancellation_attendee', 'reminder_requestor', 'reminder_attendee'));

-- Queue reminders for approved meetings that start within 30 minutes. Safe to call often:
-- the unique (reservation, recipient, type) key means each person gets one reminder.
-- Meetings approved less than 30 minutes before the start are skipped (the approval email just went out).
create or replace function public.queue_due_reminders()
returns setof uuid
language sql security definer set search_path = public as $$
  with due as (
    select r.* from public.reservations r
    where r.status = 'approved'
      and (r.meeting_date + r.start_time) > (now() at time zone 'Asia/Manila')
      and (r.meeting_date + r.start_time) <= (now() at time zone 'Asia/Manila') + interval '30 minutes'
      and coalesce(r.approved_at, r.created_at) <= ((r.meeting_date + r.start_time) at time zone 'Asia/Manila') - interval '30 minutes'
  ), ins as (
    insert into public.email_logs (reservation_id, recipient_email, email_type)
      select d.id, d.requestor_email, 'reminder_requestor' from due d
      union all
      select d.id, a.attendee_email, 'reminder_attendee' from due d
        join public.meeting_attendees a on a.reservation_id = d.id and a.attendee_email <> d.requestor_email
    on conflict do nothing
    returning reservation_id
  )
  select distinct reservation_id from ins;
$$;

revoke all on function public.search_directory(text), public.list_departments(), public.get_public_month(date, date),
  public.import_directory(jsonb, boolean), public.queue_due_reminders() from public;
grant execute on function public.search_directory(text), public.list_departments(), public.get_public_month(date, date) to anon, authenticated;
grant execute on function public.import_directory(jsonb, boolean) to authenticated;
grant execute on function public.queue_due_reminders() to service_role;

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

  -- At most 5 active (pending or approved) meetings per department per week (Mon–Sun of the meeting date).
  -- The lock makes two simultaneous requests from one department wait for each other.
  perform pg_advisory_xact_lock(hashtext('dept-week:' || lower(btrim(p_department))));
  if (select count(*) from public.reservations
      where lower(btrim(department)) = lower(btrim(p_department)) and status in ('pending', 'approved')
        and date_trunc('week', meeting_date) = date_trunc('week', p_meeting_date)) >= 5 then
    raise exception 'The % department already has 5 meetings booked for the week of %. The limit is 5 per week.',
      btrim(p_department), to_char(date_trunc('week', p_meeting_date), 'FMMonth FMDD');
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
