import { useEffect, useState } from 'react';
import { Platform, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { Ionicons } from '@expo/vector-icons';
import { COLORS, FONTS } from '../constants/theme';
import { useAppTheme } from '../contexts/ThemeContext';
import { getAppSetting } from '../services/supabase';

// Home-screen card advertising the long-trip (length-of-stay) discount. The discount itself is applied per car
// (cars.length_of_stay_discounts, see constants/pricing.js); this card only advertises it.
//
// Controlled from app_settings key `long_trip_banner` (jsonb): {"enabled": true, "title": "...", "subtitle": "..."}.
// - Row missing or unreadable: the card shows with the default copy below.
// - "enabled": false hides it for everyone, no app update needed.
// - Changing the title changes the copy and brings the card back for people who closed the old one
//   (the close is remembered per title).

const DEFAULT_TITLE = 'Save 5% on 7+ days, 10% on 28+ days';
const DEFAULT_SUBTITLE = 'On eligible cars, applied automatically at checkout';
const DISMISS_PREFIX = 'wopecar_long_trip_banner_dismissed_';

function dismissKey(title) {
  // SecureStore keys allow only [A-Za-z0-9._-].
  return `${DISMISS_PREFIX}${String(title).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 60) || 'default'}`;
}

async function readDismissed(title) {
  try {
    const key = dismissKey(title);
    const value = Platform.OS === 'web'
      ? (typeof window !== 'undefined' ? window.localStorage.getItem(key) : null)
      : await SecureStore.getItemAsync(key);
    return value === '1';
  } catch {
    return false;
  }
}

async function writeDismissed(title) {
  try {
    const key = dismissKey(title);
    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined') window.localStorage.setItem(key, '1');
      return;
    }
    await SecureStore.setItemAsync(key, '1');
  } catch {
    // Not remembering the close just means the card shows again next launch.
  }
}

export default function LongTripPromoBanner() {
  const { colors, isDark } = useAppTheme();
  const [content, setContent] = useState(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      let setting = null;
      try {
        setting = await getAppSetting('long_trip_banner');
      } catch {
        setting = null;
      }
      if (setting && typeof setting === 'object' && setting.enabled === false) return;
      const title = (setting?.title || '').trim() || DEFAULT_TITLE;
      const subtitle = typeof setting?.subtitle === 'string' ? setting.subtitle.trim() : DEFAULT_SUBTITLE;
      if (await readDismissed(title)) return;
      if (!cancelled) setContent({ title, subtitle });
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (!content) return null;

  const handleClose = () => {
    writeDismissed(content.title);
    setContent(null);
  };

  // Teal companion to the orange campaign card (PromoBanner), so the two read as different offers when both show.
  const ground = isDark ? 'rgba(62, 182, 186, 0.14)' : '#EEF9F9';
  const titleColor = isDark ? colors.textPrimary : '#0E3541';
  const subColor = isDark ? colors.textBody : '#154B59';

  return (
    <View
      style={[styles.card, { backgroundColor: ground, borderColor: COLORS.teal }]}
      accessibilityRole="summary"
    >
      <View style={styles.topRow}>
        <Ionicons name="calendar" size={18} color={COLORS.teal} />
        <Text style={[styles.title, { color: titleColor }]} numberOfLines={2}>
          {content.title}
        </Text>
        <TouchableOpacity onPress={handleClose} hitSlop={12} accessibilityRole="button" accessibilityLabel="Close long-trip discount">
          <Ionicons name="close" size={18} color={subColor} />
        </TouchableOpacity>
      </View>
      {!!content.subtitle && (
        <Text style={[styles.subtitle, { color: subColor }]}>{content.subtitle}</Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 12,
    borderWidth: 1,
    marginHorizontal: 20,
    marginTop: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  title: {
    flex: 1,
    fontFamily: FONTS.semiBold,
    fontSize: 13.5,
  },
  subtitle: {
    fontFamily: FONTS.regular,
    fontSize: 12.5,
    marginTop: 4,
    marginLeft: 26,
  },
});
