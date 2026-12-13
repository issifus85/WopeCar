import { act, create } from 'react-test-renderer';

const mockPush = jest.fn();

jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('../contexts/ThemeContext', () => ({
  useAppTheme: () => ({ colors: { surface: '#fff', border: '#ddd', highlight: '#eff', teal: '#0aa', textPrimary: '#000', textMuted: '#555', textSubtle: '#666' } }),
}));
jest.mock('../contexts/CurrencyContext', () => ({ useCurrency: () => ({ activeCurrency: 'GHS' }) }));

const PinnedBookingSummary = require('./PinnedBookingSummary').default;
const { Text } = require('react-native');

function render(summary) {
  let tree;
  act(() => { tree = create(<PinnedBookingSummary summary={summary} />); });
  return tree;
}

const texts = (tree) => tree.root.findAllByType(Text).map((t) => [].concat(t.props.children).join(''));
const card = (tree) => tree.root.findAll((n) => n.props.testID === 'pinned-summary-card')[0];

beforeEach(() => mockPush.mockClear());

test('inquiry card with a carId shows "View car" and opens the car page', () => {
  const tree = render({ carId: 'car-1', carName: 'Honda CR-V', status: 'inquiry', customerName: 'Sam' });
  expect(texts(tree)).toContain('View car');
  act(() => { card(tree).props.onPress(); });
  expect(mockPush).toHaveBeenCalledWith('/car/car-1');
});

test('card without a carId (vendor support) is not tappable', () => {
  const tree = render({ status: 'vendor_support', customerName: 'Vendor' });
  expect(texts(tree)).not.toContain('View car');
  expect(card(tree).props.disabled).toBe(true);
  expect(card(tree).props.onPress).toBeUndefined();
});
