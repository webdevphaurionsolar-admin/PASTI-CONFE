-- Newer Supabase projects no longer grant table access to API roles by default.
-- Grant it explicitly; Row Level Security still limits authenticated users to admins only.
grant usage on schema public to authenticated, service_role;
grant select on public.admins, public.reservations, public.meeting_attendees, public.email_logs, public.audit_log to authenticated;
grant select, insert, update, delete on public.admins, public.reservations, public.meeting_attendees, public.email_logs, public.audit_log to service_role;
