-- Admin can cancel an approved reservation. The row is kept (status
-- 'cancelled') for history and the audit trail; the slot becomes free because
-- the exclusion constraint and the public schedule only count pending/approved.
alter type public.reservation_status add value if not exists 'cancelled';
alter table public.reservations add column if not exists cancelled_at timestamptz;

alter table public.email_logs drop constraint if exists email_logs_email_type_check;
alter table public.email_logs add constraint email_logs_email_type_check check (email_type in
  ('admin_new_request', 'approval_requestor', 'approval_attendee', 'rejection_requestor',
   'cancellation_requestor', 'cancellation_attendee'));

create or replace function public.cancel_reservation(p_id uuid, p_remarks text)
returns void
language plpgsql security definer set search_path = public as $$
declare
  r        public.reservations;
  v_uid    uuid := auth.uid();
  v_email  text;
  v_remark text := nullif(btrim(coalesce(p_remarks, '')), '');
begin
  if not public.is_admin() then raise exception 'Not authorized.' using errcode = '42501'; end if;
  if v_remark is null then raise exception 'Remarks are required when cancelling a reservation.'; end if;
  if char_length(v_remark) > 1000 then raise exception 'Remarks must be 1000 characters or fewer.'; end if;

  select * into r from public.reservations where id = p_id for update;
  if not found then raise exception 'Reservation not found.'; end if;
  if r.status::text <> 'approved' then
    raise exception 'Only approved reservations can be cancelled (this one is %).', r.status using errcode = 'P0409';
  end if;
  select email into v_email from auth.users where id = v_uid;

  update public.reservations
     set status = 'cancelled', cancelled_at = now(), admin_id = v_uid, admin_email = v_email, admin_remarks = v_remark
   where id = r.id;

  -- Tell everyone, unless the meeting is already over.
  if r.meeting_date + r.end_time > (now() at time zone 'Asia/Manila') then
    insert into public.email_logs (reservation_id, recipient_email, email_type)
      values (r.id, r.requestor_email, 'cancellation_requestor')
      on conflict do nothing;
    insert into public.email_logs (reservation_id, recipient_email, email_type)
      select r.id, a.attendee_email, 'cancellation_attendee'
        from public.meeting_attendees a where a.reservation_id = r.id and a.attendee_email <> r.requestor_email
      on conflict do nothing;
  end if;

  insert into public.audit_log (reservation_id, admin_id, admin_email, action, remarks, details)
    values (r.id, v_uid, v_email, 'cancel', v_remark,
            jsonb_build_object('previous_status', r.status, 'meeting_date', r.meeting_date,
                               'start_time', r.start_time, 'end_time', r.end_time));
end $$;

revoke all on function public.cancel_reservation(uuid, text) from public;
grant execute on function public.cancel_reservation(uuid, text) to authenticated;
