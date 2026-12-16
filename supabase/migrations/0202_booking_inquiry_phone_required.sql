-- Every new booking inquiry must carry a phone number (Dec 16 2026).
-- The website's Support and car-page Inquiry forms now require one, but
-- visitors insert straight into booking_inquiries with the anon key, so the
-- rule also has to live in the database.
--
-- A BEFORE INSERT trigger, not a CHECK constraint: 19 older inquiries have no
-- phone, and Postgres re-checks even a NOT VALID constraint whenever a row is
-- updated, which would block admins from changing those rows' status. The
-- trigger only looks at new rows, so the old ones stay editable.

create or replace function public.require_booking_inquiry_phone()
returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  new.phone := nullif(btrim(new.phone), '');
  if new.phone is null or length(regexp_replace(new.phone, '\D', '', 'g')) < 9 then
    raise exception 'A valid phone number is required.' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_require_booking_inquiry_phone on public.booking_inquiries;
create trigger trg_require_booking_inquiry_phone
  before insert on public.booking_inquiries
  for each row execute function public.require_booking_inquiry_phone();
