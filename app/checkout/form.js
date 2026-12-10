import { useState, useMemo, useEffect } from 'react';
import { StyleSheet, Text, View, TextInput, TouchableOpacity, ScrollView, Alert, Platform, PixelRatio } from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { Image } from 'expo-image';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { FONTS } from '../../constants/theme';
import { useAppTheme } from '../../contexts/ThemeContext';
import { useAuth } from '../../contexts/AuthContext';
import { useCheckout } from '../../contexts/CheckoutContext';
import { getMyVerificationDocumentsByType } from '../../services/documentsApi';
import { pickImage } from '../../services/imagePicker';
import CheckoutHeader from '../../components/CheckoutHeader';
import CheckoutFooterButton from '../../components/CheckoutFooterButton';
import PhotoSourceSheet from '../../components/PhotoSourceSheet';
import ConfirmModal from '../../components/ConfirmModal';
import { resizeImageUrl, CAR_PHOTO_BLURHASH } from '../../utils/imageUrl';
import { logCheckoutStep } from '../../services/analytics';
import { isUsablePhone } from '../../utils/phone';
import { joinName, personNamesMatch } from '../../utils/idName';

const UPLOAD_TILE_SIZE = 48;

function splitName(fullName) {
  const parts = (fullName ?? '').trim().split(/\s+/);
  if (parts.length <= 1) return { firstName: parts[0] ?? '', lastName: '' };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

// `value` is either a plain local picker URI (string - a fresh upload) or
// { existing: true, filePath, signedUrl } (already on file from a previous
// booking or the Documents Hub - see getMyVerificationDocumentsByType).
// Tapping either state calls onPick, which always hands back a fresh local
// URI - so replacing an on-file document is just "tap it and pick again".
function DocumentUploadTile({ label, value, disabled, onPick, error, styles, colors }) {
  const isExisting = value && typeof value === 'object';
  const previewUri = isExisting ? value.signedUrl : value;
  return (
    <TouchableOpacity style={[styles.uploadTile, error && styles.uploadTileError]} onPress={onPick} disabled={disabled}>
      {previewUri ? (
        <Image
          source={{ uri: resizeImageUrl(previewUri, { width: UPLOAD_TILE_SIZE * PixelRatio.get(), height: UPLOAD_TILE_SIZE * PixelRatio.get() }) }}
          style={styles.uploadPreview}
          contentFit="cover"
          cachePolicy="memory-disk"
          transition={200}
          placeholder={CAR_PHOTO_BLURHASH}
          placeholderContentFit="cover"
        />
      ) : (
        <View style={styles.uploadPlaceholder}>
          <Ionicons name="camera-outline" size={24} color={colors.textSubtle} />
        </View>
      )}
      <View style={styles.uploadInfo}>
        <Text style={styles.uploadLabel}>{label}</Text>
        <Text style={styles.uploadHint}>{isExisting ? 'On file · tap to replace' : value ? 'Tap to change' : 'Tap to upload'}</Text>
      </View>
      {!!value && <Ionicons name="checkmark-circle" size={20} color={colors.teal} />}
    </TouchableOpacity>
  );
}

export default function CheckoutFormScreen() {
  const { carId, returnTo } = useLocalSearchParams();
  const router = useRouter();
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { user, updateProfile } = useAuth();
  const { draft, updateForm, updateDraft } = useCheckout();

  const initialName = splitName(user?.name);

  const [firstName, setFirstName] = useState(draft.form.firstName || initialName.firstName);
  const [lastName, setLastName] = useState(draft.form.lastName || initialName.lastName);
  // Checkout is where existing renters are asked to vouch that their name
  // matches their ID: they are about to hand over a licence and a proof of
  // address anyway, so it is the one moment the question is not an
  // interruption. Pre-ticked for anyone who has already confirmed, so it
  // reads as settled rather than asking the same thing on every booking.
  const [idNameConfirmed, setIdNameConfirmed] = useState(!!user?.idNameConfirmedAt);
  const [email, setEmail] = useState(draft.form.email || user?.email || '');
  const [phone, setPhone] = useState(draft.form.phone || user?.phone || '');
  const [address, setAddress] = useState(draft.form.address || user?.address || '');

  const [licenseFront, setLicenseFront] = useState(draft.licenseFront);
  const [licenseBack, setLicenseBack] = useState(draft.licenseBack);
  const [proofOfAddress, setProofOfAddress] = useState(draft.proofOfAddress);
  const [isPicking, setIsPicking] = useState(false); // guards against a double-tap launching two overlapping native pickers, which can leave the picker sheet stuck open and unresponsive
  const [pickerField, setPickerField] = useState(null); // 'licenseFront' | 'licenseBack' | 'proofOfAddress' | null - which tile opened the Take Photo/Choose from Library sheet

  // Same "always tappable, validate on tap" pattern as checkout/dates.js -
  // see its own showFieldErrors comment for why. Checkout is never
  // disabled/greyed out; tapping it with something missing shows exactly
  // what's missing instead of just doing nothing.
  const [showFieldErrors, setShowFieldErrors] = useState(false);
  const [missingFieldsMessage, setMissingFieldsMessage] = useState('');
  const [isSavingDetails, setIsSavingDetails] = useState(false);

  // One-time seed from whatever this renter already has on file (a prior
  // booking, or a direct Documents Hub upload) - so a returning renter
  // doesn't have to re-upload the same ID every time. Only fills fields
  // that are still empty, so it can never clobber a pick already made
  // earlier in this same checkout session (e.g. navigating back here from
  // Payment).
  useEffect(() => {
    logCheckoutStep({ step: 5, stepName: 'form', carId });
  }, [carId]);

  useEffect(() => {
    getMyVerificationDocumentsByType()
      .then((docs) => {
        setLicenseFront((prev) => prev || docs.license_front);
        setLicenseBack((prev) => prev || docs.license_back);
        setProofOfAddress((prev) => prev || docs.proof_of_address);
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const FIELD_SETTERS = { licenseFront: setLicenseFront, licenseBack: setLicenseBack, proofOfAddress: setProofOfAddress };

  const handlePickSource = async (source) => {
    const field = pickerField;
    setPickerField(null);
    if (!field || isPicking) return;
    setIsPicking(true);
    try {
      const uri = await pickImage(source);
      if (uri) FIELD_SETTERS[field](uri);
    } catch (e) {
      Alert.alert(source === 'camera' ? 'Could not open camera' : 'Could not open photo library', e.message || 'Please try again.');
    } finally {
      setIsPicking(false);
    }
  };

  // Only meaningful for the small number of renters who have already told us
  // the name on their document; for everyone else there is nothing to compare
  // and the plain hint is shown instead.
  const idNameOnFile = (user?.idDocumentName ?? '').trim();
  const idNameMismatch =
    !!idNameOnFile && !personNamesMatch(joinName(firstName, lastName), idNameOnFile);

  const handleContinue = async () => {
    if (isSavingDetails) return;
    const missing = [];
    if (!firstName.trim()) missing.push('Enter your first name.');
    if (!lastName.trim()) missing.push('Enter your last name.');
    if (!email.trim()) missing.push('Enter your email address.');
    if (!phone.trim()) missing.push('Enter your phone number.');
    else if (!isUsablePhone(phone)) missing.push('Enter a valid phone number, including the area or country code.');
    if (!address.trim()) missing.push('Enter your address.');
    if (!licenseFront) missing.push("Upload your driver's licence or ID (front).");
    if (!licenseBack) missing.push("Upload your driver's licence or ID (back).");
    if (!proofOfAddress) missing.push('Upload a proof of address.');

    if (missing.length) {
      setShowFieldErrors(true);
      setMissingFieldsMessage(missing.join('\n'));
      return;
    }

    // Save the contact details to the renter's profile (public.users)
    // BEFORE moving on. This used to save only the address, so the phone
    // and name typed here lived only in this checkout's local draft and
    // never reached the server: admin/host saw "Phone: -" on the booking,
    // and Sign in with Apple/Google renters (who never had a phone on file)
    // looked like they had skipped the field. The bookings_require_renter_phone
    // trigger (migration 0178) now rejects a booking whose renter has no
    // phone, so this save has to succeed before Payment, not best-effort.
    const trimmedPhone = phone.trim();
    const trimmedAddress = address.trim();
    const fullName = `${firstName.trim()} ${lastName.trim()}`.trim();
    const profileUpdates = {};
    if (trimmedPhone !== (user?.phone ?? '').trim()) profileUpdates.phone = trimmedPhone;
    if (trimmedAddress !== (user?.address ?? '').trim()) profileUpdates.address = trimmedAddress;
    if (fullName && fullName !== (user?.name ?? '').trim()) {
      profileUpdates.full_name = fullName;
      // Keep the structured columns in step with full_name. This screen used
      // to write only full_name, which is how users.first_name/last_name
      // ended up populated for 14 rows out of 5,102 before migration 0185
      // backfilled them.
      profileUpdates.first_name = firstName.trim();
      profileUpdates.last_name = lastName.trim();
    }

    if (Object.keys(profileUpdates).length) {
      setIsSavingDetails(true);
      try {
        await updateProfile(profileUpdates);
      } catch (e) {
        setMissingFieldsMessage(`We couldn't save your contact details. Please check your connection and try again.${e?.message ? `\n\n${e.message}` : ''}`);
        return;
      } finally {
        setIsSavingDetails(false);
      }
    }

    // Deliberately a SEPARATE write, after the one above. The
    // users_clear_id_name_confirmation trigger (migration 0185) fires on
    // UPDATE OF full_name and nulls id_name_confirmed_at whenever the name
    // really changed - so sending the confirmation in the same statement as
    // a name change would have the database wipe the very thing we just set.
    //
    // Best-effort on purpose: this is a record that the renter said yes, not
    // a precondition for booking. A failure here must not strand someone at
    // checkout, so it is logged and swallowed rather than surfaced.
    if (idNameConfirmed && !user?.idNameConfirmedAt) {
      try {
        await updateProfile({ id_name_confirmed_at: new Date().toISOString() });
      } catch (e) {
        console.warn('Could not record the ID name confirmation', e);
      }
    }

    updateForm({ firstName, lastName, email, phone: trimmedPhone, address });
    updateDraft({ licenseFront, licenseBack, proofOfAddress });
    // Sent here from Payment only to add a missing phone (a resumed saved
    // booking skips this step): go back to that same Payment screen so its
    // resumedBookingId - and the saved booking's invoice - is kept.
    if (returnTo === 'payment' && router.canGoBack()) {
      router.back();
      return;
    }
    router.push({ pathname: '/checkout/payment', params: { carId } });
  };

  return (
    <View style={styles.container}>
      <CheckoutHeader title="Booking Details" step={5} />

      <KeyboardAvoidingView
        style={styles.flex}
        // RN core's KeyboardAvoidingView 'height' behavior relies on
        // Android's classic windowSoftInputMode="adjustResize" window
        // resize to know the keyboard height - but this app's always-on
        // edgeToEdgeEnabled disables that classic resize path entirely
        // (edge-to-edge and adjustResize are fundamentally incompatible on
        // Android, not just on Android 15+), which is why the fixed "Checkout"
        // footer button could end up sitting behind the keyboard.
        // react-native-keyboard-controller's KeyboardAvoidingView reads the
        // real keyboard height/animation straight off WindowInsetsAnimation
        // instead. Switched to behavior="padding" for both platforms rather
        // than keeping Android on 'height' - 'padding' just adds bottom
        // padding with no extra state (no frozen reference-frame tracking the
        // way 'height' has), so there's less for a library update or an edge
        // case to get wrong.
        behavior="padding"
      >
      <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
        <Text style={styles.sectionTitle}>Your Information</Text>

        <View style={styles.row}>
          <View style={[styles.field, styles.halfField]}>
            <Text style={styles.label}>First Name</Text>
            <TextInput style={[styles.input, showFieldErrors && !firstName.trim() && styles.inputError]} value={firstName} onChangeText={setFirstName} placeholder="First name" placeholderTextColor={colors.textSubtle} />
          </View>
          <View style={[styles.field, styles.halfField]}>
            <Text style={styles.label}>Last Name</Text>
            <TextInput style={[styles.input, showFieldErrors && !lastName.trim() && styles.inputError]} value={lastName} onChangeText={setLastName} placeholder="Last name" placeholderTextColor={colors.textSubtle} />
          </View>
        </View>

        {idNameMismatch ? (
          <View style={styles.idNameWarning}>
            <Ionicons name="alert-circle-outline" size={16} color={colors.warning} />
            <Text style={styles.idNameWarningText}>
              The ID on your account is in the name{' '}
              <Text style={styles.idNameStrong}>{idNameOnFile}</Text>. If that&apos;s the document you&apos;re
              renting with, use that name here — it&apos;s what we check at verification.
            </Text>
          </View>
        ) : (
          <Text style={styles.idNameHint}>
            Use your name exactly as it appears on the ID you&apos;ll be renting with.
          </Text>
        )}

        {/* An invitation, not a gate: untouched, the booking still goes
            through. Ticking it is what records the confirmation that saves
            an admin a manual check later. */}
        <TouchableOpacity
          style={styles.idNameConfirmRow}
          onPress={() => setIdNameConfirmed((prev) => !prev)}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: idNameConfirmed }}
          accessibilityLabel="This is my name as shown on my ID"
        >
          <View style={[styles.idNameCheckbox, idNameConfirmed && styles.idNameCheckboxChecked]}>
            {idNameConfirmed ? <Ionicons name="checkmark" size={13} color={colors.white} /> : null}
          </View>
          <Text style={styles.idNameConfirmText}>This is my name as shown on my ID</Text>
        </TouchableOpacity>

        <View style={styles.field}>
          <Text style={styles.label}>Email</Text>
          <TextInput style={[styles.input, showFieldErrors && !email.trim() && styles.inputError]} value={email} onChangeText={setEmail} placeholder="you@example.com" placeholderTextColor={colors.textSubtle} keyboardType="email-address" autoCapitalize="none" />
        </View>

        <View style={styles.field}>
          <Text style={styles.label}>Phone</Text>
          <TextInput style={[styles.input, showFieldErrors && !isUsablePhone(phone) && styles.inputError]} value={phone} onChangeText={setPhone} placeholder="Phone number" placeholderTextColor={colors.textSubtle} keyboardType="phone-pad" />
        </View>

        <View style={styles.field}>
          <Text style={styles.label}>Address</Text>
          <TextInput style={[styles.input, showFieldErrors && !address.trim() && styles.inputError]} value={address} onChangeText={setAddress} placeholder="Street address, city" placeholderTextColor={colors.textSubtle} />
        </View>

        <Text style={[styles.sectionTitle, styles.sectionTitleWithHint]}>Driver's License or ID (for Chauffeur)</Text>
        <Text style={styles.sectionHint}>Valid Ghanaian License for Residents & International Drivers' Permit for Non-residents</Text>
        <DocumentUploadTile label="License - Front" value={licenseFront} disabled={isPicking} error={showFieldErrors && !licenseFront} onPick={() => setPickerField('licenseFront')} styles={styles} colors={colors} />
        <DocumentUploadTile label="License - Back" value={licenseBack} disabled={isPicking} error={showFieldErrors && !licenseBack} onPick={() => setPickerField('licenseBack')} styles={styles} colors={colors} />

        <Text style={styles.sectionTitle}>Proof of Address (eg. Utility bill, hotel reservation, etc)</Text>
        <DocumentUploadTile label="Utility Bill / Bank Statement" value={proofOfAddress} disabled={isPicking} error={showFieldErrors && !proofOfAddress} onPick={() => setPickerField('proofOfAddress')} styles={styles} colors={colors} />
      </ScrollView>

      <CheckoutFooterButton label={isSavingDetails ? 'Saving...' : 'Checkout'} onPress={handleContinue} disabled={isSavingDetails} />
      </KeyboardAvoidingView>

      <PhotoSourceSheet
        visible={!!pickerField}
        onClose={() => setPickerField(null)}
        onChooseCamera={() => handlePickSource('camera')}
        onChooseLibrary={() => handlePickSource('library')}
      />

      <ConfirmModal
        visible={!!missingFieldsMessage}
        title="A Few Things Missing"
        message={missingFieldsMessage}
        confirmLabel="OK"
        cancelLabel={null}
        onConfirm={() => setMissingFieldsMessage('')}
        onCancel={() => setMissingFieldsMessage('')}
      />
    </View>
  );
}

function createStyles(colors) {
  return StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: colors.surface,
    },
    flex: {
      flex: 1,
    },
    scrollContent: {
      padding: 20,
      paddingBottom: 40,
    },
    sectionTitle: {
      fontFamily: FONTS.bold,
      fontSize: 16,
      color: colors.textPrimary,
      marginTop: 8,
      marginBottom: 14,
    },
    sectionTitleWithHint: {
      marginBottom: 4,
    },
    sectionHint: {
      fontFamily: FONTS.regular,
      fontSize: 13,
      lineHeight: 18,
      color: colors.textMuted,
      marginBottom: 14,
    },
    row: {
      flexDirection: 'row',
      gap: 12,
    },
    halfField: {
      flex: 1,
    },
    field: {
      marginBottom: 16,
    },
    label: {
      fontFamily: FONTS.semiBold,
      fontSize: 13,
      color: colors.textPrimary,
      marginBottom: 8,
    },
    input: {
      fontFamily: FONTS.regular,
      backgroundColor: colors.background,
      borderRadius: 10,
      paddingHorizontal: 14,
      paddingVertical: 12,
      fontSize: 15,
      borderWidth: 1,
      borderColor: colors.border,
      color: colors.textPrimary,
    },
    inputError: {
      borderColor: colors.error,
      borderWidth: 1.5,
    },
    idNameHint: {
      fontFamily: FONTS.regular,
      fontSize: 12,
      lineHeight: 17,
      color: colors.textSubtle,
      marginTop: -8,
      marginBottom: 10,
    },
    idNameWarning: {
      flexDirection: 'row',
      gap: 8,
      alignItems: 'flex-start',
      backgroundColor: colors.warningBg,
      borderRadius: 10,
      padding: 12,
      marginTop: -6,
      marginBottom: 10,
    },
    idNameWarningText: {
      flex: 1,
      fontFamily: FONTS.regular,
      fontSize: 12,
      lineHeight: 17,
      color: colors.textPrimary,
    },
    idNameStrong: {
      fontFamily: FONTS.semiBold,
    },
    idNameConfirmRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      marginBottom: 16,
    },
    idNameCheckbox: {
      width: 20,
      height: 20,
      borderRadius: 5,
      borderWidth: 1.5,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    idNameCheckboxChecked: {
      backgroundColor: colors.teal,
      borderColor: colors.teal,
    },
    idNameConfirmText: {
      flex: 1,
      fontFamily: FONTS.regular,
      fontSize: 13,
      color: colors.textPrimary,
    },
    uploadTile: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      backgroundColor: colors.background,
      borderRadius: 12,
      padding: 12,
      marginBottom: 12,
      borderWidth: 1.5,
      borderColor: 'transparent',
    },
    uploadTileError: {
      borderColor: colors.error,
    },
    uploadPreview: {
      width: 48,
      height: 48,
      borderRadius: 8,
    },
    uploadPlaceholder: {
      width: 48,
      height: 48,
      borderRadius: 8,
      backgroundColor: colors.divider,
      alignItems: 'center',
      justifyContent: 'center',
    },
    uploadInfo: {
      flex: 1,
    },
    uploadLabel: {
      fontFamily: FONTS.semiBold,
      fontSize: 14,
      color: colors.textPrimary,
    },
    uploadHint: {
      fontFamily: FONTS.regular,
      fontSize: 12,
      color: colors.textSubtle,
      marginTop: 2,
    },
  });
}
