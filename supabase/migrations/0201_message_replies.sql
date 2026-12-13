-- WhatsApp-style replies in chat: a message can quote an earlier message in the same conversation.
--
-- * conversation_messages.reply_to_message_id: the quoted message (null for a normal message). If the quoted message is ever
--   deleted the reply stays and simply loses its quote (on delete set null).
-- * send_conversation_message gains an optional 6th argument p_reply_to_message_id (default null), so every app build already in
--   people's hands and the admin website keep working unchanged. A reply target that isn't in the same conversation is ignored
--   (sent as a normal message), so nobody can quote a message from a chat they can't see.
-- * list_conversation_messages returns one extra column, reply_to_message_id, at the end. Older app builds ignore it. The app
--   and the admin website resolve the quote from the messages they already loaded (this RPC always returns the whole chat).
-- * The after-hours auto-reply (0198) and the push trigger are untouched: they insert/read conversation_messages directly and
--   the new column is nullable.
-- Safe to run more than once.

alter table public.conversation_messages
  add column if not exists reply_to_message_id uuid references public.conversation_messages(id) on delete set null;

create index if not exists conversation_messages_reply_to_idx
  on public.conversation_messages (reply_to_message_id) where reply_to_message_id is not null;

-- ---- send ------------------------------------------------------------------------------------------------------------------------
-- Same as the 0066 definition, plus p_reply_to_message_id. Dropping the 5-arg version (rather than adding an overload) keeps one
-- function for PostgREST to pick; callers that pass 2 or 5 named args still match the 6-arg one through the defaults.
drop function if exists public.send_conversation_message(uuid, text, text, text, jsonb);

create or replace function public.send_conversation_message(
  p_conversation_id uuid,
  p_body text,
  p_attachment_type text default null,
  p_attachment_url text default null,
  p_attachment_meta jsonb default null,
  p_reply_to_message_id uuid default null
)
returns conversation_messages
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_participant boolean;
  v_message conversation_messages;
  v_preview text;
  v_reply_to uuid;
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

  if p_reply_to_message_id is not null then
    select m.id into v_reply_to
    from conversation_messages m
    where m.id = p_reply_to_message_id and m.conversation_id = p_conversation_id;
  end if;

  insert into conversation_messages (conversation_id, sender_id, body, attachment_type, attachment_url, attachment_meta, reply_to_message_id)
  values (p_conversation_id, auth.uid(), p_body, p_attachment_type, p_attachment_url, p_attachment_meta, v_reply_to)
  returning * into v_message;

  v_preview := coalesce(
    p_body,
    case p_attachment_type
      when 'image' then '📷 Photo'
      when 'document' then '📎 ' || coalesce(p_attachment_meta->>'filename', 'Document')
      when 'location' then '📍 Location'
      else 'Attachment'
    end
  );

  update conversations set
    last_message_at = v_message.created_at,
    last_message_preview = left(v_preview, 200),
    last_message_sender_id = auth.uid()
  where id = p_conversation_id;

  return v_message;
end;
$$;
revoke execute on function public.send_conversation_message(uuid, text, text, text, jsonb, uuid) from public, anon;
grant execute on function public.send_conversation_message(uuid, text, text, text, jsonb, uuid) to authenticated;

-- ---- list ------------------------------------------------------------------------------------------------------------------------
-- Same as the 0198 definition, plus reply_to_message_id as the last column. A new OUT column needs drop + create.
drop function if exists public.list_conversation_messages(uuid);

create or replace function public.list_conversation_messages(p_conversation_id uuid)
returns table(id uuid, conversation_id uuid, sender_id uuid, sender_name text, sender_is_support boolean, body text, attachment_type text, attachment_url text, attachment_meta jsonb, created_at timestamp with time zone, is_read boolean, read_at timestamp with time zone, reply_to_message_id uuid)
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
      ) as read_at,
      m.reply_to_message_id
    from conversation_messages m
    join users u on u.id = m.sender_id
    where m.conversation_id = p_conversation_id
    order by m.created_at asc;
end;
$function$;
revoke execute on function public.list_conversation_messages(uuid) from public, anon;
grant execute on function public.list_conversation_messages(uuid) to authenticated;

notify pgrst, 'reload schema';
