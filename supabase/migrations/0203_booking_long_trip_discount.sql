-- Long-trip (length-of-stay) discount saved on the booking.
--
-- Until now only the net rental_cost was stored, so:
--   * booking details could not show the discount, and
--   * a modification re-picked the tier from the NEW trip length, so extending a 5-day trip past 14 days gave the whole trip 5% off.
--
-- New rules (Dec 17 2026):
--   * The tier is decided by the FIRST booking and kept in long_trip_discount. A modification can keep it (or drop to a lower tier when the trip
--     gets shorter than it needs) but never gains one the first booking didn't have.
--   * The discount covers the rental AND travel add-ons (a percentage tier takes the same % off both; a flat tier stays a fixed amount off the rental).
--   * rental_cost / addons_cost stay NET (after the discount), so every total formula is unchanged. The discount is kept alongside them:
--       long_trip_discount_amount  = the whole long-trip discount in GHS (rental part + add-on part)
--       long_trip_discount_addons  = the part of it taken off the add-ons
--     Gross rental for display = rental_cost + (long_trip_discount_amount - long_trip_discount_addons); gross add-ons = addons_cost + long_trip_discount_addons.

alter table bookings add column if not exists long_trip_discount jsonb;
alter table bookings add column if not exists long_trip_discount_amount numeric not null default 0;
alter table bookings add column if not exists long_trip_discount_addons numeric not null default 0;

comment on column bookings.long_trip_discount is 'Long-trip tier {minDays,type,value} the FIRST booking qualified for; modifications never gain a richer one.';
comment on column bookings.long_trip_discount_amount is 'Long-trip discount on this booking in GHS (rental + add-ons), already taken off rental_cost/addons_cost.';
comment on column bookings.long_trip_discount_addons is 'Part of long_trip_discount_amount taken off the travel add-ons.';

-- Backfill existing bookings (once: only rows not set yet).
--   tier  = the car's tier for the trip length as FIRST booked (the old dates of the earliest modification, else today's billable days)
--   amount = what the CURRENT rental already has taken off, from the tier for the current billable days (add-ons were not discounted before).
-- Both use the car's current tiers, so they are close estimates for older bookings.
with src as (
  select b.id, b.billable_days, b.rental_cost, c.length_of_stay_discounts as tiers,
         coalesce((
           select greatest(1, (m.old_end_date::date - m.old_start_date::date))
           from booking_modifications m
           where m.booking_id = b.id and m.old_start_date is not null and m.old_end_date is not null
           order by m.created_at
           limit 1
         ), b.billable_days) as first_days
  from bookings b
  join cars c on c.id = b.car_id
  where b.long_trip_discount is null
    and jsonb_typeof(c.length_of_stay_discounts) = 'array'
    and jsonb_array_length(c.length_of_stay_discounts) > 0
),
tiers as (
  select s.id, s.billable_days, s.rental_cost, s.first_days, t as tier,
         (t->>'minDays')::int as min_days, (t->>'value')::numeric as val, t->>'type' as typ
  from src s, jsonb_array_elements(s.tiers) t
  where coalesce((t->>'minDays')::int, 0) > 0
    and coalesce((t->>'value')::numeric, 0) > 0
    and t->>'type' in ('percentage', 'flat')
),
picked as (
  select s.id,
         (select tr.tier from tiers tr where tr.id = s.id and tr.min_days <= s.first_days order by tr.min_days desc limit 1) as first_tier,
         (select case
                   when tr.typ = 'percentage' and tr.val < 100 then round(s.rental_cost * tr.val / (100 - tr.val), 2)
                   when tr.typ = 'flat' then tr.val
                   else 0
                 end
            from tiers tr where tr.id = s.id and tr.min_days <= s.billable_days order by tr.min_days desc limit 1) as current_amount
  from src s
)
update bookings b
set long_trip_discount = p.first_tier,
    long_trip_discount_amount = coalesce(p.current_amount, 0)
from picked p
where p.id = b.id
  and (p.first_tier is not null or coalesce(p.current_amount, 0) > 0);
