import { useState, useEffect, useLayoutEffect, useCallback, useMemo } from 'react';
import { StyleSheet, Text, TextInput, View, ScrollView, TouchableOpacity, ActivityIndicator, Alert, PixelRatio } from 'react-native';
import { Image } from 'expo-image';
import { useLocalSearchParams, useRouter, useNavigation } from 'expo-router';
import { useFocusEffect } from '@react-navigation/native';
import { payBookingBalance } from '../../services/balancePayment';
import { Ionicons } from '@expo/vector-icons';
import { FONTS } from '../../constants/theme';
import { useAppTheme } from '../../contexts/ThemeContext';
import { useCurrency } from '../../contexts/CurrencyContext';
import { useSettings } from '../../contexts/SettingsContext';
import {
  formatCurrency,
  getSelfDriveDeliveryFee,
  getWithDriverFeePerDay,
  calculateSecurityDeposit,
  calculateRentalPricing,
  keepBookedDayPrices,
  bookedRentalForModify,
  calculateWithDriver,
  clampDriverDays,
  getMinBookingDays,
  WOPECARE_PLANS,
  calculateWopeCareCost,
  hasTripStarted,
  modifyLengthOfStayTier,
  longTripAddonsDiscount,
  lengthOfStayLabel,
} from '../../constants/pricing';
import { fetchCarById } from '../../services/carsApi';
import { logBookingCancelled } from '../../services/analytics';
import { getDatePriceMap } from '../../services/carPricingApi';
import { payWithPaystack } from '../../services/paystackCheckout';
import { validatePromoCode } from '../../services/promoApi';
import { openDirections } from '../../services/mapsLauncher';
import { getInspection } from '../../services/inspectionsApi';
import { getRentalAgreement } from '../../services/rentalAgreementApi';
import { getMyReviewForBooking } from '../../services/reviewsApi';
import { getBookingModifications } from '../../services/supabaseApi';
import supabase from '../../services/supabase';
import { SELF_DRIVE_SLOTS, CHAUFFEUR_PICKUP_SLOTS, CHAUFFEUR_RETURN_SLOTS } from '../../constants/bookingTimeSlots';
import { useBookings } from '../../contexts/BookingsContext';
import { useInbox } from '../../contexts/InboxContext';
import DateRangeModal, { formatDateShort } from '../../components/DateRangeModal';
import LocationSearchModal from '../../components/LocationSearchModal';
import ConfirmModal from '../../components/ConfirmModal';
import { resizeImageUrl, CAR_PHOTO_BLURHASH } from '../../utils/imageUrl';
import { parseDateOnly } from '../../constants/dateUtils';
import { isSundayBlockedForCar } from '../../services/vendorCalendar';

const CARD_IMAGE_SIZE = 72;

function getStatusColors(colors) {
  return {
    Pending: { bg: colors.warningBg, text: colors.warning },
    Confirmed: { bg: colors.successBg, text: colors.success },
    Completed: { bg: colors.successBg, text: colors.success },
    Cancelled: { bg: colors.errorBg, text: colors.error },
  };
}

function formatDate(date) {
  if (!date) return '';
  // A plain date-only string ("2026-08-07") parses as UTC midnight; on a
  // device west of UTC, toLocaleDateString then renders a day early. Same
  // fix already used elsewhere in this app for this exact class of bug.
  const value = typeof date === 'string' && date.length === 10 ? `${date}T00:00:00` : date;
  return new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

// inspection is undefined while its GET is still in flight, null once
// confirmed there's genuinely no draft/report yet - see the useFocusEffect
// in BookingDetailScreen.
function inspectionStatusLabel(inspection) {
  if (inspection === undefined) return '...';
  if (!inspection) return 'Not Started';
  return inspection.status === 'submitted' ? 'View Report' : 'Resume Draft';
}

function inspectionStatusStyle(inspection, colors) {
  if (!inspection || inspection === undefined) return null;
  return { color: inspection.status === 'submitted' ? colors.teal : colors.warning };
}

// Same undefined/null/object convention as inspectionStatusLabel above.
function agreementStatusLabel(agreement) {
  if (agreement === undefined) return '...';
  if (!agreement) return 'Not Started';
  return agreement.status === 'submitted' ? 'View Agreement' : 'Resume Draft';
}

function agreementStatusStyle(agreement, colors) {
  if (!agreement || agreement === undefined) return null;
  return { color: agreement.status === 'submitted' ? colors.teal : colors.warning };
}

function daysBetween(start, end) {
  if (!start || !end) return 0;
  const diff = new Date(end) - new Date(start);
  return Math.max(1, Math.round(diff / (1000 * 60 * 60 * 24)));
}

function toISODate(value) {
  const d = new Date(value);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function TimeSlotPicker({ label, value, onChange, styles, slots = SELF_DRIVE_SLOTS }) {
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <View style={styles.slotGrid}>
        {slots.map((slot) => (
          <TouchableOpacity
            key={slot}
            style={[styles.slot, value === slot && styles.slotActive]}
            onPress={() => onChange(slot)}
          >
            <Text style={[styles.slotText, value === slot && styles.slotTextActive]}>{slot}</Text>
          </TouchableOpacity>
        ))}
      </View>
    </View>
  );
}

export default function BookingDetailScreen() {
  const { id, from } = useLocalSearchParams();
  const router = useRouter();
  const navigation = useNavigation();
  const { colors } = useAppTheme();
  const { activeCurrency } = useCurrency();
  const { settings } = useSettings();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { bookings, isLoading: bookingsLoading, modifyBooking, cancelBooking, refreshBookings } = useBookings();
  const { conversations, notifyBookingEvent } = useInbox();

  // Balance due: staff raised the total of this PAID booking without taking payment (bookings.balance_due). The renter pays exactly that
  // here; the server verifies the Paystack charge and clears the balance.
  const [isPayingBalance, setIsPayingBalance] = useState(false);
  const handlePayBalance = async () => {
    if (isPayingBalance) return;
    const target = bookings.find((b) => b.id === id);
    if (!target || !(target.balanceDue > 0)) return;
    setIsPayingBalance(true);
    try {
      const result = await payBookingBalance(target.id, target.balanceDue);
      await refreshBookings();
      Alert.alert(result.balanceAfter > 0 ? 'Payment received' : 'Balance paid', result.balanceAfter > 0 ? 'Thank you - part of the balance is still due.' : 'Thank you - your booking is paid in full. A receipt is on its way to your email.');
    } catch (e) {
      Alert.alert('Payment not completed', e?.message || 'Please try again.');
    } finally {
      setIsPayingBalance(false);
    }
  };

  // A custom headerLeft, not just the default native-stack back button -
  // that default dispatches a bare GO_BACK action, which React Navigation's
  // web implementation can fail to resolve for this exact screen
  // (booking/[id] is a root-level Stack.Screen pushed from inside the
  // (tabs) group's own nested navigator; on web that combination can leave
  // GO_BACK with "no screen to go back to" even though a real previous
  // screen is visible - reproduced live, logging "The action 'GO_BACK' was
  // not handled by any navigator" in dev while the tap did nothing).
  // Sidesteps back()/canGoBack() entirely (canGoBack() reports true even in
  // the broken state, so that fallback still calls the same broken back())
  // and always replaces to a known-good destination instead - same
  // "explicit target beats an unreliable back()" call app/login.js already
  // makes for its own post-auth navigation.
  const handleBack = useCallback(() => {
    router.replace(from === 'inbox' ? '/(tabs)' : '/(tabs)/bookings');
  }, [router, from]);

  useLayoutEffect(() => {
    navigation.setOptions({
      headerLeft: () => (
        <TouchableOpacity onPress={handleBack} hitSlop={10} style={styles.headerBackButton}>
          <Ionicons name="chevron-back" size={24} color={colors.textPrimary} />
          <Text style={styles.headerBackLabel}>{from === 'inbox' ? 'Inbox' : 'Bookings'}</Text>
        </TouchableOpacity>
      ),
    });
  }, [from, navigation, handleBack, styles, colors]);

  const booking = bookings.find(b => b.id === id);

  const [carData, setCarData] = useState(null);
  // 'view' | 'editing' | 'reviewing'
  const [mode, setMode] = useState('view');
  const [isDatePickerVisible, setIsDatePickerVisible] = useState(false);
  const [isCancelModalVisible, setIsCancelModalVisible] = useState(false);
  const [isProcessingPayment, setIsProcessingPayment] = useState(false);
  const [paymentError, setPaymentError] = useState(null);

  const [editStart, setEditStart] = useState(null);
  const [editEnd, setEditEnd] = useState(null);
  const [editPickupTime, setEditPickupTime] = useState(null);
  const [editReturnTime, setEditReturnTime] = useState(null);
  const [editPickupLocation, setEditPickupLocation] = useState('');
  const [editReturnLocation, setEditReturnLocation] = useState('');
  const [sameAsPickup, setSameAsPickup] = useState(false);
  // Whether a WopeCar driver comes with the (self-drive) car after this change. Starts from what the booking has now.
  const [editWithDriver, setEditWithDriver] = useState(false);
  // Days the driver is needed for; null = every day of the (possibly changed) trip.
  const [editDriverDays, setEditDriverDays] = useState(null);
  // Travel add-ons (trips to other cities/regions), same list as checkout: { [name]: days }. Only sent to modify-booking once the renter
  // actually changes them (addonsTouched), so an untouched booking keeps exactly the add-ons and days it was priced with.
  const [editAddons, setEditAddons] = useState({});
  const [addonsTouched, setAddonsTouched] = useState(false);
  const [isPickupModalVisible, setIsPickupModalVisible] = useState(false);
  const [isReturnModalVisible, setIsReturnModalVisible] = useState(false);
  // Dismissed for this screen visit only - not persisted, so the prompt is
  // free to reappear next time the booking is opened on pickup day.
  const [directionsPromptDismissed, setDirectionsPromptDismissed] = useState(false);

  useEffect(() => {
    if (booking?.carId) {
      fetchCarById(booking.carId)
        .then(setCarData)
        .catch(() => setCarData(null));
    }
  }, [booking?.carId]);

  // Which rule set applies to THIS booking while it is edited.
  //  - ownType: what the booking started as. A booking made with a driver on a self-drive car is stored as 'Chauffeur' (it follows the
  //    chauffeur rules) but its OWN type is still self-drive, which is what lets the driver be removed again. A car re-labelled Chauffeur
  //    later must not change an existing self-drive booking.
  //  - legacyDriverBooking: a self-drive booking with a driver from BEFORE drivers switched a booking to chauffeur rules - it keeps its
  //    self-drive rules (24-hour days, partial driver days) for as long as the driver stays, exactly as it was priced.
  //  - effectiveType: ownType + the driver choice. Self-drive with a driver (new style) = chauffeur rules; without = self-drive rules.
  const bookingDriveType = booking?.driveType ?? null;
  const bookingHasDriver = !!booking?.withDriver?.selected;
  const ownType = !carData
    ? null
    : bookingDriveType === 'Chauffeur' && !bookingHasDriver
      ? 'Chauffeur'
      : bookingDriveType === 'Self-drive' || (bookingDriveType === 'Chauffeur' && bookingHasDriver)
        ? 'Self-drive'
        : carData.drivenBy;
  const legacyDriverBooking = bookingDriveType === 'Self-drive' && bookingHasDriver;
  // Same rule as modify-booking: once the trip has started (pickup date before today, UTC) a driver can still be ADDED - charged from today to
  // the return date, keeping self-drive rules (delivery fee and deposit as paid) - but one the booking already has can't be removed.
  const todayUtc = new Date().toISOString().slice(0, 10);
  const tripStartedForDriver = !!booking?.startDate && booking.startDate < todayUtc;
  const driverRemovalLocked = bookingHasDriver && tripStartedForDriver;
  const midTripDriverAdd = editWithDriver && !bookingHasDriver && bookingDriveType === 'Self-drive' && tripStartedForDriver;
  const driverDaysElapsed = tripStartedForDriver
    ? Math.max(0, Math.round((Date.parse(`${todayUtc}T00:00:00Z`) - Date.parse(`${booking.startDate}T00:00:00Z`)) / 86400000))
    : 0;
  const effectiveType = ownType === 'Chauffeur' ? 'Chauffeur' : !editWithDriver ? 'Self-drive' : (legacyDriverBooking || midTripDriverAdd) ? 'Self-drive' : 'Chauffeur';
  const car = useMemo(() => (carData ? { ...carData, ownDrivenBy: ownType, drivenBy: effectiveType } : null), [carData, ownType, effectiveType]);
  const canChooseDriver = ownType === 'Self-drive';

  // Switching the driver changes the allowed pickup/return times; a time that is no longer offered is cleared so it must be re-picked.
  useEffect(() => {
    if (mode !== 'editing' || !car) return;
    const pickupSlots = effectiveType === 'Chauffeur' ? CHAUFFEUR_PICKUP_SLOTS : SELF_DRIVE_SLOTS;
    const returnSlots = effectiveType === 'Chauffeur' ? CHAUFFEUR_RETURN_SLOTS : SELF_DRIVE_SLOTS;
    if (editPickupTime && !pickupSlots.includes(editPickupTime)) setEditPickupTime(null);
    if (editReturnTime && !returnSlots.includes(editReturnTime)) setEditReturnTime(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveType, mode]);

  // undefined = still loading, null = not started yet. Both inspections and
  // rental agreements are Supabase-native now - keyed on booking.id
  // directly (a Supabase booking has one real id, no more local-vs-server
  // distinction to bridge). Re-fetched on focus so returning from either
  // wizard picks up whatever was just saved.
  const [preInspection, setPreInspection] = useState(undefined);
  const [postInspection, setPostInspection] = useState(undefined);
  const [rentalAgreement, setRentalAgreement] = useState(undefined);
  const [myReview, setMyReview] = useState(undefined);
  // Same undefined/null convention as the others above - undefined while
  // the GET is in flight, [] once confirmed there's genuinely no history.
  const [modifications, setModifications] = useState(undefined);

  useFocusEffect(useCallback(() => {
    // Picks up a vendor's accept/decline (or any other server-side status
    // change) that happened while this screen was already mounted - see
    // BookingsContext's refreshBookings() doc comment. Runs unconditionally
    // (not gated on booking?.id) since the whole point is re-deriving
    // `booking` itself from fresh data, not just its sub-resources below.
    refreshBookings();

    if (!booking?.id) {
      setPreInspection(null);
      setPostInspection(null);
      setRentalAgreement(null);
      setMyReview(null);
      setModifications(undefined);
      return;
    }
    getInspection(booking.id, 'pre').then(setPreInspection).catch(() => setPreInspection(null));
    getInspection(booking.id, 'post').then(setPostInspection).catch(() => setPostInspection(null));
    getRentalAgreement(booking.id).then(setRentalAgreement).catch(() => setRentalAgreement(null));
    getBookingModifications(booking.id).then(setModifications).catch(() => setModifications([]));
    if (booking.status === 'Completed') {
      getMyReviewForBooking(booking.id).then(setMyReview).catch(() => setMyReview(null));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [booking?.id, booking?.status, refreshBookings]));

  const handleInspectionPress = (type, inspection) => {
    if (inspection?.status === 'submitted') {
      router.push({ pathname: '/inspection/report', params: { bookingId: booking.id, type } });
      return;
    }
    router.push({ pathname: '/inspection/mileage', params: { bookingId: booking.id, localId: booking.id, type } });
  };

  const handleRentalAgreementPress = () => {
    if (rentalAgreement?.status === 'submitted') {
      router.push({ pathname: '/rental-agreement/report', params: { bookingId: booking.id } });
      return;
    }
    router.push({ pathname: '/rental-agreement/[bookingId]', params: { bookingId: booking.id, localId: booking.id } });
  };

  const startEditing = () => {
    // parseDateOnly, not new Date(): a plain 'YYYY-MM-DD' parsed as UTC lands on the previous day west of UTC.
    setEditStart(booking.startDate ? parseDateOnly(booking.startDate) : null);
    setEditEnd(booking.endDate ? parseDateOnly(booking.endDate) : null);
    setEditPickupTime(booking.pickupTime);
    setEditReturnTime(booking.returnTime);
    setEditPickupLocation(booking.pickupLocation ?? '');
    setEditReturnLocation(booking.returnLocation ?? '');
    setSameAsPickup(!!booking.pickupLocation && booking.pickupLocation === booking.returnLocation);
    setEditWithDriver(!!booking.withDriver?.selected);
    // A driver that covered the whole trip keeps following the trip length when the dates change; a partial one keeps its days.
    const originalBillable = booking.billableDays ?? daysBetween(booking.startDate, booking.endDate);
    const storedDriverDays = booking.withDriver?.selected ? booking.withDriver.days : null;
    setEditDriverDays(storedDriverDays != null && storedDriverDays < originalBillable ? storedDriverDays : null);
    const addonMap = {};
    (booking.addons ?? []).forEach((a) => { addonMap[a.name] = a.days ?? originalBillable; });
    setEditAddons(addonMap);
    setAddonsTouched(false);
    setPaymentError(null);
    setNewPromo(null);
    setPromoInput('');
    setPromoError(null);
    setMode('editing');
  };

  const originalDays = useMemo(
    () => daysBetween(booking?.startDate, booking?.endDate),
    [booking?.startDate, booking?.endDate]
  );

  // Per-date custom pricing for just the (possibly just-edited) trip range -
  // falls back to the car's base price_per_day for any date without an
  // override, same as checkout/summary.js and checkout/payment.js.
  const [datePriceMap, setDatePriceMap] = useState({});
  useEffect(() => {
    if (!car?.id || !editStart || !editEnd) return;
    getDatePriceMap(car.id, { fromDate: toISODate(editStart), toDate: toISODate(editEnd) })
      .then(setDatePriceMap)
      .catch(() => {});
  }, [car?.id, editStart, editEnd]);

  // The discount definition of the promo this booking used (promo_codes is admin-only, so this goes through a small RPC). Without it the
  // new total ignored the promo and the renter was asked to pay the discount again for the same dates.
  const [promoTerms, setPromoTerms] = useState(null);
  useEffect(() => {
    if (!booking?.promoCode || !booking?.id) {
      setPromoTerms(null);
      return;
    }
    supabase
      .rpc('booking_promo_terms', { p_booking_id: booking.id })
      .then(({ data }) => setPromoTerms(data?.[0] ?? null))
      .catch(() => setPromoTerms(null));
  }, [booking?.id, booking?.promoCode]);

  // A promo code the renter adds while changing a booking that doesn't have one yet. Checked with the same validate_promo_code
  // the checkout uses (min days, trip window, expiry, use limit) against the NEW dates; modify-booking checks it again and only
  // then uses it up. One code per booking: a booking that already has one keeps it.
  const [newPromo, setNewPromo] = useState(null);
  const [promoInput, setPromoInput] = useState('');
  const [promoError, setPromoError] = useState(null);
  const [isApplyingPromo, setIsApplyingPromo] = useState(false);
  const canAddPromo = !!booking && !booking.promoCode;

  const pricing = useMemo(() => {
    if (!car || !editStart || !editEnd || !editPickupTime || !editReturnTime) return null;
    const repriced = calculateRentalPricing({
      startDate: editStart,
      endDate: editEnd,
      pickupTime: editPickupTime,
      returnTime: editReturnTime,
      drivenBy: car.drivenBy,
      dailyRate: car.pricePerDay,
      getDatePrice: (iso) => datePriceMap[iso],
      lengthOfStayDiscounts: car.lengthOfStayDiscounts,
      // A change never gains a long-trip discount the first booking didn't have (it can keep it, or drop to a lower tier if shortened).
      lengthOfStayTier: (billable) => modifyLengthOfStayTier(booking?.longTripDiscount ?? null, car.lengthOfStayDiscounts, billable),
      discount: car.discount,
    });
    // Days the booking already has keep the price they were booked at; only new days are charged at today's rates (modify-booking,
    // the website and wopecar-admin do the same).
    return keepBookedDayPrices(repriced, bookedRentalForModify({
      startDate: booking?.startDate,
      endDate: booking?.endDate,
      pickupTime: booking?.pickupTime,
      returnTime: booking?.returnTime,
      drivenBy: booking?.driveType ?? car.drivenBy,
      billableDays: booking?.billableDays,
      rentalCost: booking?.rentalCost,
      longTripDiscountAmount: booking?.longTripDiscountAmount,
      longTripDiscountAddons: booking?.longTripDiscountAddons,
      lockedTier: booking?.longTripDiscount ?? null,
      carTiers: car.lengthOfStayDiscounts,
    }));
  }, [car, editStart, editEnd, editPickupTime, editReturnTime, datePriceMap, booking]);

  const days = pricing?.billableDays ?? 0;

  // Live-recalculated the same way rentalCost/addonsCost/etc. already are
  // below - driven by the edited `days`, never trusting the stale total
  // captured back at checkout. dailyRate/coverage don't change (still the
  // same plan on the same car), only the trip-length-dependent total does.
  const recomputedWopeCareCost = useMemo(() => {
    const plan = booking?.wopeCare?.plan;
    if (!car || !days || !plan || plan === 'none') return 0;
    return calculateWopeCareCost(car.pricePerDay, plan, days);
  }, [car, days, booking?.wopeCare?.plan]);

  // Individual components exposed (not just the combined total) - modifyBooking
  // needs to persist each of rental_cost/addons_cost/delivery_fee/
  // security_deposit as its own column, same shape checkout/payment.js's
  // original booking insert already writes.
  const recomputedBreakdown = useMemo(() => {
    const fallback = { longTripRental: 0, rentalCost: 0, addonsCost: 0, deliveryFee: 0, securityDeposit: 0, withDriverCost: 0, driverDailyRate: 0, driverDays: 0, promoDiscountAmount: 0, total: booking?.totalCost ?? 0 };
    if (!car || !pricing || !days) return fallback;
    const rentalCost = pricing.rentalCost;
    // booking.addons ({name, days}[]) is the current shape; bookings made
    // before per-addon day counts existed only have booking.addonNames
    // (string[]) with no day count of their own - fall back to the
    // original trip length for those, matching the old behavior exactly.
    // Once the renter changes the travel add-ons on this screen, their choice is what gets priced.
    const addonSelections = addonsTouched
      ? Object.entries(editAddons).map(([name, addonDays]) => ({ name, days: addonDays }))
      : booking.addons ?? (booking.addonNames ?? []).map((name) => ({ name, days: originalDays }));
    const addons = (car.regionalAddons ?? [])
      .map((addon) => {
        const selection = addonSelections.find((a) => a.name === addon.name);
        if (!selection) return null;
        // An addon can never apply to more days than the (possibly just
        // edited) trip itself now lasts.
        return { ...addon, days: Math.min(selection.days, days) };
      })
      .filter(Boolean);
    const addonsGross = addons.reduce((sum, a) => sum + (a.type === 'per_day' ? a.price * a.days : a.price), 0);
    // The long-trip discount (if this booking keeps one) covers the travel add-ons too; modify-booking works out the same amount.
    const longTripAddons = longTripAddonsDiscount(addonsGross, pricing.appliedLengthOfStayTier);
    const addonsCost = addonsGross - longTripAddons;
    const subtotal = rentalCost + addonsCost;
    const isSelfDrive = car.drivenBy === 'Self-drive';
    // Waived when a WopeCar driver is already coming with the car - see
    // checkout/summary.js's identical formula.
    const driverApplies = canChooseDriver && editWithDriver;
    // A driver the renter already has keeps the daily rate they were quoted (matches modify-booking, which prices it
    // server-side the same way); one added now is quoted today's admin rate. Either way: rate × the driver days.
    const driverDailyRate = driverApplies
      ? (booking?.withDriver?.selected && Number(booking.withDriver.dailyRate) > 0 ? Number(booking.withDriver.dailyRate) : getWithDriverFeePerDay())
      : 0;
    // The driver covers the WHOLE trip (billed per 12-hour cycle under the chauffeur rules); only a legacy driver booking may keep partial days.
    const driverCalc = calculateWithDriver(
      driverApplies,
      midTripDriverAdd ? Math.min(Math.max(1, days - driverDaysElapsed), Math.max(1, days)) : legacyDriverBooking ? editDriverDays : null,
      days,
      driverDailyRate
    );
    // A driver for only some of the days leaves the renter self-driving the rest: delivery fee + normal deposit still apply.
    const deliveryFee = isSelfDrive && !driverCalc.coversAll ? getSelfDriveDeliveryFee() : 0;
    const securityDeposit = calculateSecurityDeposit(subtotal, car.drivenBy, driverCalc.coversAll);
    const withDriverCost = driverCalc.cost;
    const driverDays = driverCalc.driverDays;
    // Promo re-priced from its own definition against the new subtotal (same base as checkout: rental + add-ons; a flat code stays flat);
    // if the definition can't be read, the amount the booking already carries, capped at the subtotal.
    let promoDiscountAmount = 0;
    if (booking?.promoCode) {
      const raw = promoTerms
        ? (promoTerms.discount_type === 'percentage' ? subtotal * (Number(promoTerms.discount_value) / 100) : Number(promoTerms.discount_value))
        : Number(booking.promoDiscountAmount) || 0;
      promoDiscountAmount = Math.min(subtotal, Math.max(0, raw));
    } else if (newPromo) {
      const raw = newPromo.discountType === 'percentage' ? subtotal * (Number(newPromo.discountValue) / 100) : Number(newPromo.discountValue);
      promoDiscountAmount = Math.min(subtotal, Math.max(0, raw));
    }
    const total = subtotal - promoDiscountAmount + deliveryFee + securityDeposit + recomputedWopeCareCost + withDriverCost;
    return { longTripRental: pricing.lengthOfStayDiscountAmount, rentalCost, addonsCost, deliveryFee, securityDeposit, withDriverCost, driverDailyRate, driverDays, promoDiscountAmount, total };
  }, [car, pricing, days, booking, originalDays, recomputedWopeCareCost, editWithDriver, editDriverDays, promoTerms, newPromo, canChooseDriver, legacyDriverBooking, midTripDriverAdd, driverDaysElapsed, addonsTouched, editAddons]);

  // A per-day travel add-on can't run longer than the trip: the smaller of calendar days and billed days, same cap as checkout.
  const calendarDays = editStart && editEnd
    ? Math.round((parseDateOnly(toISODate(editEnd)) - parseDateOnly(toISODate(editStart))) / (1000 * 60 * 60 * 24)) + 1
    : 0;
  const addonCap = Math.max(1, days > 0 ? Math.min(calendarDays || days, days) : calendarDays || 1);
  const toggleEditAddon = (addon) => {
    setAddonsTouched(true);
    setEditAddons((prev) => {
      const next = { ...prev };
      if (addon.name in next) delete next[addon.name];
      else next[addon.name] = addonCap;
      return next;
    });
  };
  const adjustEditAddonDays = (name, delta) => {
    setAddonsTouched(true);
    setEditAddons((prev) => ({ ...prev, [name]: Math.min(Math.max(1, Math.min(prev[name] ?? 1, addonCap) + delta), addonCap) }));
  };
  const originalAddonNames = (booking?.addons ?? []).map((a) => a.name);
  const editAddonNames = Object.keys(editAddons);
  const addonsChanged = addonsTouched && (
    editAddonNames.length !== originalAddonNames.length || editAddonNames.some((n) => !originalAddonNames.includes(n))
    || (booking?.addons ?? []).some((a) => Number(editAddons[a.name]) !== Number(Math.min(a.days ?? days, days)))
  );

  // Terms of Service 5.2: once the trip has started, shortening it does not reduce what was paid and nothing is refunded. The server enforces the
  // same rule; this keeps the screen honest (the total stays as paid instead of showing a credit that will never come).
  const rawTotal = recomputedBreakdown.total;
  const chargesHeld = !!booking && hasTripStarted(booking.startDate, booking.pickupTime) && rawTotal < (booking.totalCost ?? 0) - 0.005;
  const recomputedTotal = chargesHeld ? booking.totalCost : rawTotal;
  const difference = recomputedTotal - (booking?.totalCost ?? 0);

  const handleApplyPromo = async () => {
    const code = promoInput.trim();
    if (!code || !editStart || !editEnd) return;
    setIsApplyingPromo(true);
    setPromoError(null);
    try {
      const result = await validatePromoCode(code, days ? Math.round(days) : null, toISODate(editStart), toISODate(editEnd));
      setNewPromo(result);
      setPromoInput('');
    } catch (e) {
      setPromoError(e.message || 'Invalid promo code.');
    } finally {
      setIsApplyingPromo(false);
    }
  };

  const handleRemovePromo = () => {
    setNewPromo(null);
    setPromoError(null);
  };

  // The code was checked against the dates on screen when it was applied. If the dates change afterwards, check it again, so the
  // preview never shows a discount the server will refuse (e.g. moved outside a December-only code, or below its minimum days).
  const newPromoCode = newPromo?.code ?? null;
  const editStartIso = editStart ? toISODate(editStart) : null;
  const editEndIso = editEnd ? toISODate(editEnd) : null;
  useEffect(() => {
    if (!newPromoCode || !editStartIso || !editEndIso || !days) return;
    let cancelled = false;
    validatePromoCode(newPromoCode, Math.round(days), editStartIso, editEndIso)
      .then((result) => { if (!cancelled) setNewPromo(result); })
      .catch((e) => {
        if (cancelled) return;
        setNewPromo(null);
        setPromoError(`${newPromoCode} was removed: ${e.message || 'it no longer applies to these dates.'}`);
      });
    return () => { cancelled = true; };
  }, [newPromoCode, editStartIso, editEndIso, days]);

  const minDays = car ? getMinBookingDays(car.drivenBy) : 1;
  // Only judged once both times are picked - with a time blank the trip counts as 0 days, which is not a real minimum-length problem.
  const isBelowMinimum = editStart && editEnd && editPickupTime && editReturnTime && days < minDays;

  // Self-drive delivers/collects the VEHICLE (WopeCar drops the car off,
  // then picks it back up) - chauffeur instead picks up and drops off the
  // RENTER themselves, so the same two fields need different wording per
  // car type rather than one generic label. Mirrors checkout/dates.js.
  const isChauffeurBooking = car?.drivenBy === 'Chauffeur';
  const deliveryLocationLabel = isChauffeurBooking ? 'Pickup Location' : 'Vehicle Delivery Location';
  const returnLocationLabel = isChauffeurBooking ? 'Drop off Location' : 'Vehicle Pickup Location';

  const handlePickupLocationChange = (text) => {
    setEditPickupLocation(text);
    if (sameAsPickup) setEditReturnLocation(text);
  };

  const toggleSameAsPickup = () => {
    const next = !sameAsPickup;
    setSameAsPickup(next);
    if (next) setEditReturnLocation(editPickupLocation);
  };

  // Sundays follow the booking's CURRENT rule set (car.drivenBy is effectiveType): closed for self-drive, open with a WopeCar
  // driver or on a chauffeur car (except a same-day Sunday pickup). The calendar greys these out; this catches a Sunday picked
  // with the driver on and then left in place after the driver is removed. The booking's own original dates never count.
  const isNewBlockedSunday = (day, originalIso) => !!day && !!car && toISODate(day) !== originalIso && isSundayBlockedForCar(day, car, new Date());
  const hasBlockedSunday = isNewBlockedSunday(editStart, booking?.startDate) || isNewBlockedSunday(editEnd, booking?.endDate);

  const isEditValid = editStart && editEnd && editPickupTime && editReturnTime
    && editPickupLocation.trim() && editReturnLocation.trim() && !isBelowMinimum && !hasBlockedSunday;

  // toISODate (not editStart.toISOString()) - bookings.start_date/end_date
  // are plain `date` columns; a full ISO datetime string parses back a day
  // early on a device west of UTC, the exact bug class formatDate()'s own
  // comment above already documents for reads - this is the same fix on
  // the write side.
  const buildUpdatedFields = (extra = {}) => ({
    startDate: toISODate(editStart),
    endDate: toISODate(editEnd),
    pickupTime: editPickupTime,
    returnTime: editReturnTime,
    pickupLocation: editPickupLocation,
    returnLocation: editReturnLocation,
    rentalCost: recomputedBreakdown.rentalCost,
    // The long-trip discount taken off the rental (shown in booking details); the add-on part is worked out by modify-booking.
    longTripDiscountAmount: recomputedBreakdown.longTripRental,
    addonsCost: recomputedBreakdown.addonsCost,
    deliveryFee: recomputedBreakdown.deliveryFee,
    securityDeposit: recomputedBreakdown.securityDeposit,
    totalCost: recomputedTotal,
    billableDays: days,
    wopecareTotalCost: booking.wopeCare?.plan && booking.wopeCare.plan !== 'none'
      ? recomputedWopeCareCost
      : undefined,
    // Only self-drive cars can have a driver added/removed; chauffeur cars leave these untouched (undefined). The server decides which rule set
    // the booking ends up under (driver = chauffeur rules) from this choice.
    withDriver: canChooseDriver ? editWithDriver : undefined,
    withDriverDailyRate: canChooseDriver && editWithDriver ? recomputedBreakdown.driverDailyRate : undefined,
    withDriverDays: canChooseDriver && editWithDriver && legacyDriverBooking && recomputedBreakdown.driverDays < days ? recomputedBreakdown.driverDays : undefined,
    withDriverTotalCost: canChooseDriver
      ? (editWithDriver ? recomputedBreakdown.withDriverCost : 0)
      : (booking.withDriver?.selected ? recomputedBreakdown.withDriverCost : undefined),
    // Only sent when the renter added a code on this screen; the server validates it again and uses it up.
    promoCode: canAddPromo && newPromo ? newPromo.code : undefined,
    // Travel add-ons: only when changed on this screen (older builds never send this, and the server then keeps the stored ones).
    addons: addonsTouched
      ? Object.entries(editAddons).map(([name, addonDays]) => ({ name, days: Math.min(addonDays, addonCap) }))
      : undefined,
    ...extra,
  });

  const handleConfirmNoPayment = async () => {
    setIsProcessingPayment(true);
    setPaymentError(null);
    try {
      await modifyBooking(booking.id, buildUpdatedFields({ amountCharged: 0 }));
      await refreshBookings();
      setMode('view');
    } catch (e) {
      setPaymentError(e.message || 'Something went wrong. Please try again.');
    } finally {
      setIsProcessingPayment(false);
    }
  };

  const handlePayDifference = async () => {
    setIsProcessingPayment(true);
    setPaymentError(null);
    let reference = null;
    try {
      reference = await payWithPaystack(difference);
      await modifyBooking(booking.id, buildUpdatedFields({ paystackReference: reference, amountCharged: difference }));
      await refreshBookings();
      setMode('view');
    } catch (e) {
      // A failure after `reference` is set means the charge itself already
      // went through (payWithPaystack only resolves post-verification) -
      // modifyBooking is what failed. Retrying "Pay" here would charge the
      // renter a second time for the same change, so this must read as a
      // "contact support" case, never as a plain "try again".
      if (reference) {
        setPaymentError(`Your payment (ref: ${reference}) went through, but we couldn't confirm the change. Please message support with this reference - don't pay again.`);
      } else {
        setPaymentError(e.message || 'Something went wrong. Please try again.');
      }
    } finally {
      setIsProcessingPayment(false);
    }
  };

  const handleConfirmCancel = async () => {
    setIsCancelModalVisible(false);
    try {
      // Awaited (not fire-and-forget) so a rejected Supabase update - e.g.
      // RLS/network - never leaves the UI showing "Cancelled" for a booking
      // that, in reality, wasn't.
      await cancelBooking(booking.id);
      notifyBookingEvent('booking_cancelled', booking);
      logBookingCancelled({ bookingRef: booking.id, carId: booking.carId });
    } catch (e) {
      Alert.alert('Could not cancel booking', e.message || 'Please try again.');
    }
  };

  // Hosts are never directly messageable (see InboxContext.js) - this
  // opens the real, booking-anchored conversation with WopeCar Support
  // instead, created server-side (a Postgres trigger) when the booking was
  // made. Keyed on booking.id directly, not a separate serverId - bookings
  // are Supabase-native now, so a booking's own id IS the real id a
  // conversation's booking_id refers to; there's no more local-vs-server
  // indirection to bridge.
  const handleMessageParticipant = async () => {
    const serverConversation = conversations.find(
      (c) => c.source === 'server' && c.bookingId === booking.id
    );
    let conversationId = serverConversation?.id ?? null;
    if (!conversationId) {
      // Not in the inbox list yet: the booking was made after the last list refresh, or the viewer is an admin who booked a car
      // (an admin's inbox list leaves booking chats out). Look the chat up directly; the chat screen loads it by id.
      const { data } = await supabase
        .from('conversations')
        .select('id')
        .eq('booking_id', booking.id)
        .order('created_at', { ascending: true })
        .limit(1)
        .maybeSingle();
      if (data?.id) conversationId = `booking-${data.id}`;
    }
    if (!conversationId) {
      Alert.alert('Messaging unavailable', "Messaging isn't available for this booking yet.");
      return;
    }
    router.push({ pathname: `/inbox/${conversationId}`, params: { from: 'booking', bookingId: booking.id } });
  };

  if (!booking) {
    // Opened straight from a notification right after launch, bookings may still be loading: wait rather than say
    // "not found" for a booking that is about to appear.
    if (bookingsLoading) {
      return (
        <View style={styles.centerState}>
          <ActivityIndicator color={colors.teal} />
        </View>
      );
    }
    return (
      <View style={styles.centerState}>
        <Text style={styles.notFoundText}>Booking not found.</Text>
      </View>
    );
  }

  const statusColors = getStatusColors(colors);
  const statusStyle = statusColors[booking.status] ?? statusColors.Pending;
  // A finished trip can't be cancelled or modified - this used to be
  // impossible to express (completed bookings showed as 'Confirmed', see
  // BookingsContext's STATUS_MAP), so this exclusion is new alongside that
  // fix, not a behavior change on top of already-correct logic.
  const canModify = booking.status !== 'Cancelled' && booking.status !== 'Completed';

  // "Today" per calendar date, not exact time - a booking whose pickup is
  // today should prompt regardless of what time pickup is scheduled for.
  const isPickupToday = booking.startDate
    && parseDateOnly(booking.startDate).toDateString() === new Date().toDateString();
  const showDirectionsPrompt = mode === 'view' && settings.autoOpenDirections && isPickupToday
    && booking.status === 'Confirmed' && !!booking.pickupLocation && !directionsPromptDismissed;

  const handleDirectionsPromptPress = () => {
    openDirections(booking.pickupLocation, settings.mapProvider);
    setDirectionsPromptDismissed(true);
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
      <View style={styles.headerCard}>
        {booking.carImage ? (
          <Image
            source={{ uri: resizeImageUrl(booking.carImage, { width: CARD_IMAGE_SIZE * PixelRatio.get(), height: CARD_IMAGE_SIZE * PixelRatio.get() }) }}
            style={styles.carImage}
            contentFit="cover"
            cachePolicy="memory-disk"
            transition={200}
            placeholder={CAR_PHOTO_BLURHASH}
            placeholderContentFit="cover"
          />
        ) : (
          <View style={[styles.carImage, styles.imagePlaceholder]}>
            <Text style={styles.imagePlaceholderText}>🚗</Text>
          </View>
        )}
        <View style={styles.headerInfo}>
          <Text style={styles.carName}>{booking.carName}</Text>
          <View style={styles.headerBadgeRow}>
            <View style={[styles.statusBadge, { backgroundColor: statusStyle.bg }]}>
              <Text style={[styles.statusText, { color: statusStyle.text }]}>{booking.status}</Text>
            </View>
            {!!car && (
              <TouchableOpacity style={styles.messageButton} onPress={handleMessageParticipant}>
                <Ionicons name="chatbubble-ellipses-outline" size={13} color={colors.teal} />
                <Text style={styles.messageButtonText}>Message Support</Text>
              </TouchableOpacity>
            )}
          </View>
        </View>
      </View>

      {showDirectionsPrompt && (
        <View style={styles.directionsPromptCard}>
          <Ionicons name="navigate-circle-outline" size={24} color={colors.teal} />
          <View style={styles.directionsPromptTextWrap}>
            <Text style={styles.directionsPromptTitle}>Today's your pickup day</Text>
            <Text style={styles.directionsPromptBody} numberOfLines={1}>Directions to {booking.pickupLocation}</Text>
          </View>
          <TouchableOpacity style={styles.directionsPromptButton} onPress={handleDirectionsPromptPress}>
            <Text style={styles.directionsPromptButtonText}>Go</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => setDirectionsPromptDismissed(true)} hitSlop={8}>
            <Ionicons name="close" size={18} color={colors.textSubtle} />
          </TouchableOpacity>
        </View>
      )}

      {mode === 'view' && booking.balanceDue > 0 && booking.status !== 'Cancelled' && (
        <View style={styles.balanceCard}>
          <Text style={styles.balanceLabel}>Balance due</Text>
          <Text style={styles.balanceAmount}>{formatCurrency(booking.balanceDue, activeCurrency)}</Text>
          <Text style={styles.balanceNote}>Your booking total went up with a recent change and this amount is still unpaid. Pay it to keep your booking in good standing.</Text>
          <TouchableOpacity style={[styles.balanceButton, isPayingBalance && { opacity: 0.6 }]} disabled={isPayingBalance} onPress={handlePayBalance}>
            {isPayingBalance ? <ActivityIndicator color={colors.white} /> : <Text style={styles.balanceButtonText}>Pay balance</Text>}
          </TouchableOpacity>
        </View>
      )}

      {mode === 'view' && (
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Trip Details</Text>
          <View style={styles.row}>
            <Text style={styles.rowLabel}>Pickup</Text>
            <Text style={styles.rowValue}>{formatDate(booking.startDate)} · {booking.pickupTime}</Text>
          </View>
          <View style={styles.row}>
            <Text style={styles.rowLabel}>Return</Text>
            <Text style={styles.rowValue}>{formatDate(booking.endDate)} · {booking.returnTime}</Text>
          </View>
          <View style={styles.row}>
            <Text style={styles.rowLabel}>{deliveryLocationLabel}</Text>
            <View style={styles.rowValueWithAction}>
              <Text style={styles.rowValue} numberOfLines={2}>{booking.pickupLocation}</Text>
              {!!booking.pickupLocation && (
                <TouchableOpacity
                  onPress={() => openDirections(booking.pickupLocation, settings.mapProvider)}
                  hitSlop={8}
                  style={styles.directionsButton}
                >
                  <Ionicons name="navigate-outline" size={16} color={colors.teal} />
                </TouchableOpacity>
              )}
            </View>
          </View>
          <View style={styles.row}>
            <Text style={styles.rowLabel}>{returnLocationLabel}</Text>
            <View style={styles.rowValueWithAction}>
              <Text style={styles.rowValue} numberOfLines={2}>{booking.returnLocation}</Text>
              {!!booking.returnLocation && (
                <TouchableOpacity
                  onPress={() => openDirections(booking.returnLocation, settings.mapProvider)}
                  hitSlop={8}
                  style={styles.directionsButton}
                >
                  <Ionicons name="navigate-outline" size={16} color={colors.teal} />
                </TouchableOpacity>
              )}
            </View>
          </View>
        </View>
      )}

      {mode === 'view' && modifications && modifications.length > 0 && (
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Trip Changes</Text>
          {modifications.map((mod, i) => (
            <View key={mod.id} style={[styles.modificationEntry, i === modifications.length - 1 && styles.modificationEntryLast]}>
              <Text style={styles.modificationDate}>{formatDate(mod.created_at)}</Text>
              {(mod.old_start_date !== mod.new_start_date || mod.old_end_date !== mod.new_end_date) && (
                <View style={styles.row}>
                  <Text style={styles.rowLabel}>Dates</Text>
                  <View>
                    <Text style={styles.modificationOldValue}>
                      {formatDate(mod.old_start_date)} · {mod.old_pickup_time} — {formatDate(mod.old_end_date)} · {mod.old_return_time}
                    </Text>
                    <Text style={styles.rowValue}>
                      {formatDate(mod.new_start_date)} · {mod.new_pickup_time} — {formatDate(mod.new_end_date)} · {mod.new_return_time}
                    </Text>
                  </View>
                </View>
              )}
              {Array.isArray(mod.new_addon_names) && (mod.old_addon_names ?? []).join(', ') !== mod.new_addon_names.join(', ') && (
                <View style={styles.row}>
                  <Text style={styles.rowLabel}>Travel add-ons</Text>
                  <View style={{ flexShrink: 1, alignItems: 'flex-end' }}>
                    <Text style={styles.modificationOldValue}>{(mod.old_addon_names ?? []).join(', ') || 'None'}</Text>
                    <Text style={styles.rowValue}>{mod.new_addon_names.join(', ') || 'None'}</Text>
                  </View>
                </View>
              )}
              {mod.old_rental_cost !== mod.new_rental_cost && (
                <View style={styles.row}>
                  <Text style={styles.rowLabel}>Rental</Text>
                  <View>
                    <Text style={styles.modificationOldValue}>{formatCurrency(mod.old_rental_cost, activeCurrency)}</Text>
                    <Text style={styles.rowValue}>{formatCurrency(mod.new_rental_cost, activeCurrency)}</Text>
                  </View>
                </View>
              )}
              {mod.old_wopecare_total_cost !== mod.new_wopecare_total_cost && (mod.old_wopecare_total_cost > 0 || mod.new_wopecare_total_cost > 0) && (
                <View style={styles.row}>
                  <Text style={styles.rowLabel}>WopeCare</Text>
                  <View>
                    <Text style={styles.modificationOldValue}>{formatCurrency(mod.old_wopecare_total_cost, activeCurrency)}</Text>
                    <Text style={styles.rowValue}>{formatCurrency(mod.new_wopecare_total_cost, activeCurrency)}</Text>
                  </View>
                </View>
              )}
              {mod.old_with_driver_total_cost !== mod.new_with_driver_total_cost && (mod.old_with_driver_total_cost > 0 || mod.new_with_driver_total_cost > 0) && (
                <View style={styles.row}>
                  <Text style={styles.rowLabel}>With Driver</Text>
                  <View>
                    <Text style={styles.modificationOldValue}>{formatCurrency(mod.old_with_driver_total_cost, activeCurrency)}</Text>
                    <Text style={styles.rowValue}>{formatCurrency(mod.new_with_driver_total_cost, activeCurrency)}</Text>
                  </View>
                </View>
              )}
              {mod.old_delivery_fee !== mod.new_delivery_fee && (
                <View style={styles.row}>
                  <Text style={styles.rowLabel}>Delivery fee</Text>
                  <View>
                    <Text style={styles.modificationOldValue}>{formatCurrency(mod.old_delivery_fee, activeCurrency)}</Text>
                    <Text style={styles.rowValue}>{formatCurrency(mod.new_delivery_fee, activeCurrency)}</Text>
                  </View>
                </View>
              )}
              {mod.old_security_deposit !== mod.new_security_deposit && (
                <View style={styles.row}>
                  <Text style={styles.rowLabel}>Security deposit</Text>
                  <View>
                    <Text style={styles.modificationOldValue}>{formatCurrency(mod.old_security_deposit, activeCurrency)}</Text>
                    <Text style={styles.rowValue}>{formatCurrency(mod.new_security_deposit, activeCurrency)}</Text>
                  </View>
                </View>
              )}
              <View style={styles.row}>
                <Text style={styles.rowLabel}>Total</Text>
                <View>
                  <Text style={styles.modificationOldValue}>{formatCurrency(mod.old_total_cost, activeCurrency)}</Text>
                  <Text style={styles.rowValue}>{formatCurrency(mod.new_total_cost, activeCurrency)}</Text>
                </View>
              </View>
              {mod.amount_charged !== 0 && (
                <View style={[styles.row, styles.rowLast]}>
                  <Text style={styles.rowLabel}>{mod.amount_charged > 0 ? 'Amount Charged' : 'Credit Owed'}</Text>
                  <Text style={styles.rowValue}>{formatCurrency(Math.abs(mod.amount_charged), activeCurrency)}</Text>
                </View>
              )}
            </View>
          ))}
        </View>
      )}

      {mode === 'view' && (
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Vehicle Inspection</Text>
          <TouchableOpacity style={styles.row} onPress={() => handleInspectionPress('pre', preInspection)}>
            <Text style={styles.rowLabel}>Pre-Rental Inspection</Text>
            <View style={styles.rowValueWithAction}>
              <Text style={[styles.rowValue, inspectionStatusStyle(preInspection, colors)]}>
                {inspectionStatusLabel(preInspection)}
              </Text>
              <Ionicons name="chevron-forward" size={16} color={colors.textSubtle} />
            </View>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.row, styles.rowLast]}
            onPress={() => handleInspectionPress('post', postInspection)}
            disabled={preInspection?.status !== 'submitted'}
          >
            <Text style={styles.rowLabel}>Post-Rental Inspection</Text>
            <View style={styles.rowValueWithAction}>
              <Text style={[styles.rowValue, inspectionStatusStyle(postInspection, colors)]}>
                {preInspection?.status !== 'submitted' ? 'Locked' : inspectionStatusLabel(postInspection)}
              </Text>
              {preInspection?.status === 'submitted' && (
                <Ionicons name="chevron-forward" size={16} color={colors.textSubtle} />
              )}
            </View>
          </TouchableOpacity>
        </View>
      )}

      {mode === 'view' && (
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Rental Agreement</Text>
          <TouchableOpacity style={[styles.row, styles.rowLast]} onPress={handleRentalAgreementPress}>
            <Text style={styles.rowLabel}>Client Rental Agreement</Text>
            <View style={styles.rowValueWithAction}>
              <Text style={[styles.rowValue, agreementStatusStyle(rentalAgreement, colors)]}>
                {agreementStatusLabel(rentalAgreement)}
              </Text>
              <Ionicons name="chevron-forward" size={16} color={colors.textSubtle} />
            </View>
          </TouchableOpacity>
        </View>
      )}

      {mode === 'editing' && (
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Modify Trip Details</Text>

          {canChooseDriver && (
            <TouchableOpacity style={styles.checkboxRow} disabled={driverRemovalLocked} onPress={() => setEditWithDriver((v) => !v)}>
              <View style={[styles.checkbox, editWithDriver && styles.checkboxChecked]}>
                {editWithDriver && <Ionicons name="checkmark" size={14} color={colors.white} />}
              </View>
              <Text style={styles.checkboxLabel}>
                With a WopeCar driver
                {recomputedBreakdown.driverDailyRate > 0 || !editWithDriver
                  ? ` (+${formatCurrency(editWithDriver ? recomputedBreakdown.driverDailyRate : (booking.withDriver?.dailyRate > 0 ? booking.withDriver.dailyRate : getWithDriverFeePerDay()), activeCurrency)}/day)`
                  : ''}
              </Text>
            </TouchableOpacity>
          )}

          {canChooseDriver && driverRemovalLocked && (
            <Text style={[styles.noPaymentNote, { marginBottom: 14 }]}>
              Your trip has already started, so the driver stays on this booking. Contact support if you need to change it.
            </Text>
          )}

          {canChooseDriver && !!booking.withDriver?.selected !== editWithDriver && !legacyDriverBooking && (
            <Text style={[styles.noPaymentNote, { marginBottom: 14 }]}>
              {midTripDriverAdd
                ? 'Your trip has already started: a driver is charged from today until your return date. Your delivery fee and security deposit stay the same.'
                : editWithDriver
                ? 'A driver switches this booking to our chauffeur rules: billed per day (one 12-hour shift a day), no delivery fee, GHS 500 flat security deposit, chauffeur pickup times.'
                : 'Without a driver the self-drive rules apply again: 24-hour days, 3-day minimum, the delivery fee, the standard deposit and self-drive pickup times.'}
            </Text>
          )}

          {canChooseDriver && legacyDriverBooking && editWithDriver && days > 1 && (
            <View style={styles.field}>
              <Text style={styles.fieldLabel}>Days with driver (of {days})</Text>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
                <TouchableOpacity
                  onPress={() => setEditDriverDays(clampDriverDays(recomputedBreakdown.driverDays - 1, days))}
                  disabled={recomputedBreakdown.driverDays <= 1}
                  hitSlop={8}
                >
                  <Ionicons name="remove-circle-outline" size={28} color={recomputedBreakdown.driverDays <= 1 ? colors.disabled : colors.teal} />
                </TouchableOpacity>
                <Text style={styles.checkboxLabel}>
                  {recomputedBreakdown.driverDays} {recomputedBreakdown.driverDays === 1 ? 'day' : 'days'}
                </Text>
                <TouchableOpacity
                  onPress={() => {
                    const next = clampDriverDays(recomputedBreakdown.driverDays + 1, days);
                    setEditDriverDays(next >= days ? null : next);
                  }}
                  disabled={recomputedBreakdown.driverDays >= days}
                  hitSlop={8}
                >
                  <Ionicons name="add-circle-outline" size={28} color={recomputedBreakdown.driverDays >= days ? colors.disabled : colors.teal} />
                </TouchableOpacity>
              </View>
              {recomputedBreakdown.driverDays < days && (
                <Text style={styles.noPaymentNote}>You drive the other days yourself, so the delivery fee and standard security deposit apply.</Text>
              )}
            </View>
          )}

          <View style={styles.field}>
            <Text style={styles.fieldLabel}>Dates</Text>
            <TouchableOpacity style={styles.dateButton} onPress={() => setIsDatePickerVisible(true)}>
              <Ionicons name="calendar-outline" size={16} color={colors.teal} />
              <Text style={styles.dateButtonText}>
                {editStart && editEnd
                  ? `${formatDateShort(editStart)} — ${formatDateShort(editEnd)}`
                  : 'Select dates'}
              </Text>
            </TouchableOpacity>
            {isBelowMinimum && (
              <Text style={styles.warningText}>
                {car.drivenBy} bookings need at least {minDays} {minDays === 1 ? 'day' : 'days'} - you've selected {days}.
              </Text>
            )}
            {hasBlockedSunday && (
              <Text style={styles.warningText}>
                {car.drivenBy === 'Chauffeur'
                  ? 'Sunday pickups need at least 24 hours notice. Please choose another date.'
                  : canChooseDriver
                    ? 'Self-drive pickups and returns are not available on Sundays. Add a WopeCar driver to keep a Sunday, or choose another date.'
                    : 'Self-drive pickups and returns are not available on Sundays. Please choose another date.'}
              </Text>
            )}
          </View>

          <TimeSlotPicker label="Pickup Time" value={editPickupTime} onChange={setEditPickupTime} styles={styles} slots={isChauffeurBooking ? CHAUFFEUR_PICKUP_SLOTS : SELF_DRIVE_SLOTS} />
          <TimeSlotPicker label="Return Time" value={editReturnTime} onChange={setEditReturnTime} styles={styles} slots={isChauffeurBooking ? CHAUFFEUR_RETURN_SLOTS : SELF_DRIVE_SLOTS} />

          <View style={styles.field}>
            <Text style={styles.fieldLabel}>{deliveryLocationLabel}</Text>
            <TouchableOpacity style={styles.locationPill} onPress={() => setIsPickupModalVisible(true)}>
              <Ionicons name="location-outline" size={18} color={colors.teal} />
              <Text style={[styles.locationPillText, !editPickupLocation && styles.locationPillPlaceholder]} numberOfLines={1}>
                {editPickupLocation || 'Search for a vehicle delivery location...'}
              </Text>
            </TouchableOpacity>
          </View>

          <TouchableOpacity style={styles.checkboxRow} onPress={toggleSameAsPickup}>
            <View style={[styles.checkbox, sameAsPickup && styles.checkboxChecked]}>
              {sameAsPickup && <Ionicons name="checkmark" size={14} color={colors.white} />}
            </View>
            <Text style={styles.checkboxLabel}>Return to the same location</Text>
          </TouchableOpacity>

          {!sameAsPickup && (
            <View style={styles.field}>
              <Text style={styles.fieldLabel}>{returnLocationLabel}</Text>
              <TouchableOpacity style={styles.locationPill} onPress={() => setIsReturnModalVisible(true)}>
                <Ionicons name="location-outline" size={18} color={colors.teal} />
                <Text style={[styles.locationPillText, !editReturnLocation && styles.locationPillPlaceholder]} numberOfLines={1}>
                  {editReturnLocation || 'Search for a vehicle pickup location...'}
                </Text>
              </TouchableOpacity>
            </View>
          )}

          {(car?.regionalAddons ?? []).length > 0 && (
            <View style={styles.field}>
              <Text style={styles.fieldLabel}>Travel Add-ons</Text>
              <Text style={[styles.noPaymentNote, { marginBottom: 8 }]}>Going outside the base rental area? Select the regions you plan to drive to.</Text>
              {car.regionalAddons.map((addon) => {
                const isSelected = addon.name in editAddons;
                const isPerDay = addon.type === 'per_day';
                const addonDays = Math.min(editAddons[addon.name] ?? 1, addonCap);
                // Already on the booking: a plain checkbox here is pre-checked, so tapping it meaning
                // to add/confirm it actually REMOVES it instead (exactly what happened on booking
                // WC-2026-3734, which silently dropped its Volta add-on this way). Shown as a labelled
                // row with an explicit Remove action instead, so removing it is a deliberate choice.
                const wasOnBooking = originalAddonNames.includes(addon.name);
                return (
                  <View key={addon.name} style={{ marginBottom: 6 }}>
                    {wasOnBooking ? (
                      <View style={styles.addonExistingRow}>
                        <Ionicons name="checkmark-circle" size={20} color={colors.teal} />
                        <View style={{ flex: 1 }}>
                          <Text style={styles.checkboxLabel}>
                            {addon.name} (+{formatCurrency(addon.price, activeCurrency)}{isPerDay ? '/day' : ''})
                          </Text>
                          <Text style={styles.addonExistingSubtext}>Already on your trip</Text>
                        </View>
                        <TouchableOpacity onPress={() => toggleEditAddon(addon)} hitSlop={8}>
                          <Text style={styles.addonRemoveText}>{isSelected ? 'Remove' : 'Removed'}</Text>
                        </TouchableOpacity>
                      </View>
                    ) : (
                      <TouchableOpacity style={styles.checkboxRow} onPress={() => toggleEditAddon(addon)}>
                        <View style={[styles.checkbox, isSelected && styles.checkboxChecked]}>
                          {isSelected && <Ionicons name="checkmark" size={14} color={colors.white} />}
                        </View>
                        <Text style={[styles.checkboxLabel, { flex: 1 }]}>
                          {addon.name} (+{formatCurrency(addon.price, activeCurrency)}{isPerDay ? '/day' : ''})
                        </Text>
                      </TouchableOpacity>
                    )}
                    {isSelected && isPerDay && (
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14, marginLeft: 32, marginBottom: 8 }}>
                        <Text style={styles.noPaymentNote}>Days in this region</Text>
                        <TouchableOpacity onPress={() => adjustEditAddonDays(addon.name, -1)} disabled={addonDays <= 1} hitSlop={8}>
                          <Ionicons name="remove-circle-outline" size={26} color={addonDays <= 1 ? colors.disabled : colors.teal} />
                        </TouchableOpacity>
                        <Text style={styles.checkboxLabel}>{addonDays} {addonDays === 1 ? 'day' : 'days'}</Text>
                        <TouchableOpacity onPress={() => adjustEditAddonDays(addon.name, 1)} disabled={addonDays >= addonCap} hitSlop={8}>
                          <Ionicons name="add-circle-outline" size={26} color={addonDays >= addonCap ? colors.disabled : colors.teal} />
                        </TouchableOpacity>
                      </View>
                    )}
                  </View>
                );
              })}
            </View>
          )}

          {canAddPromo && (
            <View style={styles.field}>
              <Text style={styles.fieldLabel}>Promo Code</Text>
              {newPromo ? (
                <View style={styles.promoAppliedRow}>
                  <View style={styles.promoAppliedInfo}>
                    <Ionicons name="pricetag" size={16} color={colors.success} />
                    <Text style={styles.promoAppliedText}>{newPromo.code} applied</Text>
                  </View>
                  <TouchableOpacity onPress={handleRemovePromo} hitSlop={8}>
                    <Text style={styles.promoRemoveText}>Remove</Text>
                  </TouchableOpacity>
                </View>
              ) : (
                <View style={styles.promoInputRow}>
                  <TextInput
                    style={styles.promoInput}
                    value={promoInput}
                    onChangeText={(value) => { setPromoInput(value); setPromoError(null); }}
                    placeholder="Enter code"
                    placeholderTextColor={colors.textSubtle}
                    autoCapitalize="characters"
                    autoCorrect={false}
                    editable={!isApplyingPromo}
                  />
                  <TouchableOpacity
                    style={[styles.promoApplyButton, (!promoInput.trim() || isApplyingPromo || !editStart || !editEnd) && styles.promoApplyButtonDisabled]}
                    onPress={handleApplyPromo}
                    disabled={!promoInput.trim() || isApplyingPromo || !editStart || !editEnd}
                  >
                    {isApplyingPromo
                      ? <ActivityIndicator size="small" color={colors.white} />
                      : <Text style={styles.promoApplyButtonText}>Apply</Text>}
                  </TouchableOpacity>
                </View>
              )}
              {!!promoError && <Text style={styles.promoErrorText}>{promoError}</Text>}
            </View>
          )}

          {!!car && days > 0 && (
            <View style={styles.recomputedBox}>
              <Text style={styles.recomputedLabel}>New total for {days} {days === 1 ? 'day' : 'days'}</Text>
              <Text style={styles.recomputedValue}>{formatCurrency(recomputedTotal, activeCurrency)}</Text>
            </View>
          )}
        </View>
      )}

      {mode === 'reviewing' && (
        <>
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>New Trip Details</Text>
            <View style={styles.row}>
              <Text style={styles.rowLabel}>Pickup</Text>
              <Text style={styles.rowValue}>{formatDate(editStart)} · {editPickupTime}</Text>
            </View>
            <View style={styles.row}>
              <Text style={styles.rowLabel}>Return</Text>
              <Text style={styles.rowValue}>{formatDate(editEnd)} · {editReturnTime}</Text>
            </View>
            <View style={styles.row}>
              <Text style={styles.rowLabel}>{deliveryLocationLabel}</Text>
              <Text style={styles.rowValue} numberOfLines={2}>{editPickupLocation}</Text>
            </View>
            <View style={styles.row}>
              <Text style={styles.rowLabel}>{returnLocationLabel}</Text>
              <Text style={styles.rowValue} numberOfLines={2}>{editReturnLocation}</Text>
            </View>
          </View>

          <View style={styles.card}>
            <Text style={styles.sectionTitle}>Cost Summary</Text>
            <View style={styles.row}>
              <Text style={styles.rowLabel}>Original Total ({originalDays} {originalDays === 1 ? 'day' : 'days'})</Text>
              <Text style={styles.rowValue}>{formatCurrency(booking.totalCost, activeCurrency)}</Text>
            </View>
            {!!booking.withDriver?.selected !== editWithDriver && canChooseDriver && (
              <View style={styles.row}>
                <Text style={styles.rowLabel}>WopeCar driver</Text>
                <Text style={styles.rowValue}>{editWithDriver ? 'Added' : 'Removed'}</Text>
              </View>
            )}
            {addonsChanged && (
              <View style={styles.row}>
                <Text style={styles.rowLabel}>Travel add-ons</Text>
                <Text style={styles.rowValue} numberOfLines={3}>
                  {editAddonNames.length
                    ? Object.entries(editAddons).map(([name, d]) => {
                      const def = (car?.regionalAddons ?? []).find((a) => a.name === name);
                      return def?.type === 'per_day' ? `${name} (${Math.min(d, addonCap)} ${Math.min(d, addonCap) === 1 ? 'day' : 'days'})` : name;
                    }).join(', ')
                    : 'None'}
                  {` · ${formatCurrency(recomputedBreakdown.addonsCost, activeCurrency)}`}
                </Text>
              </View>
            )}
            {!!newPromo && canAddPromo && !chargesHeld && recomputedBreakdown.promoDiscountAmount > 0 && (
              <View style={styles.row}>
                <Text style={styles.rowLabel}>Promo code ({newPromo.code})</Text>
                <Text style={[styles.rowValue, { color: colors.success }]}>-{formatCurrency(recomputedBreakdown.promoDiscountAmount, activeCurrency)}</Text>
              </View>
            )}
            <View style={styles.row}>
              <Text style={styles.rowLabel}>New Total ({days} {days === 1 ? 'day' : 'days'})</Text>
              <Text style={styles.rowValue}>{formatCurrency(recomputedTotal, activeCurrency)}</Text>
            </View>
            {/* The self-drive deposit is a share of the rental (see calculateSecurityDeposit), so a longer trip raises it too. Shown on
                its own so the change doesn't read as more than the extra days - the deposit part is refunded after the trip. */}
            {!chargesHeld && booking.securityDeposit != null
              && Math.abs(recomputedBreakdown.securityDeposit - booking.securityDeposit) > 0.005 && (
              <View style={styles.row}>
                <Text style={styles.rowLabel}>Includes refundable deposit change</Text>
                <Text style={styles.rowValue}>
                  {formatCurrency(booking.securityDeposit, activeCurrency)} → {formatCurrency(recomputedBreakdown.securityDeposit, activeCurrency)}
                </Text>
              </View>
            )}

            <View style={styles.divider} />

            <View style={styles.row}>
              <Text style={styles.totalLabel}>
                {difference > 0 ? 'Amount Due' : difference < 0 ? 'Difference (Credit)' : 'Amount Due'}
              </Text>
              <Text style={styles.totalValue}>{formatCurrency(Math.abs(difference), activeCurrency)}</Text>
            </View>

            {difference <= 0 && (
              <Text style={styles.noPaymentNote}>
                {chargesHeld
                  ? 'Your trip has already started, so shortening it does not change what you paid. Unused days are not refunded or credited (Terms of Service, section 5.2).'
                  : difference < 0
                    ? 'This change lowers your total. No additional payment is required - please contact support about a refund for the difference.'
                    : 'No additional payment is required for this change.'}
              </Text>
            )}

            {isProcessingPayment && (
              <View style={styles.processingBox}>
                <ActivityIndicator size="small" color={colors.teal} />
                <Text style={styles.processingText}>Processing payment...</Text>
              </View>
            )}

            {!!paymentError && (
              <View style={styles.errorBox}>
                <Ionicons name="alert-circle-outline" size={16} color={colors.error} />
                <Text style={styles.errorText}>{paymentError}</Text>
              </View>
            )}
          </View>
        </>
      )}

      {mode === 'view' && (
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>WopeCare Protection</Text>
          {booking.wopeCare?.plan && booking.wopeCare.plan !== 'none' ? (
            <>
              <View style={styles.row}>
                <View style={styles.wopeCareTitleRow}>
                  <Ionicons name="shield-checkmark" size={16} color={colors.success} />
                  <Text style={styles.rowLabel}>{WOPECARE_PLANS[booking.wopeCare.plan]?.name ?? 'WopeCare'}</Text>
                </View>
                <Text style={styles.rowValue}>{formatCurrency(booking.wopeCare.totalCost, activeCurrency)}</Text>
              </View>
              <View style={styles.row}>
                <Text style={styles.rowLabel}>Coverage</Text>
                <Text style={styles.rowValue}>Up to {formatCurrency(booking.wopeCare.coverage, activeCurrency)}</Text>
              </View>
              <View style={[styles.row, styles.rowLast]}>
                <Text style={styles.rowLabel}>Daily Rate</Text>
                <Text style={styles.rowValue}>{formatCurrency(booking.wopeCare.dailyRate, activeCurrency)}/day</Text>
              </View>
            </>
          ) : (
            <View style={[styles.row, styles.rowLast]}>
              <View style={styles.wopeCareTitleRow}>
                <Ionicons name="warning" size={16} color={colors.warning} />
                <Text style={styles.rowLabel}>No WopeCare Protection</Text>
              </View>
            </View>
          )}
        </View>
      )}

      {mode === 'view' && (booking.addons ?? []).length > 0 && (
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Travel Add-ons</Text>
          {booking.addons.map((a, i) => {
            const def = (car?.regionalAddons ?? []).find((d) => d.name === a.name);
            return (
              <View key={a.name} style={[styles.row, i === booking.addons.length - 1 && styles.rowLast]}>
                <Text style={styles.rowLabel}>{a.name}</Text>
                <Text style={styles.rowValue}>{def?.type === 'per_day' ? `${a.days} ${a.days === 1 ? 'day' : 'days'}` : 'Included'}</Text>
              </View>
            );
          })}
        </View>
      )}

      {mode === 'view' && canChooseDriver && (
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Driver</Text>
          {booking.withDriver?.selected ? (
            <View style={[styles.row, styles.rowLast]}>
              <View style={styles.wopeCareTitleRow}>
                <Ionicons name="person" size={16} color={colors.success} />
                <Text style={styles.rowLabel}>
                  WopeCar Driver{booking.withDriver.days != null && booking.billableDays != null && booking.withDriver.days < booking.billableDays ? ` (${booking.withDriver.days} of ${booking.billableDays} days)` : ''}
                </Text>
              </View>
              <Text style={styles.rowValue}>{formatCurrency(booking.withDriver.totalCost, activeCurrency)}</Text>
            </View>
          ) : (
            <View style={[styles.row, styles.rowLast]}>
              <Text style={styles.rowLabel}>Self-drive (no driver)</Text>
            </View>
          )}
        </View>
      )}

      {mode === 'view' && (
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Payment</Text>
          {booking.longTripDiscountAmount > 0 && (
            <View style={styles.row}>
              <Text style={[styles.rowLabel, styles.discountLabel]}>
                {booking.longTripDiscount ? lengthOfStayLabel(booking.longTripDiscount) : 'Long-trip discount'}
                {booking.longTripDiscountAddons > 0 ? ' on rental + travel add-ons' : ''}
              </Text>
              <Text style={[styles.rowValue, styles.discountValue]}>-{formatCurrency(booking.longTripDiscountAmount, activeCurrency)}</Text>
            </View>
          )}
          <View style={styles.row}>
            <Text style={styles.rowLabel}>Total Paid</Text>
            <Text style={styles.totalValue}>{formatCurrency(booking.totalCost, activeCurrency)}</Text>
          </View>
          {!!booking.paystackReference && (
            <View style={styles.row}>
              <Text style={styles.rowLabel}>Reference</Text>
              <Text style={styles.rowValue}>{booking.paystackReference}</Text>
            </View>
          )}
          <View style={styles.row}>
            <Text style={styles.rowLabel}>Booked On</Text>
            <Text style={styles.rowValue}>{formatDate(booking.createdAt)}</Text>
          </View>
        </View>
      )}

      {mode === 'view' && booking.status === 'Completed' && myReview !== undefined && (
        <View style={styles.actions}>
          <TouchableOpacity
            style={styles.primaryButton}
            onPress={() => router.push({ pathname: '/review/[bookingId]', params: { bookingId: booking.id } })}
          >
            <Text style={styles.primaryButtonText}>{myReview ? 'Edit Your Review' : 'Rate Your Trip'}</Text>
          </TouchableOpacity>
        </View>
      )}

      {canModify && (
        <View style={styles.actions}>
          {mode === 'editing' && (
            <>
              <TouchableOpacity style={styles.secondaryButton} onPress={() => setMode('view')}>
                <Text style={styles.secondaryButtonText}>Discard Changes</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.primaryButton, !isEditValid && styles.primaryButtonDisabled]}
                onPress={() => setMode('reviewing')}
                disabled={!isEditValid}
              >
                <Text style={styles.primaryButtonText}>Review Changes</Text>
              </TouchableOpacity>
            </>
          )}

          {mode === 'reviewing' && (
            <>
              <TouchableOpacity
                style={styles.secondaryButton}
                onPress={() => setMode('editing')}
                disabled={isProcessingPayment}
              >
                <Text style={styles.secondaryButtonText}>Back to Edit</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.primaryButton}
                onPress={difference > 0 ? handlePayDifference : handleConfirmNoPayment}
                disabled={isProcessingPayment}
              >
                {isProcessingPayment ? (
                  <ActivityIndicator color={colors.white} size="small" />
                ) : (
                  <Text style={styles.primaryButtonText}>
                    {difference > 0 ? `Pay ${formatCurrency(difference, activeCurrency)}` : 'Confirm Changes'}
                  </Text>
                )}
              </TouchableOpacity>
            </>
          )}

          {mode === 'view' && (
            <>
              {/* cancel-booking (the Edge Function this button calls) only
                  allows a renter to self-cancel a still-'pending' booking -
                  once confirmed, cancellation is admin-only (same rule as
                  everywhere else in this app). Showing this button for a
                  confirmed booking meant it always failed; "Message
                  Support" above is the real path once confirmed. */}
              {booking.status !== 'Confirmed' && (
                <TouchableOpacity style={styles.secondaryButton} onPress={() => setIsCancelModalVisible(true)}>
                  <Text style={styles.secondaryButtonTextDanger}>Cancel Booking</Text>
                </TouchableOpacity>
              )}
              <TouchableOpacity style={styles.primaryButton} onPress={startEditing}>
                <Text style={styles.primaryButtonText}>Modify Booking</Text>
              </TouchableOpacity>
            </>
          )}
        </View>
      )}

      <DateRangeModal
        visible={isDatePickerVisible}
        onClose={() => setIsDatePickerVisible(false)}
        startDate={editStart}
        endDate={editEnd}
        // The booked pickup date stays selectable even once it is in the past (a trip already under way, maybe from last month), so
        // the renter can keep it and only move the return date. Every other past day stays blocked.
        allowedDates={booking?.startDate ? [parseDateOnly(booking.startDate)] : undefined}
        preserveStartOnEdit
        carId={car?.id}
        basePrice={car?.pricePerDay}
        // Sundays follow the booking's current rule set: open with a WopeCar driver or on a chauffeur car, closed for self-drive.
        isDateBlocked={(day) => (car ? isSundayBlockedForCar(day, car, new Date()) : day.getDay() === 0)}
        onApply={(start, end) => {
          setEditStart(start);
          setEditEnd(end);
        }}
      />

      <ConfirmModal
        visible={isCancelModalVisible}
        title="Cancel Booking"
        message={booking && hasTripStarted(booking.startDate, booking.pickupTime)
          ? 'Are you sure you want to cancel this booking? Your trip has already started, so no refund applies for unused days (Terms of Service, section 5.2). This cannot be undone.'
          : 'Are you sure you want to cancel this booking? This cannot be undone.'}
        confirmLabel="Cancel Booking"
        cancelLabel="Keep Booking"
        destructive
        onConfirm={handleConfirmCancel}
        onCancel={() => setIsCancelModalVisible(false)}
      />

      <LocationSearchModal
        visible={isPickupModalVisible}
        onClose={() => setIsPickupModalVisible(false)}
        title={deliveryLocationLabel}
        onSelect={handlePickupLocationChange}
      />
      <LocationSearchModal
        visible={isReturnModalVisible}
        onClose={() => setIsReturnModalVisible(false)}
        title={returnLocationLabel}
        onSelect={setEditReturnLocation}
      />
    </ScrollView>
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
  content: {
    padding: 16,
    paddingBottom: 48,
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
  headerCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    backgroundColor: colors.surface,
    borderRadius: 14,
    padding: 14,
    marginBottom: 16,
    shadowColor: colors.shadow,
    shadowOpacity: 0.06,
    shadowRadius: 8,
    elevation: 3,
  },
  carImage: {
    width: 72,
    height: 72,
    borderRadius: 10,
  },
  imagePlaceholder: {
    backgroundColor: colors.highlight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  imagePlaceholderText: {
    fontSize: 28,
  },
  headerInfo: {
    flex: 1,
    gap: 8,
  },
  carName: {
    fontFamily: FONTS.bold,
    fontSize: 17,
    color: colors.textPrimary,
  },
  headerBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  statusBadge: {
    alignSelf: 'flex-start',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  statusText: {
    fontFamily: FONTS.semiBold,
    fontSize: 11,
  },
  messageButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: colors.highlight,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  messageButtonText: {
    fontFamily: FONTS.semiBold,
    fontSize: 11,
    color: colors.teal,
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: 14,
    padding: 16,
    marginBottom: 16,
    shadowColor: colors.shadow,
    shadowOpacity: 0.06,
    shadowRadius: 8,
    elevation: 3,
  },
  directionsPromptCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: colors.highlight,
    borderRadius: 14,
    padding: 14,
    marginBottom: 16,
  },
  directionsPromptTextWrap: {
    flex: 1,
  },
  directionsPromptTitle: {
    fontFamily: FONTS.semiBold,
    fontSize: 13,
    color: colors.textPrimary,
  },
  directionsPromptBody: {
    fontFamily: FONTS.regular,
    fontSize: 12,
    color: colors.textSubtle,
    marginTop: 1,
  },
  directionsPromptButton: {
    backgroundColor: colors.teal,
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  directionsPromptButtonText: {
    fontFamily: FONTS.semiBold,
    fontSize: 13,
    color: colors.white,
  },
  balanceCard: {
    backgroundColor: colors.warningBg ?? '#FFF3E0',
    borderRadius: 14,
    padding: 16,
    marginBottom: 16,
    alignItems: 'center',
  },
  balanceLabel: { fontFamily: FONTS.semiBold, fontSize: 13, color: '#975125' },
  balanceAmount: { fontFamily: FONTS.bold, fontSize: 26, color: colors.textPrimary, marginVertical: 4 },
  balanceNote: { fontFamily: FONTS.regular, fontSize: 12.5, color: colors.textSubtle, textAlign: 'center', marginBottom: 12, lineHeight: 18 },
  balanceButton: { backgroundColor: colors.teal, borderRadius: 12, paddingVertical: 12, paddingHorizontal: 28, minWidth: 160, alignItems: 'center' },
  balanceButtonText: { fontFamily: FONTS.semiBold, fontSize: 14, color: colors.white },
  sectionTitle: {
    fontFamily: FONTS.bold,
    fontSize: 15,
    color: colors.textPrimary,
    marginBottom: 12,
  },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 12,
    marginBottom: 12,
  },
  rowLabel: {
    fontFamily: FONTS.medium,
    fontSize: 13,
    color: colors.textSubtle,
    flexShrink: 1,
  },
  rowValue: {
    fontFamily: FONTS.semiBold,
    fontSize: 13,
    color: colors.textPrimary,
    flexShrink: 1,
    textAlign: 'right',
  },
  discountLabel: {
    color: colors.success,
    flexShrink: 1,
  },
  discountValue: {
    color: colors.success,
  },
  rowValueWithAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexShrink: 1,
    justifyContent: 'flex-end',
  },
  wopeCareTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 1,
  },
  directionsButton: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: colors.highlight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  totalValue: {
    fontFamily: FONTS.bold,
    fontSize: 16,
    color: colors.textPrimary,
  },
  totalLabel: {
    fontFamily: FONTS.bold,
    fontSize: 14,
    color: colors.textPrimary,
  },
  divider: {
    height: 1,
    backgroundColor: colors.border,
    marginBottom: 12,
  },
  modificationEntry: {
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    paddingBottom: 12,
    marginBottom: 12,
  },
  modificationEntryLast: {
    borderBottomWidth: 0,
    paddingBottom: 0,
    marginBottom: 0,
  },
  modificationDate: {
    fontFamily: FONTS.semiBold,
    fontSize: 11,
    color: colors.textSubtle,
    textTransform: 'uppercase',
    letterSpacing: 0.3,
    marginBottom: 10,
  },
  modificationOldValue: {
    fontFamily: FONTS.regular,
    fontSize: 12,
    color: colors.textSubtle,
    textDecorationLine: 'line-through',
    textAlign: 'right',
    marginBottom: 2,
  },
  noPaymentNote: {
    fontFamily: FONTS.regular,
    fontSize: 12,
    color: colors.textSubtle,
    lineHeight: 17,
    marginTop: 4,
  },
  processingBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: colors.highlight,
    borderRadius: 10,
    padding: 14,
    marginTop: 12,
  },
  processingText: {
    fontFamily: FONTS.medium,
    fontSize: 13,
    color: colors.textPrimary,
  },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: colors.errorBg,
    borderRadius: 10,
    padding: 14,
    marginTop: 12,
  },
  errorText: {
    flex: 1,
    fontFamily: FONTS.medium,
    fontSize: 13,
    color: colors.error,
  },
  field: {
    marginBottom: 18,
  },
  fieldLabel: {
    fontFamily: FONTS.semiBold,
    fontSize: 13,
    color: colors.textPrimary,
    marginBottom: 8,
  },
  dateButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.background,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderWidth: 1,
    borderColor: colors.border,
  },
  dateButtonText: {
    fontFamily: FONTS.medium,
    fontSize: 14,
    color: colors.textPrimary,
  },
  warningText: {
    fontFamily: FONTS.regular,
    fontSize: 12,
    color: colors.error,
    marginTop: 6,
  },
  slotGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  slot: {
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 8,
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.border,
  },
  slotActive: {
    backgroundColor: colors.teal,
    borderColor: colors.teal,
  },
  slotText: {
    fontFamily: FONTS.medium,
    fontSize: 13,
    color: colors.textMuted,
  },
  slotTextActive: {
    fontFamily: FONTS.semiBold,
    color: colors.white,
  },
  locationPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.background,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderWidth: 1,
    borderColor: colors.border,
  },
  locationPillText: {
    flex: 1,
    fontFamily: FONTS.regular,
    fontSize: 15,
    color: colors.textPrimary,
  },
  locationPillPlaceholder: {
    color: colors.textSubtle,
  },
  checkboxRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 18,
  },
  checkbox: {
    width: 20,
    height: 20,
    borderRadius: 5,
    borderWidth: 1.5,
    borderColor: colors.disabled,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkboxChecked: {
    backgroundColor: colors.teal,
    borderColor: colors.teal,
  },
  checkboxLabel: {
    fontFamily: FONTS.regular,
    fontSize: 13,
    color: colors.textPrimary,
  },
  addonExistingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 18,
  },
  addonExistingSubtext: {
    fontFamily: FONTS.regular,
    fontSize: 11.5,
    color: colors.textSubtle,
    marginTop: 2,
  },
  addonRemoveText: {
    fontFamily: FONTS.medium || FONTS.regular,
    fontSize: 12.5,
    color: colors.error,
  },
  promoInputRow: {
    flexDirection: 'row',
    gap: 10,
  },
  promoInput: {
    flex: 1,
    fontFamily: FONTS.regular,
    fontSize: 14,
    color: colors.textPrimary,
    backgroundColor: colors.surface,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  promoApplyButton: {
    paddingHorizontal: 20,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.teal,
  },
  promoApplyButtonDisabled: {
    opacity: 0.5,
  },
  promoApplyButtonText: {
    fontFamily: FONTS.semiBold,
    fontSize: 14,
    color: colors.white,
  },
  promoAppliedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  promoAppliedInfo: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  promoAppliedText: {
    fontFamily: FONTS.semiBold,
    fontSize: 14,
    color: colors.success,
  },
  promoRemoveText: {
    fontFamily: FONTS.semiBold,
    fontSize: 13,
    color: colors.error,
  },
  promoErrorText: {
    fontFamily: FONTS.regular,
    fontSize: 12,
    color: colors.error,
    marginTop: 8,
  },
  recomputedBox: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.highlight,
    borderRadius: 10,
    padding: 14,
  },
  recomputedLabel: {
    fontFamily: FONTS.medium,
    fontSize: 13,
    color: colors.textPrimary,
  },
  recomputedValue: {
    fontFamily: FONTS.bold,
    fontSize: 16,
    color: colors.textPrimary,
  },
  actions: {
    flexDirection: 'row',
    gap: 12,
    marginTop: 4,
  },
  primaryButton: {
    flex: 1,
    backgroundColor: colors.teal,
    borderRadius: 12,
    paddingVertical: 15,
    alignItems: 'center',
  },
  primaryButtonDisabled: {
    backgroundColor: colors.disabled,
  },
  primaryButtonText: {
    fontFamily: FONTS.semiBold,
    color: colors.white,
    fontSize: 15,
  },
  secondaryButton: {
    flex: 1,
    borderRadius: 12,
    paddingVertical: 15,
    alignItems: 'center',
    borderWidth: 1.5,
    borderColor: colors.border,
  },
  secondaryButtonText: {
    fontFamily: FONTS.semiBold,
    color: colors.textMuted,
    fontSize: 15,
  },
  secondaryButtonTextDanger: {
    fontFamily: FONTS.semiBold,
    color: colors.error,
    fontSize: 15,
  },
  });
}
