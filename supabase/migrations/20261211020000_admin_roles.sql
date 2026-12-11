-- Roles: 'developer' can create, reset and remove administrators (through the
-- manage-admins Edge Function); 'admin' runs the reservations.
alter table public.admins add column if not exists role text not null default 'admin' check (role in ('admin', 'developer'));

create or replace function public.my_admin_role()
returns text language sql stable security definer set search_path = public as $$
  select role from public.admins where user_id = auth.uid();
$$;

-- Used only by the manage-admins Edge Function (service role).
create or replace function public.auth_user_id_by_email(p_email text)
returns uuid language sql stable security definer set search_path = public, auth as $$
  select id from auth.users where lower(email) = lower(btrim(p_email)) limit 1;
$$;

revoke all on function public.my_admin_role(), public.auth_user_id_by_email(text) from public;
grant execute on function public.my_admin_role() to authenticated;
grant execute on function public.auth_user_id_by_email(text) to service_role;
grant select, insert, update, delete on public.admins to service_role;
