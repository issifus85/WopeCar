import { useState, useEffect, useMemo, useRef } from 'react';
import { StyleSheet, Text, View, ActivityIndicator, ScrollView, TouchableOpacity, PixelRatio } from 'react-native';
import { Image } from 'expo-image';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { FONTS } from '../../constants/theme';
import { useAppTheme } from '../../contexts/ThemeContext';
import { useCurrency } from '../../contexts/CurrencyContext';
import {
  formatCurrency,
  calculateRentalPricing,
  calculateSecurityDeposit,
  calculateWithDriver,
  getSelfDriveDeliveryFee,
  getWithDriverFeePerDay,
  WOPECARE_PLANS,
  calculateWopeCareCost,
  calculateWopeCareDailyRate,  applyDriverMode, longTripAddonsDiscount } from '../../constants/pricing';
import { fetchCarById } from '../../services/carsApi';
import { getDatePriceMap } from '../../services/carPricingApi';
import { redeemPromoCode } from '../../services/promoApi';
import {
  createBooking,
  updateBooking as confirmSupabaseBooking,
  confirmBookingPayment,
  getBookingById,
  uploadBookingDocument,
  linkExistingBookingDocument,
  sendBookingConfirmationEmail,
  sendBookingRequestVendorEmail,
  createQuickbooksInvoice,
  recordQuickbooksPayment,
  createPendingInvoiceRow,
  createQuickbooksPendingInvoice,
  getPendingInvoiceQuickbooksRef,
} from '../../services/supabaseApi';
import { payWithPaystack } from '../../services/paystackCheckout';
import { useAuth } from '../../contexts/AuthContext';
import { isUsablePhone } from '../../utils/phone';
import { useCheckout } from '../../contexts/CheckoutContext';
import { useBookings } from '../../contexts/BookingsContext';
import { useCart } from '../../contexts/CartContext';
import { resizeImageUrl, CAR_PHOTO_BLURHASH } from '../../utils/imageUrl';

const CARD_IMAGE_SIZE = 64;
import { useInbox } from '../../contexts/InboxContext';
import CheckoutHeader from '../../components/CheckoutHeader';
import CheckoutFooterButton from '../../components/CheckoutFooterButton';
import ConfirmModal from '../../components/ConfirmModal';
import { logCheckoutStep, logBookingCompleted, logSaveToCart } from '../../services/analytics';
import { parseDateOnly } from '../../constants/dateUtils';

const SAVED_BOOKING_HOLD_MS = 24 * 60 * 60 * 1000;

function formatExpiry(date) {
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function toISODate(value) {
  const d = new Date(value);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function formatShortDate(value) {
  if (!value) return '';
  return parseDateOnly(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export default function CheckoutPaymentScreen() {
  const { carId, resumedBookingId } = useLocalSearchParams();
  const router = useRouter();
  const { colors } = useAppTheme();
  const { activeCurrency } = useCurrency();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { draft, updateDraft, resetCheckout } = useCheckout();
  const { addBooking } = useBookings();
  const { removeFromCart, saveBookingDraft, savedBookings, removeSavedBooking } = useCart();
  const { notifyBookingEvent } = useInbox();
  const { user, updateProfile } = useAuth();

  // Set when this screen was reached via Cart's "Complete Payment" (skips
  // straight here from checkout/(tabs)/cart.js, bypassing the other 5
  // steps) rather than the normal end of the checkout flow.
  const resumedBooking = resumedBookingId ? savedBookings.find(b => b.id === resumedBookingId) : null;

  // The car as fetched, viewed under the driver choice made on the first step (a self-drive car with a driver follows chauffeur rules).
  const [carData, setCarData] = useState(null);
  const car = useMemo(() => applyDriverMode(carData, !!draft.withDriver), [carData, draft.withDriver]);
  const [isLoading, setIsLoading] = useState(true);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState(null);
  const [agreedToTerms, setAgreedToTerms] = useState(false);
  const [savedExpiry, setSavedExpiry] = useState(null);
  // Same "always tappable, validate on tap" pattern as checkout/dates.js
  // and checkout/form.js - Pay is never disabled just because terms aren't
  // agreed yet (isProcessing is a separate, still-real disable - see
  // isSubmittingRef below for why that one must stay).
  const [showTermsError, setShowTermsError] = useState(false);
  const [termsErrorMessage, setTermsErrorMessage] = useState('');
  const [showPhonePrompt, setShowPhonePrompt] = useState(false);

  // Set synchronously (not via isProcessing state, which only takes effect
  // on the next render) and holds the reservation itself once created -
  // see handlePay's comment for why both of these exist.
  const isSubmittingRef = useRef(false);
  const reservedBookingRef = useRef(null);
  // References of Paystack charges already started for this reservation: the last one that completed
  // (confirmation may have failed afterwards) and the last one that was dismissed/failed mid-way (the
  // charge can still have succeeded). Checked before any retry so Pay never charges the card twice.
  const lastPaidReferenceRef = useRef(null);
  const abandonedReferenceRef = useRef(null);

  useEffect(() => {
    fetchCarById(carId)
      .then(setCarData)
      .finally(() => setIsLoading(false));
  }, [carId]);

  // Screen views are logged automatically (ScreenViewTracker in app/_layout.js); this marks the checkout funnel step.
  useEffect(() => {
    logCheckoutStep({ step: 6, stepName: 'payment', carId });
  }, [carId]);

  // Explicit, deliberate gate - not just relying on `user.id` throwing
  // further down in handlePay if this screen is ever reached logged out.
  // That accidental crash-shaped "protection" only existed because
  // createBooking({ renter_id: user.id, ... }) happens to evaluate before
  // any network call fires; it stopped a real charge from going through,
  // but it never stopped this screen from rendering, showing real pricing,
  // and letting Pay be tapped in the first place - confirmed live
  // reachable via Cart's stale "Complete Payment" card surviving a logout
  // (see CartContext's own fix for that). A real account check belongs
  // here regardless of what any other screen does.
  useEffect(() => {
    if (!user) {
      router.replace({ pathname: '/login', params: { redirect: '/(tabs)/cart' } });
    }
  }, [user, router]);

  // Synchronous days count for the "Aug 30 - Sep 2 - 3 days" summary line -
  // buildPricingBreakdown() below also computes billableDays, but only
  // inside an async function, not usable directly in render.
  const days = useMemo(() => {
    if (!draft.startDate || !draft.endDate || !car) return 0;
    return calculateRentalPricing({
      startDate: draft.startDate,
      endDate: draft.endDate,
      pickupTime: draft.pickupTime,
      returnTime: draft.returnTime,
      drivenBy: car.drivenBy,
      dailyRate: car.pricePerDay,
    }).billableDays;
  }, [draft.startDate, draft.endDate, draft.pickupTime, draft.returnTime, car]);

  // Same billableDays/rentalCost/addonsCost/deliveryFee/securityDeposit
  // formulas as checkout/summary.js - re-derived here (not imported from
  // there, there's nothing to import - summary.js only keeps these as local
  // consts) since the Supabase bookings row has real columns for each
  // component, not just the combined total draft.totalCost already carries.
  // Fetches the trip's per-date price overrides and runs them through the
  // same calculateRentalPricing() engine as summary.js, so the rentalCost
  // persisted to bookings.rental_cost matches what the renter was shown -
  // custom per-date pricing and discounts included, not the flat rate.
  // Returns the Paystack reference of a payment that already went through for this reservation (so the
  // normal confirm step below can finish it without a new charge), or null when nothing was paid.
  const findExistingPaymentReference = async (bookingId) => {
    try {
      const row = await getBookingById(bookingId);
      if (row?.payment_status === 'paid' && row.payment_ref) return row.payment_ref;
    } catch {
      // fall through to the reference checks below
    }
    for (const ref of [lastPaidReferenceRef.current, abandonedReferenceRef.current]) {
      if (!ref) continue;
      try {
        const { outcome } = await confirmBookingPayment(bookingId, ref);
        if (outcome === 'confirmed' || outcome === 'dates_conflict') return ref;
      } catch {
        // not paid (or rejected) - try the next reference
      }
    }
    return null;
  };

  const buildPricingBreakdown = async () => {
    // No silent fallback: if this can't be loaded the booking must NOT be priced at the flat rate
    // (it would under-charge seasonal dates and write a wrong booking row) - let it fail loudly.
    const datePriceMap = await getDatePriceMap(carId, {
      fromDate: toISODate(draft.startDate),
      toDate: toISODate(draft.endDate),
    });
    const pricing = calculateRentalPricing({
      startDate: draft.startDate,
      endDate: draft.endDate,
      pickupTime: draft.pickupTime,
      returnTime: draft.returnTime,
      drivenBy: car.drivenBy,
      dailyRate: car.pricePerDay,
      getDatePrice: (iso) => datePriceMap[iso],
      lengthOfStayDiscounts: car.lengthOfStayDiscounts,
      discount: car.discount,
    });
    const selectedAddons = (car.regionalAddons ?? [])
      .map((addon) => {
        const selection = draft.addons.find((a) => a.name === addon.name);
        return selection ? { ...addon, days: selection.days } : null;
      })
      .filter(Boolean);
    const rentalCost = pricing.rentalCost;
    const addonsGross = selectedAddons.reduce((sum, addon) => (
      sum + (addon.type === 'per_day' ? addon.price * addon.days : addon.price)
    ), 0);
    // The long-trip discount covers the travel add-ons too (same % as the rental) - see checkout/summary.js.
    const longTripAddons = longTripAddonsDiscount(addonsGross, pricing.appliedLengthOfStayTier);
    const addonsCost = addonsGross - longTripAddons;
    const longTripDiscount = pricing.appliedLengthOfStayTier ?? null;
    const longTripDiscountAmount = Math.round((pricing.lengthOfStayDiscountAmount + longTripAddons) * 100) / 100;
    const subtotal = rentalCost + addonsCost;
    // Waived when a WopeCar driver is already coming with the car - see
    // checkout/summary.js's identical formula.
    // Same driver rules as checkout/summary.js: a driver for only some of the days keeps self-drive delivery + deposit.
    const driverCalc = calculateWithDriver(draft.withDriver, draft.withDriverDays, pricing.billableDays, getWithDriverFeePerDay());
    const deliveryFee = car.drivenBy === 'Self-drive' && !driverCalc.coversAll ? getSelfDriveDeliveryFee() : 0;
    const securityDeposit = calculateSecurityDeposit(subtotal, car.drivenBy, driverCalc.coversAll);
    // Same reactive formula as checkout/summary.js - recomputed against this
    // trip's actual subtotal rather than trusting a stored amount.
    const promoDiscountAmount = draft.promoCode
      ? Math.min(subtotal, Math.max(0, draft.promoDiscountType === 'percentage'
        ? subtotal * (draft.promoDiscountValue / 100)
        : draft.promoDiscountValue))
      : 0;
    // Same "recompute live from real days, don't trust a stale draft
    // snapshot" reasoning as checkout/summary.js's own wopeCare fields.
    const wopeCarePlanId = draft.wopeCare && draft.wopeCare !== 'none' ? draft.wopeCare : null;
    const wopeCareDailyRate = wopeCarePlanId ? calculateWopeCareDailyRate(car.pricePerDay, wopeCarePlanId) : 0;
    const wopeCareCost = wopeCarePlanId ? calculateWopeCareCost(car.pricePerDay, wopeCarePlanId, pricing.billableDays) : 0;
    const wopeCareCoverage = wopeCarePlanId ? WOPECARE_PLANS[wopeCarePlanId].coverage : 0;
    // Self-drive-only add-on - see checkout/summary.js's identical formula.
    const withDriverDailyRate = draft.withDriver ? getWithDriverFeePerDay() : 0;
    const withDriverCost = driverCalc.cost;
    // null = the driver covers every billed day (so it follows the trip if it is later extended); a number only for a partial-days legacy draft.
    const withDriverDays = draft.withDriver && !driverCalc.coversAll ? driverCalc.driverDays : null;
    return {
      rentalCost, addonsCost, deliveryFee, securityDeposit, promoDiscountAmount,
      wopeCarePlanId, wopeCareDailyRate, wopeCareCost, wopeCareCoverage,
      withDriverDailyRate, withDriverCost, withDriverDays,
      billableDays: pricing.billableDays,
      longTripDiscount, longTripDiscountAmount, longTripAddons,
    };
  };

  // Cart's "Complete Payment" (and a Save & Pay Later made on wopecar.com)
  // land here without passing through Booking Details, so a renter who
  // signed in with Apple/Google and never gave a phone could reach Pay with
  // nothing on file. Make sure the profile has one before anything is
  // reserved or saved; the bookings_require_renter_phone trigger (migration
  // 0178) enforces the same thing server-side.
  const ensurePhoneOnFile = async () => {
    if (isUsablePhone(user?.phone)) return true;
    const draftPhone = (draft.form?.phone ?? '').trim();
    if (isUsablePhone(draftPhone)) {
      try {
        await updateProfile({ phone: draftPhone });
        return true;
      } catch {
        // fall through to asking for it
      }
    }
    setShowPhonePrompt(true);
    return false;
  };

  const handleAddPhone = () => {
    setShowPhonePrompt(false);
    router.push({ pathname: '/checkout/form', params: { carId, returnTo: 'payment' } });
  };

  const handlePay = async () => {
    if (!agreedToTerms) {
      setShowTermsError(true);
      setTermsErrorMessage('Please agree to the Terms of Service to continue.');
      return;
    }
    if (isSubmittingRef.current) return;
    if (!reservedBookingRef.current && !(await ensurePhoneOnFile())) return;

    // A synchronous latch, not just isProcessing state - state only takes
    // effect on the next render, so two taps landing in the same JS tick
    // (a fast real double-tap) could both pass CheckoutFooterButton's
    // disabled={isProcessing} check before either render commits. This
    // closes that window outright.
    if (isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    setIsProcessing(true);
    setError(null);

    try {
      // Reserve: insert the Supabase row BEFORE any money moves. If this
      // fails, nothing was charged - just show an error. This is the whole
      // point of the reorder (see the "Bookings Phase 2" plan): the old
      // "charge first, hope the record write succeeds after" ordering could
      // charge a card with no booking ever created; that's now structurally
      // impossible, since a Supabase write failure can only happen here,
      // before Paystack is ever called.
      //
      // reservedBookingRef makes this reservation happen at most once per
      // mount, reused on every retry - a renter who tapped Pay again after
      // a declined card, a dismissed Paystack sheet, or a dropped 3-D
      // Secure page used to get a second, byte-identical "pending"/"unpaid"
      // booking, since `reserved` used to be a function-local const with no
      // memory across handlePay calls (the two duplicate cards a renter
      // reported seeing were exactly this: same car, same dates, same
      // total, both still "Pending"). redeemPromoCode/createQuickbooksInvoice/
      // the document upload all have their own real side effects too
      // (uses_count, a minted invoice, uploaded files) that must equally
      // not repeat on a retry, so they all move inside this guard.
      if (!reservedBookingRef.current) {
        const {
          rentalCost, addonsCost, deliveryFee, securityDeposit, promoDiscountAmount,
          wopeCarePlanId, wopeCareDailyRate, wopeCareCost, wopeCareCoverage,
          withDriverDailyRate, withDriverCost, withDriverDays, billableDays,
          longTripDiscount, longTripDiscountAmount, longTripAddons,
        } = await buildPricingBreakdown();

        // The amount charged (draft.totalCost, set on the Cost Breakdown
        // screen) and the components saved on the booking row are derived
        // separately - if an admin-configured value (e.g. the delivery fee)
        // resolved between the two, they silently disagree and the renter is
        // charged a different amount than the row's own parts add up to.
        // Stop here, before the promo is redeemed or any row/charge exists,
        // and show the renter the corrected amount instead.
        const breakdownTotal = rentalCost + addonsCost - promoDiscountAmount + deliveryFee
          + securityDeposit + wopeCareCost + withDriverCost;
        if (Math.abs(breakdownTotal - draft.totalCost) > 0.5) {
          updateDraft({ totalCost: breakdownTotal });
          throw new Error(
            `The price was just updated to ${formatCurrency(breakdownTotal, activeCurrency)}. Please check the amount and tap Pay again.`
          );
        }

        // Redeemed (uses_count incremented) here, immediately before the
        // booking that actually spends it gets created - not back on the
        // Cost Breakdown screen's "Apply" preview, so a code is only ever
        // consumed by a booking that goes through. A failure here (e.g. it
        // was just exhausted by someone else) aborts before any booking row
        // or charge exists, same as every other failure in this block.
        let promoCode = null;
        if (draft.promoCode) {
          const redeemed = await redeemPromoCode(draft.promoCode, billableDays, toISODate(draft.startDate), toISODate(draft.endDate));
          promoCode = redeemed.code;
        }

        // Resuming a saved booking that already has a real (unpaid)
        // QuickBooks invoice from Save & Pay Later time - read it back before
        // reserving, so the reservation below can reuse the same invoice
        // instead of quickbooks-create-invoice minting a duplicate for the
        // same trip. Fire-and-forget invoice creation at save time means this
        // can legitimately still be null (not landed yet) - degrades to the
        // normal fresh-invoice path below either way.
        const reusedInvoiceRef = resumedBooking?.pendingInvoiceId
          ? await getPendingInvoiceQuickbooksRef(resumedBooking.pendingInvoiceId).catch(() => null)
          : null;

        const reserved = await createBooking({
          renter_id: user.id,
          car_id: carId,
          vendor_id: car.vendorId,
          start_date: draft.startDate,
          end_date: draft.endDate,
          pickup_time: draft.pickupTime,
          return_time: draft.returnTime,
          pickup_location: draft.pickupLocation,
          return_location: draft.returnLocation,
          drive_type: car.drivenBy,
          addon_names: draft.addons.map((a) => a.name),
          addon_days: draft.addons.map((a) => a.days),
          rental_cost: rentalCost,
          addons_cost: addonsCost,
          // The long-trip tier this first booking earned (modifications keep it but never gain one) and what it took off.
          long_trip_discount: longTripDiscount,
          long_trip_discount_amount: longTripDiscountAmount,
          long_trip_discount_addons: longTripAddons,
          delivery_fee: deliveryFee,
          security_deposit: securityDeposit,
          promo_code: promoCode,
          promo_discount_amount: promoDiscountAmount,
          wopecare_plan: wopeCarePlanId ?? 'none',
          wopecare_daily_rate: wopeCareDailyRate,
          wopecare_total_cost: wopeCareCost,
          wopecare_coverage: wopeCareCoverage,
          with_driver: !!draft.withDriver,
          with_driver_daily_rate: withDriverDailyRate,
          with_driver_total_cost: withDriverCost,
          with_driver_days: withDriverDays,
          total_cost: draft.totalCost,
          // vendor_payout_per_day/vendor_payout_total/wopecar_margin are
          // NOT set here - the bookings_compute_vendor_payout trigger stamps
          // them server-side from the car's admin-only payout_per_day, so
          // this device (the renter's own) never fetches or handles that
          // rate at all. billable_days is just a plain day count, not money.
          billable_days: billableDays,
          status: 'pending',
          payment_status: 'unpaid',
        });
        reservedBookingRef.current = reserved;

        if (reusedInvoiceRef?.qb_invoice_id) {
          confirmSupabaseBooking(reserved.id, {
            qb_invoice_id: reusedInvoiceRef.qb_invoice_id,
            qb_invoice_number: reusedInvoiceRef.qb_invoice_number,
            qb_customer_id: reusedInvoiceRef.qb_customer_id,
            invoice_status: 'unpaid',
          }).catch(() => {});
        } else {
          createQuickbooksInvoice(reserved.id).catch(() => {});
        }

        // Best-effort, in parallel: a failed upload shouldn't block the
        // booking itself - same "local state/booking always wins, best-effort
        // sync" spirit as the rest of this app. Uploaded under the booking's
        // own id now that one exists. Each value is either a fresh local
        // picker URI (string - genuinely new, needs uploadBookingDocument) or
        // { existing: true, filePath } (already on file from a previous
        // booking/the Documents Hub - checkout/form.js's auto-populate, just
        // links this booking to the existing file via linkExistingBookingDocument
        // rather than re-uploading the same bytes).
        await Promise.all(
          [
            draft.licenseFront && ['license_front', draft.licenseFront],
            draft.licenseBack && ['license_back', draft.licenseBack],
            draft.proofOfAddress && ['proof_of_address', draft.proofOfAddress],
          ]
            .filter(Boolean)
            .map(([type, value]) => (
              typeof value === 'string'
                ? uploadBookingDocument(user.id, reserved.id, type, value).catch(() => {})
                : linkExistingBookingDocument(user.id, reserved.id, type, value.filePath).catch(() => {})
            ))
        );
      }

      // Read back off the reservation itself (fresh or reused) rather than
      // keeping separate locals from buildPricingBreakdown - the row is the
      // single source of truth for what's actually being charged/confirmed,
      // and this way a retry that skips the block above still has correct
      // values for the confirm/email/analytics/local-state steps below.
      const reserved = reservedBookingRef.current;
      const wopeCarePlanId = reserved.wopecare_plan && reserved.wopecare_plan !== 'none' ? reserved.wopecare_plan : null;
      const wopeCareDailyRate = reserved.wopecare_daily_rate;
      const wopeCareCost = reserved.wopecare_total_cost;
      const wopeCareCoverage = reserved.wopecare_coverage;
      const billableDays = reserved.billable_days;
      const withDriverSelected = !!reserved.with_driver;
      const withDriverDailyRate = reserved.with_driver_daily_rate;
      const withDriverCost = reserved.with_driver_total_cost;
      const withDriverDays = reserved.with_driver_days ?? null;

      // A retry on an existing reservation: the earlier attempt (or Paystack's webhook) may already have
      // taken the payment. Check that first and only open a NEW charge if nothing was paid.
      let reference = null;
      if (reservedBookingRef.current && reserved?.id) {
        reference = await findExistingPaymentReference(reserved.id);
      }
      if (!reference) {
        try {
          reference = await payWithPaystack(draft.totalCost, [reserved.id]);
          lastPaidReferenceRef.current = reference;
        } catch (payError) {
          if (payError?.reference) abandonedReferenceRef.current = payError.reference;
          throw payError;
        }
      }

      // Last fragile step: the row already exists (visible to the renter/
      // vendor/admin either way), so a failure here is a "confirm this
      // paid booking" data-fix, not a lost-money-with-no-record situation.
      // The server (confirm-booking-payment) re-verifies the Paystack charge
      // and marks the booking paid - this device no longer writes
      // payment_status itself (any signed-in user could have forged that).
      // A few retries for transient failures, but never for a rejection
      // (wrong amount, reference reused...), which would fail identically.
      //
      // The 'dates_conflict' outcome is the bookings_no_overlapping_paid_dates
      // exclusion constraint (supabase/migrations/0041_...) rejecting the paid
      // update because another renter's booking for these same car+dates was
      // confirmed first. The server already cancelled the reservation and
      // recorded the payment reference on it for support to refund; the
      // charge succeeded, so this is its own honest message, not the generic
      // "please try again".
      let confirmed;
      let lastConfirmError;
      let datesConflict = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const { outcome } = await confirmBookingPayment(reserved.id, reference);
          if (outcome === 'dates_conflict') {
            datesConflict = true;
          } else if (outcome === 'confirmed') {
            confirmed = await getBookingById(reserved.id);
          } else {
            lastConfirmError = new Error('We could not confirm your payment. Contact WopeCar support with reference ' + reference + '.');
          }
          break;
        } catch (e) {
          lastConfirmError = e;
          if (e.rejected) break;
        }
      }
      if (!confirmed) {
        if (datesConflict) {
          throw new Error(
            `Your payment went through, but these dates were just booked by another renter. Contact WopeCar support with reference ${reference} for a refund.`
          );
        }
        throw lastConfirmError;
      }

      sendBookingConfirmationEmail(confirmed.id).catch(() => {});
      sendBookingRequestVendorEmail(confirmed.id).catch(() => {});
      recordQuickbooksPayment(confirmed.id, reference, resumedBooking?.pendingInvoiceId).catch(() => {});

      logBookingCompleted({
        bookingRef: confirmed.booking_ref ?? confirmed.id,
        carId,
        carName: car?.name,
        carType: car?.type,
        totalCost: draft.totalCost,
        securityDeposit: Number(confirmed.security_deposit) || 0,
        totalDays: billableDays,
        driveType: car?.drivenBy === 'Chauffeur' ? 'chauffeur' : 'self_drive',
        wopecareSelected: !!wopeCarePlanId,
        withDriverSelected,
        paymentMethod: 'paystack',
        promoCode: draft.promoCode || null,
      });

      const booking = {
        id: confirmed.id,
        carId,
        carName: car?.name,
        carImage: car?.image,
        startDate: draft.startDate,
        endDate: draft.endDate,
        pickupTime: draft.pickupTime,
        returnTime: draft.returnTime,
        pickupLocation: draft.pickupLocation,
        returnLocation: draft.returnLocation,
        addons: draft.addons,
        wopeCare: {
          plan: wopeCarePlanId ?? 'none',
          dailyRate: wopeCareDailyRate,
          totalCost: wopeCareCost,
          coverage: wopeCareCoverage,
        },
        withDriver: {
          selected: withDriverSelected,
          dailyRate: withDriverDailyRate,
          totalCost: withDriverCost,
          days: withDriverDays,
        },
        totalCost: draft.totalCost,
        billableDays,
        form: draft.form,
        paystackReference: reference,
        status: 'Pending',
        createdAt: confirmed.created_at,
      };
      addBooking(booking);
      removeFromCart(carId);
      if (resumedBookingId) removeSavedBooking(resumedBookingId);
      notifyBookingEvent('booking_created', booking);

      resetCheckout();
      router.replace('/(tabs)/bookings');
    } catch (e) {
      setError(e.message || 'Something went wrong. Please try again.');
      setIsProcessing(false);
    } finally {
      // Deliberately NOT resetting reservedBookingRef here - a reservation
      // that was created must stay remembered across a failed attempt so
      // the retry above reuses it instead of creating a duplicate. Only
      // the tap-latch resets, so Pay is tappable again after an error.
      isSubmittingRef.current = false;
    }
  };

  // Lets a renter back out of paying right now without losing the 6
  // screens of checkout progress - the local saved-booking card
  // (CartContext/cartStorage) same as before, PLUS a real pending_invoices
  // row (migration 0065) that gets its own unpaid QuickBooks invoice
  // (quickbooks-create-pending-invoice, fire-and-forget - a QuickBooks
  // failure must never block the save itself, same posture as handlePay's
  // own createQuickbooksInvoice call). No `bookings` row exists yet at this
  // point; that still only gets created once the renter actually resumes
  // and pays (handlePay above).
  const handleSaveToCart = async () => {
    if (isSaving) return;
    if (!(await ensurePhoneOnFile())) return;
    setIsSaving(true);
    setError(null);
    try {
      const {
        rentalCost, addonsCost, deliveryFee, securityDeposit, promoDiscountAmount,
        wopeCarePlanId, wopeCareDailyRate, wopeCareCost,
        withDriverDailyRate, withDriverCost, withDriverDays, billableDays,
      } = await buildPricingBreakdown();

      // Same guard as handlePay: the total shown (draft.totalCost) and the
      // components saved on this row are derived separately, so if an
      // admin-configured value resolved between the two they would disagree
      // and the row (and its QuickBooks invoice) would not add up. Stop
      // before anything is saved and show the corrected amount instead.
      const breakdownTotal = rentalCost + addonsCost - promoDiscountAmount + deliveryFee
        + securityDeposit + wopeCareCost + withDriverCost;
      if (Math.abs(breakdownTotal - draft.totalCost) > 0.5) {
        updateDraft({ totalCost: breakdownTotal });
        throw new Error(
          `The price was just updated to ${formatCurrency(breakdownTotal, activeCurrency)}. Please check the amount and tap Save & Pay Later again.`
        );
      }
      const expiresAt = new Date(Date.now() + SAVED_BOOKING_HOLD_MS);

      const pendingInvoice = await createPendingInvoiceRow({
        renter_id: user.id,
        car_id: carId,
        vendor_id: car.vendorId,
        start_date: draft.startDate,
        end_date: draft.endDate,
        pickup_time: draft.pickupTime,
        return_time: draft.returnTime,
        pickup_location: draft.pickupLocation,
        return_location: draft.returnLocation,
        drive_type: car.drivenBy,
        addon_names: draft.addons.map((a) => a.name),
        addon_days: draft.addons.map((a) => a.days),
        billable_days: billableDays,
        rental_cost: rentalCost,
        addons_cost: addonsCost,
        delivery_fee: deliveryFee,
        security_deposit: securityDeposit,
        wopecare_plan: wopeCarePlanId ?? 'none',
        wopecare_daily_rate: wopeCareDailyRate,
        wopecare_total_cost: wopeCareCost,
        with_driver: !!draft.withDriver,
        with_driver_daily_rate: withDriverDailyRate,
        with_driver_total_cost: withDriverCost,
        with_driver_days: withDriverDays,
        // Display/invoice only - the code is redeemed (and its use counted)
        // when the renter actually pays, not here.
        promo_code: draft.promoCode || null,
        promo_discount_amount: promoDiscountAmount,
        total_cost: draft.totalCost,
        expires_at: expiresAt.toISOString(),
      });

      createQuickbooksPendingInvoice(pendingInvoice.id).catch(() => {});

      saveBookingDraft({
        id: `saved-${carId}-${Date.now()}`,
        pendingInvoiceId: pendingInvoice.id,
        bookingRef: pendingInvoice.booking_ref,
        carId: String(carId),
        carName: car.name,
        carImage: car.image,
        carPricePerDay: car.pricePerDay,
        startDate: draft.startDate,
        endDate: draft.endDate,
        totalDays: billableDays,
        pickupTime: draft.pickupTime,
        returnTime: draft.returnTime,
        pickupLocation: draft.pickupLocation,
        returnLocation: draft.returnLocation,
        driveType: car.drivenBy,
        addons: draft.addons,
        wopeCare: { plan: wopeCarePlanId ?? 'none', totalCost: wopeCareCost },
        withDriver: { selected: !!draft.withDriver, dailyRate: withDriverDailyRate, totalCost: withDriverCost, days: withDriverDays },
        deliveryFee,
        securityDeposit,
        rentalCost,
        addonsCost,
        totalCost: draft.totalCost,
        form: draft.form,
        licenseFront: draft.licenseFront,
        licenseBack: draft.licenseBack,
        proofOfAddress: draft.proofOfAddress,
        savedAt: new Date().toISOString(),
        expiresAt: expiresAt.toISOString(),
      });

      // The same car may already be sitting in the plain wishlist (added
      // from a car card before this checkout ever started) - once it has a
      // real saved booking with a pending invoice, that wishlist entry is
      // just a confusing duplicate of the same car in the same cart, so it
      // comes out here too. Same cleanup handlePay() already does on the
      // paid path, just triggered a step earlier.
      removeFromCart(carId);

      logSaveToCart({
        carId,
        carName: car.name,
        totalCost: draft.totalCost,
        totalDays: billableDays,
      });

      setSavedExpiry(expiresAt);
    } catch (e) {
      setError(e.message || 'Could not save this booking. Please try again.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleGoToCart = () => {
    setSavedExpiry(null);
    router.replace('/(tabs)/cart');
  };

  const handleContinueBrowsing = () => {
    setSavedExpiry(null);
    router.replace('/(tabs)');
  };

  if (isLoading || !car || !user) {
    return (
      <View style={styles.centerState}>
        <ActivityIndicator size="large" color={colors.teal} />
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <CheckoutHeader title="Payment" step={6} />

      <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
        {!!resumedBooking && (
          <View style={styles.resumeBanner}>
            <Ionicons name="time-outline" size={16} color={colors.teal} />
            <Text style={styles.resumeBannerText}>
              Resuming saved booking — expires {formatExpiry(new Date(resumedBooking.expiresAt))}
            </Text>
          </View>
        )}

        <View style={styles.paystackBadge}>
          <Text style={styles.paystackText}>Paystack</Text>
        </View>

        <View style={styles.summaryCard}>
          {car.image ? (
            <Image
              source={{ uri: resizeImageUrl(car.image, { width: CARD_IMAGE_SIZE * PixelRatio.get(), height: CARD_IMAGE_SIZE * PixelRatio.get() }) }}
              style={styles.carImage}
              contentFit="cover"
              cachePolicy="memory-disk"
              transition={200}
              placeholder={CAR_PHOTO_BLURHASH}
              placeholderContentFit="cover"
            />
          ) : null}
          <View style={styles.summaryInfo}>
            <Text style={styles.carName} numberOfLines={1}>{car.name}</Text>
            {days > 0 && (
              <Text style={styles.summaryDates}>
                {formatShortDate(draft.startDate)} – {formatShortDate(draft.endDate)} · {days} {days === 1 ? 'day' : 'days'}
              </Text>
            )}
            <Text style={styles.totalLabel}>Amount due</Text>
            <Text style={styles.totalValue}>{formatCurrency(draft.totalCost, activeCurrency)}</Text>
          </View>
        </View>

        <View style={styles.paymentMethodsCard}>
          <Text style={styles.paymentMethodsLabel}>How to Pay</Text>
          <Text style={styles.paymentMethodsIntro}>Complete your payment securely through Paystack.</Text>

          <View style={styles.paymentMethodRow}>
            <Text style={styles.paymentMethodIcon}>💳</Text>
            <Text style={styles.paymentMethodLabel}>Visa / Mastercard</Text>
          </View>
          <View style={styles.paymentMethodRow}>
            <Text style={styles.paymentMethodIcon}>📱</Text>
            <Text style={styles.paymentMethodLabel}>Mobile Money — MTN, Telecel, AirtelTigo</Text>
          </View>
          <View style={styles.paymentMethodRow}>
            <Text style={styles.paymentMethodIcon}>🏦</Text>
            <Text style={styles.paymentMethodLabel}>Bank Transfer</Text>
          </View>
        </View>

        <View style={styles.infoBox}>
          <Ionicons name="lock-closed-outline" size={16} color={colors.teal} />
          <Text style={styles.infoText}>Securely processed by Paystack, a Stripe Company.</Text>
        </View>

        {isProcessing && (
          <View style={styles.processingBox}>
            <ActivityIndicator size="small" color={colors.teal} />
            <Text style={styles.processingText}>Processing payment...</Text>
          </View>
        )}

        {!!error && (
          <View style={styles.errorBox}>
            <Ionicons name="alert-circle-outline" size={16} color={colors.error} />
            <Text style={styles.errorText}>{error}</Text>
          </View>
        )}

        <View style={styles.termsRow}>
          <TouchableOpacity
            style={[styles.checkbox, agreedToTerms && styles.checkboxChecked, showTermsError && !agreedToTerms && styles.checkboxError]}
            onPress={() => setAgreedToTerms((prev) => !prev)}
            hitSlop={8}
          >
            {agreedToTerms && <Ionicons name="checkmark" size={14} color={colors.white} />}
          </TouchableOpacity>
          <Text style={styles.checkboxLabel} onPress={() => setAgreedToTerms((prev) => !prev)}>
            I agree to the{' '}
            <Text style={styles.termsLink} onPress={() => router.push({ pathname: '/terms', params: { from: 'checkout' } })}>
              Terms of Service
            </Text>
          </Text>
        </View>
      </ScrollView>

      <CheckoutFooterButton
        label={isProcessing ? 'Processing...' : `Pay ${formatCurrency(draft.totalCost, activeCurrency)}`}
        onPress={handlePay}
        disabled={isProcessing}
        secondaryVisible={!agreedToTerms}
        secondaryLabel={isSaving ? 'Saving...' : 'Save & Pay Later'}
        onSecondaryPress={handleSaveToCart}
      />

      <ConfirmModal
        visible={!!termsErrorMessage}
        title="A Few Things Missing"
        message={termsErrorMessage}
        confirmLabel="OK"
        cancelLabel={null}
        onConfirm={() => setTermsErrorMessage('')}
        onCancel={() => setTermsErrorMessage('')}
      />

      <ConfirmModal
        visible={showPhonePrompt}
        title="Add Your Phone Number"
        message="We need a phone number on your account so your host and WopeCar support can reach you about this booking."
        confirmLabel="Add Phone Number"
        cancelLabel="Cancel"
        onConfirm={handleAddPhone}
        onCancel={() => setShowPhonePrompt(false)}
      />

      <ConfirmModal
        visible={!!savedExpiry}
        title="✅ Booking Saved to Cart"
        message={savedExpiry
          ? `Your ${car.name} booking has been saved. Complete payment anytime from your Cart tab.\n\n⏰ Booking held for 24 hours\nExpires: ${formatExpiry(savedExpiry)}`
          : ''}
        confirmLabel="Go to Cart"
        cancelLabel="Continue Browsing"
        onConfirm={handleGoToCart}
        onCancel={handleContinueBrowsing}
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
    },
    resumeBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      backgroundColor: colors.highlight,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: colors.teal,
      padding: 12,
      marginBottom: 16,
    },
    resumeBannerText: {
      flex: 1,
      fontFamily: FONTS.medium,
      fontSize: 12.5,
      color: colors.textPrimary,
    },
    paystackBadge: {
      alignSelf: 'flex-start',
      backgroundColor: '#00C3F1',
      borderRadius: 6,
      paddingHorizontal: 10,
      paddingVertical: 5,
      marginBottom: 20,
    },
    paystackText: {
      fontFamily: FONTS.bold,
      fontSize: 12,
      color: '#ffffff',
    },
    summaryCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 14,
      backgroundColor: colors.background,
      borderRadius: 12,
      padding: 14,
      marginBottom: 20,
    },
    carImage: {
      width: 64,
      height: 64,
      borderRadius: 10,
    },
    summaryInfo: {
      flex: 1,
    },
    carName: {
      fontFamily: FONTS.semiBold,
      fontSize: 14,
      color: colors.textPrimary,
      marginBottom: 6,
    },
    summaryDates: {
      fontFamily: FONTS.regular,
      fontSize: 12,
      color: colors.textMuted,
      marginBottom: 8,
    },
    totalLabel: {
      fontFamily: FONTS.regular,
      fontSize: 11,
      color: colors.textSubtle,
    },
    totalValue: {
      fontFamily: FONTS.bold,
      fontSize: 20,
      color: colors.textPrimary,
    },
    paymentMethodsCard: {
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 12,
      padding: 14,
      marginBottom: 16,
    },
    paymentMethodsLabel: {
      fontFamily: FONTS.bold,
      fontSize: 10,
      color: colors.teal,
      textTransform: 'uppercase',
      letterSpacing: 0.5,
      marginBottom: 8,
    },
    paymentMethodsIntro: {
      fontFamily: FONTS.regular,
      fontSize: 13,
      color: colors.textSubtle,
      lineHeight: 18,
      marginBottom: 10,
    },
    paymentMethodRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      marginBottom: 8,
    },
    paymentMethodIcon: {
      width: 20,
      fontSize: 15,
      textAlign: 'center',
    },
    paymentMethodLabel: {
      flex: 1,
      fontFamily: FONTS.regular,
      fontSize: 13,
      color: colors.textPrimary,
    },
    infoBox: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      marginBottom: 16,
    },
    infoText: {
      flex: 1,
      fontFamily: FONTS.regular,
      fontSize: 12,
      color: colors.textSubtle,
    },
    processingBox: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      backgroundColor: colors.highlight,
      borderRadius: 10,
      padding: 14,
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
    },
    errorText: {
      flex: 1,
      fontFamily: FONTS.medium,
      fontSize: 13,
      color: colors.error,
    },
    termsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      marginTop: 16,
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
    checkboxError: {
      borderColor: colors.error,
    },
    checkboxLabel: {
      flex: 1,
      fontFamily: FONTS.regular,
      fontSize: 13,
      color: colors.textPrimary,
    },
    termsLink: {
      fontFamily: FONTS.semiBold,
      color: colors.teal,
      textDecorationLine: 'underline',
    },
  });
}
