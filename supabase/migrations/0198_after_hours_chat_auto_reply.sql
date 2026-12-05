-- After-hours auto-reply for app chat (support chat, Ride Support / booking chats, car inquiries, vendor support).
--
-- Support hours: Monday to Saturday 08:00-18:00 GMT (Accra, UTC+0, no DST). Closed all Sunday and 18:00-08:00 Mon-Sat.
-- When a renter or vendor (the conversation's 'customer' participant, not staff, not an invited Fleet officer) sends a message
-- while support is closed, WopeCar Support answers once with the after-hours message. It is sent at most once per closed period
-- per conversation: a second message in the same night/Sunday gets no second auto-reply.
--
-- Done in a trigger on conversation_messages so it works on every app build already in people's hands (no OTA needed).
-- The website has no chat, so this only reaches the app (and the admin web inbox, which shows it to staff).
--
-- Settings (all optional, app_settings, values are JSON):
--   after_hours_auto_reply_enabled   false to switch it off (default on)
--   after_hours_auto_reply_message   "..." to change the wording without a migration
--   after_hours_auto_reply_sender_id "<users.id>" of the staff account that sends it (default: oldest admin account).
--                                    Whoever it is, the chat shows the sender as "WopeCar Support".
-- Any failure is swallowed: the auto-reply must never block or undo the customer's own message.

alter table public.conversation_messages
  add column if not exists is_auto_reply boolean not null default false;

-- ---- hours -----------------------------------------------------------------------------------------------------------------------
-- Start of the closed period that p_at falls in, or null when support is open at p_at.
create or replace function public.support_closed_period_start(p_at timestamptz default now())
returns timestamptz
language plpgsql
stable
set search_path to 'public'
as $$
declare
  v_local timestamp := p_at at time zone 'Africa/Accra';
  v_day date := v_local::date;
  v_dow int := extract(isodow from v_local)::int;   -- 1 = Monday ... 7 = Sunday
  v_hour int := extract(hour from v_local)::int;
  v_start timestamp;
begin
  if v_dow = 7 then
    v_start := (v_day - 1) + time '18:00';                    -- Sunday: since Saturday 18:00
  elsif v_hour >= 18 then
    v_start := v_day + time '18:00';                          -- Mon-Sat evening: since 18:00 today
  elsif v_hour < 8 then
    if v_dow = 1 then
      v_start := (v_day - 2) + time '18:00';                  -- Monday early morning: since Saturday 18:00
    else
      v_start := (v_day - 1) + time '18:00';                  -- Tue-Sat early morning: since 18:00 yesterday
    end if;
  else
    return null;                                              -- open
  end if;
  return v_start at time zone 'Africa/Accra';
end;
$$;

-- ---- the auto-reply --------------------------------------------------------------------------------------------------------------
create or replace function public.after_hours_auto_reply()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_period_start timestamptz;
  v_enabled jsonb;
  v_message text;
  v_sender uuid;
  v_sender_setting text;
begin
  if new.is_auto_reply then
    return new;
  end if;

  v_period_start := support_closed_period_start(now());
  if v_period_start is null then
    return new;                                               -- support is open
  end if;

  select value into v_enabled from app_settings where key = 'after_hours_auto_reply_enabled';
  if v_enabled is not null and v_enabled::text in ('false', '"false"') then
    return new;
  end if;

  -- Only the conversation's customer (renter / vendor / inquirer) triggers it; never staff or invited people (Fleet officers).
  if not exists (
    select 1 from conversation_participants cp
    where cp.conversation_id = new.conversation_id and cp.user_id = new.sender_id and cp.role_in_conversation = 'customer'
  ) then
    return new;
  end if;
  if exists (select 1 from users u where u.id = new.sender_id and (coalesce(u.is_support, false) or u.role = 'admin')) then
    return new;
  end if;

  -- Once per closed period per conversation. The lock stops two quick messages from both getting a reply.
  perform pg_advisory_xact_lock(hashtextextended('after_hours_auto_reply:' || new.conversation_id::text, 0));
  if exists (
    select 1 from conversation_messages m
    where m.conversation_id = new.conversation_id and m.is_auto_reply and m.created_at >= v_period_start
  ) then
    return new;
  end if;

  select value #>> '{}' into v_sender_setting from app_settings where key = 'after_hours_auto_reply_sender_id';
  if v_sender_setting ~ '^[0-9a-fA-F-]{36}$' then
    select u.id into v_sender from users u
    where u.id = v_sender_setting::uuid and (coalesce(u.is_support, false) or u.role = 'admin');
  end if;
  if v_sender is null then
    select u.id into v_sender from users u where u.role = 'admin' order by u.created_at asc limit 1;
  end if;
  if v_sender is null then
    return new;
  end if;

  select nullif(trim(value #>> '{}'), '') into v_message from app_settings where key = 'after_hours_auto_reply_message';
  v_message := coalesce(v_message,
    'Thanks for reaching out to WopeCar! Our team is closed right now. We''re available Monday to Saturday, 8am to 6pm GMT, '
    || 'and closed on Sundays. We''ll reply as soon as we''re back.' || E'\n\n'
    || 'You don''t need to wait for us to book: all car details, prices and availability are in the app, '
    || 'so you can go ahead and complete your booking anytime.');

  -- clock_timestamp() so it sorts after the customer's message (which used the transaction's now()).
  -- conversations.last_message_* is left alone on purpose: staff inboxes keep showing the customer's question as the latest
  -- message, so the auto-reply doesn't make a chat look answered.
  insert into conversation_messages (conversation_id, sender_id, body, is_auto_reply, created_at)
  values (new.conversation_id, v_sender, v_message, true, clock_timestamp());

  return new;
exception when others then
  return new;
end;
$$;
revoke all on function public.after_hours_auto_reply() from public, anon, authenticated;

drop trigger if exists trg_after_hours_auto_reply on public.conversation_messages;
create trigger trg_after_hours_auto_reply
  after insert on public.conversation_messages
  for each row execute function public.after_hours_auto_reply();

-- ---- show it as "WopeCar Support" ------------------------------------------------------------------------------------------------
-- Identical to the 0189 definition except: an auto-reply's sender_name is 'WopeCar Support' and sender_is_support is true,
-- whichever staff account sent it.
create or replace function public.list_conversation_messages(p_conversation_id uuid)
returns table(id uuid, conversation_id uuid, sender_id uuid, sender_name text, sender_is_support boolean, body text, attachment_type text, attachment_url text, attachment_meta jsonb, created_at timestamp with time zone, is_read boolean, read_at timestamp with time zone)
language plpgsql
stable security definer
set search_path to 'public'
as $function$
declare
  v_can_view boolean;
begin
  select exists (
    select 1 from conversation_participants cp
    where cp.conversation_id = p_conversation_id and cp.user_id = auth.uid()
  ) or is_support() into v_can_view;

  if not v_can_view then
    raise exception 'Not authorized to view this conversation';
  end if;

  return query
    select
      m.id, m.conversation_id, m.sender_id,
      case when m.is_auto_reply then 'WopeCar Support' else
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
      ) as read_at
    from conversation_messages m
    join users u on u.id = m.sender_id
    where m.conversation_id = p_conversation_id
    order by m.created_at asc;
end;
$function$;

-- ---- push: only the customer hears about an auto-reply ---------------------------------------------------------------------------
-- Identical to the 0149 definition except: for an auto-reply, only the conversation's customer gets a push (staff and invited
-- officers aren't woken up at night by it).
create or replace function public.notify_new_conversation_message()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_base text;
  v_anon text;
  v_secret text;
  v_sender_name text;
  v_sender_is_staff boolean;
  v_preview text;
  v_payload jsonb;
begin
  select value into v_base from internal_secrets where name = 'functions_base_url';
  select value into v_anon from internal_secrets where name = 'anon_key';
  select value into v_secret from internal_secrets where name = 'cron';
  if v_base is null or v_anon is null then
    return new;
  end if;

  select coalesce(nullif(trim(u.full_name), ''), 'Someone'), (coalesce(u.is_support, false) or u.role = 'admin')
    into v_sender_name, v_sender_is_staff
  from users u where u.id = new.sender_id;

  if new.is_auto_reply then
    v_sender_name := 'WopeCar Support';
    v_sender_is_staff := true;
  end if;

  v_preview := left(coalesce(
    nullif(trim(new.body), ''),
    case new.attachment_type
      when 'image' then '📷 Photo'
      when 'document' then '📎 ' || coalesce(new.attachment_meta->>'filename', 'Document')
      when 'location' then '📍 Location'
      else 'Sent an attachment'
    end
  ), 140);

  -- Staff see the sender's name; customers (and invited people) see "WopeCar Support" when staff wrote.
  select jsonb_agg(jsonb_build_object(
    'userId', cp.user_id,
    'title', case when coalesce(r.is_support, false) or r.role = 'admin' then coalesce(v_sender_name, 'New message')
                  when coalesce(v_sender_is_staff, false) then 'WopeCar Support'
                  else coalesce(v_sender_name, 'New message') end,
    'body', v_preview,
    'data', jsonb_build_object('url', '/inbox/booking-' || new.conversation_id::text)
  ))
  into v_payload
  from conversation_participants cp
  join users r on r.id = cp.user_id
  where cp.conversation_id = new.conversation_id
    and cp.user_id is distinct from new.sender_id
    and (not new.is_auto_reply or cp.role_in_conversation = 'customer');

  if v_payload is null then
    return new;
  end if;

  perform net.http_post(
    url := v_base || '/send-push-notification',
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_anon, 'x-cron-secret', coalesce(v_secret, '')),
    body := jsonb_build_object('notifications', v_payload)
  );
  return new;
exception when others then
  return new;
end;
$$;
