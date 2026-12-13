jest.mock('./supabase', () => ({ __esModule: true, default: { rpc: jest.fn() } }));

const supabase = require('./supabase').default;
const { sendMessage, getMessages } = require('./conversationsApi');

beforeEach(() => supabase.rpc.mockReset());

test('a normal message does not send a reply id (works before migration 0201 is run)', async () => {
  supabase.rpc.mockResolvedValue({ data: { id: 'm1', conversation_id: 'c1', body: 'hi' }, error: null });
  await sendMessage('c1', 'hi');
  expect(supabase.rpc).toHaveBeenCalledWith('send_conversation_message', {
    p_conversation_id: 'c1', p_body: 'hi', p_attachment_type: null, p_attachment_url: null, p_attachment_meta: null,
  });
});

test('a reply sends the quoted message id and reads it back', async () => {
  supabase.rpc.mockResolvedValue({ data: { id: 'm2', conversation_id: 'c1', body: 'yes', reply_to_message_id: 'm1' }, error: null });
  const sent = await sendMessage('c1', 'yes', null, 'm1');
  expect(supabase.rpc.mock.calls[0][1].p_reply_to_message_id).toBe('m1');
  expect(sent.replyToId).toBe('m1');

  supabase.rpc.mockResolvedValue({ data: [{ id: 'm2', reply_to_message_id: 'm1' }, { id: 'm3' }], error: null });
  const list = await getMessages('c1');
  expect(list.map((m) => m.replyToId)).toEqual(['m1', null]);
});
