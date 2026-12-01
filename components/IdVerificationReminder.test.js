import { act, create } from 'react-test-renderer';

const mockPush = jest.fn();
let mockUser;
let mockDocs;

jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock('@react-navigation/native', () => {
  const { useEffect } = jest.requireActual('react');
  return { useFocusEffect: (cb) => useEffect(cb, [cb]) };
});
jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('expo-secure-store', () => {
  const store = {};
  return {
    getItemAsync: jest.fn(async (k) => store[k] ?? null),
    setItemAsync: jest.fn(async (k, v) => { store[k] = v; }),
  };
});
jest.mock('../contexts/ThemeContext', () => ({
  useAppTheme: () => ({ colors: { surface: '#fff', warning: '#f90', warningBg: '#fee', textPrimary: '#000', textSubtle: '#666', teal: '#0aa' } }),
}));
jest.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: mockUser }) }));
jest.mock('../services/documentsApi', () => ({ getMyVerificationDocumentsByType: jest.fn(async () => mockDocs) }));

const IdVerificationReminder = require('./IdVerificationReminder').default;
const { Text, TouchableOpacity } = require('react-native');

async function render(props) {
  let tree;
  await act(async () => { tree = create(<IdVerificationReminder {...props} />); });
  await act(async () => {});
  return tree;
}

const texts = (tree) => tree.root.findAllByType(Text).map((t) => [].concat(t.props.children).join(''));

beforeEach(() => {
  mockPush.mockClear();
  mockUser = { id: 'u1', role: 'renter', licenseVerificationStatus: 'pending', nationalIdStatus: 'pending' };
  mockDocs = { license_front: null, license_back: null, national_id: null };
});

it('shows the reminder and opens Documents', async () => {
  const tree = await render({ variant: 'account' });
  expect(texts(tree)).toContain('Get verified before your trip');
  const upload = tree.root.findAllByType(TouchableOpacity).find((b) => b.props.accessibilityLabel !== 'Remind me later');
  act(() => upload.props.onPress());
  expect(mockPush).toHaveBeenCalledWith('/documents');
});

it('renders nothing once ID is on file', async () => {
  mockDocs = { license_front: {}, license_back: {}, national_id: {} };
  const tree = await render({ variant: 'home' });
  expect(tree.toJSON()).toBeNull();
});

it('renders nothing for admins or signed-out users', async () => {
  mockUser = { ...mockUser, role: 'admin' };
  expect((await render({ variant: 'home' })).toJSON()).toBeNull();
  mockUser = null;
  expect((await render({ variant: 'home' })).toJSON()).toBeNull();
});

it('home variant hides when dismissed; account variant has no close button', async () => {
  const home = await render({ variant: 'home' });
  const close = home.root.findAllByType(TouchableOpacity).find((b) => b.props.accessibilityLabel === 'Remind me later');
  await act(async () => close.props.onPress());
  expect(home.toJSON()).toBeNull();

  const account = await render({ variant: 'account' });
  expect(account.root.findAllByType(TouchableOpacity).some((b) => b.props.accessibilityLabel === 'Remind me later')).toBe(false);
});
