import { useMemo } from 'react';
import { StyleSheet, Text, View, PixelRatio, Pressable } from 'react-native';
import { Image } from 'expo-image';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { FONTS } from '../constants/theme';
import { useAppTheme } from '../contexts/ThemeContext';
import { useCurrency } from '../contexts/CurrencyContext';
import { formatCurrency } from '../constants/pricing';
import { resizeImageUrl, CAR_PHOTO_BLURHASH } from '../utils/imageUrl';

const CARD_IMAGE_SIZE = 56;

function formatDateTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

// Purely presentational - renders whatever fields are present in the
// `summary` object. No client-side role logic: the backend has already
// trimmed customer-contact-detail fields out for non-owner viewers (see
// ConversationController::buildPinnedSummary on the backend) - this
// component just displays what it's given either way.
//
// When the summary carries a carId (booking and Inquiry chats - see
// list_conversations' pinned_summary), the whole card opens that car's
// details page, with a "View car" cue so people know it's tappable.
export default function PinnedBookingSummary({ summary }) {
  const { colors } = useAppTheme();
  const { activeCurrency } = useCurrency();
  const router = useRouter();
  const styles = useMemo(() => createStyles(colors), [colors]);

  if (!summary) return null;

  const carId = summary.carId ?? null;
  const openCar = carId ? () => router.push(`/car/${carId}`) : undefined;

  return (
    <Pressable
      style={({ pressed }) => [styles.card, pressed && carId && styles.cardPressed]}
      onPress={openCar}
      disabled={!carId}
      accessibilityRole={carId ? 'button' : undefined}
      accessibilityLabel={carId ? `View ${summary.carName ?? 'car'}` : undefined}
      testID="pinned-summary-card"
    >
      {summary.carImage ? (
        <Image
          source={{ uri: resizeImageUrl(summary.carImage, { width: CARD_IMAGE_SIZE * PixelRatio.get(), height: CARD_IMAGE_SIZE * PixelRatio.get() }) }}
          style={styles.image}
          contentFit="cover"
          cachePolicy="memory-disk"
          transition={200}
          placeholder={CAR_PHOTO_BLURHASH}
          placeholderContentFit="cover"
        />
      ) : (
        <View style={[styles.image, styles.imagePlaceholder]}>
          <Text style={styles.imagePlaceholderText}>🚗</Text>
        </View>
      )}
      <View style={styles.info}>
        <View style={styles.topRow}>
          <Text style={styles.carName} numberOfLines={1}>{summary.carName}</Text>
          {!!summary.status && (
            <View style={styles.statusPill}>
              <Text style={styles.statusText}>{summary.status}</Text>
            </View>
          )}
        </View>
        {!!summary.customerName && <Text style={styles.customerName}>{summary.customerName}</Text>}
        {(!!summary.pickupDateTime || !!summary.pickupAddress) && (
          <View style={styles.detailRow}>
            <Text style={styles.detailLabel}>Pickup</Text>
            <Text style={styles.detailValue} numberOfLines={1}>
              {formatDateTime(summary.pickupDateTime)}{summary.pickupAddress ? ` · ${summary.pickupAddress}` : ''}
            </Text>
          </View>
        )}
        {(!!summary.returnDateTime || !!summary.returnAddress) && (
          <View style={styles.detailRow}>
            <Text style={styles.detailLabel}>Return</Text>
            <Text style={styles.detailValue} numberOfLines={1}>
              {formatDateTime(summary.returnDateTime)}{summary.returnAddress ? ` · ${summary.returnAddress}` : ''}
            </Text>
          </View>
        )}
        {typeof summary.totalCost === 'number' && (
          <View style={styles.detailRow}>
            <Text style={styles.detailLabel}>Total</Text>
            <Text style={styles.detailValue}>{formatCurrency(summary.totalCost, activeCurrency)}</Text>
          </View>
        )}
        {!!carId && (
          <View style={styles.viewCarRow}>
            <Text style={styles.viewCarText}>View car</Text>
            <Ionicons name="chevron-forward" size={13} color={colors.teal} />
          </View>
        )}
      </View>
    </Pressable>
  );
}

function createStyles(colors) {
  return StyleSheet.create({
    card: {
      flexDirection: 'row',
      gap: 10,
      margin: 12,
      padding: 10,
      backgroundColor: colors.surface,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.border,
    },
    cardPressed: {
      opacity: 0.7,
    },
    viewCarRow: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      gap: 2,
      marginTop: 2,
    },
    viewCarText: {
      fontFamily: FONTS.semiBold,
      fontSize: 12,
      color: colors.teal,
    },
    image: {
      width: 56,
      height: 56,
      borderRadius: 8,
    },
    imagePlaceholder: {
      backgroundColor: colors.highlight,
      alignItems: 'center',
      justifyContent: 'center',
    },
    imagePlaceholderText: {
      fontSize: 20,
    },
    info: {
      flex: 1,
      gap: 2,
    },
    topRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    carName: {
      flex: 1,
      fontFamily: FONTS.semiBold,
      fontSize: 14,
      color: colors.textPrimary,
    },
    statusPill: {
      backgroundColor: colors.highlight,
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: 4,
    },
    statusText: {
      fontFamily: FONTS.semiBold,
      fontSize: 9,
      color: colors.teal,
      textTransform: 'capitalize',
    },
    customerName: {
      fontFamily: FONTS.regular,
      fontSize: 12,
      color: colors.textMuted,
      marginBottom: 2,
    },
    detailRow: {
      flexDirection: 'row',
      gap: 6,
    },
    detailLabel: {
      fontFamily: FONTS.medium,
      fontSize: 11,
      color: colors.textSubtle,
      width: 46,
    },
    detailValue: {
      flex: 1,
      fontFamily: FONTS.regular,
      fontSize: 11,
      color: colors.textPrimary,
    },
  });
}
