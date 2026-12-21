import supabase from './supabase';

/**
 * Adapts a raw conversation summary row (from the list_conversations or
 * get_conversation RPCs) to what the app's UI expects, mirroring the
 * camelCase-mapping convention used elsewhere in this services/ folder.
 * Both RPCs already return pinnedSummary/lastMessage as pre-trimmed jsonb
 * matching this shape, so this is mostly pass-through.
 */
function normalizeConversation(raw) {
  return {
    id: raw.id,
    bookingId: raw.booking_id ?? raw.bookingId,
    createdAt: raw.created_at ?? raw.createdAt,
    pinnedSummary: raw.pinned_summary ?? raw.pinnedSummary ?? null,
    lastMessage: raw.last_message ?? raw.lastMessage ?? null,
    unreadCount: raw.unread_count ?? raw.unreadCount ?? 0,
    isResolved: raw.is_resolved ?? raw.isResolved ?? false,
    isUrgent: raw.is_urgent ?? raw.isUrgent ?? false,
    myRole: raw.my_role ?? raw.myRole ?? null,
    participants: (raw.participants ?? []).map(normalizeParticipant),
  };
}

function normalizeParticipant(raw) {
  return {
    userId: raw.userId,
    name: raw.name,
    avatar: raw.avatar ?? null,
    role: raw.role,
  };
}

function normalizeMessage(raw) {
  return {
    id: raw.id,
    conversationId: raw.conversation_id,
    senderId: raw.sender_id,
    senderName: raw.sender_name,
    senderIsSupport: !!raw.sender_is_support,
    isRead: !!raw.is_read,
    readAt: raw.read_at ?? null,
    body: raw.body,
    attachmentType: raw.attachment_type ?? null,
    attachmentUrl: raw.attachment_url ?? null,
    attachmentMeta: raw.attachment_meta ?? null,
    replyToId: raw.reply_to_message_id ?? null,
    isAutoReply: !!raw.is_auto_reply,
    createdAt: raw.created_at,
  };
}

/**
 * list_conversations(p_scope, p_category) - default scope: only conversations
 * the caller participates in. scope:'all' (support-only) lists every
 * conversation, for the admin conversation screens. category:'general' (no
 * booking/car anchor - Inbox) or 'support_ops' (booking/inquiry anchored -
 * Ride Support) further narrows scope:'all'; omitted/null returns both.
 */
export async function getConversations({ scope, category } = {}) {
  const { data, error } = await supabase.rpc('list_conversations', {
    p_scope: scope ?? 'mine',
    p_category: category ?? null,
  });
  if (error) throw error;
  return (data ?? []).map(normalizeConversation);
}

/**
 * create_or_get_inquiry_conversation(p_car_id) - the pre-booking "Inquiry"
 * counterpart to the booking-anchored flow (which creates its conversation
 * via a DB trigger on booking insert, not a client call). Returns the raw
 * conversation id; the RPC itself reuses an existing unresolved inquiry for
 * the same car+caller rather than creating a duplicate every time.
 */
export async function createInquiryConversation(carId) {
  const { data, error } = await supabase.rpc('create_or_get_inquiry_conversation', { p_car_id: carId });
  if (error) throw error;
  return data;
}

/**
 * create_or_get_vendor_support_conversation() - the vendor-side counterpart
 * to createInquiryConversation, for Vendor Mode's Support tab. Reuses this
 * vendor's existing support conversation (no booking_id/car_id anchor)
 * rather than creating a duplicate every time the tab mounts.
 */
export async function createVendorSupportConversation() {
  const { data, error } = await supabase.rpc('create_or_get_vendor_support_conversation');
  if (error) throw error;
  return data;
}

/**
 * get_conversation(p_conversation_id) - metadata + pinned summary +
 * participants, no messages.
 */
export async function getConversation(id) {
  const { data, error } = await supabase.rpc('get_conversation', { p_conversation_id: id });
  if (error) throw error;
  return normalizeConversation(data);
}

/**
 * list_conversation_messages(p_conversation_id) - the sinceId param this
 * function used to accept is dropped: no call site ever actually passed it
 * (a delta fetch can't surface another participant's isRead flipping true,
 * since that doesn't mint a new message id - see InboxContext.js's
 * syncMessages comment), so the RPC always returns the full window.
 */
export async function getMessages(id) {
  const { data, error } = await supabase.rpc('list_conversation_messages', { p_conversation_id: id });
  if (error) throw error;
  return (data ?? []).map(normalizeMessage);
}

/**
 * send_conversation_message(p_conversation_id, p_body, p_attachment_type,
 * p_attachment_url, p_attachment_meta). `attachment` is
 * `{ type, url, meta } | null` - the shape chatAttachmentsApi.js's
 * pickAndUploadChatImage/pickAndUploadChatDocument/getCurrentLocationForChat
 * already return, so callers can pass that result straight through.
 * `replyToId` (optional) is the id of the message being replied to (WhatsApp-style quote, migration 0201).
 */
export async function sendMessage(id, body, attachment = null, replyToId = null) {
  const params = {
    p_conversation_id: id,
    p_body: body,
    p_attachment_type: attachment?.type ?? null,
    p_attachment_url: attachment?.url ?? null,
    p_attachment_meta: attachment?.meta ?? null,
  };
  // Only sent when replying, so a normal message still works against a database that doesn't have migration 0201 yet.
  if (replyToId) params.p_reply_to_message_id = replyToId;
  const { data, error } = await supabase.rpc('send_conversation_message', params);
  if (error) throw error;
  return normalizeMessage(data);
}

/**
 * mark_conversation_read(p_conversation_id)
 */
export async function markConversationRead(id) {
  const { error } = await supabase.rpc('mark_conversation_read', { p_conversation_id: id });
  if (error) throw error;
}

/**
 * mark_conversation_unread(p_conversation_id) - migration 0204. Only changes
 * the caller's own read state (other staff are unaffected), so a chat someone
 * opened by mistake shows as unread again for them until they reopen it.
 */
export async function markConversationUnread(id) {
  const { error } = await supabase.rpc('mark_conversation_unread', { p_conversation_id: id });
  if (error) throw error;
}

/**
 * set_conversation_flags(p_conversation_id, p_is_resolved, p_is_urgent) -
 * support-only. Either flag may be omitted to leave it unchanged.
 */
export async function setConversationFlags(id, { isResolved, isUrgent } = {}) {
  const { error } = await supabase.rpc('set_conversation_flags', {
    p_conversation_id: id,
    p_is_resolved: isResolved ?? null,
    p_is_urgent: isUrgent ?? null,
  });
  if (error) throw error;
}

/**
 * search_participant_candidates(p_conversation_id, p_query) - support-only.
 */
export async function searchParticipantCandidates(id, q) {
  const { data, error } = await supabase.rpc('search_participant_candidates', { p_conversation_id: id, p_query: q });
  if (error) throw error;
  return (data ?? []).map((raw) => ({ id: raw.id, name: raw.name, avatar: raw.avatar ?? null, email: raw.email }));
}

/**
 * invite_conversation_participant(p_conversation_id, p_user_id) -
 * support-only.
 */
export async function inviteParticipant(id, userId) {
  const { error } = await supabase.rpc('invite_conversation_participant', { p_conversation_id: id, p_user_id: userId });
  if (error) throw error;
}

/**
 * Fleet Officer: photos of the officers taking part in a booking chat, as { [userId]: photoUrl }. Shown next to their messages.
 * Empty when there are none, or on a database without this function (it's read-only and optional, so any error just means no photos).
 */
export async function getConversationOfficerPhotos(id) {
  try {
    const { data, error } = await supabase.rpc('conversation_officer_photos', { p_conversation_id: id });
    if (error || !Array.isArray(data)) return {};
    return Object.fromEntries(data.filter((r) => r.user_id && r.photo_url).map((r) => [r.user_id, r.photo_url]));
  } catch {
    return {};
  }
}
