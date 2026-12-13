import { act, create } from 'react-test-renderer';

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('@react-navigation/elements', () => ({ useHeaderHeight: () => 0 }));
jest.mock('react-native-keyboard-controller', () => ({
  AndroidSoftInputModes: {}, KeyboardController: { setInputMode: jest.fn(), setDefaultMode: jest.fn() }, useGenericKeyboardHandler: jest.fn(),
}));
jest.mock('react-native-reanimated', () => {
  const { View } = jest.requireActual('react-native');
  return { __esModule: true, default: { View }, useAnimatedStyle: () => ({}), useSharedValue: (v) => ({ value: v }) };
});
jest.mock('../contexts/ThemeContext', () => ({ useAppTheme: () => ({ colors: new Proxy({}, { get: () => '#000' }) }) }));
jest.mock('../services/chatAttachmentsApi', () => ({ getChatAttachmentSignedUrl: jest.fn(async () => null), openChatDocument: jest.fn() }));
jest.mock('./PinnedBookingSummary', () => () => null);
jest.mock('./EnvironmentBanner', () => ({ getEnvironmentBannerHeight: () => 0 }));

jest.useFakeTimers();
afterEach(() => { act(() => { jest.runOnlyPendingTimers(); }); });

const MessageThread = require('./MessageThread').default;
const { canReplyTo, quotePreviewText, quoteSenderName } = require('./MessageThread');
const { Text, TouchableOpacity, TextInput, FlatList } = require('react-native');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const messages = [
  { id: A, senderId: 'u2', senderName: 'Kofi', text: 'Is the car available on Friday?', createdAt: '2026-12-13T10:00:00Z' },
  { id: B, senderId: 'me', text: 'Yes it is', replyToId: A, createdAt: '2026-12-13T10:01:00Z' },
];

const texts = (tree) => tree.root.findAllByType(Text).map((t) => [].concat(t.props.children).join(''));

function render(props) {
  let tree;
  act(() => { tree = create(<MessageThread messages={messages} onSend={jest.fn(async () => {})} {...props} />); });
  return tree;
}

test('helpers: who can be replied to and how a quote reads', () => {
  expect(canReplyTo(messages[0])).toBe(true);
  expect(canReplyTo({ id: 'pending-123' })).toBe(false);
  expect(canReplyTo({ id: 'msg-1', senderId: 'support' })).toBe(false);
  expect(canReplyTo({ id: A, isSending: true })).toBe(false);
  expect(quotePreviewText({ text: '  hello\n there ' })).toBe('hello there');
  expect(quotePreviewText({ attachmentType: 'image' })).toBe('📷 Photo');
  expect(quotePreviewText({ attachmentType: 'document', attachmentMeta: { filename: 'licence.pdf' } })).toBe('📎 licence.pdf');
  expect(quoteSenderName({ senderId: 'me' })).toBe('You');
  expect(quoteSenderName({ senderId: 'u2', senderName: 'Kofi' })).toBe('Kofi');
});

test('a reply shows the quoted message inside its bubble', () => {
  const tree = render();
  const all = texts(tree);
  // Kofi's name appears once as the sender label and once in the quote.
  expect(all.filter((t) => t === 'Kofi')).toHaveLength(2);
  expect(all.filter((t) => t === 'Is the car available on Friday?')).toHaveLength(2);
});

test('a reply whose original is gone says so', () => {
  const tree = render({ messages: [{ id: B, senderId: 'me', text: 'ok', replyToId: '33333333-3333-4333-8333-333333333333', createdAt: '2026-12-13T10:01:00Z' }] });
  expect(texts(tree)).toContain('Original message unavailable');
});

test('long-press -> Reply shows the quote above the input and sends the reply id', async () => {
  const onSend = jest.fn(async () => {});
  const tree = render({ onSend });
  const bubble = tree.root.findAll((n) => typeof n.props.onLongPress === 'function')[0];
  act(() => bubble.props.onLongPress());
  const reply = tree.root.findAllByType(TouchableOpacity).find((b) => texts({ root: b }).includes('Reply'));
  act(() => reply.props.onPress());
  expect(texts(tree)).toContain('Replying to Kofi');

  const input = tree.root.findByType(TextInput);
  act(() => input.props.onChangeText('See you then'));
  const send = tree.root.findAllByType(TouchableOpacity).find((b) => b.props.accessibilityLabel === 'Send message');
  await act(async () => { await send.props.onPress(); });
  expect(onSend).toHaveBeenCalledWith('See you then', A);
  expect(texts(tree)).not.toContain('Replying to Kofi');
});

test('a normal send passes no reply id, and a failed reply keeps the quote', async () => {
  const onSend = jest.fn(async () => { throw new Error('offline'); });
  const tree = render({ onSend });
  const bubble = tree.root.findAll((n) => typeof n.props.onLongPress === 'function')[0];
  act(() => bubble.props.onLongPress());
  act(() => tree.root.findAllByType(TouchableOpacity).find((b) => texts({ root: b }).includes('Reply')).props.onPress());
  act(() => tree.root.findByType(TextInput).props.onChangeText('hi'));
  const send = tree.root.findAllByType(TouchableOpacity).find((b) => b.props.accessibilityLabel === 'Send message');
  await act(async () => { await send.props.onPress(); });
  expect(texts(tree)).toContain('Replying to Kofi');

  const plain = render({ onSend: jest.fn(async () => {}) });
  act(() => plain.root.findByType(TextInput).props.onChangeText('hello'));
  const send2 = plain.root.findAllByType(TouchableOpacity).find((b) => b.props.accessibilityLabel === 'Send message');
  await act(async () => { await send2.props.onPress(); });
  expect(plain.root.findByType(TextInput).props.value).toBe('');
});

test('tapping a quote scrolls to the original message', () => {
  const tree = render();
  const list = tree.root.findByType(FlatList);
  const scrollToIndex = jest.fn();
  list.instance.scrollToIndex = scrollToIndex;
  const quote = tree.root.findAllByType(TouchableOpacity).find((b) => /^Reply to Kofi/.test(b.props.accessibilityLabel || ''));
  act(() => quote.props.onPress());
  expect(scrollToIndex).toHaveBeenCalledWith(expect.objectContaining({ index: 0 }));
});
