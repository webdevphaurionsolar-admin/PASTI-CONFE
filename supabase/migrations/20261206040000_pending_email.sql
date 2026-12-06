-- Requestor gets a "request received, pending approval" email on submission.
-- Attendees are still only emailed once the request is approved.
alter table public.email_logs drop constraint if exists email_logs_email_type_check;
alter table public.email_logs add constraint email_logs_email_type_check check (email_type in
  ('admin_new_request', 'pending_requestor', 'approval_requestor', 'approval_attendee', 'rejection_requestor',
   'cancellation_requestor', 'cancellation_attendee'));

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
