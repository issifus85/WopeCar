-- Every cancellation refund in one place: what the rules say is owed, what has been returned
-- (automatically through Paystack or by hand), what is still outstanding, and a status.
--
-- Why: the admin Refunds page (0179) only listed bookings with refund_owed > 0, i.e. refunds that
-- Paystack refused and that are still waiting. A refund that went through, a refund that went
-- partly through and was then finished by hand, and every cancellation from before 0179 never
-- appeared anywhere. The bookings row also only kept running totals (refund_amount, refund_owed),
-- so it could not say what was owed in the first place once a person had settled part of it, and
-- "Mark Settled" could only write off the whole balance in one go.
--
-- What this adds:
--   booking_refunds          one row per cancelled booking that had been paid: amount due under the
--                            cancellation rules (frozen at cancellation), amount the renter paid.
--   booking_refund_payments  every amount returned: Paystack (at cancellation or by the retry sweep)
--                            and manual (bank transfer, mobile money, Paystack dashboard, cash).
--   admin_refunds            view the admin page reads: due, refunded, outstanding, status.
--   bookings_refund_ledger   trigger that fills both tables from the existing writers
--                            (cancel-booking, paystack-refund-retry) - no Edge Function redeploy.
--   admin_record_refund_payment()  record a manual refund, full or partial.
--   admin_set_refund_due()         correct the amount due (estimated backfill rows, exceptions).
--   admin_settle_booking_refund()  kept (same signature) and routed through the ledger.
--   Backfill of every past cancellation.
--
-- Needs 0179 (bookings.refund_owed etc.) to be in place first.

-- 1. Tables ------------------------------------------------------------------------------------

create table if not exists public.booking_refunds (
  booking_id uuid primary key references public.bookings(id) on delete cascade,
  amount_due numeric(12,2) not null default 0 check (amount_due >= 0),
  amount_paid numeric(12,2),
  cancelled_at timestamptz not null default now(),
  -- cancellation: recorded live by the trigger below from what cancel-booking worked out.
  -- backfill: from amounts already on the booking. backfill_estimated: worked out again from the
  -- cancellation rules for an old booking that recorded nothing - check it, adjust if needed.
  -- manual: created by an admin with admin_set_refund_due().
  origin text not null check (origin in ('cancellation', 'backfill', 'backfill_estimated', 'manual')),
  due_note text,
  due_set_by uuid references public.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.booking_refunds is
  'One row per cancelled, paid booking: the refund due under the cancellation rules. Payments against it are in booking_refund_payments; read both through the admin_refunds view.';

create table if not exists public.booking_refund_payments (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.booking_refunds(booking_id) on delete cascade,
  amount numeric(12,2) not null check (amount > 0),
  channel text not null check (channel in ('paystack', 'manual')),
  method text not null check (method in ('paystack', 'bank_transfer', 'mobile_money', 'paystack_dashboard', 'cash', 'other')),
  reference text,
  note text,
  recorded_by uuid references public.users(id) on delete set null,
  recorded_by_name text,
  created_at timestamptz not null default now()
);

create index if not exists booking_refund_payments_booking_idx on public.booking_refund_payments (booking_id, created_at);

alter table public.booking_refunds enable row level security;
alter table public.booking_refund_payments enable row level security;

drop policy if exists "Admins read refunds" on public.booking_refunds;
create policy "Admins read refunds" on public.booking_refunds for select using (public.is_admin());
drop policy if exists "Admins read refund payments" on public.booking_refund_payments;
create policy "Admins read refund payments" on public.booking_refund_payments for select using (public.is_admin());
-- No write policies: rows are written only by the trigger and the admin_* functions below.

drop trigger if exists booking_refunds_set_updated_at on public.booking_refunds;
create trigger booking_refunds_set_updated_at before update on public.booking_refunds
  for each row execute function public.set_updated_at();

-- 2. The cancellation rules, in SQL (for the backfill only) ------------------------------------
--    Mirrors supabase/functions/_shared/cancellationRefund.ts planCancellationRefund(). Live
--    cancellations never use this: their amount comes from cancel-booking itself.

create or replace function public.refund_parse_pickup(p_date date, p_time text)
returns timestamptz
language plpgsql
immutable
as $fn$
declare
  m text[];
  h int;
  mi int;
begin
  m := regexp_match(btrim(coalesce(p_time, '')), '^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM|am|pm)$');
  if m is not null then
    h := (m[1]::int % 12) + case when upper(m[3]) = 'PM' then 12 else 0 end;
    mi := m[2]::int;
  else
    m := regexp_match(btrim(coalesce(p_time, '')), '^(\d{1,2}):(\d{2})(?::\d{2})?$');
    if m is not null and m[1]::int <= 23 and m[2]::int <= 59 then
      h := m[1]::int;
      mi := m[2]::int;
    else
      h := 10; -- same fallback as cancel-booking
      mi := 0;
    end if;
  end if;
  -- Ghana is UTC all year, and the Edge Functions run in UTC.
  return (p_date + make_time(h, mi, 0)) at time zone 'UTC';
end;
$fn$;

create or replace function public.booking_amount_paid(p_booking_id uuid)
returns table (paid numeric, deposit numeric)
language sql
stable
security definer
set search_path = public
as $fn$
  with b as (select total_cost, security_deposit from public.bookings where id = p_booking_id),
  first_mod as (
    select old_total_cost, old_security_deposit from public.booking_modifications
    where booking_id = p_booking_id order by created_at asc limit 1
  ),
  charged as (
    select coalesce(sum(amount_charged) filter (where amount_charged > 0), 0) as extra
    from public.booking_modifications where booking_id = p_booking_id
  ),
  base as (
    select
      round(coalesce((select old_total_cost from first_mod), b.total_cost, 0) + (select extra from charged), 2) as paid,
      coalesce((select coalesce(old_security_deposit, b.security_deposit) from first_mod), b.security_deposit, 0) as deposit
    from b
  )
  select paid, least(paid, greatest(0, deposit)) from base;
$fn$;

create or replace function public.estimate_cancellation_refund_due(p_booking_id uuid, p_cancelled_at timestamptz)
returns table (amount_due numeric, percentage numeric, amount_paid numeric, in_trip boolean)
language plpgsql
stable
security definer
set search_path = public
as $fn$
declare
  v_full numeric;
  v_partial numeric;
  v_pct numeric;
  v_pickup timestamptz;
  v_hours numeric;
  v_paid numeric;
  v_deposit numeric;
begin
  select coalesce((select (value #>> '{}')::numeric from public.app_settings where key = 'cancellation_full_refund_hours'), 48),
         coalesce((select (value #>> '{}')::numeric from public.app_settings where key = 'cancellation_partial_refund_hours'), 24),
         coalesce((select (value #>> '{}')::numeric from public.app_settings where key = 'cancellation_partial_refund_percentage'), 0.5)
    into v_full, v_partial, v_pct;

  select public.refund_parse_pickup(start_date, pickup_time) into v_pickup from public.bookings where id = p_booking_id;
  select p.paid, p.deposit into v_paid, v_deposit from public.booking_amount_paid(p_booking_id) p;
  v_hours := extract(epoch from (v_pickup - p_cancelled_at)) / 3600;

  if v_hours < 0 then
    return query select 0::numeric, 0::numeric, v_paid, true;
    return;
  end if;
  percentage := case when v_hours >= v_full then 1 when v_hours >= v_partial then v_pct else 0 end;
  return query select round(v_deposit + (v_paid - v_deposit) * percentage, 2), percentage, v_paid, false;
end;
$fn$;

revoke all on function public.booking_amount_paid(uuid) from public, anon;
revoke all on function public.estimate_cancellation_refund_due(uuid, timestamptz) from public, anon;

-- 3. The view the admin page reads -------------------------------------------------------------

create or replace view public.admin_refunds
with (security_invoker = true)
as
select
  r.booking_id,
  b.booking_ref,
  b.renter_id,
  b.car_id,
  b.start_date,
  b.end_date,
  b.payment_status,
  b.payment_ref,
  b.cancellation_reason,
  r.cancelled_at,
  r.origin,
  r.amount_paid,
  r.amount_due,
  r.due_note,
  coalesce(p.paystack, 0)::numeric(12,2) as refunded_paystack,
  coalesce(p.manual, 0)::numeric(12,2) as refunded_manual,
  coalesce(p.total, 0)::numeric(12,2) as refunded_total,
  greatest(0, round(r.amount_due - coalesce(p.total, 0), 2))::numeric(12,2) as outstanding,
  case
    when r.amount_due <= 0.009 and coalesce(p.total, 0) <= 0.009 then 'not_due'
    when r.amount_due - coalesce(p.total, 0) <= 0.009 then 'completed'
    when coalesce(p.total, 0) > 0.009 then 'partial'
    else 'open'
  end as refund_status,
  (coalesce(b.refund_owed, 0) > 0) as auto_retry_active,
  b.refund_owed,
  b.refund_error,
  b.refund_attempts,
  b.refund_last_attempt_at,
  p.last_refund_at
from public.booking_refunds r
join public.bookings b on b.id = r.booking_id
left join lateral (
  select
    sum(amount) filter (where channel = 'paystack') as paystack,
    sum(amount) filter (where channel = 'manual') as manual,
    sum(amount) as total,
    max(created_at) as last_refund_at
  from public.booking_refund_payments x
  where x.booking_id = r.booking_id
) p on true;

revoke all on public.admin_refunds from anon;
grant select on public.admin_refunds to authenticated;

-- 4. Live recording: one trigger on bookings catches every writer ------------------------------
--    cancel-booking sets status = 'cancelled' together with refund_amount (what Paystack took) and
--    refund_owed (what it refused) in one update, so due = increase in refund_amount + refund_owed.
--    paystack-refund-retry raises refund_amount as it succeeds -> a Paystack payment row.
--    The admin_* functions below write their own rows and switch this off for their own update.

create or replace function public.bookings_refund_ledger()
returns trigger
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_delta numeric := round(coalesce(new.refund_amount, 0) - coalesce(old.refund_amount, 0), 2);
  v_newly_cancelled boolean := new.status = 'cancelled' and old.status is distinct from 'cancelled';
  v_exists boolean;
  v_paid numeric;
  v_in_trip boolean;
  v_uid uuid := auth.uid();
  v_name text;
begin
  if coalesce(current_setting('wopecar.refund_ledger_skip', true), '') = 'on' then
    return null;
  end if;

  select exists (select 1 from public.booking_refunds where booking_id = new.id) into v_exists;

  if not v_exists and new.status = 'cancelled'
     and ((v_newly_cancelled and old.payment_status = 'paid') or v_delta > 0 or coalesce(new.refund_owed, 0) > coalesce(old.refund_owed, 0)) then
    select p.paid into v_paid from public.booking_amount_paid(new.id) p;
    v_in_trip := public.refund_parse_pickup(new.start_date, new.pickup_time) < now();
    insert into public.booking_refunds (booking_id, amount_due, amount_paid, cancelled_at, origin, due_note)
    values (
      new.id,
      round(greatest(0, v_delta) + coalesce(new.refund_owed, 0), 2),
      v_paid,
      now(),
      'cancellation',
      case when v_in_trip and greatest(0, v_delta) + coalesce(new.refund_owed, 0) = 0
           then 'Trip had already started: no refund for unused days (Terms 5.2). The security deposit is returned after the inspection.' end
    )
    on conflict (booking_id) do nothing;
    v_exists := true;
  end if;

  if v_delta > 0 and v_exists then
    if v_uid is null then
      -- Service role = cancel-booking or paystack-refund-retry: money moved through Paystack.
      insert into public.booking_refund_payments (booking_id, amount, channel, method, reference, note)
      values (new.id, v_delta, 'paystack', 'paystack', new.payment_ref,
              case when v_newly_cancelled then 'Refunded automatically at cancellation' else 'Refunded by the automatic retry' end);
    else
      -- A person changed refund_amount directly on the booking.
      select coalesce(nullif(btrim(coalesce(full_name, '')), ''), email) into v_name from public.users where id = v_uid;
      insert into public.booking_refund_payments (booking_id, amount, channel, method, note, recorded_by, recorded_by_name)
      values (new.id, v_delta, 'manual', 'other', 'Refund amount edited directly on the booking', v_uid, v_name);
    end if;
  end if;

  return null;
end;
$fn$;

drop trigger if exists bookings_refund_ledger on public.bookings;
create trigger bookings_refund_ledger
  after update of status, refund_amount, refund_owed on public.bookings
  for each row execute function public.bookings_refund_ledger();

-- 5. Admin actions ------------------------------------------------------------------------------

-- Record money returned outside the automatic Paystack refund. Full or partial.
create or replace function public.admin_record_refund_payment(
  p_booking_id uuid,
  p_amount numeric,
  p_method text,
  p_reference text default null,
  p_note text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_amount numeric(12,2) := round(coalesce(p_amount, 0), 2);
  v_ref text := nullif(btrim(coalesce(p_reference, '')), '');
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_due numeric(12,2);
  v_refunded numeric(12,2);
  v_left numeric(12,2);
  v_done boolean;
  v_name text;
begin
  if not public.is_admin() then
    raise exception 'Only an admin can record a refund.';
  end if;
  if p_method is null or p_method not in ('bank_transfer', 'mobile_money', 'paystack_dashboard', 'cash', 'other') then
    raise exception 'Choose how the refund was sent.';
  end if;
  if v_amount <= 0 then
    raise exception 'Enter the amount that was refunded.';
  end if;
  if v_ref is null and v_note is null then
    raise exception 'Add the transfer reference or a note saying how it was sent.';
  end if;

  perform 1 from public.bookings where id = p_booking_id for update;
  if not found then
    raise exception 'Booking not found.';
  end if;
  select amount_due into v_due from public.booking_refunds where booking_id = p_booking_id for update;
  if not found then
    raise exception 'This booking has no refund record yet. Set the amount due first.';
  end if;

  select coalesce(sum(amount), 0) into v_refunded from public.booking_refund_payments where booking_id = p_booking_id;
  v_left := round(v_due - v_refunded, 2);
  if v_left <= 0.009 then
    raise exception 'Nothing is outstanding on this refund.';
  end if;
  if v_amount > v_left + 0.009 then
    raise exception 'That is more than the GH₵% still outstanding. Correct the amount due first if more was owed.', to_char(v_left, 'FM999,999,990.00');
  end if;
  v_done := v_left - v_amount <= 0.009;

  select coalesce(nullif(btrim(coalesce(full_name, '')), ''), email) into v_name from public.users where id = auth.uid();

  insert into public.booking_refund_payments (booking_id, amount, channel, method, reference, note, recorded_by, recorded_by_name)
  values (p_booking_id, v_amount, 'manual', p_method, v_ref, v_note, auth.uid(), v_name);

  -- Keep the booking's running totals in step, and stop the Paystack retry from sending money that
  -- has now gone out by hand.
  perform set_config('wopecar.refund_ledger_skip', 'on', true);
  update public.bookings
     set refund_amount = round(coalesce(refund_amount, 0) + v_amount, 2),
         refund_owed = case when v_done then 0 else greatest(0, round(coalesce(refund_owed, 0) - v_amount, 2)) end,
         refund_plan = case when v_done then null else refund_plan end,
         refund_error = case when v_done then null else refund_error end,
         payment_status = case when v_done and payment_status = 'paid' then 'refunded' else payment_status end
   where id = p_booking_id;
  perform set_config('wopecar.refund_ledger_skip', 'off', true);
end;
$fn$;

revoke all on function public.admin_record_refund_payment(uuid, numeric, text, text, text) from public, anon;
grant execute on function public.admin_record_refund_payment(uuid, numeric, text, text, text) to authenticated;

-- Correct the amount due (an estimated backfill row, or a goodwill exception). Never raises the
-- automatic Paystack retry: it can only lower what the sweep still tries to send.
create or replace function public.admin_set_refund_due(p_booking_id uuid, p_amount numeric, p_note text)
returns void
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_amount numeric(12,2) := round(coalesce(p_amount, -1), 2);
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_status text;
  v_refunded numeric(12,2);
  v_left numeric(12,2);
  v_paid numeric;
begin
  if not public.is_admin() then
    raise exception 'Only an admin can change a refund amount.';
  end if;
  if v_amount < 0 then
    raise exception 'Enter the amount due (0 or more).';
  end if;
  if v_note is null then
    raise exception 'Say why the amount due is being set or changed.';
  end if;

  select status into v_status from public.bookings where id = p_booking_id for update;
  if not found then
    raise exception 'Booking not found.';
  end if;
  if v_status <> 'cancelled' then
    raise exception 'Only a cancelled booking can have a cancellation refund.';
  end if;

  select p.paid into v_paid from public.booking_amount_paid(p_booking_id) p;
  insert into public.booking_refunds (booking_id, amount_due, amount_paid, origin, due_note, due_set_by)
  values (p_booking_id, v_amount, v_paid, 'manual', v_note, auth.uid())
  on conflict (booking_id) do update
    set amount_due = excluded.amount_due, due_note = excluded.due_note, due_set_by = excluded.due_set_by;

  select coalesce(sum(amount), 0) into v_refunded from public.booking_refund_payments where booking_id = p_booking_id;
  v_left := greatest(0, round(v_amount - v_refunded, 2));

  perform set_config('wopecar.refund_ledger_skip', 'on', true);
  update public.bookings
     set refund_owed = least(coalesce(refund_owed, 0), v_left),
         refund_plan = case when v_left <= 0.009 then null else refund_plan end,
         refund_error = case when v_left <= 0.009 then null else refund_error end
   where id = p_booking_id and coalesce(refund_owed, 0) > v_left;
  perform set_config('wopecar.refund_ledger_skip', 'off', true);
end;
$fn$;

revoke all on function public.admin_set_refund_due(uuid, numeric, text) from public, anon;
grant execute on function public.admin_set_refund_due(uuid, numeric, text) to authenticated;

-- The 0179 "Mark Settled" button: same signature, now records the whole outstanding balance as a
-- manual refund in the ledger (instead of only bumping refund_amount).
create or replace function public.admin_settle_booking_refund(p_booking_id uuid, p_note text)
returns void
language plpgsql
security definer
set search_path = public
as $fn$
declare
  v_left numeric(12,2);
begin
  if not public.is_admin() then
    raise exception 'Only an admin can settle a refund.';
  end if;
  select greatest(0, round(r.amount_due - coalesce((select sum(amount) from public.booking_refund_payments x where x.booking_id = r.booking_id), 0), 2))
    into v_left from public.booking_refunds r where r.booking_id = p_booking_id;
  if coalesce(v_left, 0) <= 0 then
    raise exception 'This booking has no outstanding refund.';
  end if;
  perform public.admin_record_refund_payment(p_booking_id, v_left, 'other', null, p_note);
end;
$fn$;

revoke all on function public.admin_settle_booking_refund(uuid, text) from public, anon;
grant execute on function public.admin_settle_booking_refund(uuid, text) to authenticated;

-- 6. Backfill every past cancellation that had been paid ---------------------------------------
--    Cancellation time = the first "Booking cancelled" notification cancel-booking sent (falls back
--    to the booking's updated_at).

with c as (
  select
    b.id,
    b.payment_status,
    b.payment_ref,
    coalesce(b.refund_amount, 0) as refund_amount,
    coalesce(b.refund_owed, 0) as refund_owed,
    coalesce(
      (select min(n.created_at) from public.notifications n where n.booking_id = b.id and n.type = 'booking_cancelled'),
      b.updated_at
    ) as cancelled_at
  from public.bookings b
  where b.status = 'cancelled'
    and not exists (select 1 from public.booking_refunds r where r.booking_id = b.id)
    and (b.payment_status in ('paid', 'refunded') or coalesce(b.refund_amount, 0) > 0 or coalesce(b.refund_owed, 0) > 0)
),
e as (
  select c.*, est.amount_due as est_due, est.amount_paid as est_paid, est.in_trip
  from c cross join lateral public.estimate_cancellation_refund_due(c.id, c.cancelled_at) est
)
insert into public.booking_refunds (booking_id, amount_due, amount_paid, cancelled_at, origin, due_note)
select
  id,
  case when refund_amount > 0 or refund_owed > 0 then round(refund_amount + refund_owed, 2) else est_due end,
  est_paid,
  cancelled_at,
  case when refund_amount > 0 or refund_owed > 0 then 'backfill' else 'backfill_estimated' end,
  case
    when refund_amount > 0 or refund_owed > 0 then null
    when in_trip then 'Estimated from the cancellation rules: trip had already started, no refund for unused days (Terms 5.2).'
    else 'Estimated from the cancellation rules at the time of cancellation - nothing was recorded on the booking. Check and adjust if needed.'
  end
from e;

-- Hand settlements recorded through 0179's "Mark Settled".
insert into public.booking_refund_payments (booking_id, amount, channel, method, note, recorded_by, recorded_by_name, created_at)
select s.booking_id, s.amount, 'manual', 'other', s.note, s.settled_by, s.settled_by_name, s.created_at
from public.booking_refund_settlements s
join public.booking_refunds r on r.booking_id = s.booking_id and r.origin in ('backfill', 'backfill_estimated')
where s.amount > 0
  and not exists (select 1 from public.booking_refund_payments p where p.booking_id = s.booking_id);

-- The rest of refund_amount went back through Paystack.
insert into public.booking_refund_payments (booking_id, amount, channel, method, reference, note, created_at)
select b.id,
       round(b.refund_amount - coalesce((select sum(s.amount) from public.booking_refund_settlements s where s.booking_id = b.id), 0), 2),
       'paystack', 'paystack', b.payment_ref, 'Recorded on the booking before refunds were itemised', r.cancelled_at
from public.bookings b
join public.booking_refunds r on r.booking_id = b.id and r.origin = 'backfill'
where round(coalesce(b.refund_amount, 0) - coalesce((select sum(s.amount) from public.booking_refund_settlements s where s.booking_id = b.id), 0), 2) > 0
  and not exists (select 1 from public.booking_refund_payments p where p.booking_id = b.id and p.channel = 'paystack');

-- Old bookings already marked 'refunded' without an amount: the refund was made, amount unknown -
-- count the estimate as refunded so they show as completed, not open.
insert into public.booking_refund_payments (booking_id, amount, channel, method, reference, note, created_at)
select r.booking_id, r.amount_due, 'paystack', 'paystack', b.payment_ref,
       'Booking was marked refunded before amounts were recorded - amount estimated', r.cancelled_at
from public.booking_refunds r
join public.bookings b on b.id = r.booking_id
where r.origin = 'backfill_estimated'
  and b.payment_status = 'refunded'
  and r.amount_due > 0
  and not exists (select 1 from public.booking_refund_payments p where p.booking_id = r.booking_id);
