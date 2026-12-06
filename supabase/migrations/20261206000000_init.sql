-- =====================================================================
-- Conference Room Scheduling & Reservation System — database schema
-- Run once in Supabase: Dashboard → SQL Editor → paste → Run
-- (or `supabase db push` with the Supabase CLI).
-- All meeting dates/times are Philippine local time (Asia/Manila).
-- =====================================================================

-- ---------- Administrators ------------------------------------------------
-- Only Supabase Auth users listed here can use the admin dashboard.
create table if not exists public.admins (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  email      text not null,
  full_name  text,
  created_at timestamptz not null default now()
);

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.admins where user_id = auth.uid());
$$;

-- ---------- Reservations -------------------------------------------------
do $$ begin
  create type public.reservation_status as enum ('pending', 'approved', 'rejected');
exception when duplicate_object then null; end $$;

create table if not exists public.reservations (
  id                  uuid primary key default gen_random_uuid(),
  requestor_name      text not null check (char_length(requestor_name) between 2 and 120),
  requestor_email     text not null check (requestor_email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' and char_length(requestor_email) <= 254),
  job_position        text not null check (char_length(job_position) between 1 and 120),
  department          text not null check (char_length(department) between 1 and 120),
  meeting_title       text not null check (char_length(meeting_title) between 3 and 150),
  meeting_description text not null check (char_length(meeting_description) between 1 and 2000),
  meeting_date        date not null,
  start_time          time not null,
  end_time            time not null,
  -- Local (Manila) time range used for overlap checks.
  during              tsrange generated always as (tsrange(meeting_date + start_time, meeting_date + end_time, '[)')) stored,
  status              public.reservation_status not null default 'pending',
  admin_remarks       text check (char_length(admin_remarks) <= 1000),
  admin_id            uuid references auth.users(id),
  admin_email         text,
  anon_session_id     text not null,
  ip_address          inet,
  user_agent          text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  approved_at         timestamptz,
  rejected_at         timestamptz,
  constraint end_after_start check (end_time > start_time),
  constraint rejected_needs_remarks check (status <> 'rejected' or nullif(btrim(admin_remarks), '') is not null),
  -- THE double-booking guard: no two pending/approved reservations may overlap.
  -- Enforced by Postgres itself, so simultaneous submissions cannot both succeed.
  constraint no_overlapping_reservations exclude using gist (during with &&)
    where (status in ('pending', 'approved'))
);

create index if not exists reservations_meeting_date_idx on public.reservations (meeting_date);
create index if not exists reservations_status_idx       on public.reservations (status);
create index if not exists reservations_created_at_idx   on public.reservations (created_at desc);
create index if not exists reservations_session_idx      on public.reservations (anon_session_id, created_at);
create index if not exists reservations_ip_idx           on public.reservations (ip_address, created_at);

create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;

drop trigger if exists reservations_touch on public.reservations;
create trigger reservations_touch before update on public.reservations
  for each row execute function public.touch_updated_at();

-- ---------- Attendees ----------------------------------------------------
create table if not exists public.meeting_attendees (
  id             uuid primary key default gen_random_uuid(),
  reservation_id uuid not null references public.reservations(id) on delete cascade,
  attendee_email text not null check (attendee_email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' and char_length(attendee_email) <= 254),
  created_at     timestamptz not null default now(),
  unique (reservation_id, attendee_email)
);

-- ---------- Email logs ---------------------------------------------------
create table if not exists public.email_logs (
  id              uuid primary key default gen_random_uuid(),
  reservation_id  uuid not null references public.reservations(id) on delete cascade,
  recipient_email text not null,
  email_type      text not null check (email_type in ('admin_new_request', 'approval_requestor', 'approval_attendee', 'rejection_requestor')),
  delivery_status text not null default 'queued' check (delivery_status in ('queued', 'sending', 'sent', 'failed')),
  error_message   text,
  attempts        int not null default 0,
  last_attempt_at timestamptz,
  sent_at         timestamptz,
  created_at      timestamptz not null default now(),
  -- One email of each type per recipient per reservation: blocks duplicate sends.
  unique (reservation_id, recipient_email, email_type)
);
create index if not exists email_logs_status_idx on public.email_logs (delivery_status, created_at desc);

-- ---------- Audit trail --------------------------------------------------
create table if not exists public.audit_log (
  id             bigint generated always as identity primary key,
  reservation_id uuid references public.reservations(id) on delete set null,
  admin_id       uuid references auth.users(id),
  admin_email    text,
  action         text not null,
  remarks        text,
  details        jsonb not null default '{}'::jsonb,
  created_at     timestamptz not null default now()
);
create index if not exists audit_log_created_idx on public.audit_log (created_at desc);

-- =====================================================================
-- Row Level Security
-- Anonymous visitors get NO table access at all. They only reach data
-- through get_public_schedule() (safe columns) and the submit Edge Function.
-- =====================================================================
alter table public.admins            enable row level security;
alter table public.reservations      enable row level security;
alter table public.meeting_attendees enable row level security;
alter table public.email_logs        enable row level security;
alter table public.audit_log         enable row level security;

drop policy if exists "admins read admins" on public.admins;
create policy "admins read admins" on public.admins for select to authenticated using (public.is_admin());

drop policy if exists "admins read reservations" on public.reservations;
create policy "admins read reservations" on public.reservations for select to authenticated using (public.is_admin());

drop policy if exists "admins read attendees" on public.meeting_attendees;
create policy "admins read attendees" on public.meeting_attendees for select to authenticated using (public.is_admin());

drop policy if exists "admins read email logs" on public.email_logs;
create policy "admins read email logs" on public.email_logs for select to authenticated using (public.is_admin());

drop policy if exists "admins read audit log" on public.audit_log;
create policy "admins read audit log" on public.audit_log for select to authenticated using (public.is_admin());
-- No insert/update/delete policies: every write goes through the functions below.

-- =====================================================================
-- Functions
-- =====================================================================

-- Public schedule: only times + title of APPROVED meetings. Pending slots are
-- shown as blocked without a title. No description, emails or requestor data.
create or replace function public.get_public_schedule(p_date date)
returns table (start_time time, end_time time, status public.reservation_status, meeting_title text)
language sql stable security definer set search_path = public as $$
  select r.start_time, r.end_time, r.status,
         case when r.status = 'approved' then r.meeting_title else null end
  from public.reservations r
  where r.meeting_date = p_date and r.status in ('pending', 'approved')
  order by r.start_time;
$$;

-- Create a reservation (called only by the submit-reservation Edge Function
-- with the service-role key). Authoritative validation + rate limiting.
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

  if coalesce(p_admin_email, '') <> '' then
    insert into public.email_logs (reservation_id, recipient_email, email_type)
      values (v_id, lower(p_admin_email), 'admin_new_request');
  end if;
  return v_id;
exception when exclusion_violation then
  raise exception 'This time slot overlaps another reservation. Please choose a different time.' using errcode = 'P0409';
end $$;

-- Approve / reject (called by the admin-action Edge Function with the admin's
-- own JWT, so auth.uid() is the real administrator).
create or replace function public.decide_reservation(p_id uuid, p_action text, p_remarks text default null)
returns public.reservation_status
language plpgsql security definer set search_path = public as $$
declare
  r        public.reservations;
  v_uid    uuid := auth.uid();
  v_email  text;
  v_remark text := nullif(btrim(coalesce(p_remarks, '')), '');
begin
  if not public.is_admin() then
    raise exception 'Not authorized.' using errcode = '42501';
  end if;
  if p_action not in ('approve', 'reject') then raise exception 'Unknown action.'; end if;
  if char_length(v_remark) > 1000 then raise exception 'Remarks must be 1000 characters or fewer.'; end if;

  -- Row lock: a second click / second admin waits here, then sees non-pending.
  select * into r from public.reservations where id = p_id for update;
  if not found then raise exception 'Reservation not found.'; end if;
  if r.status <> 'pending' then
    raise exception 'This reservation has already been %.', r.status using errcode = 'P0409';
  end if;
  select email into v_email from auth.users where id = v_uid;

  if p_action = 'approve' then
    -- Fresh availability check before confirming.
    if exists (select 1 from public.reservations o
               where o.id <> r.id and o.status = 'approved' and o.during && r.during) then
      raise exception 'Cannot approve: the time slot overlaps an approved meeting.' using errcode = 'P0409';
    end if;
    if r.meeting_date + r.end_time < (now() at time zone 'Asia/Manila') then
      raise exception 'Cannot approve: this meeting time has already passed.';
    end if;
    update public.reservations
       set status = 'approved', approved_at = now(), admin_id = v_uid, admin_email = v_email, admin_remarks = v_remark
     where id = r.id;
    insert into public.email_logs (reservation_id, recipient_email, email_type)
      values (r.id, r.requestor_email, 'approval_requestor')
      on conflict do nothing;
    insert into public.email_logs (reservation_id, recipient_email, email_type)
      select r.id, a.attendee_email, 'approval_attendee'
        from public.meeting_attendees a where a.reservation_id = r.id and a.attendee_email <> r.requestor_email
      on conflict do nothing;
  else
    if v_remark is null then raise exception 'Remarks are required when rejecting a request.'; end if;
    update public.reservations
       set status = 'rejected', rejected_at = now(), admin_id = v_uid, admin_email = v_email, admin_remarks = v_remark
     where id = r.id;
    -- Rejections go to the requestor only — never attendees.
    insert into public.email_logs (reservation_id, recipient_email, email_type)
      values (r.id, r.requestor_email, 'rejection_requestor')
      on conflict do nothing;
  end if;

  insert into public.audit_log (reservation_id, admin_id, admin_email, action, remarks, details)
    values (r.id, v_uid, v_email, p_action, v_remark,
            jsonb_build_object('previous_status', r.status, 'meeting_date', r.meeting_date,
                               'start_time', r.start_time, 'end_time', r.end_time));
  return case when p_action = 'approve' then 'approved'::public.reservation_status else 'rejected' end;
end $$;

-- Atomically claim emails to send, so two concurrent senders never send the
-- same email twice. p_log_id = retry one failed (or stuck) email.
create or replace function public.claim_email_logs(p_reservation_id uuid, p_log_id uuid default null)
returns setof public.email_logs
language sql security definer set search_path = public as $$
  update public.email_logs
     set delivery_status = 'sending', attempts = attempts + 1, last_attempt_at = now()
   where reservation_id = p_reservation_id
     and case when p_log_id is null then delivery_status = 'queued'
              else id = p_log_id and (delivery_status = 'failed'
                   or (delivery_status = 'sending' and last_attempt_at < now() - interval '5 minutes'))
         end
  returning *;
$$;

-- Admin audit entry for email retries (called with the admin's JWT).
create or replace function public.log_admin_action(p_reservation_id uuid, p_action text, p_details jsonb default '{}')
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Not authorized.' using errcode = '42501'; end if;
  insert into public.audit_log (reservation_id, admin_id, admin_email, action, details)
    values (p_reservation_id, auth.uid(), (select email from auth.users where id = auth.uid()), p_action, coalesce(p_details, '{}'));
end $$;

-- ---------- Function permissions ----------------------------------------
revoke all on function public.get_public_schedule(date) from public;
revoke all on function public.submit_reservation(text, text, text, text, text, text, date, time, time, text[], text, inet, text, text) from public;
revoke all on function public.decide_reservation(uuid, text, text) from public;
revoke all on function public.claim_email_logs(uuid, uuid) from public;
revoke all on function public.log_admin_action(uuid, text, jsonb) from public;

grant execute on function public.get_public_schedule(date) to anon, authenticated;
grant execute on function public.is_admin() to anon, authenticated;
grant execute on function public.submit_reservation(text, text, text, text, text, text, date, time, time, text[], text, inet, text, text) to service_role;
grant execute on function public.claim_email_logs(uuid, uuid) to service_role;
grant execute on function public.decide_reservation(uuid, text, text) to authenticated;
grant execute on function public.log_admin_action(uuid, text, jsonb) to authenticated;

-- Defence in depth: anonymous role cannot touch the tables directly at all.
revoke all on public.admins, public.reservations, public.meeting_attendees, public.email_logs, public.audit_log from anon;
