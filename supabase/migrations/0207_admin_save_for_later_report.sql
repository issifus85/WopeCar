-- 0207: admin report behind wopecar-admin Bookings > Saved for Later.
-- One row per Save & Pay Later (a pending_invoices cart group) with what became of it and the renter's exit
-- answer if they gave one (0206), plus one row per "left without paying or saving" answer.
-- Admin only: SECURITY DEFINER so it can join pending_invoices / users / checkout_exit_feedback without opening
-- any of those to direct reads, and it refuses anyone is_admin() says no to.
create or replace function public.admin_save_for_later_report(p_from timestamptz default null, p_to timestamptz default null)
returns table (
  kind          text,         -- 'saved' | 'left'
  occurred_at   timestamptz,  -- when they saved / answered on leaving
  cart_group_id uuid,
  booking_refs  text[],
  renter_id     uuid,
  renter_name   text,
  renter_email  text,
  renter_phone  text,
  car_names     text[],
  total_cost    numeric,
  outcome       text,         -- saved: 'paid' | 'expired' | 'open'; left: 'paid_later' | 'not_paid'
  paid_at       timestamptz,
  reason        text,         -- null = no answer
  note          text,
  device        text
)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
begin
  if not public.is_admin() then
    raise exception 'Admins only.';
  end if;

  return query
  with groups as (
    select pi.cart_group_id,
           min(pi.created_at) as saved_at,
           max(pi.expires_at) as expires_at,
           (array_agg(pi.renter_id))[1] as renter_id,
           array_agg(pi.booking_ref order by pi.created_at) as refs,
           array_agg(c.name order by pi.created_at) as cars,
           sum(pi.total_cost) as total,
           bool_or(pi.resolution = 'paid') as any_paid,
           bool_and(pi.resolution is not null) as all_resolved
    from pending_invoices pi
    left join cars c on c.id = pi.car_id
    where (p_from is null or pi.created_at >= p_from) and (p_to is null or pi.created_at < p_to)
    group by pi.cart_group_id
  )
  select 'saved'::text,
         g.saved_at,
         g.cart_group_id,
         g.refs,
         g.renter_id,
         u.full_name::text,
         u.email::text,
         u.phone::text,
         g.cars,
         g.total,
         case when g.any_paid then 'paid'
              when g.all_resolved or g.expires_at <= now() then 'expired'
              else 'open' end,
         (select min(b.paid_at) from bookings b
            where b.renter_id = g.renter_id and b.saved_for_later_at = g.saved_at and b.payment_status = 'paid'),
         f.reason,
         f.note,
         f.device
  from groups g
  left join users u on u.id = g.renter_id
  left join checkout_exit_feedback f on f.cart_group_id = g.cart_group_id

  union all

  select 'left'::text,
         f.created_at,
         null::uuid,
         null::text[],
         f.renter_id,
         u.full_name::text,
         u.email::text,
         u.phone::text,
         (select array_agg(c.name) from cars c where c.id = any(f.car_ids)),
         f.total_cost,
         case when exists (select 1 from bookings b where b.renter_id = f.renter_id and b.payment_status = 'paid'
                             and b.paid_at >= f.created_at) then 'paid_later' else 'not_paid' end,
         (select min(b.paid_at) from bookings b where b.renter_id = f.renter_id and b.payment_status = 'paid'
            and b.paid_at >= f.created_at),
         f.reason,
         f.note,
         f.device
  from checkout_exit_feedback f
  left join users u on u.id = f.renter_id
  where f.trigger = 'leave'
    and (p_from is null or f.created_at >= p_from) and (p_to is null or f.created_at < p_to)

  order by 2 desc;
end;
$$;

revoke all on function public.admin_save_for_later_report(timestamptz, timestamptz) from public, anon;
grant execute on function public.admin_save_for_later_report(timestamptz, timestamptz) to authenticated;

-- Undo: drop function if exists public.admin_save_for_later_report(timestamptz, timestamptz);
