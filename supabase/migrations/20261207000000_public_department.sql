-- Public schedule also shows the requestor's department for booked slots.
-- Still no names, emails or descriptions. (Return type changes, so drop first.)
drop function if exists public.get_public_schedule(date);
create function public.get_public_schedule(p_date date)
returns table (start_time time, end_time time, status public.reservation_status, meeting_title text, department text)
language sql stable security definer set search_path = public as $$
  select r.start_time, r.end_time, r.status,
         case when r.status = 'approved' then r.meeting_title else null end,
         r.department
  from public.reservations r
  where r.meeting_date = p_date and r.status in ('pending', 'approved')
  order by r.start_time;
$$;
revoke all on function public.get_public_schedule(date) from public;
grant execute on function public.get_public_schedule(date) to anon, authenticated;
