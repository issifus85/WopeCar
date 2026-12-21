-- Mark a chat as unread again, and keep after-hours auto-replies from making a chat look attended.
--
-- 1. mark_conversation_unread(p_conversation_id): for the caller only (read state is per person, exactly like
--    mark_conversation_read). Moves the caller's last_read_at back to just before the newest message someone else sent,
--    so the chat shows as unread with a count of at least 1 in Ride Support / Inbox until they open it again.
--    For staff the newest *customer* message is used (not the auto-reply), so the chat counts the customer's question.
--    Other staff are not affected: anyone who never opened the chat still sees it unread.
-- 2. list_conversations: for a staff viewer, after-hours auto-replies no longer count in unread_count (the badge counts
--    only what the customer sent). Customers still see the auto-reply as unread for them. Otherwise identical to 0148.
-- 3. list_conversation_messages: adds is_auto_reply as the last column (clients that don't read it are unaffected) and,
--    for a staff viewer, the sender name reads "WopeCar Support · Auto-reply". Otherwise identical to 0201.
--
-- Safe to run more than once. Apps without the new code simply don't call mark_conversation_unread.

-- ---- 1. mark unread -------------------------------------------------------------------------------------------------------------
create or replace function public.mark_conversation_unread(p_conversation_id uuid)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_is_participant boolean;
  v_latest timestamptz;
begin
  select exists (
    select 1 from conversation_participants
    where conversation_id = p_conversation_id and user_id = auth.uid()
  ) into v_is_participant;

  if not v_is_participant then
    if is_support() then
      insert into conversation_participants (conversation_id, user_id, role_in_conversation)
      values (p_conversation_id, auth.uid(), 'support')
      on conflict (conversation_id, user_id) do nothing;
    else
      raise exception 'You are not a participant of this conversation';
    end if;
  end if;

  -- Staff: newest message that isn't theirs and isn't an auto-reply. Everyone (and staff fallback): newest message not theirs.
  if is_support() then
    select max(m.created_at) into v_latest from conversation_messages m
    where m.conversation_id = p_conversation_id and m.sender_id <> auth.uid() and not m.is_auto_reply;
  end if;
  if v_latest is null then
    select max(m.created_at) into v_latest from conversation_messages m
    where m.conversation_id = p_conversation_id and m.sender_id <> auth.uid();
  end if;

  if v_latest is null then
    return;                                                   -- nothing from anyone else: nothing to mark unread
  end if;

  update conversation_participants
  set last_read_at = least(coalesce(last_read_at, 'infinity'::timestamptz), v_latest - interval '1 microsecond')
  where conversation_id = p_conversation_id and user_id = auth.uid();
end;
$function$;
revoke execute on function public.mark_conversation_unread(uuid) from public, anon;
grant execute on function public.mark_conversation_unread(uuid) to authenticated;

-- ---- 2. unread counts skip auto-replies for staff ---------------------------------------------------------------------------------
create or replace function public.list_conversations(p_scope text default 'mine', p_category text default null)
returns table(id uuid, booking_id uuid, created_at timestamptz, pinned_summary jsonb, last_message jsonb, unread_count integer, is_resolved boolean, is_urgent boolean, my_role text)
language plpgsql
stable
security definer
set search_path to 'public'
as $function$
declare
  v_is_staff boolean := is_support();
begin
  if p_scope = 'all' and not v_is_staff then
    raise exception 'Only support may list all conversations';
  end if;

  if p_category is not null and p_category not in ('general', 'support_ops') then
    raise exception 'Invalid category: %', p_category;
  end if;

  return query
    select
      c.id,
      c.booking_id,
      c.created_at,
      case
        when c.booking_id is not null then
          jsonb_build_object(
            'carId', booking_car.id,
            'carImage', booking_car.images[1],
            'carName', booking_car.name,
            'status', b.status,
            'customerName', renter.full_name,
            'pickupDateTime', b.start_date::text || ' ' || coalesce(b.pickup_time, ''),
            'pickupAddress', b.pickup_location,
            'returnDateTime', b.end_date::text || ' ' || coalesce(b.return_time, ''),
            'returnAddress', b.return_location
          ) || case when b.renter_id = auth.uid() then
            jsonb_build_object(
              'totalCost', b.total_cost,
              'paid', case when b.payment_status = 'paid' then b.total_cost else 0 end,
              'addonNames', to_jsonb(coalesce(b.addon_names, '{}'::text[]))
            )
          else '{}'::jsonb end
        when c.car_id is not null then
          jsonb_build_object(
            'carId', inquiry_car.id,
            'carImage', inquiry_car.images[1],
            'carName', inquiry_car.name,
            'status', 'inquiry',
            'customerName', customer.full_name
          )
        else
          jsonb_build_object('status', 'vendor_support', 'customerName', customer.full_name)
      end as pinned_summary,
      case when c.last_message_at is null then null else
        jsonb_build_object('body', c.last_message_preview, 'senderId', c.last_message_sender_id, 'createdAt', c.last_message_at)
      end as last_message,
      (
        select count(*)::int from conversation_messages m
        where m.conversation_id = c.id
          and m.sender_id <> auth.uid()
          and not (v_is_staff and m.is_auto_reply)
          and m.created_at > coalesce(
            (select cp2.last_read_at from conversation_participants cp2
               where cp2.conversation_id = c.id and cp2.user_id = auth.uid()),
            '-infinity'::timestamptz
          )
      ) as unread_count,
      c.is_resolved,
      c.is_urgent,
      (select cp3.role_in_conversation from conversation_participants cp3
         where cp3.conversation_id = c.id and cp3.user_id = auth.uid() limit 1) as my_role
    from conversations c
    left join bookings b on b.id = c.booking_id
    left join cars booking_car on booking_car.id = b.car_id
    left join users renter on renter.id = b.renter_id
    left join cars inquiry_car on inquiry_car.id = c.car_id
    left join users customer on customer.id = c.customer_id
    where (
      p_scope = 'all'
      or exists (
        select 1 from conversation_participants cp
        where cp.conversation_id = c.id and cp.user_id = auth.uid()
      )
    )
    and (
      p_category is null
      or (p_category = 'general' and c.booking_id is null and c.car_id is null)
      or (p_category = 'support_ops' and (c.booking_id is not null or c.car_id is not null))
    )
    order by c.last_message_at desc nulls last, c.created_at desc;
end;
$function$;

-- ---- 3. messages: is_auto_reply column + staff label ------------------------------------------------------------------------------
-- A new OUT column needs drop + create.
drop function if exists public.list_conversation_messages(uuid);

create or replace function public.list_conversation_messages(p_conversation_id uuid)
returns table(id uuid, conversation_id uuid, sender_id uuid, sender_name text, sender_is_support boolean, body text, attachment_type text, attachment_url text, attachment_meta jsonb, created_at timestamp with time zone, is_read boolean, read_at timestamp with time zone, reply_to_message_id uuid, is_auto_reply boolean)
language plpgsql
stable security definer
set search_path to 'public'
as $function$
declare
  v_can_view boolean;
  v_is_staff boolean := is_support();
begin
  select exists (
    select 1 from conversation_participants cp
    where cp.conversation_id = p_conversation_id and cp.user_id = auth.uid()
  ) or v_is_staff into v_can_view;

  if not v_can_view then
    raise exception 'Not authorized to view this conversation';
  end if;

  return query
    select
      m.id, m.conversation_id, m.sender_id,
      case when m.is_auto_reply then
        case when v_is_staff then 'WopeCar Support · Auto-reply' else 'WopeCar Support' end
      else
        coalesce(
          (select o.display_name || ' · Fleet officer'
             from officer_profiles o
             join conversation_participants op on op.user_id = o.user_id and op.conversation_id = m.conversation_id and op.role_in_conversation = 'invited'
            where o.user_id = m.sender_id and o.is_active),
          u.full_name
        )
      end,
      m.is_auto_reply or coalesce(u.is_support or u.role = 'admin', false),
      m.body, m.attachment_type, m.attachment_url, m.attachment_meta,
      m.created_at,
      exists (
        select 1 from conversation_participants cp
        where cp.conversation_id = p_conversation_id
          and cp.user_id <> m.sender_id
          and cp.last_read_at >= m.created_at
      ) as is_read,
      (
        select min(cp.last_read_at) from conversation_participants cp
        where cp.conversation_id = p_conversation_id
          and cp.user_id <> m.sender_id
          and cp.last_read_at >= m.created_at
      ) as read_at,
      m.reply_to_message_id,
      m.is_auto_reply
    from conversation_messages m
    join users u on u.id = m.sender_id
    where m.conversation_id = p_conversation_id
    order by m.created_at asc;
end;
$function$;
revoke execute on function public.list_conversation_messages(uuid) from public, anon;
grant execute on function public.list_conversation_messages(uuid) to authenticated;

notify pgrst, 'reload schema';
