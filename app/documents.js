import { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import { StyleSheet, Text, View, ScrollView, TouchableOpacity, Image, ActivityIndicator, Alert, Linking } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { useRouter, useNavigation } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { FONTS } from '../constants/theme';
import { useAppTheme } from '../contexts/ThemeContext';
import { useAuth } from '../contexts/AuthContext';
import * as documentsApi from '../services/documentsApi';
import { pickImage } from '../services/imagePicker';
import PhotoSourceSheet from '../components/PhotoSourceSheet';
import { groupTripDocuments, tripDocumentLabel } from '../utils/tripDocuments';

// Trips shown before "Show all" - most renters only care about the latest few.
const TRIPS_SHOWN_COLLAPSED = 5;

const VERIFICATION_TYPES = [
  { type: 'license_front', label: "Driver's License - Front" },
  { type: 'license_back', label: "Driver's License - Back" },
  { type: 'proof_of_address', label: 'Proof of Address' },
  { type: 'national_id', label: 'National / Government ID' },
];

function isExpired(dateString) {
  if (!dateString) return false;
  return new Date(dateString) < new Date();
}

function badgeMeta(status, colors) {
  const map = {
    verified: { label: 'Verified', bg: colors.successBg, text: colors.success },
    pending: { label: 'Pending', bg: colors.warningBg, text: colors.warning },
    rejected: { label: 'Rejected', bg: colors.errorBg, text: colors.error },
    expired: { label: 'Expired', bg: colors.errorBg, text: colors.error },
    uploaded: { label: 'Uploaded', bg: colors.successBg, text: colors.success },
    missing: { label: 'Not Uploaded', bg: colors.divider, text: colors.textSubtle },
  };
  return map[status] ?? map.missing;
}

function Section({ title, children, styles }) {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>{title}</Text>
      <View style={styles.sectionCard}>{children}</View>
    </View>
  );
}

function Badge({ status, styles, colors }) {
  const meta = badgeMeta(status, colors);
  return (
    <View style={[styles.badge, { backgroundColor: meta.bg }]}>
      <Text style={[styles.badgeText, { color: meta.text }]}>{meta.label}</Text>
    </View>
  );
}

function VerificationRow({ config, document, isUploading, last, onView, onUpload, styles, colors }) {
  // Only license_front/license_back carry the account-level verification
  // status + expiry (users.license_verification_status/driver_license_expiry
  // - there's no per-document verification concept on the backend, and
  // proof_of_address has no expiry at all) - everything else just reflects
  // whether a document row exists.
  const status = !document ? 'missing' : (config.status ?? 'uploaded');

  return (
    <TouchableOpacity
      style={[styles.row, last && styles.rowLast]}
      onPress={() => (document ? onView(document) : onUpload(config.type))}
      disabled={isUploading}
    >
      <View style={styles.rowIcon}>
        <Ionicons name={document ? 'document-text' : 'cloud-upload-outline'} size={18} color={colors.teal} />
      </View>
      <View style={styles.rowInfo}>
        <Text style={styles.rowLabel}>{config.label}</Text>
        <Text style={styles.rowSubtitle}>{document ? 'Tap to view' : 'Tap to upload'}</Text>
      </View>
      {isUploading ? <ActivityIndicator color={colors.teal} /> : <Badge status={status} styles={styles} colors={colors} />}
    </TouchableOpacity>
  );
}

function TripCard({ trip, expanded, onToggle, onView, openingId, last, styles, colors }) {
  const title = trip.carName || 'Trip';
  const subtitle = [trip.dates, trip.ref].filter(Boolean).join(' · ');
  const count = trip.docs.length;
  return (
    <View style={[styles.tripCard, last && styles.rowLast]}>
      <TouchableOpacity style={styles.tripHeader} onPress={onToggle} accessibilityRole="button" accessibilityState={{ expanded }}>
        <View style={styles.rowIcon}>
          <Ionicons name="car-outline" size={18} color={colors.teal} />
        </View>
        <View style={styles.rowInfo}>
          <Text style={styles.rowLabel} numberOfLines={1}>{title}</Text>
          {subtitle ? <Text style={styles.rowSubtitle} numberOfLines={1}>{subtitle}</Text> : null}
        </View>
        <View style={styles.countPill}>
          <Text style={styles.countPillText}>{count}</Text>
        </View>
        <Ionicons name={expanded ? 'chevron-up' : 'chevron-down'} size={18} color={colors.textSubtle} />
      </TouchableOpacity>
      {expanded && trip.docs.map((doc) => (
        <TouchableOpacity key={doc.id} style={styles.subRow} onPress={() => onView(doc)} disabled={openingId === doc.id}>
          <Ionicons
            name={doc.type === 'rental_agreement' ? 'document-text-outline' : 'clipboard-outline'}
            size={16}
            color={colors.teal}
          />
          <Text style={styles.subRowLabel}>{tripDocumentLabel(doc.type)}</Text>
          {openingId === doc.id
            ? <ActivityIndicator size="small" color={colors.teal} />
            : <Ionicons name="chevron-forward" size={16} color={colors.textSubtle} />}
        </TouchableOpacity>
      ))}
    </View>
  );
}

function EmptySection({ text, styles, colors }) {
  return (
    <View style={styles.emptyRow}>
      <Ionicons name="folder-open-outline" size={20} color={colors.disabled} />
      <Text style={styles.emptyRowText}>{text}</Text>
    </View>
  );
}

export default function DocumentsScreen() {
  const router = useRouter();
  const navigation = useNavigation();
  const { colors } = useAppTheme();
  const { user } = useAuth();
  const styles = useMemo(() => createStyles(colors), [colors]);

  const [documents, setDocuments] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [uploadingType, setUploadingType] = useState(null);
  const [pickerType, setPickerType] = useState(null); // which verification doc type opened the Take Photo/Choose from Library sheet
  const [openingId, setOpeningId] = useState(null); // document whose file is being signed after a tap
  const [expandedTrips, setExpandedTrips] = useState(null); // Set of bookingIds; null = default (latest trip open)
  const [showAllTrips, setShowAllTrips] = useState(false);

  // Only reached from Profile's menu (pushed from inside the (tabs) group's
  // nested navigator), so the default back button can leave GO_BACK
  // unresolved on web even though Profile is a real previous screen - same
  // fix as protection-plan.js/account.js: a custom headerLeft that always
  // router.replace()s to a known destination instead of relying on GO_BACK.
  const handleBack = useCallback(() => {
    router.replace('/(tabs)/profile');
  }, [router]);

  useLayoutEffect(() => {
    navigation.setOptions({
      headerLeft: () => (
        <TouchableOpacity onPress={handleBack} hitSlop={10} style={styles.headerBackButton}>
          <Ionicons name="chevron-back" size={24} color={colors.textPrimary} />
          <Text style={styles.headerBackLabel}>Account</Text>
        </TouchableOpacity>
      ),
    });
  }, [navigation, handleBack, styles, colors]);

  const load = useCallback(() => {
    documentsApi.getDocuments()
      .then(setDocuments)
      .catch(() => setDocuments({ verification: [], trip: [], vir: [], vehicle: [] }))
      .finally(() => setIsLoading(false));
  }, []);

  useFocusEffect(load);

  const handleView = async (document) => {
    // VIR reports have no external file (see services/inspectionsApi.js) -
    // they open the in-app read-only report screen instead.
    if (document.reportRoute) {
      router.push(document.reportRoute);
      return;
    }
    if (document.signedUrl) {
      Linking.openURL(document.signedUrl);
      return;
    }
    // Files are signed on tap rather than all at once on load, which kept
    // the screen on a spinner while every upload got its own signed URL.
    if (openingId) return;
    setOpeningId(document.id);
    try {
      const url = await documentsApi.getDocumentUrl(document.filePath);
      if (!url) throw new Error('missing url');
      await Linking.openURL(url);
    } catch {
      Alert.alert('Could not open document', 'Please check your connection and try again.');
    } finally {
      setOpeningId(null);
    }
  };

  const handleUpload = (type) => {
    if (uploadingType) return;
    setPickerType(type);
  };

  const handlePickSource = async (source) => {
    const type = pickerType;
    setPickerType(null);
    if (!type || uploadingType) return;
    if (!user) {
      router.push('/login');
      return;
    }
    // Set before the picker even launches, not just around the upload -
    // otherwise a double-tap while the permission check/picker is still
    // opening can launch two overlapping native pickers, which can leave
    // the picker sheet stuck open and unresponsive.
    setUploadingType(type);
    try {
      const uri = await pickImage(source);
      if (!uri) return;
      await documentsApi.uploadDocument(type, uri);
      load();
    } catch (e) {
      Alert.alert('Upload failed', e.message || 'Could not upload this document. Please try again.');
    } finally {
      setUploadingType(null);
    }
  };

  if (isLoading || !documents) {
    return (
      <View style={styles.centerState}>
        <ActivityIndicator size="large" color={colors.teal} />
      </View>
    );
  }

  const licenseStatus = isExpired(user?.driverLicenseExpiry) ? 'expired' : (user?.licenseVerificationStatus ?? 'pending');
  const nationalIdStatus = isExpired(user?.nationalIdExpiry) ? 'expired' : (user?.nationalIdStatus ?? 'pending');
  const verificationDocs = VERIFICATION_TYPES.map((config) => {
    if (config.type === 'proof_of_address') return { config, document: documents.verification.find((d) => d.type === config.type) ?? null };
    const status = config.type === 'national_id' ? nationalIdStatus : licenseStatus;
    return {
      config: { ...config, status },
      document: documents.verification.find((d) => d.type === config.type) ?? null,
    };
  });

  const trips = groupTripDocuments([...documents.trip, ...documents.vir]);
  const visibleTrips = showAllTrips ? trips : trips.slice(0, TRIPS_SHOWN_COLLAPSED);
  const isTripExpanded = (bookingId, index) => (
    expandedTrips ? expandedTrips.has(bookingId) : index === 0
  );
  const toggleTrip = (bookingId, index) => {
    setExpandedTrips((current) => {
      const next = new Set(current ?? (trips[0] ? [trips[0].bookingId] : []));
      if (isTripExpanded(bookingId, index)) next.delete(bookingId); else next.add(bookingId);
      return next;
    });
  };
  const vehicleByCar = groupByCar(documents.vehicle);

  return (
    <View style={styles.container}>
    <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
      <Section title="Verification Docs" styles={styles}>
        {verificationDocs.map(({ config, document }, index) => (
          <VerificationRow
            key={config.type}
            config={config}
            document={document}
            isUploading={uploadingType === config.type || (!!document && openingId === document.id)}
            last={index === verificationDocs.length - 1}
            onView={handleView}
            onUpload={handleUpload}
            styles={styles}
            colors={colors}
          />
        ))}
      </Section>

      <Section title={trips.length > 0 ? `Trip Documents (${trips.length})` : 'Trip Documents'} styles={styles}>
        {trips.length === 0 ? (
          <EmptySection text="Rental agreements and inspection reports for your trips will appear here." styles={styles} colors={colors} />
        ) : (
          visibleTrips.map((trip, index) => (
            <TripCard
              key={trip.bookingId ?? 'none'}
              trip={trip}
              expanded={isTripExpanded(trip.bookingId, index)}
              onToggle={() => toggleTrip(trip.bookingId, index)}
              onView={handleView}
              openingId={openingId}
              last={index === visibleTrips.length - 1}
              styles={styles}
              colors={colors}
            />
          ))
        )}
        {trips.length > TRIPS_SHOWN_COLLAPSED && (
          <TouchableOpacity style={styles.linkRow} onPress={() => setShowAllTrips((v) => !v)}>
            <Text style={styles.linkRowText}>
              {showAllTrips ? 'Show fewer trips' : `Show all ${trips.length} trips`}
            </Text>
            <Ionicons name={showAllTrips ? 'chevron-up' : 'chevron-down'} size={16} color={colors.teal} />
          </TouchableOpacity>
        )}
        <TouchableOpacity style={styles.linkRow} onPress={() => router.push('/settings/payment-history')}>
          <Text style={styles.linkRowText}>Invoices &amp; Receipts</Text>
          <Ionicons name="chevron-forward" size={16} color={colors.teal} />
        </TouchableOpacity>
      </Section>

      {vehicleByCar.length > 0 && (
        <Section title="Vehicle Documents" styles={styles}>
          {vehicleByCar.map(({ carId, carName, docs }) => (
            <View key={carId}>
              <Text style={styles.groupHeading}>{carName || 'Your car'}</Text>
              {docs.map((doc, index) => (
                <TouchableOpacity
                  key={doc.id}
                  style={[styles.row, index === docs.length - 1 && styles.rowLast]}
                  onPress={() => handleView(doc)}
                >
                  <View style={styles.rowIcon}>
                    <Ionicons name="shield-checkmark" size={18} color={colors.teal} />
                  </View>
                  <View style={styles.rowInfo}>
                    <Text style={styles.rowLabel}>{vehicleDocLabel(doc.type)}</Text>
                    <Text style={styles.rowSubtitle}>Tap to view</Text>
                  </View>
                  {openingId === doc.id
                    ? <ActivityIndicator size="small" color={colors.teal} />
                    : <Ionicons name="chevron-forward" size={18} color={colors.textSubtle} />}
                </TouchableOpacity>
              ))}
            </View>
          ))}
        </Section>
      )}
    </ScrollView>

    <PhotoSourceSheet
      visible={!!pickerType}
      onClose={() => setPickerType(null)}
      onChooseCamera={() => handlePickSource('camera')}
      onChooseLibrary={() => handlePickSource('library')}
    />
    </View>
  );
}

function vehicleDocLabel(type) {
  return type === 'roadworthy' ? 'Roadworthy Certificate' : 'Insurance Policy';
}

function groupByCar(docs) {
  const byCar = new Map();
  docs.forEach((doc) => {
    const key = doc.carId ?? null;
    if (!byCar.has(key)) byCar.set(key, { carId: key, carName: doc.carName, docs: [] });
    byCar.get(key).docs.push(doc);
  });
  return Array.from(byCar.values());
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
    centerState: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.background,
    },
    scrollContent: {
      padding: 16,
      paddingBottom: 40,
    },
    section: {
      marginBottom: 18,
    },
    sectionTitle: {
      fontFamily: FONTS.bold,
      fontSize: 14,
      color: colors.textPrimary,
      marginBottom: 8,
      marginLeft: 4,
    },
    sectionCard: {
      backgroundColor: colors.surface,
      borderRadius: 14,
      paddingHorizontal: 16,
      shadowColor: colors.shadow,
      shadowOpacity: 0.05,
      shadowRadius: 6,
      elevation: 2,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingVertical: 14,
      borderBottomWidth: 1,
      borderBottomColor: colors.divider,
    },
    rowLast: {
      borderBottomWidth: 0,
    },
    rowIcon: {
      width: 36,
      height: 36,
      borderRadius: 10,
      backgroundColor: colors.highlight,
      alignItems: 'center',
      justifyContent: 'center',
    },
    rowInfo: {
      flex: 1,
    },
    rowLabel: {
      fontFamily: FONTS.semiBold,
      fontSize: 14,
      color: colors.textPrimary,
    },
    rowSubtitle: {
      fontFamily: FONTS.regular,
      fontSize: 12,
      color: colors.textSubtle,
      marginTop: 2,
    },
    badge: {
      borderRadius: 6,
      paddingHorizontal: 8,
      paddingVertical: 4,
    },
    badgeText: {
      fontFamily: FONTS.semiBold,
      fontSize: 11,
    },
    emptyRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingVertical: 16,
    },
    emptyRowText: {
      flex: 1,
      fontFamily: FONTS.regular,
      fontSize: 13,
      color: colors.textSubtle,
    },
    linkRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: 14,
      borderTopWidth: 1,
      borderTopColor: colors.divider,
    },
    linkRowText: {
      fontFamily: FONTS.semiBold,
      fontSize: 13,
      color: colors.teal,
    },
    tripCard: {
      borderBottomWidth: 1,
      borderBottomColor: colors.divider,
    },
    tripHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingVertical: 14,
    },
    countPill: {
      minWidth: 22,
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: 11,
      backgroundColor: colors.highlight,
      alignItems: 'center',
    },
    countPillText: {
      fontFamily: FONTS.semiBold,
      fontSize: 11,
      color: colors.teal,
    },
    subRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingVertical: 12,
      paddingLeft: 48,
      borderTopWidth: 1,
      borderTopColor: colors.divider,
    },
    subRowLabel: {
      flex: 1,
      fontFamily: FONTS.regular,
      fontSize: 13,
      color: colors.textPrimary,
    },
    groupHeading: {
      fontFamily: FONTS.semiBold,
      fontSize: 12,
      color: colors.textSubtle,
      marginTop: 12,
      marginBottom: 2,
    },
  });
}
