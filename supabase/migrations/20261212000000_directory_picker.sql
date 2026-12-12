-- The request form now lets employees pick attendees from the GBF directory by
-- department, so the list (email, name, department only) is readable by the public page.
create or replace function public.list_directory()
returns table (email text, full_name text, department text)
language sql stable security definer set search_path = public as $$
  select email, full_name, department from public.directory order by department nulls last, email;
$$;

-- Admin: set (or clear, with null/empty) the department of several emails at once.
create or replace function public.set_directory_department(p_emails text[], p_department text)
returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if not public.is_admin() then raise exception 'Not authorized.' using errcode = '42501'; end if;
  update public.directory set department = nullif(left(btrim(coalesce(p_department, '')), 120), '')
   where email = any (select lower(btrim(e)) from unnest(p_emails) e);
  get diagnostics n = row_count;
  perform public.log_admin_action(null, 'directory_edit', jsonb_build_object('count', n, 'department', p_department));
  return n;
end $$;

create or replace function public.delete_directory_entries(p_emails text[])
returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if not public.is_admin() then raise exception 'Not authorized.' using errcode = '42501'; end if;
  delete from public.directory where email = any (select lower(btrim(e)) from unnest(p_emails) e);
  get diagnostics n = row_count;
  perform public.log_admin_action(null, 'directory_delete', jsonb_build_object('count', n));
  return n;
end $$;

revoke all on function public.list_directory(), public.set_directory_department(text[], text), public.delete_directory_entries(text[]) from public;
grant execute on function public.list_directory() to anon, authenticated;
grant execute on function public.set_directory_department(text[], text), public.delete_directory_entries(text[]) to authenticated;
