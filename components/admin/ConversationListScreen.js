import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { StyleSheet, Text, View, FlatList, TouchableOpacity } from 'react-native';
import { useRouter, useNavigation, useFocusEffect } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { FONTS } from '../../constants/theme';
import { formatRelativeTime } from '../../constants/dateUtils';
import { useAppTheme } from '../../contexts/ThemeContext';
import * as conversationsApi from '../../services/conversationsApi';
import { useInbox } from '../../contexts/InboxContext';
import FilterTabs from './FilterTabs';
import BadgeStatus from './BadgeStatus';
import SwipeableRow from '../SwipeableRow';

const LIST_POLL_MS = 15000;

const TABS = [
  { key: 'all', label: 'All' },
  { key: 'unread', label: 'Unread' },
  { key: 'urgent', label: 'Urgent' },
  { key: 'resolved', label: 'Resolved' },
];

function ConversationRow({ conversation, styles, colors }) {
  const summary = conversation.pinnedSummary;
  const preview = conversation.lastMessage?.body ?? 'No messages yet.';
  return (
    <View style={styles.row}>
      <View style={styles.avatarPlaceholder}>
        <Ionicons name="person-outline" size={20} color={colors.teal} />
      </View>
      <View style={styles.rowInfo}>
        <View style={styles.rowTopLine}>
          <Text style={styles.rowName} numberOfLines={1}>{summary?.customerName ?? 'Customer'}</Text>
          {!!conversation.lastMessage && (
            <Text style={styles.rowTime}>{formatRelativeTime(conversation.lastMessage.createdAt)}</Text>
          )}
        </View>
        <Text style={styles.rowSubtitle} numberOfLines={1}>{summary?.carName}</Text>
        <Text style={styles.rowPreview} numberOfLines={1}>{preview}</Text>
        {(conversation.isUrgent || conversation.isResolved) && (
          <View style={styles.rowBadges}>
            {conversation.isUrgent && <BadgeStatus label="Urgent" tone="error" />}
            {conversation.isResolved && <BadgeStatus label="Resolved" tone="muted" />}
          </View>
        )}
      </View>
      {conversation.unreadCount > 0 && (
        <View style={styles.unreadBadge}>
          <Text style={styles.unreadBadgeText}>{conversation.unreadCount}</Text>
        </View>
      )}
    </View>
  );
}

/**
 * Shared list screen for both admin conversation surfaces - `category`
 * scopes which conversations are fetched (server-side, via
 * list_conversations' p_category param): 'general' (no booking/car anchor -
 * Inbox) or 'support_ops' (booking/inquiry anchored - Ride Support).
 *
 * `backTo`, when given, replaces the default native-stack back button with
 * a custom headerLeft that explicitly router.replace()s there - needed by
 * app/staff-inbox/index.js, a root-level Stack.Screen pushed from inside
 * the (tabs) group's own nested navigator, the same combination that
 * leaves the default back button's bare GO_BACK action unresolved
 * elsewhere in this app (see app/inbox/index.js's matching fix -
 * canGoBack() isn't a safe guard either, it reports true even in the
 * broken state). Omitted by app/admin/(tabs)/inbox.js, whose own tabs-root
 * Stack.Screen is headerShown:false - there's no header/back button to
 * replace there in the first place.
 */
export default function ConversationListScreen({ category, title, subtitle, backTo }) {
  const router = useRouter();
  const navigation = useNavigation();
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { reportSupportUnread } = useInbox();
  const [conversations, setConversations] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [activeTab, setActiveTab] = useState('all');

  const handleBack = useCallback(() => {
    router.replace(backTo);
  }, [router, backTo]);

  useLayoutEffect(() => {
    if (!backTo) return;
    navigation.setOptions({
      headerLeft: () => (
        <TouchableOpacity onPress={handleBack} hitSlop={10} style={styles.headerBackButton}>
          <Ionicons name="chevron-back" size={24} color={colors.textPrimary} />
          <Text style={styles.headerBackLabel}>Account</Text>
        </TouchableOpacity>
      ),
    });
  }, [backTo, navigation, handleBack, styles, colors]);

  const load = useCallback(() => {
    conversationsApi.getConversations({ scope: 'all', category })
      .then((list) => {
        setConversations(list);
        // Keep the Ride Support badge (profile menu / app icon) in step with what this list shows.
        if (category === 'support_ops') reportSupportUnread(list.reduce((sum, c) => sum + (c.unreadCount ?? 0), 0));
      })
      .catch(() => {})
      .finally(() => setIsLoading(false));
  }, [category, reportSupportUnread]);

  useEffect(() => {
    load();
    const interval = setInterval(load, LIST_POLL_MS);
    return () => clearInterval(interval);
  }, [load]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  // Swipe left on a row: "Unread" puts a chat you opened back to unread (for you only - read state is per staff member, so
  // colleagues who haven't opened it still see it unread), so it stays flagged for whoever should pick it up. "Read" clears it.
  const setUnreadLocally = useCallback((id, unreadCount) => {
    setConversations((prev) => {
      const next = prev.map((c) => (c.id === id ? { ...c, unreadCount } : c));
      if (category === 'support_ops') reportSupportUnread(next.reduce((sum, c) => sum + (c.unreadCount ?? 0), 0));
      return next;
    });
  }, [category, reportSupportUnread]);

  const readAction = (conversation) => (conversation.unreadCount > 0
    ? {
      label: 'Read', icon: 'mail-open-outline', color: colors.teal,
      onPress: () => {
        setUnreadLocally(conversation.id, 0);
        conversationsApi.markConversationRead(conversation.id).catch(() => {}).finally(load);
      },
    }
    : {
      label: 'Unread', icon: 'mail-unread-outline', color: colors.warning,
      onPress: () => {
        setUnreadLocally(conversation.id, 1);
        conversationsApi.markConversationUnread(conversation.id).catch(() => {}).finally(load);
      },
    });

  const tabCounts = useMemo(() => ({
    all: conversations.length,
    unread: conversations.filter((c) => c.unreadCount > 0).length,
    urgent: conversations.filter((c) => c.isUrgent).length,
    resolved: conversations.filter((c) => c.isResolved).length,
  }), [conversations]);

  const filteredConversations = useMemo(() => {
    if (activeTab === 'unread') return conversations.filter((c) => c.unreadCount > 0);
    if (activeTab === 'urgent') return conversations.filter((c) => c.isUrgent);
    if (activeTab === 'resolved') return conversations.filter((c) => c.isResolved);
    return conversations;
  }, [conversations, activeTab]);

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.headerTitle}>{title}</Text>
        <Text style={styles.headerSubtitle}>{subtitle}</Text>
      </View>

      <FilterTabs
        tabs={TABS.map((t) => ({ ...t, count: tabCounts[t.key] }))}
        activeKey={activeTab}
        onChange={setActiveTab}
      />

      {isLoading ? null : filteredConversations.length === 0 ? (
        <View style={styles.emptyState}>
          <Ionicons name="chatbubbles-outline" size={32} color={colors.disabled} />
          <Text style={styles.emptyStateText}>No conversations here.</Text>
        </View>
      ) : (
        <FlatList
          data={filteredConversations}
          keyExtractor={(item) => String(item.id)}
          renderItem={({ item }) => (
            <SwipeableRow
              colors={colors}
              onPress={() => router.push({ pathname: `/staff-inbox/${item.id}`, params: { from: category } })}
              actions={[readAction(item)]}
            >
              <ConversationRow conversation={item} styles={styles} colors={colors} />
            </SwipeableRow>
          )}
          contentContainerStyle={styles.list}
          showsVerticalScrollIndicator={false}
        />
      )}
    </View>
  );
}

function createStyles(colors) {
  return StyleSheet.create({
    headerBackButton: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingRight: 8,
    },
    headerBackLabel: {
      fontFamily: FONTS.regular,
      fontSize: 17,
      color: colors.textPrimary,
      marginLeft: -4,
    },
    container: {
      flex: 1,
      backgroundColor: colors.background,
    },
    header: {
      paddingTop: 20,
      paddingHorizontal: 16,
      paddingBottom: 12,
    },
    headerTitle: {
      fontFamily: FONTS.bold,
      fontSize: 20,
      color: colors.textPrimary,
    },
    headerSubtitle: {
      fontFamily: FONTS.regular,
      fontSize: 12,
      color: colors.textSubtle,
      marginTop: 2,
    },
    emptyState: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      paddingBottom: 80,
    },
    emptyStateText: {
      fontFamily: FONTS.regular,
      fontSize: 14,
      color: colors.textSubtle,
    },
    list: {
      paddingHorizontal: 16,
      paddingBottom: 140,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      padding: 12,
      backgroundColor: colors.surface,
      borderRadius: 12,
    },
    avatarPlaceholder: {
      width: 44,
      height: 44,
      borderRadius: 22,
      backgroundColor: colors.highlight,
      alignItems: 'center',
      justifyContent: 'center',
    },
    rowInfo: {
      flex: 1,
      gap: 2,
    },
    rowTopLine: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    rowName: {
      flex: 1,
      fontFamily: FONTS.semiBold,
      fontSize: 14,
      color: colors.textPrimary,
    },
    rowTime: {
      fontFamily: FONTS.regular,
      fontSize: 11,
      color: colors.textSubtle,
    },
    rowSubtitle: {
      fontFamily: FONTS.medium,
      fontSize: 11,
      color: colors.textMuted,
    },
    rowPreview: {
      fontFamily: FONTS.regular,
      fontSize: 12,
      color: colors.textMuted,
    },
    rowBadges: {
      flexDirection: 'row',
      gap: 6,
      marginTop: 4,
    },
    unreadBadge: {
      minWidth: 20,
      height: 20,
      borderRadius: 10,
      paddingHorizontal: 5,
      backgroundColor: colors.teal,
      alignItems: 'center',
      justifyContent: 'center',
    },
    unreadBadgeText: {
      fontFamily: FONTS.bold,
      fontSize: 11,
      color: colors.white,
    },
  });
}
