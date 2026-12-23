import { useState, useEffect, useMemo, useRef } from 'react';
import { StyleSheet, Text, View, TouchableOpacity, ActivityIndicator, ScrollView, Animated } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { FONTS } from '../../constants/theme';
import { useAppTheme } from '../../contexts/ThemeContext';
import { useAuth } from '../../contexts/AuthContext';
import { getMinBookingDays, calculateRentalPricing, applyDriverMode, formatCurrency, formatDayPrice, useWithDriverFeePerDay } from '../../constants/pricing';
import { useCurrency } from '../../contexts/CurrencyContext';
import { fetchCarById, fetchCarAvailability } from '../../services/carsApi';
import { isSundayBlockedForCar, toISODate } from '../../services/vendorCalendar';
import { useCarDailyPrices } from '../../services/carPricingApi';
import { useCheckout } from '../../contexts/CheckoutContext';
import { SELF_DRIVE_SLOTS, CHAUFFEUR_PICKUP_SLOTS, CHAUFFEUR_RETURN_SLOTS } from '../../constants/bookingTimeSlots';
import CheckoutHeader from '../../components/CheckoutHeader';
import CheckoutFooterButton from '../../components/CheckoutFooterButton';
import ConfirmModal from '../../components/ConfirmModal';
import OptionPickerModal from '../../components/OptionPickerModal';
import LocationSearchModal from '../../components/LocationSearchModal';
import { logCheckoutStep, logStartCheckout } from '../../services/analytics';

const WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const SHORT_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// e.g. "Mon 17 Aug" - used by the 24hr rental note below, distinct from
// the calendar grid's 2-letter WEEKDAYS and the month-nav's full MONTH_NAMES.
function formatShortDate(date) {
  return `${SHORT_WEEKDAYS[date.getDay()]} ${date.getDate()} ${SHORT_MONTHS[date.getMonth()]}`;
}

function stripTime(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function isSameDay(a, b) {
  return !!a && !!b &&
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
}

function buildMonthGrid(viewMonth) {
  const year = viewMonth.getFullYear();
  const month = viewMonth.getMonth();
  const firstDay = new Date(year, month, 1);
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const startWeekday = firstDay.getDay();

  const cells = [];
  for (let i = 0; i < startWeekday; i++) cells.push(null);
  for (let day = 1; day <= daysInMonth; day++) cells.push(new Date(year, month, day));
  return cells;
}

/**
 * Explains the 24hr rental cycle (self-drive only - chauffeur bookings are
 * calculated per day, not per 24hr, so callers gate this out for those).
 * Mounts fresh each time the calendar goes from a partial to a full date
 * range (the parent's `{tempStart && tempEnd && <RentalHoursNote .../>}`
 * conditional unmounts it otherwise), so a plain mount-time fade-in via
 * Animated.timing covers "animate in when dates are selected" without
 * needing to track selection state changes itself.
 */
function RentalHoursNote({ days, startDate, pickupTime, styles, colors }) {
  const opacity = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    Animated.timing(opacity, {
      toValue: 1,
      duration: 250,
      useNativeDriver: true,
    }).start();
  }, []);

  const dayWord = days === 1 ? 'day' : 'days';

  // The cycle boundary is anchored to the actual selected pickup time, not
  // a hardcoded example - "return by the SAME time of day, N days later"
  // is the real rule (see calculateRentalPricing's 24h cycle), and only
  // matches tempEnd when the user's chosen return time equals pickup time.
  // Before a pickup time is picked yet, fall back to generic wording
  // instead of showing a made-up clock time.
  let body;
  if (pickupTime) {
    const boundaryDate = new Date(startDate);
    boundaryDate.setDate(boundaryDate.getDate() + days);
    body = `You've selected ${days} ${dayWord}. With a 24-hour rental, if you pick up at ${pickupTime} on ${formatShortDate(startDate)}, your car must be returned by ${pickupTime} on ${formatShortDate(boundaryDate)} to use your full ${days} ${dayWord}.`;
  } else {
    body = `You've selected ${days} ${dayWord}. With a 24-hour rental, return your car at the same time of day as pickup, ${days} ${dayWord} later, to use your full ${days} ${dayWord}.`;
  }

  return (
    <Animated.View style={[styles.hoursNoteCard, { opacity }]}>
      <Ionicons name="information-circle-outline" size={20} color={colors.teal} style={styles.hoursNoteIcon} />
      <View style={styles.hoursNoteTextWrap}>
        <Text style={styles.hoursNoteTitle}>How your rental days work</Text>
        <Text style={styles.hoursNoteBody}>{body}</Text>
        <Text style={styles.hoursNoteFootnote}>Returning late may incur additional charges.</Text>
      </View>
    </Animated.View>
  );
}

/**
 * Chauffeur-only cars have Sundays open (unlike self-drive/mixed, which stay
 * blocked every Sunday - see isSundayBlockedForCar), but a Sunday pickup
 * still needs 24h notice, so this explains that the moment a Sunday is
 * chosen as pickup, before the return date is even picked - same mount-time
 * fade-in as RentalHoursNote, for the same reason (the parent's
 * conditional remounts it fresh each time it becomes eligible to show).
 */
function SundayChauffeurNote({ styles, colors }) {
  const opacity = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    Animated.timing(opacity, {
      toValue: 1,
      duration: 250,
      useNativeDriver: true,
    }).start();
  }, []);

  return (
    <Animated.View style={[styles.hoursNoteCard, { opacity }]}>
      <Ionicons name="information-circle-outline" size={20} color={colors.teal} style={styles.hoursNoteIcon} />
      <View style={styles.hoursNoteTextWrap}>
        <Text style={styles.sundayNoteText}>Sunday bookings require at least 24 hours notice.</Text>
        <Text style={styles.sundayNoteText}>Same-day Sunday pickups are not available.</Text>
      </View>
    </Animated.View>
  );
}

// Compact "Select time" dropdown pill - replaces the old full slot-grid
// (11+ buttons per field) now that time selection shares a screen with the
// calendar and location fields; opens the same OptionPickerModal bottom
// sheet already used elsewhere (e.g. account.js's ID Type picker) rather
// than introducing a new picker pattern.
function TimeField({ label, value, onPress, error, styles, colors }) {
  return (
    <View style={styles.timeField}>
      <Text style={styles.label}>{label}</Text>
      <TouchableOpacity style={[styles.timePill, error && styles.fieldError]} onPress={onPress}>
        <Text style={[styles.timePillText, !value && styles.timePillPlaceholder]}>
          {value || 'Select time'}
        </Text>
        <Ionicons name="chevron-down" size={16} color={colors.textSubtle} />
      </TouchableOpacity>
    </View>
  );
}

export default function CheckoutDatesScreen() {
  const { carId } = useLocalSearchParams();
  const router = useRouter();
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { user } = useAuth();
  const { draft, updateDraft, startCheckout } = useCheckout();

  // Reached directly after a login redirect (cart.js only calls
  // startCheckout() on the already-logged-in path), so make sure the draft
  // is reset for this car rather than carrying over a stale one.
  useEffect(() => {
    if (draft.carId !== String(carId)) {
      startCheckout(carId);
    }
  }, [carId]);

  // Screen views are logged automatically (ScreenViewTracker in app/_layout.js); this marks the checkout funnel step.
  useEffect(() => {
    logCheckoutStep({ step: 1, stepName: 'dates', carId });
  }, [carId]);

  // The car as fetched; `car` below is the same car viewed through the driver choice. A self-drive car booked WITH a driver is ruled like a
  // chauffeur booking (see applyDriverMode), so everything on this screen that reads car.drivenBy - time windows, Sundays, minimum days,
  // labels, 12-hour counting - follows the toggle automatically.
  const [carData, setCarData] = useState(null);
  const [bookedRanges, setBookedRanges] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(null);
  const [showSundayNotice, setShowSundayNotice] = useState(false);
  // Self-drive under the 3-day minimum no longer blocks Continue outright -
  // this notice explains the alternative (force a driver on the next
  // screen, which has no such minimum) and lets the user proceed straight
  // from it. Chauffeur (or anything else under its own minimum) still
  // blocks via the generic missing-fields path below - a chauffeur booking
  // already comes with a driver, so there's no equivalent workaround.
  const [showSelfDriveMinNotice, setShowSelfDriveMinNotice] = useState(false);
  // Set on the first Continue tap that finds something missing - from then
  // on, every still-empty required field gets a red border live as the
  // user fixes them (each field's own error style is just `showFieldErrors
  // && <that field is still empty>`, recomputed every render), and stays
  // set for the rest of this screen's life so a field fixed then emptied
  // again still gets flagged. Continue itself is never disabled/greyed out
  // any more - tapping it with something missing shows what's missing
  // instead of just doing nothing.
  const [showFieldErrors, setShowFieldErrors] = useState(false);
  const [missingFieldsMessage, setMissingFieldsMessage] = useState('');

  const today = stripTime(new Date());
  const [viewMonth, setViewMonth] = useState(today);
  const draftMatchesCar = draft.carId === String(carId);
  const withDriver = draftMatchesCar && !!draft.withDriver;
  const car = useMemo(() => applyDriverMode(carData, withDriver), [carData, withDriver]);
  const { activeCurrency } = useCurrency();
  const driverFeePerDay = useWithDriverFeePerDay();
  // Switching the driver changes the rules (billing cycle, minimum, time windows, Sundays), so a date/time already picked under the other
  // rules is cleared - after a confirmation if something was picked.
  const [pendingDriverChoice, setPendingDriverChoice] = useState(null);
  const [tempStart, setTempStart] = useState(draftMatchesCar && draft.startDate ? new Date(draft.startDate) : null);
  const [tempEnd, setTempEnd] = useState(draftMatchesCar && draft.endDate ? new Date(draft.endDate) : null);

  // Time & location - same fields/behavior as the old checkout/details.js,
  // just living on this screen now instead of a separate step.
  const [pickupTime, setPickupTime] = useState(draft.pickupTime);
  const [returnTime, setReturnTime] = useState(draft.returnTime);
  // Falls back to the user's saved preferred pickup location (a profile
  // field that previously had no real behavior anywhere in the app) when
  // checkout hasn't collected one yet.
  const [pickupLocation, setPickupLocation] = useState(draft.pickupLocation || user?.preferredPickupLocation || '');
  const [returnLocation, setReturnLocation] = useState(draft.returnLocation);
  const [sameAsPickup, setSameAsPickup] = useState(
    !!draft.pickupLocation && draft.pickupLocation === draft.returnLocation
  );
  const [isPickupTimeModalVisible, setIsPickupTimeModalVisible] = useState(false);
  const [isReturnTimeModalVisible, setIsReturnTimeModalVisible] = useState(false);
  const [isPickupLocationModalVisible, setIsPickupLocationModalVisible] = useState(false);
  const [isReturnLocationModalVisible, setIsReturnLocationModalVisible] = useState(false);

  // The plain native scroll indicator turned out too subtle to notice in
  // practice (it's thin, and fades out ~1s after the finger lifts, same on
  // both platforms) - this is the longest screen in the checkout flow now
  // that dates/time/location all live on it, and it's easy to land here,
  // see the calendar fill the viewport, and not realize there's more below.
  // A bouncing "scroll for more" chevron is a much harder-to-miss cue, and
  // it disappears on its own once there's nothing left to scroll to.
  // Three plain numbers (not a single derived boolean in state) so the
  // "is there more below" check stays correct as content height changes on
  // its own too - e.g. the Sunday/24hr notice cards mounting in after a
  // date range is picked, with no scroll event involved at all.
  const [scrollLayoutHeight, setScrollLayoutHeight] = useState(0);
  const [scrollContentHeight, setScrollContentHeight] = useState(0);
  const [scrollOffsetY, setScrollOffsetY] = useState(0);
  const hasMoreBelow = scrollContentHeight - (scrollOffsetY + scrollLayoutHeight) > 24;
  const scrollHintBounce = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(scrollHintBounce, { toValue: 8, duration: 550, useNativeDriver: true }),
        Animated.timing(scrollHintBounce, { toValue: 0, duration: 550, useNativeDriver: true }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [scrollHintBounce]);

  const handlePickupLocationChange = (text) => {
    setPickupLocation(text);
    if (sameAsPickup) setReturnLocation(text);
  };

  const toggleSameAsPickup = () => {
    const next = !sameAsPickup;
    setSameAsPickup(next);
    if (next) setReturnLocation(pickupLocation);
  };

  useEffect(() => {
    setIsLoading(true);
    setError(null);
    Promise.all([
      fetchCarById(carId),
      // Availability is a "nice to have" for blocking out booked dates - if
      // it fails, still let the user pick dates rather than blocking checkout.
      fetchCarAvailability(carId).catch(() => []),
    ])
      .then(([fetchedCar, availability]) => {
        setCarData(fetchedCar);
        setBookedRanges(availability);
      })
      .catch(() => setError('Could not load this car. Please try again.'))
      .finally(() => setIsLoading(false));
  }, [carId]);

  // Each open day shows its own rate under the date (custom car_date_prices price, else the car's base rate), like the admin
  // Availability calendar - December's seasonal rates differ from the listed price, so the renter sees them before checkout.
  const dailyPrices = useCarDailyPrices(carId, toISODate(today));
  const basePrice = Number(carData?.pricePerDay) || 0;
  const hasSeasonalPrices = !!dailyPrices && Object.entries(dailyPrices).some(([, p]) => p !== basePrice);

  const isDayBooked = (day) => {
    return bookedRanges.some(range => day >= range.start && day <= range.end);
  };

  const handleDayPress = (day) => {
    if (day < today || isDayBooked(day) || isSundayBlockedForCar(day, car, today)) return;
    if (!tempStart || (tempStart && tempEnd)) {
      setTempStart(day);
      setTempEnd(null);
    } else if (day < tempStart) {
      setTempStart(day);
      setTempEnd(null);
    } else {
      // Don't allow a range that jumps over a booked date.
      const spansBooked = bookedRanges.some(range =>
        range.start <= day && range.end >= tempStart
      );
      if (spansBooked) {
        setTempStart(day);
        setTempEnd(null);
        return;
      }
      setTempEnd(day);
    }
  };

  const canGoPrev =
    viewMonth.getFullYear() > today.getFullYear() ||
    (viewMonth.getFullYear() === today.getFullYear() && viewMonth.getMonth() > today.getMonth());

  const goToMonth = (offset) => {
    setViewMonth(new Date(viewMonth.getFullYear(), viewMonth.getMonth() + offset, 1));
  };

  const applyDriverChoice = (next) => {
    setTempStart(null);
    setTempEnd(null);
    setPickupTime('');
    setReturnTime('');
    updateDraft({ withDriver: next, withDriverDays: null, withDriverLocked: false, startDate: null, endDate: null, pickupTime: '', returnTime: '' });
  };

  const handleToggleDriver = () => {
    const next = !withDriver;
    const somethingPicked = !!tempStart || !!tempEnd || !!pickupTime || !!returnTime;
    if (somethingPicked) {
      setPendingDriverChoice(next);
      return;
    }
    applyDriverChoice(next);
  };

  // Shared by the normal Continue path and the self-drive-minimum notice's
  // own Continue button. forceWithDriver locks in the driver add-on on the
  // next screen (see contexts/CheckoutContext.js's withDriverLocked) -
  // false explicitly clears any lock left over from a previous, shorter
  // date selection on this same draft.
  const proceedToAddons = () => {
    updateDraft({
      startDate: tempStart.toISOString(),
      endDate: tempEnd.toISOString(),
      pickupTime,
      returnTime,
      pickupLocation,
      returnLocation,
      withDriver,
      withDriverDays: null,
      withDriverLocked: false,
    });
    // Rough default-rate estimate, not the final priced total - add-ons,
    // WopeCare, and discounts aren't chosen yet at this first checkout step.
    logStartCheckout({
      carId,
      carName: car.name,
      totalDays: selectedDays,
      estimatedCost: car.pricePerDay * selectedDays,
    });
    router.push({ pathname: '/checkout/addons', params: { carId } });
  };

  const handleContinue = () => {
    const missing = [];
    if (!tempStart || !tempEnd) missing.push('Select your pickup and return dates.');
    // Self-drive under the minimum is handled by its own notice below
    // instead of blocking here - only a non-self-drive car (chauffeur)
    // under its own minimum still counts as a blocking missing-field.
    const isChauffeurBooking = car.drivenBy === 'Chauffeur';
    if (tempStart && tempEnd && isBelowMinimum && isChauffeurBooking) {
      missing.push(`${car.drivenBy} bookings need at least ${minDays} ${minDays === 1 ? 'day' : 'days'} - you've selected ${selectedDays}.`);
    }
    if (!pickupTime) missing.push('Select a pickup time.');
    if (!returnTime) missing.push('Select a return time.');
    if (!pickupLocation.trim()) missing.push('Enter a vehicle delivery location.');
    if (!sameAsPickup && !returnLocation.trim()) missing.push('Enter a vehicle pickup location.');

    if (missing.length) {
      setShowFieldErrors(true);
      setMissingFieldsMessage(missing.join('\n'));
      return;
    }

    // Defense-in-depth against handleDayPress's own guard: the calendar
    // grid can't let someone tap an already-blocked Sunday, but a Sunday
    // picked as "tomorrow" stays selected if the app is left open across
    // midnight - reusing isSundayBlockedForCar with a fresh `new Date()`
    // (not the mount-time `today`) catches that instead of letting a
    // same-day Sunday chauffeur booking silently through.
    if (isSundayBlockedForCar(tempStart, car, new Date())) {
      setShowSundayNotice(true);
      return;
    }

    if (tempStart && tempEnd && isBelowMinimum && !isChauffeurBooking) {
      setShowSelfDriveMinNotice(true);
      return;
    }

    proceedToAddons();
  };

  if (isLoading) {
    return (
      <View style={styles.centerState}>
        <ActivityIndicator size="large" color={colors.teal} />
      </View>
    );
  }

  if (error || !car) {
    return (
      <View style={styles.centerState}>
        <Text style={styles.errorText}>{error ?? 'Car not found'}</Text>
      </View>
    );
  }

  const cells = buildMonthGrid(viewMonth);
  const minDays = getMinBookingDays(car.drivenBy);
  // Inclusive calendar-date count so picking the same day for pickup and
  // return reads as a 1-day booking rather than 0 - used only as a
  // provisional estimate before both times are picked (calculateRentalPricing
  // below needs pickupTime/returnTime to know the exact elapsed hours).
  const calendarDays = tempStart && tempEnd
    ? Math.round((tempEnd - tempStart) / (1000 * 60 * 60 * 24)) + 1
    : 0;
  // Real billable days, not just the calendar-date span, once both times
  // are known - a self-drive 24h cycle (see constants/pricing.js) means
  // picking the SAME time of day for pickup and return (e.g. 8:00 AM on
  // the 23rd to 8:00 AM on the 25th) bills exactly 2 days, not the 3
  // calendar dates spanned (23rd/24th/25th). Confirmed live as a real gap:
  // that exact selection showed "3 day rental selected" and never
  // triggered the self-drive minimum-days notice/forced driver, even
  // though only 2 billable days were actually being booked and paid for.
  const selectedDays = tempStart && tempEnd && pickupTime && returnTime
    ? calculateRentalPricing({
        startDate: tempStart,
        endDate: tempEnd,
        pickupTime,
        returnTime,
        drivenBy: car.drivenBy,
      }).billableDays
    : calendarDays;
  const isBelowMinimum = tempStart && tempEnd && selectedDays < minDays;
  const showHoursNote = tempStart && tempEnd && car.drivenBy !== 'Chauffeur';
  const showSundayChauffeurNote = car.drivenBy === 'Chauffeur' && tempStart?.getDay() === 0;

  const isChauffeur = car.drivenBy === 'Chauffeur';
  const pickupSlots = isChauffeur ? CHAUFFEUR_PICKUP_SLOTS : SELF_DRIVE_SLOTS;
  const returnSlots = isChauffeur ? CHAUFFEUR_RETURN_SLOTS : SELF_DRIVE_SLOTS;

  // Self-drive delivers/collects the VEHICLE (WopeCar drops the car off,
  // then picks it back up) - chauffeur instead picks up and drops off the
  // RENTER themselves, so the same two fields need different wording per
  // car type rather than one generic label.
  const deliveryLocationLabel = isChauffeur ? 'Pickup Location' : 'Vehicle Delivery Location';
  const returnLocationLabel = isChauffeur ? 'Drop off Location' : 'Vehicle Pickup Location';
  const deliveryLocationPlaceholder = isChauffeur ? 'Search for a pickup location...' : 'Search for a vehicle delivery location...';
  const returnLocationPlaceholder = isChauffeur ? 'Search for a drop off location...' : 'Search for a vehicle pickup location...';

  const showMissingDatesError = showFieldErrors && (!tempStart || !tempEnd);

  return (
    <View style={styles.container}>
      <CheckoutHeader title="Dates, Time & Location" step={1} />

      {/* Indicator left on too (unlike every other checkout screen's
          ScrollView) as a small extra signal for anyone who does notice it -
          the real cue is the bouncing chevron rendered below, driven by
          these same onScroll/onLayout/onContentSizeChange handlers. */}
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator
        scrollEventThrottle={16}
        onLayout={(e) => setScrollLayoutHeight(e.nativeEvent.layout.height)}
        onContentSizeChange={(w, h) => setScrollContentHeight(h)}
        onScroll={(e) => setScrollOffsetY(e.nativeEvent.contentOffset.y)}
      >
        <Text style={styles.carName}>{car.name}</Text>
        <Text style={styles.carSubtitle}>Choose your pickup and return dates, times and location</Text>

        {/* Driver first: choosing a WopeCar driver puts the whole booking under chauffeur rules (12-hour billing, 1-day minimum, no delivery
            fee, GHS 500 flat deposit, chauffeur time windows and Sundays), so it is decided before any date or time. Self-drive cars only -
            a chauffeur car already comes with a driver. */}
        {carData?.drivenBy === 'Self-drive' && (
          <TouchableOpacity style={[styles.driverCard, withDriver && styles.driverCardActive]} onPress={handleToggleDriver} activeOpacity={0.8}>
            <View style={[styles.checkbox, withDriver && styles.checkboxChecked]}>
              {withDriver && <Ionicons name="checkmark" size={14} color={colors.white} />}
            </View>
            <View style={styles.driverTextWrap}>
              <Text style={styles.driverTitle}>Add a WopeCar driver</Text>
              <Text style={styles.driverDesc}>
                {withDriver
                  ? 'Driver included: one 12-hour shift a day, no delivery fee, GHS 500 flat security deposit, from 1 day.'
                  : `Prefer not to drive? Add a driver for +${formatCurrency(driverFeePerDay, activeCurrency)}/day. Without one, self-drive needs ${getMinBookingDays('Self-drive')} days or more.`}
              </Text>
            </View>
            <Text style={styles.driverPrice}>+{formatCurrency(driverFeePerDay, activeCurrency)}/day</Text>
          </TouchableOpacity>
        )}

        <View style={styles.legendRow}>
          <View style={styles.legendItem}>
            <View style={[styles.legendDot, { backgroundColor: colors.teal }]} />
            <Text style={styles.legendText}>Selected</Text>
          </View>
          <View style={styles.legendItem}>
            <View style={[styles.legendDot, { backgroundColor: '#FFCDD2' }]} />
            <Text style={styles.legendText}>Unavailable</Text>
          </View>
        </View>

        <View style={styles.monthNav}>
          <TouchableOpacity onPress={() => goToMonth(-1)} disabled={!canGoPrev} hitSlop={10}>
            <Ionicons name="chevron-back" size={22} color={canGoPrev ? colors.textPrimary : colors.disabled} />
          </TouchableOpacity>
          <Text style={styles.monthLabel}>
            {MONTH_NAMES[viewMonth.getMonth()]} {viewMonth.getFullYear()}
          </Text>
          <TouchableOpacity onPress={() => goToMonth(1)} hitSlop={10}>
            <Ionicons name="chevron-forward" size={22} color={colors.textPrimary} />
          </TouchableOpacity>
        </View>

        <View style={styles.weekdayRow}>
          {WEEKDAYS.map((w) => (
            <Text key={w} style={styles.weekdayText}>{w}</Text>
          ))}
        </View>

        <View style={styles.grid}>
          {cells.map((day, index) => {
            if (!day) return <View key={`empty-${index}`} style={styles.dayCell} />;

            const isPast = day < today;
            const isBooked = isDayBooked(day);
            const isSunday = isSundayBlockedForCar(day, car, today);
            const isDisabled = isPast || isBooked || isSunday;
            const isStart = isSameDay(day, tempStart);
            const isEnd = isSameDay(day, tempEnd);
            const isInRange = tempStart && tempEnd && day > tempStart && day < tempEnd;
            const isToday = isSameDay(day, today);
            const custom = dailyPrices?.[toISODate(day)];
            const dayPrice = dailyPrices && !isDisabled && basePrice > 0 ? (custom ?? basePrice) : null;
            const isSpecialRate = dayPrice != null && dayPrice !== basePrice;

            return (
              <TouchableOpacity
                key={day.toISOString()}
                style={[dailyPrices ? styles.dayCellPriced : styles.dayCell, isInRange && styles.dayCellInRange]}
                onPress={() => handleDayPress(day)}
                disabled={isDisabled}
              >
                <View style={[
                  styles.dayCircle,
                  isBooked && styles.dayCircleBooked,
                  (isStart || isEnd) && styles.dayCircleSelected,
                  isToday && !isStart && !isEnd && styles.dayCircleToday,
                ]}>
                  <Text style={[
                    styles.dayText,
                    (isPast || isSunday) && styles.dayTextPast,
                    isBooked && styles.dayTextBooked,
                    (isStart || isEnd) && styles.dayTextSelected,
                  ]}>
                    {day.getDate()}
                  </Text>
                </View>
                {dailyPrices && (
                  <Text style={[styles.dayPrice, isSpecialRate && styles.dayPriceSpecial]} numberOfLines={1}>
                    {dayPrice != null ? formatDayPrice(dayPrice, activeCurrency) : ' '}
                  </Text>
                )}
              </TouchableOpacity>
            );
          })}
        </View>

        {dailyPrices && basePrice > 0 && (
          <Text style={styles.priceCaption}>
            Daily rates in {activeCurrency?.symbol ?? 'GH₵'}
            {hasSeasonalPrices ? ' · orange = seasonal rate' : ''}
          </Text>
        )}

        {tempStart && tempEnd && (
          <View style={[styles.summaryBox, isBelowMinimum && styles.summaryBoxWarning]}>
            <Ionicons
              name={isBelowMinimum ? 'alert-circle-outline' : 'calendar-outline'}
              size={18}
              color={isBelowMinimum ? colors.error : colors.teal}
            />
            <Text style={[styles.summaryText, isBelowMinimum && styles.summaryTextWarning]}>
              {isBelowMinimum
                ? (isChauffeur
                    ? `${car.drivenBy} bookings need at least ${minDays} ${minDays === 1 ? 'day' : 'days'} - you've selected ${selectedDays}.`
                    : `Self-drive needs at least ${minDays} days - add a driver for a shorter trip.`)
                : `${selectedDays} day rental selected`}
            </Text>
          </View>
        )}

        {showMissingDatesError && (
          <View style={[styles.summaryBox, styles.summaryBoxWarning]}>
            <Ionicons name="alert-circle-outline" size={18} color={colors.error} />
            <Text style={[styles.summaryText, styles.summaryTextWarning]}>
              Select your pickup and return dates.
            </Text>
          </View>
        )}

        <View style={styles.timeRow}>
          <TimeField
            label="Pickup Time"
            value={pickupTime}
            onPress={() => setIsPickupTimeModalVisible(true)}
            error={showFieldErrors && !pickupTime}
            styles={styles}
            colors={colors}
          />
          <TimeField
            label="Return Time"
            value={returnTime}
            onPress={() => setIsReturnTimeModalVisible(true)}
            error={showFieldErrors && !returnTime}
            styles={styles}
            colors={colors}
          />
        </View>

        <View style={styles.field}>
          <Text style={styles.label}>{deliveryLocationLabel}</Text>
          <TouchableOpacity
            style={[styles.locationPill, showFieldErrors && !pickupLocation.trim() && styles.fieldError]}
            onPress={() => setIsPickupLocationModalVisible(true)}
          >
            <Ionicons name="location-outline" size={18} color={colors.teal} />
            <Text style={[styles.locationPillText, !pickupLocation && styles.locationPillPlaceholder]} numberOfLines={1}>
              {pickupLocation || deliveryLocationPlaceholder}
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
            <Text style={styles.label}>{returnLocationLabel}</Text>
            <TouchableOpacity
              style={[styles.locationPill, showFieldErrors && !returnLocation.trim() && styles.fieldError]}
              onPress={() => setIsReturnLocationModalVisible(true)}
            >
              <Ionicons name="location-outline" size={18} color={colors.teal} />
              <Text style={[styles.locationPillText, !returnLocation && styles.locationPillPlaceholder]} numberOfLines={1}>
                {returnLocation || returnLocationPlaceholder}
              </Text>
            </TouchableOpacity>
          </View>
        )}

        {showHoursNote && (
          <RentalHoursNote days={selectedDays} startDate={tempStart} pickupTime={pickupTime} styles={styles} colors={colors} />
        )}

        {showSundayChauffeurNote && (
          <SundayChauffeurNote styles={styles} colors={colors} />
        )}
      </ScrollView>

      {hasMoreBelow && (
        <View style={styles.scrollHintWrap} pointerEvents="none">
          <Animated.View style={[styles.scrollHintBubble, { transform: [{ translateY: scrollHintBounce }] }]}>
            <Ionicons name="chevron-down" size={18} color={colors.white} />
          </Animated.View>
        </View>
      )}

      <CheckoutFooterButton
        label="Continue"
        onPress={handleContinue}
      />

      <ConfirmModal
        visible={pendingDriverChoice !== null}
        title={pendingDriverChoice ? 'Add a driver?' : 'Remove the driver?'}
        message={pendingDriverChoice
          ? 'A driver changes how the booking is counted and priced (12-hour shift days, flat deposit, no delivery fee), so your dates and times will be cleared - please pick them again.'
          : `Without a driver the self-drive rules apply (24-hour days, ${getMinBookingDays('Self-drive')}-day minimum, delivery fee, self-drive hours), so your dates and times will be cleared - please pick them again.`}
        confirmLabel={pendingDriverChoice ? 'Add Driver' : 'Remove Driver'}
        cancelLabel="Keep as is"
        onConfirm={() => {
          const next = pendingDriverChoice;
          setPendingDriverChoice(null);
          applyDriverChoice(next);
        }}
        onCancel={() => setPendingDriverChoice(null)}
      />

      <ConfirmModal
        visible={showSundayNotice}
        title="Sunday Booking Notice"
        message={'Sunday chauffeur bookings require at least 24 hours advance notice.\n\nPlease select a different pickup date or book for a future Sunday.'}
        confirmLabel="OK — Change Dates"
        cancelLabel={null}
        onConfirm={() => setShowSundayNotice(false)}
        onCancel={() => setShowSundayNotice(false)}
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

      <ConfirmModal
        visible={showSelfDriveMinNotice}
        title="3-Day Minimum"
        message={`Self-drive needs at least ${minDays} days. For a shorter trip, add a WopeCar driver (+${formatCurrency(driverFeePerDay, activeCurrency)}/day) - the booking then follows our chauffeur rules, from 1 day.`}
        confirmLabel="Add a Driver"
        cancelLabel="Change Dates"
        onConfirm={() => {
          // "Add a driver" - the driver is chosen up front now, so this switches the booking to driver rules and lets the user re-pick.
          setShowSelfDriveMinNotice(false);
          applyDriverChoice(true);
        }}
        onCancel={() => setShowSelfDriveMinNotice(false)}
      />

      <OptionPickerModal
        visible={isPickupTimeModalVisible}
        title="Pickup Time"
        options={pickupSlots}
        value={pickupTime}
        onSelect={setPickupTime}
        onClose={() => setIsPickupTimeModalVisible(false)}
      />
      <OptionPickerModal
        visible={isReturnTimeModalVisible}
        title="Return Time"
        options={returnSlots}
        value={returnTime}
        onSelect={setReturnTime}
        onClose={() => setIsReturnTimeModalVisible(false)}
      />
      <LocationSearchModal
        visible={isPickupLocationModalVisible}
        onClose={() => setIsPickupLocationModalVisible(false)}
        title={deliveryLocationLabel}
        onSelect={handlePickupLocationChange}
      />
      <LocationSearchModal
        visible={isReturnLocationModalVisible}
        onClose={() => setIsReturnLocationModalVisible(false)}
        title={returnLocationLabel}
        onSelect={setReturnLocation}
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
  scrollContent: {
    padding: 20,
    paddingBottom: 40,
  },
  centerState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  errorText: {
    fontFamily: FONTS.regular,
    fontSize: 14,
    color: colors.textMuted,
    textAlign: 'center',
  },
  carName: {
    fontFamily: FONTS.bold,
    fontSize: 18,
    color: colors.textPrimary,
  },
  driverCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderWidth: 1,
    borderColor: colors.divider,
    borderRadius: 12,
    padding: 14,
    marginBottom: 16,
    backgroundColor: colors.background,
  },
  driverCardActive: {
    borderColor: colors.teal,
  },
  driverTextWrap: {
    flex: 1,
  },
  driverTitle: {
    fontFamily: FONTS.semiBold,
    fontSize: 14,
    color: colors.textPrimary,
  },
  driverDesc: {
    fontFamily: FONTS.regular,
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 2,
    lineHeight: 17,
  },
  driverPrice: {
    fontFamily: FONTS.semiBold,
    fontSize: 13,
    color: colors.teal,
  },
  carSubtitle: {
    fontFamily: FONTS.regular,
    fontSize: 13,
    color: colors.textSubtle,
    marginTop: 2,
    marginBottom: 16,
  },
  legendRow: {
    flexDirection: 'row',
    gap: 16,
    marginBottom: 16,
  },
  legendItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  legendDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  legendText: {
    fontFamily: FONTS.regular,
    fontSize: 12,
    color: colors.textMuted,
  },
  monthNav: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  monthLabel: {
    fontFamily: FONTS.semiBold,
    fontSize: 15,
    color: colors.textPrimary,
  },
  weekdayRow: {
    flexDirection: 'row',
    marginBottom: 4,
  },
  weekdayText: {
    flex: 1,
    textAlign: 'center',
    fontFamily: FONTS.medium,
    fontSize: 12,
    color: colors.textSubtle,
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  dayCell: {
    width: '14.28%',
    aspectRatio: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dayCellPriced: {
    width: '14.28%',
    height: 54,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dayPrice: {
    fontFamily: FONTS.medium,
    fontSize: 9.5,
    color: colors.textMuted,
    marginTop: 1,
  },
  dayPriceSpecial: {
    fontFamily: FONTS.semiBold,
    color: colors.orange,
  },
  priceCaption: {
    fontFamily: FONTS.regular,
    fontSize: 11,
    color: colors.textMuted,
    textAlign: 'center',
    marginTop: 6,
  },
  dayCellInRange: {
    backgroundColor: colors.highlight,
  },
  dayCircle: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dayCircleBooked: {
    backgroundColor: '#FFCDD2',
  },
  dayCircleSelected: {
    backgroundColor: colors.teal,
  },
  dayCircleToday: {
    borderWidth: 1,
    borderColor: colors.teal,
  },
  dayText: {
    fontFamily: FONTS.regular,
    fontSize: 14,
    color: colors.textPrimary,
  },
  dayTextPast: {
    color: colors.disabled,
  },
  dayTextBooked: {
    color: '#C62828',
  },
  dayTextSelected: {
    fontFamily: FONTS.semiBold,
    color: colors.white,
  },
  summaryBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.background,
    borderRadius: 10,
    padding: 12,
    // Tight on purpose - the calendar grid's own trailing empty cells in a
    // partially-filled last week already read as a gap on their own, so
    // this box needs to sit close behind the grid rather than adding more
    // space on top of it.
    marginTop: 6,
  },
  summaryBoxWarning: {
    backgroundColor: colors.errorBg,
  },
  summaryText: {
    fontFamily: FONTS.medium,
    fontSize: 13,
    color: colors.textPrimary,
  },
  summaryTextWarning: {
    color: colors.error,
    flex: 1,
  },
  timeRow: {
    flexDirection: 'row',
    gap: 12,
    marginTop: 22,
  },
  timeField: {
    flex: 1,
  },
  timePill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.background,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderWidth: 1,
    borderColor: colors.border,
  },
  timePillText: {
    fontFamily: FONTS.regular,
    fontSize: 14,
    color: colors.textPrimary,
  },
  timePillPlaceholder: {
    color: colors.textSubtle,
  },
  fieldError: {
    borderColor: colors.error,
    borderWidth: 1.5,
  },
  field: {
    marginTop: 22,
  },
  label: {
    fontFamily: FONTS.semiBold,
    fontSize: 14,
    color: colors.textPrimary,
    marginBottom: 10,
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
    marginTop: 22,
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
  hoursNoteCard: {
    flexDirection: 'row',
    backgroundColor: colors.highlight,
    borderLeftWidth: 3,
    borderLeftColor: colors.teal,
    borderRadius: 10,
    padding: 14,
    marginTop: 22,
  },
  hoursNoteIcon: {
    marginRight: 10,
    marginTop: 1,
  },
  hoursNoteTextWrap: {
    flex: 1,
  },
  hoursNoteTitle: {
    fontFamily: FONTS.semiBold,
    fontSize: 14,
    color: colors.textPrimary,
    marginBottom: 6,
  },
  hoursNoteBody: {
    fontFamily: FONTS.regular,
    fontSize: 13,
    lineHeight: 19,
    color: colors.textBody,
    marginBottom: 8,
  },
  hoursNoteFootnote: {
    fontFamily: FONTS.regular,
    fontSize: 12,
    color: colors.textMuted,
    marginBottom: 0,
  },
  sundayNoteText: {
    fontFamily: FONTS.regular,
    fontSize: 12,
    color: colors.textMuted,
    lineHeight: 17,
    marginBottom: 2,
  },
  // Floats just above CheckoutFooterButton's own footer (padding 20 top +
  // 28 bottom + ~50 button height ≈ 98) - not inside the ScrollView, so it
  // stays put regardless of scroll position instead of scrolling away with
  // the content it's meant to hint about.
  scrollHintWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 94,
    alignItems: 'center',
  },
  scrollHintBubble: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.teal,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: colors.shadow,
    shadowOpacity: 0.25,
    shadowRadius: 6,
    elevation: 4,
  },
  });
}
