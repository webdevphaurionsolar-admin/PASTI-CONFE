-- Batch (weekly repeating) requests. Every meeting of a series is its own
-- reservation row sharing series_id, so overlaps, limits, reminders and
-- single cancellations work exactly as for one-off meetings.
alter table public.reservations add column if not exists series_id uuid;
create index if not exists reservations_series_idx on public.reservations (series_id) where series_id is not null;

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

  -- Rate limiting / anti-spam. A weekly series counts as one request (its own
  -- earlier dates, marked by crs.series_id, are not counted again).
  if (select count(distinct coalesce(series_id, id)) from public.reservations
      where anon_session_id = p_session_id and (series_id is null or series_id::text <> coalesce(current_setting('crs.series_id', true), '')) and created_at > now() - interval '1 hour') >= 3 then
    raise exception 'Too many requests from this device. Please try again later.' using errcode = 'P0429';
  end if;
  if p_ip is not null and (select count(distinct coalesce(series_id, id)) from public.reservations
      where ip_address = p_ip and (series_id is null or series_id::text <> coalesce(current_setting('crs.series_id', true), '')) and created_at > now() - interval '1 hour') >= 20 then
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

-- All-or-nothing: if any date is refused (overlap, weekly limit, …) nothing is saved
-- and the error names the date. Only the first meeting keeps its emails; they list every date.
create or replace function public.submit_reservation_series(
  p_requestor_name text, p_requestor_email text, p_job_position text, p_department text,
  p_meeting_title text, p_meeting_description text,
  p_dates date[], p_start_time time, p_end_time time,
  p_attendees text[], p_session_id text, p_ip inet, p_user_agent text, p_admin_email text
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_series uuid := gen_random_uuid();
  v_dates  date[];
  v_first  uuid;
  v_id     uuid;
  d        date;
begin
  select array_agg(distinct x order by x) into v_dates from unnest(coalesce(p_dates, '{}')) x where x is not null;
  if coalesce(cardinality(v_dates), 0) < 2 then raise exception 'A repeating request needs at least two dates.'; end if;
  if cardinality(v_dates) > 26 then raise exception 'A repeating request can have at most 26 meetings.'; end if;
  perform set_config('crs.series_id', v_series::text, true);
  foreach d in array v_dates loop
    begin
      v_id := public.submit_reservation(p_requestor_name, p_requestor_email, p_job_position, p_department,
        p_meeting_title, p_meeting_description, d, p_start_time, p_end_time,
        p_attendees, p_session_id, p_ip, p_user_agent, p_admin_email);
    exception when others then
      raise exception using message = to_char(d, 'Dy, FMMon FMDD') || ': ' || sqlerrm, errcode = sqlstate;
    end;
    update public.reservations set series_id = v_series where id = v_id;
    if v_first is null then v_first := v_id;
    else delete from public.email_logs where reservation_id = v_id and delivery_status = 'queued';
    end if;
  end loop;
  perform set_config('crs.series_id', '', true);
  return v_first;
end $$;

-- Admin: approve or reject every pending meeting of a series at once (all-or-nothing).
-- Returns the reservation whose emails cover the whole series.
create or replace function public.decide_series(p_id uuid, p_action text, p_remarks text default null)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_series uuid;
  v_first  uuid;
  r        record;
begin
  if not public.is_admin() then raise exception 'Not authorized.' using errcode = '42501'; end if;
  select series_id into v_series from public.reservations where id = p_id;
  if v_series is null then raise exception 'This reservation is not part of a series.'; end if;
  for r in select id, meeting_date from public.reservations
            where series_id = v_series and status = 'pending' order by meeting_date loop
    begin
      perform public.decide_reservation(r.id, p_action, p_remarks);
    exception when others then
      raise exception using message = to_char(r.meeting_date, 'Dy, FMMon FMDD') || ': ' || sqlerrm, errcode = sqlstate;
    end;
    if v_first is null then v_first := r.id;
    else delete from public.email_logs where reservation_id = r.id and delivery_status = 'queued';
    end if;
  end loop;
  if v_first is null then raise exception 'No pending meetings left in this series.' using errcode = 'P0409'; end if;
  return v_first;
end $$;

revoke all on function public.submit_reservation_series(text, text, text, text, text, text, date[], time, time, text[], text, inet, text, text) from public;
revoke all on function public.decide_series(uuid, text, text) from public;
grant execute on function public.submit_reservation_series(text, text, text, text, text, text, date[], time, time, text[], text, inet, text, text) to service_role;
grant execute on function public.decide_series(uuid, text, text) to authenticated;
