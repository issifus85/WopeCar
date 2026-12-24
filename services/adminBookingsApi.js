import { Alert } from 'react-native';
import supabase, { edgeFunctionErrorMessage } from './supabase';
import { notifyUser } from './adminNotify';
import { sendBookingCancelledEmail, sendBookingConfirmedEmail } from './supabaseApi';
import { getSelfDriveDeliveryFee, loadSelfDriveDeliveryFee, calculateSecurityDeposit, calculateRentalPricing, calculateWithDriver, modifyLengthOfStayTier, longTripAddonsDiscount, keepBookedDayPrices, bookedRentalForModify } from '../constants/pricing';
import { getDatePriceMap } from './carPricingApi';

const BOOKING_SELECT = `
  id, booking_ref, renter_id, car_id, vendor_id, start_date, end_date,
  pickup_time, return_time, pickup_location, return_location, drive_type,
  addon_names, addon_days, rental_cost, addons_cost, delivery_fee,
  security_deposit, total_cost, status, payment_ref, payment_status, balance_due,
  vendor_accepted, created_at, updated_at, booking_source, refund_amount,
  wopecare_plan, wopecare_daily_rate, wopecare_total_cost, wopecare_coverage,
  with_driver, with_driver_daily_rate, with_driver_total_cost, with_driver_days,
  promo_code, promo_discount_amount,
  cars ( name, type, images, price_per_day, regional_addons, discount_enabled, discount_type, discount_value, discount_starts_at, discount_ends_at, length_of_stay_discounts ),
  renter:renter_id ( id, full_name, email, phone ),
  vendors ( id, user_id, business_name )
`;

/**
 * `tab` mirrors the 6 spec'd filter tabs. 'paid' filters on payment_status,
 * every other tab filters on status - they're independent axes on this
 * table (a booking can be status=pending AND payment_status=paid, "any
 * status -> paid" per the business rules), so 'all' is the only tab that
 * doesn't add a where clause at all.
 */
export async function listBookings(tab) {
  let query = supabase.from('bookings').select(BOOKING_SELECT).order('created_at', { ascending: false });
  if (tab === 'paid') query = query.eq('payment_status', 'paid');
  else if (tab && tab !== 'all') query = query.eq('status', tab);

  const { data, error } = await query;
  if (error) throw error;
  return data ?? [];
}

/**
 * Lightweight booked-date-range source for the admin per-car availability
 * calendar (app/admin/car/availability/[id].js) - mirrors what
 * bookedRangesForCar() in services/vendorCalendar.js does for the vendor's
 * own calendars (only a confirmed/completed booking occupies the calendar),
 * just scoped by car_id instead of vendor_id and without the full
 * BOOKING_SELECT join, since this is only ever rendered as date ranges.
 */
export async function getBookingsForCar(carId) {
  const { data, error } = await supabase
    .from('bookings')
    .select('id, start_date, end_date, status')
    .eq('car_id', carId)
    .in('status', ['confirmed', 'completed'])
    .order('start_date', { ascending: true });
  if (error) throw error;
  return data ?? [];
}

export async function getBooking(id) {
  const { data, error } = await supabase.from('bookings').select(BOOKING_SELECT).eq('id', id).single();
  if (error) throw error;
  return data;
}

async function notifyBoth(booking, { type, title, body }) {
  await Promise.all([
    notifyUser({ userId: booking.renter_id, type, title, body, bookingId: booking.id }),
    notifyUser({ userId: booking.vendors?.user_id, type, title, body, bookingId: booking.id }),
  ]);
}

/**
 * Confirm: status=confirmed AND payment_status=paid, per the spec's exact
 * wording for this action. This is one of the two real "Booking Confirmed"
 * triggers (the other is the vendor's own acceptBookingRequest in
 * vendorBookingsApi.js) - fires the real confirmation email here too, since
 * the renter only got a "received, pending confirmation" email at payment
 * time.
 *
 * Only notifies the VENDOR here (push/in-app) - the renter's push/in-app
 * now comes from inside send-booking-confirmed itself (service_role, so it
 * covers both trigger paths uniformly without duplicating here). Vendor
 * still gets their own notification since admin confirming on their behalf
 * is genuinely new information to them, distinct from them having done it
 * themselves via acceptBookingRequest.
 */
export async function confirmBooking(booking) {
  // Confirming no longer marks the booking paid (that let an unpaid booking become "paid" with no proof of payment). Payment is recorded with
  // markBookingPaid(), which asks for the method and reference.
  if (booking.payment_status !== 'paid') {
    throw new Error('This booking has not been paid. Use "Mark as Paid" first (with the payment details), then confirm it.');
  }
  const { data, error } = await supabase
    .from('bookings')
    .update({ status: 'confirmed' })
    .eq('id', booking.id)
    .select(BOOKING_SELECT)
    .single();
  if (error) throw error;

  await notifyUser({
    userId: data.vendors?.user_id,
    type: 'booking_confirmed',
    title: 'Booking confirmed',
    body: `Booking ${data.booking_ref} has been confirmed.`,
    bookingId: data.id,
  });
  sendBookingConfirmedEmail(data.id).catch(() => {});
  return data;
}

/**
 * Routes through the cancel-booking Edge Function - the single place the
 * tiered cancellation-refund policy (Settings > Cancellation Policy /
 * app_settings: cancellation_full_refund_hours etc.) and the real Paystack
 * refund are applied, shared with the web admin dashboard and the renter's
 * own cancel flow (contexts/BookingsContext.js) so every surface enforces
 * the same rule instead of three independent reimplementations.
 * notifyBoth/sendBookingCancelledEmail are no longer called here - the Edge
 * Function already inserts both in-app notifications itself.
 */
export async function cancelBooking(booking, reason) {
  const { data: result, error } = await supabase.functions.invoke('cancel-booking', {
    body: { bookingId: booking.id, reason },
  });
  if (error) throw error;
  if (result?.error) throw new Error(result.error);

  if (result.refunded) {
    Alert.alert('Booking cancelled', `GH₵${Math.round(result.refundAmount)} was refunded automatically.`);
  } else if (result.refundAmount > 0) {
    Alert.alert(
      'Booking cancelled',
      `A refund of GH₵${Math.round(result.refundAmount)} is owed but could not be processed automatically. ${result.refundError || ''} Please process it manually in Paystack.`
    );
  }

  sendBookingCancelledEmail(booking.id, reason).catch(() => {});
  return getBooking(booking.id);
}

/**
 * Records money received that the app did not capture itself. Goes through the admin_mark_booking_paid() database function (migrations 0166
 * and 0174): it needs a method plus a reference or note, refuses cancelled / already-paid bookings, records who did it, puts the reference on
 * the booking, sets the status and notifies the renter and vendor. A database trigger blocks every other way of flipping a booking to paid
 * from a signed-in session.
 *
 * "Paystack (seen in the dashboard)" is a real Paystack charge nobody claimed, so it does not go straight to the database: confirm-booking-payment
 * verifies the reference with Paystack first and marks the booking paid itself, exactly as a checkout payment would (the amount has to cover the
 * booking, the reference cannot already belong to another booking). The database call that follows only files who recorded it.
 */
export async function markBookingPaid(booking, { method, reference, note }) {
  const trimmedRef = reference?.trim() || null;
  if (method === 'paystack_dashboard' && trimmedRef) {
    const { data, error: fnError } = await supabase.functions.invoke('confirm-booking-payment', {
      body: { bookingIds: [booking.id], reference: trimmedRef, asAdmin: true },
    });
    if (fnError) throw new Error(await edgeFunctionErrorMessage(fnError));
    if (data?.error) throw new Error(data.error);
    if (data?.transaction_status !== 'success') {
      throw new Error(`Paystack reports this transaction as "${data?.transaction_status ?? 'unknown'}", so it cannot be recorded as paid.`);
    }
    if (data?.outcomes?.[booking.id] !== 'confirmed') {
      throw new Error('Paystack confirmed the payment but the booking could not be marked as paid. Check the booking and try again.');
    }
  }
  const { error } = await supabase.rpc('admin_mark_booking_paid', {
    p_booking_id: booking.id,
    p_method: method,
    p_reference: trimmedRef,
    p_note: note?.trim() || null,
  });
  if (error) throw new Error(error.message);
  const { data, error: readError } = await supabase.from('bookings').select(BOOKING_SELECT).eq('id', booking.id).single();
  if (readError) throw readError;
  return data;
}

/**
 * Records the whole BALANCE on a paid booking whose total was raised as received outside the app (cash / transfer). Partial amounts are
 * recorded from the web admin; here it is all-or-nothing to keep the phone flow to one tap. QuickBooks + the client's receipt follow.
 */
export async function recordBalanceReceived(booking) {
  const { data: result, error: fnError } = await supabase.functions.invoke('confirm-balance-payment', {
    body: { bookingId: booking.id, manual: true, amount: Number(booking.balance_due), note: 'Recorded from the WopeCar admin app' },
  });
  if (fnError) throw new Error(await edgeFunctionErrorMessage(fnError));
  if (result?.error) throw new Error(result.error);
  const { data, error } = await supabase.from('bookings').select(BOOKING_SELECT).eq('id', booking.id).single();
  if (error) throw error;
  return data;
}

/**
 * Only available on confirmed bookings, enforced by the caller (UI) per
 * spec - not re-checked here since RLS/the check constraint don't encode
 * that transition rule. Fires two completion emails: send-review-request
 * to the renter (unchanged, pre-existing), send-trip-completed to the
 * vendor + admin/support (new - previously neither heard anything when a
 * trip finished).
 */
export async function markBookingCompleted(booking) {
  const { data, error } = await supabase
    .from('bookings')
    .update({ status: 'completed' })
    .eq('id', booking.id)
    .select(BOOKING_SELECT)
    .single();
  if (error) throw error;

  await notifyBoth(data, {
    type: 'booking_completed',
    title: 'Booking completed',
    body: `Booking ${data.booking_ref} has been marked as completed.`,
  });
  supabase.functions.invoke('send-review-request', { body: { bookingId: data.id } }).catch(() => {});
  supabase.functions.invoke('send-trip-completed', { body: { bookingId: data.id } }).catch(() => {});
  return data;
}

/**
 * Same recompute shape as app/booking/[id].js's own renter-facing modify
 * flow - critically, that means billable days come from
 * calculateRentalPricing() (chauffeur bookings bill on a 12-hour cycle,
 * self-drive on 24-hour, both driven by pickup/return TIME not just
 * calendar dates), not a naive date-only diff. An earlier version of this
 * function used a plain 24-hour day-diff and silently undercharged every
 * chauffeur modification by half - caught via a live UI test showing a
 * ~50% total-cost drop with the dates unchanged (13,800 GHS rental cost on
 * a 2,300/day car is 6 billable half-day cycles for a 3-calendar-day
 * chauffeur trip, not 3).
 */
/**
 * Everything recomputeBookingCost() needs that can only come from an async
 * lookup, fetched once so the (synchronous) preview and the save agree:
 * the trip's per-date price overrides, the booking's promo definition, and
 * the real admin-configured delivery fee (not getSelfDriveDeliveryFee()'s
 * hardcoded fallback, which is what it returns until its first fetch lands).
 */
export async function getModifyPricingContext(booking, { startDate, endDate }) {
  const [datePriceMap, promo, deliveryFee] = await Promise.all([
    booking.car_id
      ? getDatePriceMap(booking.car_id, { fromDate: startDate, toDate: endDate }).catch(() => ({}))
      : {},
    booking.promo_code
      ? supabase.from('promo_codes').select('discount_type, discount_value').eq('code', booking.promo_code).maybeSingle()
          .then(({ data }) => data ?? null, () => null)
      : null,
    loadSelfDriveDeliveryFee(),
  ]);
  return { datePriceMap, promo, deliveryFee };
}

export function recomputeBookingCost(booking, { startDate, endDate, pickupTime, returnTime }, ctx = {}) {
  const car = booking.cars ?? {};
  const dailyRate = Number(car.price_per_day) || 0;
  // Same inputs checkout/payment.js feeds calculateRentalPricing, so a
  // modified booking keeps the car's discount, length-of-stay tiers and
  // per-date overrides instead of silently repricing at the full daily rate.
  const repriced = calculateRentalPricing({
    startDate,
    endDate,
    pickupTime: pickupTime ?? booking.pickup_time,
    returnTime: returnTime ?? booking.return_time,
    drivenBy: booking.drive_type,
    dailyRate,
    getDatePrice: ctx.datePriceMap ? (iso) => ctx.datePriceMap[iso] : undefined,
    lengthOfStayDiscounts: car.length_of_stay_discounts ?? [],
    // A change never gains a long-trip discount the first booking didn't have (same rule as modify-booking).
    lengthOfStayTier: (billable) => modifyLengthOfStayTier(booking.long_trip_discount ?? null, car.length_of_stay_discounts ?? [], billable),
    discount: {
      enabled: !!car.discount_enabled,
      type: car.discount_type ?? 'percentage',
      value: car.discount_value != null ? Number(car.discount_value) : null,
      startsAt: car.discount_starts_at ?? null,
      endsAt: car.discount_ends_at ?? null,
    },
  });
  // Days the booking already has keep the price they were booked at; only new days are charged at today's rates.
  const pricing = keepBookedDayPrices(repriced, bookedRentalForModify({
    startDate: booking.start_date,
    endDate: booking.end_date,
    pickupTime: booking.pickup_time,
    returnTime: booking.return_time,
    drivenBy: booking.drive_type,
    billableDays: booking.billable_days,
    rentalCost: booking.rental_cost,
    longTripDiscountAmount: booking.long_trip_discount_amount,
    longTripDiscountAddons: booking.long_trip_discount_addons,
    lockedTier: booking.long_trip_discount ?? null,
    carTiers: car.length_of_stay_discounts ?? [],
  }));
  const rentalCost = pricing.rentalCost;

  const existingAddonNames = booking.addon_names ?? [];
  const existingAddonDays = booking.addon_days ?? [];
  const addonDefs = booking.cars?.regional_addons ?? [];
  const addonsGross = existingAddonNames.reduce((sum, name, i) => {
    const def = addonDefs.find((a) => a.name === name);
    if (!def) return sum;
    const cappedDays = Math.min(existingAddonDays[i] ?? pricing.billableDays, pricing.billableDays);
    return sum + (def.type === 'per_day' ? def.price * cappedDays : Number(def.price) || 0);
  }, 0);
  // The long-trip discount covers the travel add-ons too.
  const addonsCost = addonsGross - longTripAddonsDiscount(addonsGross, pricing.appliedLengthOfStayTier);

  const subtotal = rentalCost + addonsCost;
  // Waived when a WopeCar driver comes with the car - same as checkout.
  // A driver for only SOME of the days leaves the renter self-driving the rest: delivery fee + the normal deposit still apply.
  const driverCalc = calculateWithDriver(booking.with_driver, booking.with_driver_days, pricing.billableDays, Number(booking.with_driver_daily_rate) || 0);
  const deliveryFee = booking.drive_type === 'Self-drive' && !driverCalc.coversAll
    ? (ctx.deliveryFee ?? getSelfDriveDeliveryFee())
    : 0;
  const securityDeposit = calculateSecurityDeposit(subtotal, booking.drive_type, driverCalc.coversAll);
  // WopeCare and the with-driver add-on are charged per billable day, so a
  // date change has to rescale them too - leaving them out of totalCost (as
  // this used to) silently dropped them from what the renter owes. A legacy
  // row with no stored daily rate keeps its existing total instead of being
  // zeroed.
  const wopecareTotalCost = Number(booking.wopecare_daily_rate) > 0
    ? Number(booking.wopecare_daily_rate) * pricing.billableDays
    : Number(booking.wopecare_total_cost) || 0;
  const withDriverTotalCost = Number(booking.with_driver_daily_rate) > 0
    ? driverCalc.cost
    : Number(booking.with_driver_total_cost) || 0;
  // Promo recomputed from its own definition against the new subtotal, like
  // checkout does (not left at the old amount); falls back to the stored
  // amount, capped, if the code can't be looked up any more.
  let promoDiscountAmount = 0;
  if (booking.promo_code) {
    const amount = ctx.promo
      ? (ctx.promo.discount_type === 'percentage'
        ? subtotal * (Number(ctx.promo.discount_value) / 100)
        : Number(ctx.promo.discount_value))
      : Number(booking.promo_discount_amount) || 0;
    promoDiscountAmount = Math.min(subtotal, Math.max(0, amount));
  }
  const totalCost = subtotal - promoDiscountAmount + deliveryFee + securityDeposit + wopecareTotalCost + withDriverTotalCost;

  return {
    days: pricing.billableDays, rentalCost, longTripRental: pricing.lengthOfStayDiscountAmount, addonsCost, deliveryFee, securityDeposit,
    wopecareTotalCost, withDriverTotalCost, promoDiscountAmount, totalCost,
  };
}

/**
 * Modify: reverts to pending per "confirmed -> pending (auto, when renter
 * modifies)" - generalized here to any admin-driven modification too, since
 * a changed date/location invalidates whatever confirmation already
 * happened and needs a fresh look.
 */
export async function modifyBooking(booking, fields) {
  const costs = recomputeBookingCost(booking, fields, await getModifyPricingContext(booking, fields));

  // Goes through the same modify-booking Edge Function as the renter's app, the website and the web admin. That is what re-prices the
  // booking on the server (these client numbers are only a preview), records the change in the booking's history, recomputes the vendor
  // payout, issues the new QuickBooks invoice + receipt, and tells the renter - including, when a PAID booking's total went up, the
  // balance they now owe and how to pay it. (This used to patch the bookings row directly, so none of that happened.) Staff take no
  // payment here, hence amountCharged 0.
  const { data: result, error: fnError } = await supabase.functions.invoke('modify-booking', {
    body: {
      bookingId: booking.id,
      startDate: fields.startDate,
      endDate: fields.endDate,
      pickupTime: fields.pickupTime,
      returnTime: fields.returnTime,
      pickupLocation: fields.pickupLocation,
      returnLocation: fields.returnLocation,
      rentalCost: costs.rentalCost,
      longTripDiscountAmount: costs.longTripRental,
      addonsCost: costs.addonsCost,
      deliveryFee: costs.deliveryFee,
      securityDeposit: costs.securityDeposit,
      totalCost: costs.totalCost,
      billableDays: costs.days,
      wopecareTotalCost: costs.wopecareTotalCost,
      withDriverTotalCost: costs.withDriverTotalCost,
      amountCharged: 0,
    },
  });
  if (fnError) throw new Error(await edgeFunctionErrorMessage(fnError));
  if (result?.error) throw new Error(result.error);

  // A changed date/location invalidates whatever confirmation already happened: back to pending for a fresh look.
  const { data, error } = await supabase
    .from('bookings')
    .update({ status: 'pending' })
    .eq('id', booking.id)
    .select(BOOKING_SELECT)
    .single();
  if (error) throw error;

  return data;
}
