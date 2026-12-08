-- 0199: record which ad click brought a website booking (DRAFT - not run anywhere yet).
-- Values are captured on wopecar.com only after the visitor clicks "Accept All"
-- and are sent by the browser with the booking insert. App and admin bookings stay null.

alter table public.bookings
  add column if not exists utm_source   text,
  add column if not exists utm_medium   text,
  add column if not exists utm_campaign text,
  add column if not exists gclid        text,
  add column if not exists fbclid       text,
  add column if not exists landing_path text,
  add column if not exists landed_at    timestamptz;

alter table public.pending_invoices
  add column if not exists utm_source   text,
  add column if not exists utm_medium   text,
  add column if not exists utm_campaign text,
  add column if not exists gclid        text,
  add column if not exists fbclid       text,
  add column if not exists landing_path text,
  add column if not exists landed_at    timestamptz;

comment on column public.bookings.utm_source is
  'Last ad click (30-day window) before a website booking, captured only with cookie consent. Null for app/admin bookings.';

-- Insert: clean values (truncate, never reject - a bad value must not break checkout)
--         and keep them only on website bookings.
-- Update: renters and anon can never change them; admins and the service role can
--         (e.g. to clear them on a customer's request).
create or replace function public.guard_booking_attribution()
returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if tg_op = 'INSERT' then
    -- Nested IF on purpose: pending_invoices has no booking_source column, and
    -- plpgsql does not promise to short-circuit AND.
    if tg_table_name = 'bookings' then
      if coalesce(new.booking_source, '') <> 'website' then
        new.utm_source := null; new.utm_medium := null; new.utm_campaign := null;
        new.gclid := null; new.fbclid := null; new.landing_path := null; new.landed_at := null;
        return new;
      end if;
    end if;
    new.utm_source   := nullif(left(btrim(new.utm_source), 150), '');
    new.utm_medium   := nullif(left(btrim(new.utm_medium), 150), '');
    new.utm_campaign := nullif(left(btrim(new.utm_campaign), 150), '');
    new.gclid        := nullif(left(btrim(new.gclid), 255), '');
    new.fbclid       := nullif(left(btrim(new.fbclid), 255), '');
    new.landing_path := nullif(left(btrim(new.landing_path), 255), '');
    if new.landed_at is not null
       and (new.landed_at > now() + interval '1 day' or new.landed_at < now() - interval '31 days') then
      new.landed_at := null;
    end if;
    return new;
  end if;

  if current_user in ('authenticated', 'anon') and not is_admin() then
    new.utm_source := old.utm_source; new.utm_medium := old.utm_medium; new.utm_campaign := old.utm_campaign;
    new.gclid := old.gclid; new.fbclid := old.fbclid;
    new.landing_path := old.landing_path; new.landed_at := old.landed_at;
  end if;
  return new;
end;
$$;

drop trigger if exists bookings_guard_attribution on public.bookings;
create trigger bookings_guard_attribution
  before insert or update on public.bookings
  for each row execute function public.guard_booking_attribution();

drop trigger if exists pending_invoices_guard_attribution on public.pending_invoices;
create trigger pending_invoices_guard_attribution
  before insert or update on public.pending_invoices
  for each row execute function public.guard_booking_attribution();

notify pgrst, 'reload schema';

-- Undo (if ever needed):
-- drop trigger if exists bookings_guard_attribution on public.bookings;
-- drop trigger if exists pending_invoices_guard_attribution on public.pending_invoices;
-- drop function if exists public.guard_booking_attribution();
-- alter table public.bookings drop column utm_source, drop column utm_medium, drop column utm_campaign,
--   drop column gclid, drop column fbclid, drop column landing_path, drop column landed_at;
-- alter table public.pending_invoices drop column utm_source, drop column utm_medium, drop column utm_campaign,
--   drop column gclid, drop column fbclid, drop column landing_path, drop column landed_at;
