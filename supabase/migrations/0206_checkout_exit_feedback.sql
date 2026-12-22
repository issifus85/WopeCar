-- 0206: tell deliberate "Save & Pay Later" saves apart from silent drop-offs, and ask why people don't pay now.
--
-- 1) bookings.saved_for_later_at
--    On wopecar.com a Save & Pay Later creates pending_invoices rows only (no bookings row exists until the
--    renter resumes and pays - see the website's lib/data/pendingInvoices.ts). So the save time already lives
--    in pending_invoices.created_at; this column copies it onto the booking that is created when the saved
--    draft is resumed, so "saved -> paid" is one subtraction on bookings: paid_at - saved_for_later_at.
--    The website sends it with the booking insert. It is never cleared when the booking is paid.
--    App and admin bookings leave it null.
alter table public.bookings add column if not exists saved_for_later_at timestamptz;

comment on column public.bookings.saved_for_later_at is
  'When the renter pressed Save & Pay Later for this trip (copied from pending_invoices.created_at when the saved draft was resumed into this booking). Null if never saved. Kept after payment so paid_at - saved_for_later_at measures the gap.';

-- Renters (and anon) can't rewrite it after insert; on insert a value that can't be a real save
-- (in the future, or older than a 24h hold plus slack) is dropped rather than rejected, so checkout never breaks.
-- Admins and the service role can change it.
create or replace function public.guard_booking_saved_for_later()
returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if current_user in ('authenticated', 'anon') and not is_admin() then
    if tg_op = 'INSERT' then
      if new.saved_for_later_at is not null
         and (new.saved_for_later_at > now() + interval '5 minutes' or new.saved_for_later_at < now() - interval '3 days') then
        new.saved_for_later_at := null;
      end if;
    else
      new.saved_for_later_at := old.saved_for_later_at;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists bookings_guard_saved_for_later on public.bookings;
create trigger bookings_guard_saved_for_later
  before insert or update on public.bookings
  for each row execute function public.guard_booking_saved_for_later();

-- 2) checkout_exit_feedback: one answer to "what would help you book now?" / "what stopped you?"
--    There is no bookings row on the website's payment step, so a row is tied to the checkout by:
--      cart_group_id + booking_ref - set for trigger 'save_for_later' (join pending_invoices.cart_group_id;
--                                     the resumed booking carries saved_for_later_at)
--      car_ids                      - the cars in the cart, always set
--    renter_id is taken from the caller's session inside the function, never from the request body.
create table if not exists public.checkout_exit_feedback (
  id             uuid primary key default gen_random_uuid(),
  booking_ref    text,
  cart_group_id  uuid,
  car_ids        uuid[] not null default '{}',
  renter_id      uuid references auth.users(id) on delete set null,
  trigger        text not null check (trigger in ('save_for_later', 'leave')),
  reason         text not null check (reason in ('price_higher', 'prefer_mobile_money', 'still_comparing', 'payment_page_failed')),
  note           text check (note is null or char_length(note) <= 140),
  total_cost     numeric,
  device         text check (device is null or device in ('mobile', 'tablet', 'desktop')),
  created_at     timestamptz not null default now()
);

comment on table public.checkout_exit_feedback is
  'Checkout exit question answers from wopecar.com (one per checkout). Written only by log_checkout_exit_feedback() via /api/checkout-exit-feedback; no public reads.';

create index if not exists checkout_exit_feedback_created_at_idx on public.checkout_exit_feedback (created_at desc);
create index if not exists checkout_exit_feedback_cart_group_idx on public.checkout_exit_feedback (cart_group_id) where cart_group_id is not null;

-- RLS on, no policies: anon/authenticated can neither read nor write the table directly.
alter table public.checkout_exit_feedback enable row level security;
revoke all on public.checkout_exit_feedback from anon, authenticated;

/**
 * The only way in. SECURITY DEFINER because the website has no service-role key: its server routes call
 * Supabase with the anon key (plus, here, the renter's own access token when signed in) - the same pattern as
 * log_consent_event (0195). Every value is checked or trimmed; it returns nothing and touches nothing else.
 * At most one row per cart_group_id, so a replayed save can't stack answers.
 */
create or replace function public.log_checkout_exit_feedback(
  p_trigger       text,
  p_reason        text,
  p_note          text default null,
  p_total_cost    numeric default null,
  p_device        text default null,
  p_booking_ref   text default null,
  p_cart_group_id uuid default null,
  p_car_ids       uuid[] default '{}'
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_trigger is null or p_trigger not in ('save_for_later', 'leave') then return; end if;
  if p_reason is null or p_reason not in ('price_higher', 'prefer_mobile_money', 'still_comparing', 'payment_page_failed') then return; end if;
  if p_cart_group_id is not null and exists (select 1 from checkout_exit_feedback where cart_group_id = p_cart_group_id) then return; end if;

  insert into checkout_exit_feedback (booking_ref, cart_group_id, car_ids, renter_id, trigger, reason, note, total_cost, device)
  values (
    nullif(left(btrim(p_booking_ref), 40), ''),
    p_cart_group_id,
    coalesce(p_car_ids[1:10], '{}'),
    auth.uid(),
    p_trigger,
    p_reason,
    nullif(left(btrim(p_note), 140), ''),
    case when p_total_cost >= 0 and p_total_cost < 100000000 then round(p_total_cost, 2) end,
    case when p_device in ('mobile', 'tablet', 'desktop') then p_device end
  );
end;
$$;

revoke all on function public.log_checkout_exit_feedback(text, text, text, numeric, text, text, uuid, uuid[]) from public;
grant execute on function public.log_checkout_exit_feedback(text, text, text, numeric, text, text, uuid, uuid[]) to anon, authenticated;

-- 3) rate_limit_check: allow the 'exitq:' key prefix used by /api/checkout-exit-feedback (an unknown prefix is
--    silently throttled to zero). Body is 0195's verbatim apart from the regex.
create or replace function public.rate_limit_check(p_key text, p_max integer, p_window_seconds integer)
returns boolean
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_count integer;
begin
  if p_key is null or length(p_key) > 120 or p_key !~ '^(subscribe|inquiry|signup|consent|exitq):' or p_max < 1 or p_window_seconds < 1 or p_window_seconds > 86400 then
    return false;
  end if;

  if random() < 0.02 then
    delete from rate_limit_hits where at < now() - interval '2 days';
  end if;

  insert into rate_limit_hits (key) values (p_key);
  select count(*) into v_count from rate_limit_hits where key = p_key and at > now() - make_interval(secs => p_window_seconds);
  return v_count <= p_max;
end;
$function$;

notify pgrst, 'reload schema';

-- Undo (if ever needed):
-- drop function if exists public.log_checkout_exit_feedback(text, text, text, numeric, text, text, uuid, uuid[]);
-- drop table if exists public.checkout_exit_feedback;
-- drop trigger if exists bookings_guard_saved_for_later on public.bookings;
-- drop function if exists public.guard_booking_saved_for_later();
-- alter table public.bookings drop column if exists saved_for_later_at;
-- (rate_limit_check: re-run 0195's definition to drop 'exitq')
