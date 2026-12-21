import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  StyleSheet, Text, View, FlatList, TextInput, TouchableOpacity, Platform, Modal, Pressable, ActivityIndicator, Linking, PixelRatio,
  KeyboardAvoidingView, Animated, PanResponder,
} from 'react-native';
import {
  AndroidSoftInputModes, KeyboardController, useGenericKeyboardHandler,
} from 'react-native-keyboard-controller';
import Reanimated, { useAnimatedStyle, useSharedValue } from 'react-native-reanimated';
import { Image } from 'expo-image';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useHeaderHeight } from '@react-navigation/elements';
import { Ionicons } from '@expo/vector-icons';
import { FONTS } from '../constants/theme';
import { useAppTheme } from '../contexts/ThemeContext';
import { getChatAttachmentSignedUrl, openChatDocument } from '../services/chatAttachmentsApi';
import PinnedBookingSummary from './PinnedBookingSummary';
import { getEnvironmentBannerHeight } from './EnvironmentBanner';
import { resizeImageUrl, CAR_PHOTO_BLURHASH } from '../utils/imageUrl';

const ATTACHMENT_WIDTH = 200;
const ATTACHMENT_HEIGHT = 150;
const SENDER_AVATAR_SIZE = 22;

// WhatsApp-style replies (migration 0201). Only messages saved on the server (uuid ids) can be replied to: not a bubble that is
// still sending, and not the old on-device-only inbox messages.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function canReplyTo(message) {
  return !!message && typeof message.id === 'string' && UUID_RE.test(message.id) && !message.isSending;
}

const SWIPE_REPLY_DISTANCE = 60;   // drag this far right and let go to reply
const SWIPE_MAX = 80;
const HIGHLIGHT_MS = 1600;

// One-line summary of a message for a quote: its text, or what the attachment is.
export function quotePreviewText(message) {
  if (!message) return '';
  const text = (message.text || message.body || '').trim();
  if (text) return text.replace(/\s+/g, ' ');
  switch (message.attachmentType) {
    case 'image': return '📷 Photo';
    case 'document': return `📎 ${message.attachmentMeta?.filename || 'Document'}`;
    case 'location': return '📍 Location';
    default: return 'Message';
  }
}

export function quoteSenderName(message) {
  if (!message) return '';
  if (message.senderId === 'me') return 'You';
  return message.senderName || (message.senderId === 'support' ? 'WopeCar Support' : 'Message');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Date + time on every message and read receipt, e.g. "21 Dec, 3:45 PM" ("21 Dec 2025, 3:45 PM" outside the current year).
// The date part is built by hand so it reads the same on every phone, whatever its locale.
export function formatMessageTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const year = d.getFullYear() === new Date().getFullYear() ? '' : ` ${d.getFullYear()}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${year}, ${time}`;
}

// Delivered/Read status only ever shows on the viewer's own sent messages
// (matches standard chat conventions - there's no reason to show it on a
// message someone else sent you). "Read" means read by any OTHER
// participant, not necessarily everyone, since a thread can have more than
// two people (e.g. an invited driver) - see buildPinnedSummary's sibling
// comment on the backend, ConversationController::formatMessage().
// readAt (list_conversation_messages' new column, migration 0066) is that
// same "read by any other participant" moment as a real timestamp, not
// just a boolean - shown as "Read · 3:45 PM" so a read receipt visibly
// updates each time the other side actually opens the thread.
function MessageStatus({ message, styles, colors }) {
  if (message.senderId !== 'me') return null;
  if (message.isSending) {
    return <Text style={styles.bubbleStatus}>Sending...</Text>;
  }
  if (!message.isRead) {
    return <Text style={styles.bubbleStatus}>Delivered</Text>;
  }
  return (
    <Text style={[styles.bubbleStatus, { color: colors.teal }]}>
      {message.readAt ? `Read · ${formatMessageTime(message.readAt)}` : 'Read'}
    </Text>
  );
}

function ImageAttachment({ path, styles, colors, onPress }) {
  const [url, setUrl] = useState(null);

  useEffect(() => {
    let cancelled = false;
    getChatAttachmentSignedUrl(path).then((resolved) => {
      if (!cancelled) setUrl(resolved);
    });
    return () => { cancelled = true; };
  }, [path]);

  if (!url) {
    return (
      <View style={styles.attachmentImagePlaceholder}>
        <ActivityIndicator size="small" color={colors.teal} />
      </View>
    );
  }

  return (
    <TouchableOpacity onPress={() => onPress(url)} activeOpacity={0.85}>
      <Image
        source={{ uri: resizeImageUrl(url, { width: ATTACHMENT_WIDTH * PixelRatio.get(), height: ATTACHMENT_HEIGHT * PixelRatio.get() }) }}
        style={styles.attachmentImage}
        contentFit="cover"
        cachePolicy="memory-disk"
        transition={200}
        placeholder={CAR_PHOTO_BLURHASH}
        placeholderContentFit="cover"
      />
    </TouchableOpacity>
  );
}

function DocumentAttachment({ path, filename, styles, colors }) {
  const [isOpening, setIsOpening] = useState(false);

  const handlePress = async () => {
    setIsOpening(true);
    try {
      const url = await getChatAttachmentSignedUrl(path);
      if (url) await openChatDocument(url, filename || 'Document');
    } catch (e) {
      // Opening a shared document failing isn't worth a blocking modal -
      // the row just stops spinning and the user can tap again.
    } finally {
      setIsOpening(false);
    }
  };

  return (
    <TouchableOpacity style={styles.documentRow} onPress={handlePress} disabled={isOpening}>
      <Ionicons name="document-text-outline" size={20} color={colors.teal} />
      <Text style={styles.documentName} numberOfLines={1}>{filename || 'Document'}</Text>
      {isOpening && <ActivityIndicator size="small" color={colors.teal} />}
    </TouchableOpacity>
  );
}

function LocationAttachment({ meta, styles, colors }) {
  const handlePress = () => {
    if (meta?.lat == null || meta?.lng == null) return;
    Linking.openURL(`https://maps.google.com/?q=${meta.lat},${meta.lng}`);
  };

  return (
    <TouchableOpacity style={styles.locationRow} onPress={handlePress}>
      <Ionicons name="location" size={20} color={colors.teal} />
      <Text style={styles.locationText}>View Location</Text>
    </TouchableOpacity>
  );
}

// The quoted message shown at the top of a reply bubble. Tapping it jumps to the original.
function ReplyQuote({ quoted, isMe, styles, onPress }) {
  return (
    <TouchableOpacity
      style={[styles.quote, isMe ? styles.quoteMe : styles.quoteThem]}
      onPress={quoted ? onPress : undefined}
      disabled={!quoted}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={quoted ? `Reply to ${quoteSenderName(quoted)}. Tap to see the original message` : 'Original message unavailable'}
    >
      {quoted ? (
        <>
          <Text style={[styles.quoteName, isMe && styles.quoteNameMe]} numberOfLines={1}>{quoteSenderName(quoted)}</Text>
          <Text style={[styles.quoteText, isMe && styles.quoteTextMe]} numberOfLines={2}>{quotePreviewText(quoted)}</Text>
        </>
      ) : (
        <Text style={[styles.quoteText, styles.quoteMissing, isMe && styles.quoteTextMe]}>Original message unavailable</Text>
      )}
    </TouchableOpacity>
  );
}

// Swipe a message to the right to reply (like WhatsApp). Built on React Native's own PanResponder/Animated so it ships in an OTA
// (no new native module). Only claims the gesture for a clearly horizontal drag, so the list still scrolls normally.
function SwipeToReply({ enabled, onReply, isMe, styles, colors, children }) {
  const translateX = useRef(new Animated.Value(0)).current;
  const onReplyRef = useRef(onReply);
  onReplyRef.current = onReply;

  const responder = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponder: (_, g) => enabled && g.dx > 12 && Math.abs(g.dx) > Math.abs(g.dy) * 2,
    onMoveShouldSetPanResponderCapture: (_, g) => enabled && g.dx > 18 && Math.abs(g.dx) > Math.abs(g.dy) * 2.5,
    onPanResponderTerminationRequest: () => false,
    onPanResponderMove: (_, g) => {
      translateX.setValue(Math.max(0, Math.min(SWIPE_MAX, g.dx)));
    },
    onPanResponderRelease: (_, g) => {
      if (g.dx >= SWIPE_REPLY_DISTANCE) onReplyRef.current?.();
      Animated.spring(translateX, { toValue: 0, useNativeDriver: true, bounciness: 6 }).start();
    },
    onPanResponderTerminate: () => {
      Animated.spring(translateX, { toValue: 0, useNativeDriver: true }).start();
    },
  }), [enabled, translateX]);

  if (!enabled) return children;

  const iconOpacity = translateX.interpolate({ inputRange: [0, 20, SWIPE_REPLY_DISTANCE], outputRange: [0, 0.3, 1], extrapolate: 'clamp' });
  const iconScale = translateX.interpolate({ inputRange: [0, SWIPE_REPLY_DISTANCE], outputRange: [0.6, 1], extrapolate: 'clamp' });

  return (
    <View style={[styles.swipeWrap, isMe && styles.swipeWrapMe]}>
      <Animated.View pointerEvents="none" style={[styles.swipeIcon, { opacity: iconOpacity, transform: [{ scale: iconScale }] }]}>
        <Ionicons name="arrow-undo" size={18} color={colors.teal} />
      </Animated.View>
      <Animated.View style={[styles.swipeContent, isMe && styles.swipeContentMe, { transform: [{ translateX }] }]} {...responder.panHandlers}>
        {children}
      </Animated.View>
    </View>
  );
}

function MessageBubble({
  message, styles, colors, onViewImage, avatarUrl, quoted, isHighlighted, canReply, onReply, onLongPress, onQuotePress,
}) {
  const isMe = message.senderId === 'me';
  const hasText = !!message.text || !!message.body;
  const text = message.text || message.body;

  return (
    <SwipeToReply enabled={canReply} onReply={onReply} isMe={isMe} styles={styles} colors={colors}>
    <View style={[styles.bubbleRow, isMe && styles.bubbleRowMe]}>
      {!isMe && !!message.senderName && (
        <View style={styles.bubbleSenderRow}>
          {!!avatarUrl && (
            <Image
              source={{ uri: resizeImageUrl(avatarUrl, { width: SENDER_AVATAR_SIZE * PixelRatio.get(), height: SENDER_AVATAR_SIZE * PixelRatio.get() }) }}
              style={styles.bubbleSenderAvatar}
              contentFit="cover"
              cachePolicy="memory-disk"
            />
          )}
          <Text style={styles.bubbleSenderName}>{message.senderName}</Text>
        </View>
      )}
      <Pressable
        style={[
          styles.bubble, isMe ? styles.bubbleMe : styles.bubbleThem, message.isSending && styles.bubbleSending,
          isHighlighted && (isMe ? styles.bubbleHighlightMe : styles.bubbleHighlightThem),
        ]}
        onLongPress={canReply ? onLongPress : undefined}
        delayLongPress={350}
      >
        {!!message.replyToId && (
          <ReplyQuote quoted={quoted} isMe={isMe} styles={styles} onPress={onQuotePress} />
        )}
        {message.attachmentType === 'image' && (
          <ImageAttachment path={message.attachmentUrl} styles={styles} colors={colors} onPress={onViewImage} />
        )}
        {message.attachmentType === 'document' && (
          <DocumentAttachment path={message.attachmentUrl} filename={message.attachmentMeta?.filename} styles={styles} colors={colors} />
        )}
        {message.attachmentType === 'location' && (
          <LocationAttachment meta={message.attachmentMeta} styles={styles} colors={colors} />
        )}
        {hasText && (
          <Text style={[styles.bubbleText, isMe && styles.bubbleTextMe, !!message.attachmentType && styles.bubbleTextWithAttachment]}>
            {text}
          </Text>
        )}
      </Pressable>
      <View style={[styles.bubbleMetaRow, isMe && styles.bubbleMetaRowMe]}>
        <Text style={styles.bubbleTime}>{formatMessageTime(message.createdAt)}</Text>
        <MessageStatus message={message} styles={styles} colors={colors} />
      </View>
    </View>
    </SwipeToReply>
  );
}

// Long-press menu on a message. Reply is the only action for now.
function MessageActionsMenu({ message, onClose, onReply, styles, colors }) {
  return (
    <Modal visible={!!message} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.menuBackdrop} onPress={onClose}>
        <Pressable style={styles.menuSheet} onPress={(e) => e.stopPropagation()}>
          {!!message && (
            <View style={styles.menuPreview}>
              <Text style={styles.menuPreviewName} numberOfLines={1}>{quoteSenderName(message)}</Text>
              <Text style={styles.menuPreviewText} numberOfLines={2}>{quotePreviewText(message)}</Text>
            </View>
          )}
          <TouchableOpacity style={styles.menuRow} onPress={onReply}>
            <Ionicons name="arrow-undo-outline" size={20} color={colors.teal} />
            <Text style={styles.menuRowText}>Reply</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.menuRow} onPress={onClose}>
            <Ionicons name="close-outline" size={20} color={colors.textMuted} />
            <Text style={styles.menuRowText}>Cancel</Text>
          </TouchableOpacity>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const ATTACH_OPTIONS = [
  { kind: 'library', label: 'Photo Library', icon: 'images-outline' },
  { kind: 'camera', label: 'Camera', icon: 'camera-outline' },
  { kind: 'document', label: 'Document', icon: 'document-attach-outline' },
  { kind: 'location', label: 'Share Location', icon: 'location-outline' },
];

function AttachmentMenu({ visible, onClose, onSelect, styles, colors }) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.menuBackdrop} onPress={onClose}>
        <Pressable style={styles.menuSheet} onPress={(e) => e.stopPropagation()}>
          {ATTACH_OPTIONS.map((option) => (
            <TouchableOpacity key={option.kind} style={styles.menuRow} onPress={() => onSelect(option.kind)}>
              <Ionicons name={option.icon} size={20} color={colors.teal} />
              <Text style={styles.menuRowText}>{option.label}</Text>
            </TouchableOpacity>
          ))}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

function ImageViewerModal({ url, onClose, styles }) {
  return (
    <Modal visible={!!url} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.viewerBackdrop} onPress={onClose}>
        {!!url && <Image source={{ uri: url }} style={styles.viewerImage} contentFit="contain" />}
        <TouchableOpacity style={styles.viewerClose} onPress={onClose} hitSlop={12}>
          <Ionicons name="close" size={26} color="#fff" />
        </TouchableOpacity>
      </Pressable>
    </Modal>
  );
}

// Shared by the customer-facing Inbox thread (app/inbox/[id].js), the
// Ride Support thread (app/staff-inbox/[id].js), and Vendor Mode's Support
// tab (app/vendor/(tabs)/support.js) - same bubble list, pinned booking
// summary, and composer (including the safe-area bottom padding fix for the
// composer-cutoff bug), so no surface duplicates this. `extraBottomInset`
// is for the one tab-root caller (Support): unlike the two pushed detail
// screens, that one sits inside a Tabs group with FloatingTabBar overlaid
// on top, so its composer needs extra clearance to not end up hidden
// behind the pill.
//
// `onAttach(kind)` - kind is 'library' | 'camera' | 'document' | 'location'
// - is the parent screen's single hook for all four attachment types
// (mirrors onSend's "parent owns the actual side effect" shape). The
// parent is expected to pick/upload/geolocate (services/
// chatAttachmentsApi.js) and call its own sendMessage with the result;
// this component only awaits the returned promise to show a brief
// "Sending..." state and surface a failure inline, same posture as
// send's own optimistic-then-swap flow already has in InboxContext.
export default function MessageThread({
  messages, onSend, onAttach, pinnedSummary, emptyStateText = 'Say hello 👋', extraBottomInset = 0,
  senderAvatars = null, // optional { [senderId]: photoUrl } - e.g. a Fleet officer's photo next to their messages
}) {
  const { colors } = useAppTheme();
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [draft, setDraft] = useState('');
  const [isMenuVisible, setIsMenuVisible] = useState(false);
  const [isAttaching, setIsAttaching] = useState(false);
  const [attachError, setAttachError] = useState(null);
  const [viewerImageUrl, setViewerImageUrl] = useState(null);
  const [replyTarget, setReplyTarget] = useState(null);       // the message being replied to, shown above the input
  const [actionsMessage, setActionsMessage] = useState(null); // long-pressed message (actions menu open)
  const [highlightedId, setHighlightedId] = useState(null);   // original message flashed after tapping a quote
  const listRef = useRef(null);
  const inputRef = useRef(null);
  const highlightTimer = useRef(null);

  const messagesById = useMemo(() => {
    const map = new Map();
    for (const m of messages) map.set(String(m.id), m);
    return map;
  }, [messages]);

  const startReply = useCallback((message) => {
    if (!canReplyTo(message)) return;
    setReplyTarget(message);
    setActionsMessage(null);
    setTimeout(() => inputRef.current?.focus(), 50);
  }, []);

  // Tap a quote: scroll to the original and flash it.
  const jumpToMessage = useCallback((messageId) => {
    const index = messages.findIndex((m) => String(m.id) === String(messageId));
    if (index < 0) return;
    listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.4 });
    setHighlightedId(String(messageId));
    clearTimeout(highlightTimer.current);
    highlightTimer.current = setTimeout(() => setHighlightedId(null), HIGHLIGHT_MS);
  }, [messages]);

  // Rows have different heights, so a far-away row may not be measured yet: scroll near it, then try again.
  const handleScrollToIndexFailed = useCallback((info) => {
    listRef.current?.scrollToOffset({ offset: Math.max(0, info.averageItemLength * info.index - 200), animated: false });
    setTimeout(() => {
      listRef.current?.scrollToIndex({ index: info.index, animated: true, viewPosition: 0.4 });
    }, 120);
  }, []);

  useEffect(() => () => clearTimeout(highlightTimer.current), []);

  // Second attempt at this - the first (plain View, trusting app.json's
  // app-wide softwareKeyboardLayoutMode "pan") live-reported a new
  // problem: pan mode shifts the ENTIRE window, including the screen's
  // header above this component - fine on a long form, but this screen
  // doesn't have enough content between the header and the keyboard to
  // absorb that shift, so the header (with the back button) got pushed
  // off the top of the screen instead. Classic pan-mode chat problem.
  // adjustResize would keep the header fixed and only shrink the middle
  // (what we actually want) but is broken under this app's edge-to-edge
  // setup (see app.json's softwareKeyboardLayoutMode commit).
  //
  // Fix: override the app-wide "pan" to SOFT_INPUT_ADJUST_NOTHING for as
  // long as this screen is open (native does zero adjustment while
  // mounted, restores the app default on unmount), and do 100% of the
  // compensation ourselves via useGenericKeyboardHandler - same hook as
  // before, but this time nothing native is happening in parallel, so
  // there's no double-compensation. Applying the resulting padding only
  // inside THIS component (never touching the sibling header rendered by
  // the parent screen) is what keeps the header fixed while only the
  // message list above the composer shrinks - true resize-like behavior,
  // achieved in JS instead of relying on the broken native mode.
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    KeyboardController.setInputMode(AndroidSoftInputModes.SOFT_INPUT_ADJUST_NOTHING);
    return () => KeyboardController.setDefaultMode();
  }, []);
  // react-native-keyboard-controller's useGenericKeyboardHandler isn't
  // platform-gated - these onMove/onEnd callbacks fire on iOS too, so
  // keyboardHeight.value tracks the real keyboard height cross-platform,
  // even though androidKeyboardStyle below (built from it) is only ever
  // applied to Android's own wrapper. composerBottomStyle further down
  // reuses this value for iOS as a plain "is the keyboard open" signal,
  // without touching how iOS actually shifts content (still 100%
  // KeyboardAvoidingView, untouched - see its own comment further down).
  const keyboardHeight = useSharedValue(0);
  useGenericKeyboardHandler({
    onMove: (e) => {
      'worklet';
      keyboardHeight.value = e.height;
    },
    onEnd: (e) => {
      'worklet';
      keyboardHeight.value = e.height;
    },
  }, []);
  const androidKeyboardStyle = useAnimatedStyle(() => ({
    paddingBottom: keyboardHeight.value,
  }));
  // The composer already reserves insets.bottom (the gesture-nav-bar/home-
  // indicator safe area) unconditionally below - correct while the
  // keyboard is closed, but once it's open the keyboard itself covers that
  // same area, so adding both stacks into a visible extra gap above the
  // keyboard (live-reported on Android first, then iOS - see
  // extraBottomInset's own comment above: Vendor Support's +80 for
  // FloatingTabBar clearance made iOS's version of this gap especially
  // wide). Collapses to a small fixed gap on both platforms whenever the
  // keyboard has real height; the full calculation still applies whenever
  // it's closed on either platform, unchanged from before.
  const composerBottomStyle = useAnimatedStyle(() => {
    if (keyboardHeight.value > 0) {
      return { paddingBottom: 12 };
    }
    return { paddingBottom: Math.max(12, insets.bottom) + extraBottomInset };
  });

  useEffect(() => {
    const timer = setTimeout(() => listRef.current?.scrollToEnd({ animated: false }), 50);
    return () => clearTimeout(timer);
  }, [messages.length]);

  const handleSend = async () => {
    const text = draft.trim();
    if (!text) return;
    const replyingTo = replyTarget;
    setDraft('');
    setReplyTarget(null);
    setAttachError(null);
    try {
      await onSend(text, replyingTo?.id ?? null);
    } catch (e) {
      // Restore the draft so the failed message isn't lost - onSend's own
      // implementations (InboxContext.sendMessage, staff-inbox's
      // handleSend) already drop the optimistic bubble on failure, so
      // without this the message would otherwise just vanish with no
      // feedback and no way to retry short of retyping it.
      setDraft(text);
      setReplyTarget(replyingTo);
      setAttachError(e?.message || 'Message not sent. Please try again.');
    }
  };

  const handleAttach = async (kind) => {
    setIsMenuVisible(false);
    if (!onAttach) return;
    setAttachError(null);
    setIsAttaching(true);
    try {
      await onAttach(kind, replyTarget?.id ?? null);
      setReplyTarget(null);
    } catch (e) {
      setAttachError(e.message || 'Could not send that. Please try again.');
    } finally {
      setIsAttaching(false);
    }
  };

  // See the SOFT_INPUT_ADJUST_NOTHING effect above for why Android drives
  // its own animated padding here instead of using the OS pan/resize
  // modes or any KeyboardAvoidingView at all. iOS never had the edge-to-
  // edge/adjustResize problem this whole saga was about - it was fine on
  // plain React Native's own KeyboardAvoidingView from the start - so it
  // uses THAT here (not react-native-keyboard-controller's version,
  // which an earlier commit switched it to unnecessarily and which
  // turned out to have live-reported regressions of its own on iOS).
  // Decoupling iOS from the library entirely, rather than debugging why
  // its version misbehaves, since iOS never needed it in the first place.
  // keyboardVerticalOffset has to equal everything sitting ABOVE this
  // component's own local layout parent - RN's KeyboardAvoidingView
  // measures its own position via onLayout, which is relative to its
  // parent, not the screen, so a native stack header (useHeaderHeight -
  // 0 when this screen has none, e.g. the vendor support tab) and the
  // root-level EnvironmentBanner (app/_layout.js, renders above the
  // whole Stack on any non-production build) are both invisible to that
  // measurement and have to be added back in by hand. A screen-local
  // sibling like inbox/[id].js's participantHeader does NOT belong here -
  // it's inside the same local parent, so it's already netted out.
  // Getting this wrong doesn't error, it just silently under-pads and the
  // keyboard covers the composer - which is exactly what a stale hardcoded
  // 90 here did once the real total (header + banner) grew past it.
  const iosKeyboardOffset = headerHeight + getEnvironmentBannerHeight(insets.top);
  const Wrapper = Platform.OS === 'android' ? Reanimated.View : KeyboardAvoidingView;
  const wrapperProps = Platform.OS === 'android'
    ? { style: [styles.container, androidKeyboardStyle] }
    : { style: styles.container, behavior: 'padding', keyboardVerticalOffset: iosKeyboardOffset };

  return (
    <Wrapper {...wrapperProps}>
      {!!pinnedSummary && <PinnedBookingSummary summary={pinnedSummary} />}

      {messages.length === 0 ? (
        <View style={styles.centerState}>
          <Text style={styles.notFoundText}>{emptyStateText}</Text>
        </View>
      ) : (
        <FlatList
          ref={listRef}
          data={messages}
          keyExtractor={(item) => String(item.id)}
          renderItem={({ item }) => {
            const replyable = canReplyTo(item);
            return (
              <MessageBubble
                message={item}
                styles={styles}
                colors={colors}
                onViewImage={setViewerImageUrl}
                avatarUrl={senderAvatars?.[item.senderId]}
                quoted={item.replyToId ? messagesById.get(String(item.replyToId)) : null}
                isHighlighted={highlightedId === String(item.id)}
                canReply={replyable}
                onReply={() => startReply(item)}
                onLongPress={() => setActionsMessage(item)}
                onQuotePress={() => jumpToMessage(item.replyToId)}
              />
            );
          }}
          extraData={highlightedId}
          onScrollToIndexFailed={handleScrollToIndexFailed}
          contentContainerStyle={styles.list}
          showsVerticalScrollIndicator={false}
        />
      )}

      {!!attachError && (
        <View style={styles.attachErrorBanner}>
          <Text style={styles.attachErrorText}>{attachError}</Text>
        </View>
      )}

      {!!replyTarget && (
        <View style={styles.replyBar}>
          <View style={styles.replyBarAccent} />
          <View style={styles.replyBarTextWrap}>
            <Text style={styles.replyBarName} numberOfLines={1}>
              {replyTarget.senderId === 'me' ? 'Replying to yourself' : `Replying to ${quoteSenderName(replyTarget)}`}
            </Text>
            <Text style={styles.replyBarText} numberOfLines={1}>{quotePreviewText(replyTarget)}</Text>
          </View>
          <TouchableOpacity onPress={() => setReplyTarget(null)} hitSlop={10} accessibilityLabel="Cancel reply">
            <Ionicons name="close" size={20} color={colors.textMuted} />
          </TouchableOpacity>
        </View>
      )}

      <Reanimated.View style={[styles.composer, composerBottomStyle]}>
        {!!onAttach && (
          <TouchableOpacity
            style={styles.attachButton}
            onPress={() => setIsMenuVisible(true)}
            disabled={isAttaching}
            hitSlop={6}
          >
            {isAttaching ? (
              <ActivityIndicator size="small" color={colors.teal} />
            ) : (
              <Ionicons name="add-circle-outline" size={26} color={colors.teal} />
            )}
          </TouchableOpacity>
        )}
        <TextInput
          ref={inputRef}
          style={styles.input}
          value={draft}
          onChangeText={setDraft}
          placeholder="Type a message..."
          placeholderTextColor={colors.textSubtle}
          multiline
        />
        <TouchableOpacity
          style={[styles.sendButton, !draft.trim() && styles.sendButtonDisabled]}
          onPress={handleSend}
          disabled={!draft.trim()}
          accessibilityLabel="Send message"
        >
          <Ionicons name="send" size={18} color={colors.white} />
        </TouchableOpacity>
      </Reanimated.View>

      <AttachmentMenu
        visible={isMenuVisible}
        onClose={() => setIsMenuVisible(false)}
        onSelect={handleAttach}
        styles={styles}
        colors={colors}
      />
      <ImageViewerModal url={viewerImageUrl} onClose={() => setViewerImageUrl(null)} styles={styles} />
      <MessageActionsMenu
        message={actionsMessage}
        onClose={() => setActionsMessage(null)}
        onReply={() => startReply(actionsMessage)}
        styles={styles}
        colors={colors}
      />
    </Wrapper>
  );
}

function createStyles(colors) {
  return StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: colors.background,
    },
    centerState: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
    },
    notFoundText: {
      fontFamily: FONTS.regular,
      fontSize: 14,
      color: colors.textMuted,
    },
    list: {
      padding: 16,
      gap: 10,
    },
    bubbleRow: {
      alignItems: 'flex-start',
      marginBottom: 4,
      maxWidth: '80%',
    },
    bubbleRowMe: {
      alignSelf: 'flex-end',
      alignItems: 'flex-end',
    },
    bubbleSenderRow: {
      flexDirection: 'row',
      alignItems: 'center',
    },
    bubbleSenderAvatar: {
      width: SENDER_AVATAR_SIZE,
      height: SENDER_AVATAR_SIZE,
      borderRadius: SENDER_AVATAR_SIZE / 2,
      marginRight: 4,
      marginBottom: 2,
      backgroundColor: colors.highlight,
    },
    bubbleSenderName: {
      fontFamily: FONTS.semiBold,
      fontSize: 10,
      color: colors.textSubtle,
      marginBottom: 2,
      marginLeft: 2,
    },
    bubble: {
      borderRadius: 14,
      paddingHorizontal: 14,
      paddingVertical: 10,
    },
    bubbleThem: {
      backgroundColor: colors.surface,
      borderBottomLeftRadius: 4,
    },
    bubbleMe: {
      backgroundColor: colors.teal,
      borderBottomRightRadius: 4,
    },
    bubbleText: {
      fontFamily: FONTS.regular,
      fontSize: 14,
      color: colors.textPrimary,
      lineHeight: 20,
    },
    bubbleTextMe: {
      color: colors.white,
    },
    bubbleTextWithAttachment: {
      marginTop: 8,
    },
    bubbleSending: {
      opacity: 0.6,
    },
    bubbleHighlightThem: {
      backgroundColor: colors.highlight,
      borderWidth: 2,
      borderColor: colors.orange,
      paddingHorizontal: 12, // keeps the bubble the same size while the 2px ring shows
      paddingVertical: 8,
    },
    bubbleHighlightMe: {
      backgroundColor: colors.navy,
      borderWidth: 2,
      borderColor: colors.orange,
      paddingHorizontal: 12, // keeps the bubble the same size while the 2px ring shows
      paddingVertical: 8,
    },
    swipeWrap: {
      justifyContent: 'center',
    },
    swipeWrapMe: {
      alignItems: 'flex-end',
    },
    swipeContent: {
      width: '100%',
    },
    swipeContentMe: {
      alignItems: 'flex-end',
    },
    swipeIcon: {
      position: 'absolute',
      left: 0,
      width: 30,
      height: 30,
      borderRadius: 15,
      backgroundColor: colors.surface,
      alignItems: 'center',
      justifyContent: 'center',
    },
    quote: {
      borderLeftWidth: 3,
      borderRadius: 8,
      paddingHorizontal: 8,
      paddingVertical: 6,
      marginBottom: 6,
      minWidth: 140,
    },
    quoteThem: {
      backgroundColor: colors.background,
      borderLeftColor: colors.teal,
    },
    quoteMe: {
      backgroundColor: 'rgba(255,255,255,0.18)',
      borderLeftColor: colors.white,
    },
    quoteName: {
      fontFamily: FONTS.semiBold,
      fontSize: 12,
      color: colors.teal,
      marginBottom: 1,
    },
    quoteNameMe: {
      color: colors.white,
    },
    quoteText: {
      fontFamily: FONTS.regular,
      fontSize: 12,
      lineHeight: 16,
      color: colors.textMuted,
    },
    quoteTextMe: {
      color: 'rgba(255,255,255,0.88)',
    },
    quoteMissing: {
      fontStyle: 'italic',
    },
    replyBar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 12,
      paddingVertical: 8,
      backgroundColor: colors.surface,
      borderTopWidth: 1,
      borderTopColor: colors.divider,
    },
    replyBarAccent: {
      width: 3,
      alignSelf: 'stretch',
      borderRadius: 2,
      backgroundColor: colors.teal,
    },
    replyBarTextWrap: {
      flex: 1,
    },
    replyBarName: {
      fontFamily: FONTS.semiBold,
      fontSize: 12,
      color: colors.teal,
    },
    replyBarText: {
      fontFamily: FONTS.regular,
      fontSize: 13,
      color: colors.textMuted,
      marginTop: 1,
    },
    menuPreview: {
      paddingHorizontal: 20,
      paddingTop: 10,
      paddingBottom: 8,
      borderBottomWidth: 1,
      borderBottomColor: colors.divider,
      marginBottom: 4,
    },
    menuPreviewName: {
      fontFamily: FONTS.semiBold,
      fontSize: 12,
      color: colors.teal,
    },
    menuPreviewText: {
      fontFamily: FONTS.regular,
      fontSize: 13,
      color: colors.textMuted,
      marginTop: 2,
    },
    bubbleMetaRow: {
      flexDirection: 'row',
      gap: 6,
      marginTop: 3,
    },
    bubbleMetaRowMe: {
      flexDirection: 'row-reverse',
    },
    bubbleTime: {
      fontFamily: FONTS.regular,
      fontSize: 10,
      color: colors.textSubtle,
    },
    bubbleStatus: {
      fontFamily: FONTS.regular,
      fontSize: 10,
      color: colors.textSubtle,
    },
    attachmentImage: {
      width: 200,
      height: 150,
      borderRadius: 10,
    },
    attachmentImagePlaceholder: {
      width: 200,
      height: 150,
      borderRadius: 10,
      backgroundColor: colors.background,
      alignItems: 'center',
      justifyContent: 'center',
    },
    documentRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      minWidth: 160,
    },
    documentName: {
      flex: 1,
      fontFamily: FONTS.medium,
      fontSize: 13,
      color: colors.textPrimary,
    },
    locationRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    locationText: {
      fontFamily: FONTS.medium,
      fontSize: 13,
      color: colors.textPrimary,
    },
    attachErrorBanner: {
      backgroundColor: colors.errorBg,
      paddingHorizontal: 16,
      paddingVertical: 8,
    },
    attachErrorText: {
      fontFamily: FONTS.medium,
      fontSize: 12,
      color: colors.error,
    },
    composer: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      gap: 10,
      padding: 12,
      backgroundColor: colors.surface,
      borderTopWidth: 1,
      borderTopColor: colors.divider,
    },
    attachButton: {
      width: 40,
      height: 40,
      alignItems: 'center',
      justifyContent: 'center',
    },
    input: {
      flex: 1,
      fontFamily: FONTS.regular,
      fontSize: 14,
      color: colors.textPrimary,
      backgroundColor: colors.background,
      borderRadius: 20,
      paddingHorizontal: 16,
      paddingVertical: 10,
      maxHeight: 100,
      borderWidth: 1,
      borderColor: colors.border,
    },
    sendButton: {
      width: 40,
      height: 40,
      borderRadius: 20,
      backgroundColor: colors.teal,
      alignItems: 'center',
      justifyContent: 'center',
    },
    sendButtonDisabled: {
      backgroundColor: colors.disabled,
    },
    menuBackdrop: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.4)',
      justifyContent: 'flex-end',
    },
    menuSheet: {
      backgroundColor: colors.background,
      borderTopLeftRadius: 16,
      borderTopRightRadius: 16,
      paddingVertical: 8,
      paddingBottom: 24,
    },
    menuRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 14,
      paddingHorizontal: 20,
      paddingVertical: 14,
    },
    menuRowText: {
      fontFamily: FONTS.medium,
      fontSize: 15,
      color: colors.textPrimary,
    },
    viewerBackdrop: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.92)',
      alignItems: 'center',
      justifyContent: 'center',
    },
    viewerImage: {
      width: '100%',
      height: '80%',
    },
    viewerClose: {
      position: 'absolute',
      top: 50,
      right: 20,
    },
  });
}
