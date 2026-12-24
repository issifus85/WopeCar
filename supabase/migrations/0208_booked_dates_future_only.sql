-- Booked cars showing "Available" on the app Search tab (Dec 23 2026).
--
-- get_booked_dates_for_cars() returned one row per booked day for EVERY
-- booking ever made, past ones included. Called for the whole fleet (the
-- Search list and the website /book-a-car list pass all ~77 active car ids)
-- it returned 1,119 rows on prod, but PostgREST caps an RPC response at
-- 1,000 rows. The last 119 rows - the newest bookings, i.e. the ones that
-- matter - were silently dropped, so the client saw no booking for today on
-- cars that were in fact out on a trip and labelled them "Available"
-- instead of "From <date>". The website's date-range search used the same
-- call, so it could list a booked car as free for the searched dates too.
--
-- Fix: only return days from yesterday onward (yesterday covers a renter
-- whose phone is still on the previous calendar day). No caller needs past
-- days: the badges scan forward from today, search ranges start today or
-- later, and the date pickers disable past days. Rows are now ordered so
-- clients can page through the result with .range() if it ever nears the
-- cap again. Same signature and grants, same paid / 30-minute-pending rule
-- as 0096.
create or replace function public.get_booked_dates_for_cars(p_car_ids uuid[])
returns table (car_id uuid, date date)
language sql
security definer
set search_path = public
stable
as $$
  select b.car_id,
         generate_series(greatest(b.start_date, current_date - 1), b.end_date, interval '1 day')::date as date
  from bookings b
  where b.car_id = any(p_car_ids)
    and b.end_date >= current_date - 1
    and b.status <> 'cancelled'
    and (
      b.payment_status = 'paid'
      or (b.payment_status = 'unpaid' and b.status = 'pending' and b.created_at > now() - interval '30 minutes')
    )
  order by 1, 2;
$$;
