import { useCallback, useMemo, useRef, useState } from 'react';
import { Platform, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { useFocusEffect } from '@react-navigation/native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { FONTS } from '../constants/theme';
import { useAppTheme } from '../contexts/ThemeContext';
import { useAuth } from '../contexts/AuthContext';
import { getMyVerificationDocumentsByType } from '../services/documentsApi';
import { getIdVerificationGaps } from '../utils/idVerification';

// In-app "Get verified" reminder for a signed-in renter who hasn't put their
// driver's licence and/or national ID on file. Complements the weekly server-side reminders
// (send-missing-document-reminders: email + Inbox, only for renters with a
// paid booking) by showing every signed-in renter the nudge right where
// they browse, until they upload.
//
// variant="home": dismissible. Closing it snoozes it on this device for
// SNOOZE_DAYS, then it comes back if the documents are still missing.
// variant="account": always shown while something is missing (Account tab),
// so there's one place the reminder can't be dismissed away.

const SNOOZE_DAYS = 3;
const SNOOZE_KEY_PREFIX = 'wopecar_id_reminder_snoozed_until_';

async function readSnooze(userId) {
  const key = `${SNOOZE_KEY_PREFIX}${userId}`;
  try {
    if (Platform.OS === 'web') {
      return typeof window !== 'undefined' ? window.localStorage.getItem(key) : null;
    }
    return await SecureStore.getItemAsync(key);
  } catch {
    return null;
  }
}

async function writeSnooze(userId, value) {
  const key = `${SNOOZE_KEY_PREFIX}${userId}`;
  try {
    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined') window.localStorage.setItem(key, value);
      return;
    }
    await SecureStore.setItemAsync(key, value);
  } catch {
    // best effort - worst case the banner shows again next launch
  }
}

function useIdVerificationReminder({ snoozable }) {
  const { user } = useAuth();
  const [docsByType, setDocsByType] = useState(null);
  const [snoozedUntil, setSnoozedUntil] = useState(null);
  const userId = user?.id ?? null;
  // Staff accounts aren't renting, so don't nag them.
  const eligible = !!userId && user?.role !== 'admin';
  const requestId = useRef(0);

  // Re-checked every time the screen regains focus, so the banner clears
  // as soon as the renter comes back from uploading on Documents/Account.
  useFocusEffect(
    useCallback(() => {
      if (!eligible) {
        setDocsByType(null);
        return undefined;
      }
      const id = ++requestId.current;
      getMyVerificationDocumentsByType()
        .then((docs) => { if (id === requestId.current) setDocsByType(docs); })
        // A failed lookup shows nothing rather than a false "missing" nag.
        .catch(() => { if (id === requestId.current) setDocsByType(null); });
      if (snoozable) {
        readSnooze(userId).then((value) => { if (id === requestId.current) setSnoozedUntil(value); });
      }
      return undefined;
    }, [eligible, userId, snoozable])
  );

  const gaps = useMemo(
    () => (eligible && docsByType ? getIdVerificationGaps(user, docsByType) : null),
    [eligible, docsByType, user]
  );

  const isSnoozed = snoozable && !!snoozedUntil && new Date(snoozedUntil) > new Date();

  const snooze = useCallback(() => {
    if (!userId) return;
    const until = new Date(Date.now() + SNOOZE_DAYS * 24 * 60 * 60 * 1000).toISOString();
    setSnoozedUntil(until);
    writeSnooze(userId, until);
  }, [userId]);

  return { visible: !!gaps?.needsAction && !isSnoozed, gaps, snooze };
}

export default function IdVerificationReminder({ variant = 'home', style }) {
  const router = useRouter();
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const snoozable = variant === 'home';
  const { visible, gaps, snooze } = useIdVerificationReminder({ snoozable });

  if (!visible) return null;

  const accent = colors.warning;
  const accentBg = colors.warningBg;

  return (
    <View style={[styles.card, { borderColor: accent }, style]}>
      <View style={styles.topRow}>
        <View style={[styles.iconWrap, { backgroundColor: accentBg }]}>
          <Ionicons name="id-card-outline" size={18} color={accent} />
        </View>
        <Text style={styles.title} numberOfLines={2}>{gaps.title}</Text>
        {snoozable && (
          <TouchableOpacity onPress={snooze} hitSlop={8} accessibilityLabel="Remind me later">
            <Ionicons name="close" size={16} color={colors.textSubtle} />
          </TouchableOpacity>
        )}
      </View>
      <Text style={styles.message}>{gaps.message}</Text>
      <TouchableOpacity style={styles.action} onPress={() => router.push('/documents')}>
        <Text style={styles.actionText}>Upload ID</Text>
        <Ionicons name="arrow-forward" size={13} color={colors.teal} />
      </TouchableOpacity>
    </View>
  );
}

function createStyles(colors) {
  return StyleSheet.create({
    card: {
      backgroundColor: colors.surface,
      borderRadius: 12,
      borderWidth: 1,
      padding: 12,
    },
    topRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
    },
    iconWrap: {
      width: 30,
      height: 30,
      borderRadius: 15,
      alignItems: 'center',
      justifyContent: 'center',
    },
    title: {
      flex: 1,
      fontFamily: FONTS.semiBold,
      fontSize: 13.5,
      color: colors.textPrimary,
    },
    message: {
      fontFamily: FONTS.regular,
      fontSize: 12.5,
      lineHeight: 18,
      color: colors.textSubtle,
      marginTop: 8,
    },
    action: {
      flexDirection: 'row',
      alignItems: 'center',
      alignSelf: 'flex-start',
      gap: 3,
      marginTop: 8,
    },
    actionText: {
      fontFamily: FONTS.semiBold,
      fontSize: 12.5,
      color: colors.teal,
    },
  });
}
