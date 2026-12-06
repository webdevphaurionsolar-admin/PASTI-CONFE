-- Restore a backup file made from the admin "Backup & export" page.
-- MERGE only: rows whose ID already exists are skipped, nothing is deleted or
-- overwritten. Reservations that would overlap an existing booking are skipped.
create or replace function public.restore_backup(p_backup jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r jsonb;
  n int;
  v_added int := 0; v_existing int := 0; v_overlap int := 0; v_invalid int := 0;
  v_att int; v_logs int; v_audit int;
begin
  if not public.is_admin() then raise exception 'Not authorized.' using errcode = '42501'; end if;
  if p_backup->>'format' is distinct from 'crs-backup' then
    raise exception 'This file is not a Conference Room backup file.';
  end if;

  -- Reservations one by one, so one bad/overlapping row doesn't stop the rest.
  for r in select * from jsonb_array_elements(coalesce(p_backup->'reservations', '[]')) loop
    begin
      insert into public.reservations (id, requestor_name, requestor_email, job_position, department,
        meeting_title, meeting_description, meeting_date, start_time, end_time, status, admin_remarks,
        admin_id, admin_email, anon_session_id, ip_address, user_agent,
        created_at, updated_at, approved_at, rejected_at)
      select x.id, x.requestor_name, x.requestor_email, x.job_position, x.department,
        x.meeting_title, x.meeting_description, x.meeting_date, x.start_time, x.end_time, x.status, x.admin_remarks,
        (select u.id from auth.users u where u.id = x.admin_id), -- admin may not exist in a new project
        x.admin_email, coalesce(x.anon_session_id, 'restored'), x.ip_address, x.user_agent,
        coalesce(x.created_at, now()), coalesce(x.updated_at, now()), x.approved_at, x.rejected_at
      from jsonb_populate_record(null::public.reservations, r) x
      on conflict (id) do nothing;
      get diagnostics n = row_count;
      if n = 1 then v_added := v_added + 1; else v_existing := v_existing + 1; end if;
    exception
      when exclusion_violation then v_overlap := v_overlap + 1;
      when others then v_invalid := v_invalid + 1;
    end;
  end loop;

  insert into public.meeting_attendees (id, reservation_id, attendee_email, created_at)
    select x.id, x.reservation_id, x.attendee_email, coalesce(x.created_at, now())
    from jsonb_populate_recordset(null::public.meeting_attendees, coalesce(p_backup->'meeting_attendees', '[]')) x
    where exists (select 1 from public.reservations r where r.id = x.reservation_id)
  on conflict do nothing;
  get diagnostics v_att = row_count;

  insert into public.email_logs (id, reservation_id, recipient_email, email_type, delivery_status,
      error_message, attempts, last_attempt_at, sent_at, created_at)
    select x.id, x.reservation_id, x.recipient_email, x.email_type,
      case when x.delivery_status = 'sending' then 'failed' else x.delivery_status end,
      x.error_message, coalesce(x.attempts, 0), x.last_attempt_at, x.sent_at, coalesce(x.created_at, now())
    from jsonb_populate_recordset(null::public.email_logs, coalesce(p_backup->'email_logs', '[]')) x
    where exists (select 1 from public.reservations r where r.id = x.reservation_id)
  on conflict do nothing;
  get diagnostics v_logs = row_count;

  insert into public.audit_log (id, reservation_id, admin_id, admin_email, action, remarks, details, created_at)
    overriding system value
    select x.id, (select r.id from public.reservations r where r.id = x.reservation_id),
      (select u.id from auth.users u where u.id = x.admin_id),
      x.admin_email, x.action, x.remarks, coalesce(x.details, '{}'), coalesce(x.created_at, now())
    from jsonb_populate_recordset(null::public.audit_log, coalesce(p_backup->'audit_log', '[]')) x
  on conflict do nothing;
  get diagnostics v_audit = row_count;
  perform setval(pg_get_serial_sequence('public.audit_log', 'id'), (select coalesce(max(id), 0) + 1 from public.audit_log), false);

  insert into public.audit_log (admin_id, admin_email, action, details)
    values (auth.uid(), (select email from auth.users where id = auth.uid()), 'restore',
      jsonb_build_object('file_exported_at', p_backup->>'exported_at', 'reservations_added', v_added,
        'reservations_existing', v_existing, 'reservations_overlapping', v_overlap, 'reservations_invalid', v_invalid,
        'attendees_added', v_att, 'email_logs_added', v_logs, 'audit_entries_added', v_audit));

  return jsonb_build_object('reservations_added', v_added, 'reservations_existing', v_existing,
    'reservations_overlapping', v_overlap, 'reservations_invalid', v_invalid,
    'attendees_added', v_att, 'email_logs_added', v_logs, 'audit_entries_added', v_audit);
end $$;

revoke all on function public.restore_backup(jsonb) from public;
grant execute on function public.restore_backup(jsonb) to authenticated;
