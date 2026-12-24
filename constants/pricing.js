import { useEffect, useState } from 'react';
import { COLORS } from './theme';

export const CURRENCY_CODE = 'GHS';

// Matches the old hardcoded "GHS 1,234" output when no active currency is
// passed in (e.g. a call site not yet wired to CurrencyContext, or the
// context still loading).
const DEFAULT_CURRENCY = {
  symbol: 'GH₵',
  rate: 1,
  format: 'left',
  decimals: 0,
  thousandSeparator: ',',
  decimalSeparator: '.',
};

// Builds the number string using the admin's configured separators
// (e.g. EUR on this backend is "." thousands / "," decimals - European
// style) instead of assuming en-US comma/dot, which toLocaleString('en-US')
// would silently force regardless of what the admin actually configured.
function formatNumber(value, decimals, thousandSeparator, decimalSeparator) {
  const isNegative = value < 0;
  const fixed = Math.abs(value).toFixed(decimals);
  const [intPart, decPart] = fixed.split('.');
  const withThousands = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, thousandSeparator ?? '');
  return (isNegative ? '-' : '') + withThousands + (decPart ? (decimalSeparator ?? '.') + decPart : '');
}

// `amount` is always in the base currency (GHS, what the backend stores).
// `currency` (from useCurrency()'s activeCurrency) carries the admin-
// configured rate to convert into and how to format the result - rate is
// GHS-per-unit-of-that-currency (see App\Currency::format() on the
// backend), so dividing converts a GHS amount into that currency.
export function formatCurrency(amount, currency = DEFAULT_CURRENCY) {
  const value = (Number(amount) || 0) / (currency.rate || 1);
  const decimals = currency.decimals ?? 0;
  const s = formatNumber(value, decimals, currency.thousandSeparator, currency.decimalSeparator);

  switch (currency.format) {
    case 'right_space':
      return `${s} ${currency.symbol}`;
    case 'left':
      return `${currency.symbol}${s}`;
    case 'left_space':
      return `${currency.symbol} ${s}`;
    default:
      return `${s}${currency.symbol}`;
  }
}

// A day's rate as a bare number for a calendar cell (no currency symbol - the calendar says which currency once, under the
// grid). Same conversion and separators as formatCurrency; 10,000+ is shortened to "12.5k" so it fits a ~48px cell.
export function formatDayPrice(amount, currency = DEFAULT_CURRENCY) {
  const value = (Number(amount) || 0) / (currency.rate || 1);
  if (value >= 10000) {
    const k = value / 1000;
    return `${formatNumber(k, k >= 100 ? 0 : 1, currency.thousandSeparator, currency.decimalSeparator).replace(/[.,]0$/, '')}k`;
  }
  return formatNumber(value, currency.decimals ?? 0, currency.thousandSeparator, currency.decimalSeparator);
}

// Matches the live site's booking widget and T&Cs (wopecar.com/book-a-car/<slug>):
// a flat delivery/collection fee for self-drive rentals only, plus a refundable
// security deposit (all rentals) of 25% of the rental+add-ons subtotal, or a
// flat GHS 500 if that subtotal is under GHS 2,000.
//
// This is also the fallback default for getSelfDriveDeliveryFee() below -
// kept as a real export (not inlined) so callers that genuinely can't await
// (e.g. a synchronous render) still have a sane value.
export const SELF_DRIVE_DELIVERY_FEE = 200;

// Admin-configured app_settings rows are cached client-side (below) so
// synchronous price computations never have to await a fetch - but a cache
// that only ever fetches once per app process (the original shape of every
// getter in this file) means an admin edit is invisible to any session
// already running, indefinitely, not just briefly. Re-checking on a short
// TTL instead means an edit shows up the next time anyone re-opens pricing
// within a minute, without turning every price read into a network call.
const SETTINGS_CACHE_TTL_MS = 60 * 1000;

// Admin > Settings > Business Rules > "Self-Drive Delivery Fee" is real and
// live-editable (app_settings.self_drive_delivery_fee), not just stored -
// this is the read side. Stale-while-revalidate: every call returns
// whatever's cached *right now* (the hardcoded constant until the first
// fetch resolves) and kicks off a background fetch, at most once per
// SETTINGS_CACHE_TTL_MS, to replace it with the real configured value.
// Avoids forcing every synchronous price computation in the app to become
// async just to read one admin-configurable number.
let cachedSelfDriveDeliveryFee = SELF_DRIVE_DELIVERY_FEE;
let selfDriveDeliveryFeeFetchedAt = 0;

// checkout/summary.js computes the total it hands to Paystack straight from
// this getter in its render body, so on a fresh app process it painted -
// and charged - the hardcoded 200 fallback while payment.js, running later
// after the fetch had resolved, stored the real admin value (250) on the
// booking row: a paid booking whose total was exactly the fee difference
// short of its own components (WC-2026-5436, 2026-10-02). Same gap
// useWithDriverFeePerDay() closes for its fee - listeners let
// useSelfDriveDeliveryFee() (below) force the re-render itself.
const selfDriveDeliveryFeeListeners = new Set();

export function subscribeSelfDriveDeliveryFee(listener) {
  selfDriveDeliveryFeeListeners.add(listener);
  return () => selfDriveDeliveryFeeListeners.delete(listener);
}

// Reactive counterpart to getSelfDriveDeliveryFee() - use this in any
// component that displays or sums the fee, instead of calling the getter
// directly in a render body.
export function useSelfDriveDeliveryFee() {
  const [fee, setFee] = useState(getSelfDriveDeliveryFee());
  useEffect(() => subscribeSelfDriveDeliveryFee(setFee), []);
  return fee;
}

// Awaitable counterpart for non-render callers (e.g. an admin recomputing a
// booking's cost) that can't tolerate getSelfDriveDeliveryFee()'s
// stale-while-revalidate first read: waits for the real admin value, and
// falls back to whatever is cached if the fetch fails.
export async function loadSelfDriveDeliveryFee() {
  try {
    const { getAppSetting } = await import('../services/supabase');
    const value = await getAppSetting('self_drive_delivery_fee');
    if (typeof value === 'number' && value >= 0) {
      selfDriveDeliveryFeeFetchedAt = Date.now();
      if (value !== cachedSelfDriveDeliveryFee) {
        cachedSelfDriveDeliveryFee = value;
        selfDriveDeliveryFeeListeners.forEach((listener) => listener(value));
      }
    }
  } catch {
    // Keep the last-known-good value.
  }
  return cachedSelfDriveDeliveryFee;
}

export function getSelfDriveDeliveryFee() {
  if (Date.now() - selfDriveDeliveryFeeFetchedAt > SETTINGS_CACHE_TTL_MS) {
    selfDriveDeliveryFeeFetchedAt = Date.now();
    // Lazy import avoids a module-load-order/circular-import risk with
    // services/supabase.js pulling in constants at startup.
    import('../services/supabase')
      .then(({ getAppSetting }) => getAppSetting('self_drive_delivery_fee'))
      .then((value) => {
        if (typeof value === 'number' && value >= 0 && value !== cachedSelfDriveDeliveryFee) {
          cachedSelfDriveDeliveryFee = value;
          selfDriveDeliveryFeeListeners.forEach((listener) => listener(value));
        }
      })
      .catch(() => {
        // Keep the last-known-good value - never let a settings-fetch
        // failure block checkout.
      });
  }
  return cachedSelfDriveDeliveryFee;
}

// Admin > Settings > Business Rules > "With-Driver Add-on Fee" - an optional,
// self-drive-only add-on: a self-drive renter can pay extra per day for a
// WopeCar driver instead of driving themselves. Chauffeur cars already come
// with a driver, so this only ever applies when drivenBy === 'Self-drive' -
// see checkout/addons.js where the toggle is gated on that. Real and
// live-editable (app_settings.with_driver_fee_per_day), same
// stale-while-revalidate pattern as getSelfDriveDeliveryFee() above.
export const WITH_DRIVER_FEE_PER_DAY = 200;

let cachedWithDriverFeePerDay = WITH_DRIVER_FEE_PER_DAY;
let withDriverFeePerDayFetchedAt = 0;

// Same "read once in a render body, no re-render on fetch resolve" gap
// useAppWideDiscount() exists to close (see its own comment above) -
// checkout/addons.js calls getWithDriverFeePerDay() directly in its render
// body, so on a fresh app process (this getter's very first call anywhere)
// it always paints the hardcoded fallback (200) and never repaints once the
// background fetch resolves to the real admin-configured value, since
// nothing here forced a re-render. Confirmed live 2026-09-26: admin fee was
// already 300 in both Supabase projects, but the checkout screen kept
// showing 200 regardless. Listeners let useWithDriverFeePerDay() (below)
// force that re-render itself.
const withDriverFeePerDayListeners = new Set();

export function subscribeWithDriverFeePerDay(listener) {
  withDriverFeePerDayListeners.add(listener);
  return () => withDriverFeePerDayListeners.delete(listener);
}

// Reactive counterpart to getWithDriverFeePerDay() - use this in any
// component that displays the fee, instead of calling the getter directly.
export function useWithDriverFeePerDay() {
  const [fee, setFee] = useState(getWithDriverFeePerDay());
  useEffect(() => subscribeWithDriverFeePerDay(setFee), []);
  return fee;
}

export function getWithDriverFeePerDay() {
  if (Date.now() - withDriverFeePerDayFetchedAt > SETTINGS_CACHE_TTL_MS) {
    withDriverFeePerDayFetchedAt = Date.now();
    import('../services/supabase')
      .then(({ getAppSetting }) => getAppSetting('with_driver_fee_per_day'))
      .then((value) => {
        if (typeof value === 'number' && value >= 0 && value !== cachedWithDriverFeePerDay) {
          cachedWithDriverFeePerDay = value;
          withDriverFeePerDayListeners.forEach((listener) => listener(value));
        }
      })
      .catch(() => {
        // Keep the last-known-good value - never let a settings-fetch
        // failure block checkout.
      });
  }
  return cachedWithDriverFeePerDay;
}

// Admin > Settings > Business Rules > "Latest Badge Window" - how many days
// after a car is added it still shows the "New" badge and gets prioritized
// by the Home screen's "Latest" sort. Same stale-while-revalidate pattern as
// getSelfDriveDeliveryFee() above - see that function's comment.
export const LATEST_BADGE_DAYS = 14;

let cachedLatestBadgeDays = LATEST_BADGE_DAYS;
let latestBadgeDaysFetchedAt = 0;

export function getLatestBadgeDays() {
  if (Date.now() - latestBadgeDaysFetchedAt > SETTINGS_CACHE_TTL_MS) {
    latestBadgeDaysFetchedAt = Date.now();
    import('../services/supabase')
      .then(({ getAppSetting }) => getAppSetting('latest_badge_days'))
      .then((value) => {
        if (typeof value === 'number' && value >= 0) cachedLatestBadgeDays = value;
      })
      .catch(() => {
        // Keep the last-known-good value - never let a settings-fetch
        // failure hide/show the badge incorrectly.
      });
  }
  return cachedLatestBadgeDays;
}

// Admin > Settings > Discounts > "App-Wide Discount" - a site-wide
// promotional discount, distinct from a car's own discount_enabled/type/
// value/dates. Only applies to a car that does NOT already have its own
// active discount (see calculateRentalPricing / isAnyDiscountActive /
// applyAnyDiscount below - a car's own discount always wins). Stored as 5
// separate app_settings rows rather than one jsonb object (matches every
// other setting's flat shape), assembled here into the same {enabled, type,
// value, startsAt, endsAt} shape a car's own `discount` already uses, so
// the exact same discountAmount()/window-check logic works for both. Same
// stale-while-revalidate pattern as getSelfDriveDeliveryFee() above.
const DEFAULT_APP_WIDE_DISCOUNT = { enabled: false, type: 'percentage', value: null, startsAt: null, endsAt: null };

let cachedAppWideDiscount = DEFAULT_APP_WIDE_DISCOUNT;
let appWideDiscountFetchedAt = 0;

// Unlike getSelfDriveDeliveryFee()/getLatestBadgeDays() (read once, well
// before the value matters, deep into checkout), this is read on the very
// first paint of the Home screen's car cards - nothing else guarantees a
// re-render once the background fetch resolves, which without this would
// mean a freshly-enabled promo silently not appearing until some unrelated
// state change (e.g. tapping a filter) happened to re-render the cards.
// Listeners let useAppWideDiscount() (below) force that re-render itself.
const appWideDiscountListeners = new Set();

export function subscribeAppWideDiscount(listener) {
  appWideDiscountListeners.add(listener);
  return () => appWideDiscountListeners.delete(listener);
}

// Reactive counterpart to getAppWideDiscount() - re-renders the calling
// component once the background fetch resolves, instead of silently
// keeping whatever value was cached at the component's first render.
export function useAppWideDiscount() {
  const [discount, setDiscount] = useState(getAppWideDiscount());
  useEffect(() => subscribeAppWideDiscount(setDiscount), []);
  return discount;
}

export function getAppWideDiscount() {
  if (Date.now() - appWideDiscountFetchedAt > SETTINGS_CACHE_TTL_MS) {
    appWideDiscountFetchedAt = Date.now();
    import('../services/supabase')
      .then(({ getAppSetting }) =>
        Promise.all([
          getAppSetting('app_wide_discount_enabled'),
          getAppSetting('app_wide_discount_type'),
          getAppSetting('app_wide_discount_value'),
          getAppSetting('app_wide_discount_starts_at'),
          getAppSetting('app_wide_discount_ends_at'),
        ])
      )
      .then(([enabled, type, value, startsAt, endsAt]) => {
        cachedAppWideDiscount = {
          enabled: !!enabled,
          type: type === 'flat' ? 'flat' : 'percentage',
          value: typeof value === 'number' ? value : null,
          startsAt: startsAt ?? null,
          endsAt: endsAt ?? null,
        };
        appWideDiscountListeners.forEach((listener) => listener(cachedAppWideDiscount));
      })
      .catch(() => {
        // Keep the disabled default - never let a settings-fetch failure
        // surface a discount that isn't actually configured.
      });
  }
  return cachedAppWideDiscount;
}

// True if `createdAt` (a car's created_at) is still within the configured
// "New" badge window - shared by CarListCard/CarTileCard's badge and
// nothing else, so it lives here next to the setting it reads.
export function isCarNew(createdAt) {
  if (!createdAt) return false;
  const ageMs = Date.now() - new Date(createdAt).getTime();
  return ageMs >= 0 && ageMs <= getLatestBadgeDays() * 24 * 60 * 60 * 1000;
}

const SECURITY_DEPOSIT_THRESHOLD = 2000;
const SECURITY_DEPOSIT_FLAT = 500;
const SECURITY_DEPOSIT_PERCENT = 0.25;

// Generic stale-while-revalidate getter factory - same shape as
// getSelfDriveDeliveryFee() above, just parameterized so the three self-drive
// deposit knobs below (and getChauffeurSecurityDeposit()) don't each need
// their own copy-pasted cache/fetch boilerplate.
function makeSettingGetter(key, defaultValue) {
  let cached = defaultValue;
  let fetchedAt = 0;
  return function getSetting() {
    if (Date.now() - fetchedAt > SETTINGS_CACHE_TTL_MS) {
      fetchedAt = Date.now();
      import('../services/supabase')
        .then(({ getAppSetting }) => getAppSetting(key))
        .then((value) => {
          if (typeof value === 'number' && value >= 0) cached = value;
        })
        .catch(() => {
          // Keep the last-known-good value - never let a settings-fetch
          // failure block checkout.
        });
    }
    return cached;
  };
}

// Admin > Settings > Business Rules > "Chauffeur Security Deposit" - real and
// live-editable (app_settings.chauffeur_security_deposit). Unlike self-drive
// (25% of subtotal, or a flat amount below the threshold - see the three
// getters below), a chauffeured booking always takes this one flat amount
// regardless of trip cost - there's no vehicle handed over unsupervised, so
// the deposit only needs to cover minor incidental costs, not damage risk.
export const CHAUFFEUR_SECURITY_DEPOSIT = 500;
export const getChauffeurSecurityDeposit = makeSettingGetter('chauffeur_security_deposit', CHAUFFEUR_SECURITY_DEPOSIT);

// Admin > Settings > Business Rules > "Security Deposit — Flat/Threshold/
// Percentage" - the self-drive deposit formula's three knobs, each real and
// live-editable (app_settings.security_deposit_flat/_threshold/_percentage).
// These three fields already existed in both admin UIs but weren't actually
// wired to anything - calculateSecurityDeposit() below used to read only the
// hardcoded consts above. Every self-drive checkout now reads live.
export const getSecurityDepositFlat = makeSettingGetter('security_deposit_flat', SECURITY_DEPOSIT_FLAT);
export const getSecurityDepositThreshold = makeSettingGetter('security_deposit_threshold', SECURITY_DEPOSIT_THRESHOLD);
export const getSecurityDepositPercentage = makeSettingGetter('security_deposit_percentage', SECURITY_DEPOSIT_PERCENT);

// A self-drive booking with the "With Driver" add-on still hands the car to
// a WopeCar-assigned driver, not the renter, so it carries the same damage
// risk profile as a chauffeured booking - it gets the chauffeur flat amount
// too, regardless of trip cost, instead of the 25%-of-subtotal self-drive
// formula below.
// "With Driver" can cover only some of a self-drive trip's days. `requestedDays` null/undefined = every billable day (what every
// booking made before this option meant). Returns the clamped day count, the cost (rate x days) and whether the driver covers the
// WHOLE trip - only then do delivery become free and the flat chauffeur deposit apply; a partial driver keeps self-drive rules.
export function clampDriverDays(requestedDays, billableDays) {
  const max = Math.max(1, Math.round(Number(billableDays) || 1));
  const n = Math.round(Number(requestedDays));
  return Math.min(Math.max(Number.isFinite(n) ? n : max, 1), max);
}

export function calculateWithDriver(withDriver, requestedDays, billableDays, dailyRate) {
  if (!withDriver || !(billableDays > 0)) return { driverDays: 0, coversAll: false, cost: 0 };
  const driverDays = clampDriverDays(requestedDays ?? billableDays, billableDays);
  return { driverDays, coversAll: driverDays >= Math.round(billableDays), cost: Math.round(Number(dailyRate) * driverDays * 100) / 100 };
}

/**
 * A SELF-DRIVE car booked WITH a WopeCar driver is priced and ruled exactly like a chauffeur booking: 12-hour billing cycles (daytime hires
 * per calendar day), a 1-day minimum, no delivery fee, the flat chauffeur deposit, the chauffeur time windows and open Sundays. The driver
 * is chosen FIRST (the first booking step) so the whole flow runs under one set of rules. The car's own daily rate does not change; the driver
 * is +the admin driver fee per billed day on top.
 *
 * This returns a view of the car whose `drivenBy` is the rule set to apply ('Chauffeur' in driver mode); `ownDrivenBy` keeps the car's real
 * type. Every screen that applies rules from `car.drivenBy` just receives the derived car. Idempotent.
 */
export function applyDriverMode(car, withDriver) {
  if (!car) return car;
  const own = car.ownDrivenBy ?? car.drivenBy;
  if (own === 'Self-drive' && withDriver) return { ...car, ownDrivenBy: own, drivenBy: 'Chauffeur' };
  return car.ownDrivenBy ? { ...car, drivenBy: own } : car;
}

export function calculateSecurityDeposit(subtotal, drivenBy, withDriver) {
  if (drivenBy === 'Chauffeur' || withDriver) return getChauffeurSecurityDeposit();
  return subtotal < getSecurityDepositThreshold() ? getSecurityDepositFlat() : subtotal * getSecurityDepositPercentage();
}

// Minimum rental length, per wopecar.com/faq: chauffeured trips can be
// booked for a single day, but self-drive requires a 3-day minimum since
// the vehicle is handed over unsupervised for the whole rental.
// Admin > Settings > Business Rules exposes both as
// app_settings.min_booking_days_self_drive/_chauffeur, but nothing ever read
// them - these two fields did nothing no matter what an admin set them to.
// Wired to the same live-editable pattern as every other setting above.
export const MIN_BOOKING_DAYS_SELF_DRIVE = 3;
export const MIN_BOOKING_DAYS_CHAUFFEUR = 1;

export const getMinBookingDaysSelfDrive = makeSettingGetter('min_booking_days_self_drive', MIN_BOOKING_DAYS_SELF_DRIVE);
export const getMinBookingDaysChauffeur = makeSettingGetter('min_booking_days_chauffeur', MIN_BOOKING_DAYS_CHAUFFEUR);

export function getMinBookingDays(drivenBy) {
  return drivenBy === 'Self-drive' ? getMinBookingDaysSelfDrive() : getMinBookingDaysChauffeur();
}

// --- Rental Cost & Duration Calculation Engine ------------------------------
// Billable days are driven by actual elapsed time between pickup and return
// (date + time-of-day), not a naive calendar-day difference, because the two
// driven modes bill on different cycle lengths:
//   - Self-drive: 24-hour cycle. Any duration up to 24h is 1 billable day;
//     each additional 24h (or part thereof) is another day.
//   - Chauffeur: 12-hour cycle. Any duration up to 12h is 1 billable day
//     (e.g. 8:00 AM-8:00 PM); each additional 12h (or part thereof) is
//     another day. EXCEPT when the return time of day is later than the
//     pickup time of day (a daytime hire, e.g. 7:00 AM-7:00 PM): then each
//     calendar day is its own hire of that many hours - 4 calendar days of
//     7 AM-7 PM bill 4 days, not the 7 cycles that 84 continuous hours would
//     (the nights in between are not hired). One 12-hour shift a day: a
//     day longer than 12 hours is still 1 day per date. Overnight / same-clock-time rentals (return time
//     at or before the pickup time) are continuous, as before.
// A configurable grace period (default 29 minutes) only applies to the
// self-drive cycle, absorbing minor lateness at each 24h boundary so a
// return that's a few minutes over doesn't silently trigger a full extra
// day's charge. Chauffeur bookings have no grace period per the spec.
const MINUTES_PER_HOUR = 60;
export const SELF_DRIVE_CYCLE_HOURS = 24;
export const CHAUFFEUR_CYCLE_HOURS = 12;
export const DEFAULT_GRACE_PERIOD_MINUTES = 29;

const TIME_SLOT_PATTERN = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i;
// The website stores 24-hour times ("09:00", "17:00"); the app's own slots are "9:00 AM". Both must be read the same way.
const TIME_24H_PATTERN = /^(\d{1,2}):(\d{2})(?::\d{2})?$/;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// A bare 'YYYY-MM-DD' string parses as UTC midnight in JS, which shifts to
// the previous calendar day in any timezone behind UTC (e.g. renders Aug 1
// as Jul 31 in America/New_York) - every other date shape here (a Date
// object, or a full datetime string) already carries real local time and
// doesn't have this problem. Only date-only strings need the special case:
// split the literal Y/M/D and construct the Date from local components.
function parseDateOnly(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function toISODate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/**
 * True once the booking's scheduled pickup time has passed - the trip has STARTED. From then on (Terms of Service 5.2) nothing is refunded:
 * shortening or cancelling does not credit unused days. Mirrors the server's check (cancel-booking / modify-booking).
 */
export function hasTripStarted(startDate, pickupTime, now = new Date()) {
  if (!startDate) return false;
  return combineDateAndTime(startDate, pickupTime || '10:00 AM').getTime() <= now.getTime();
}

// Combines a date-only value (Date, ISO date string, or datetime string)
// with a 12-hour time-slot string (e.g. "8:00 AM", as produced by
// checkout's TimeSlotPicker) into a single Date. Falls back to the date's
// own time component if no time string is given.
function combineDateAndTime(date, time) {
  const base = typeof date === 'string' && DATE_ONLY_PATTERN.test(date) ? parseDateOnly(date) : new Date(date);
  const text = time ? String(time).trim() : '';
  const match24 = text ? TIME_24H_PATTERN.exec(text) : null;
  if (match24 && Number(match24[1]) <= 23 && Number(match24[2]) <= 59) {
    const combined24 = new Date(base);
    combined24.setHours(Number(match24[1]), Number(match24[2]), 0, 0);
    return combined24;
  }
  const match = text ? TIME_SLOT_PATTERN.exec(text) : null;
  if (!match) return base;
  const [, hourStr, minuteStr, meridiem] = match;
  let hour = parseInt(hourStr, 10) % 12;
  if (meridiem.toUpperCase() === 'PM') hour += 12;
  const combined = new Date(base);
  combined.setHours(hour, parseInt(minuteStr, 10), 0, 0);
  return combined;
}

// The calendar length of a driver (chauffeur) trip, for long-trip tiers. A daytime hire (return time of day later than pickup, e.g.
// 7 AM-7 PM) is one day per date hired; a continuous or overnight hire is one day per date too (return date included), never more than
// its 12-hour cycles. Same rule in
// modify-booking (_shared/modifyPricing.ts) and the website (lib/data/pricing.ts).
export function chauffeurTripDays(pickupAt, returnAt, durationMinutes) {
  const dailyMinutes = returnAt.getHours() * MINUTES_PER_HOUR + returnAt.getMinutes() - (pickupAt.getHours() * MINUTES_PER_HOUR + pickupAt.getMinutes());
  const calendarDays = Math.round(
    (Date.UTC(returnAt.getFullYear(), returnAt.getMonth(), returnAt.getDate()) - Date.UTC(pickupAt.getFullYear(), pickupAt.getMonth(), pickupAt.getDate())) / 86400000
  ) + 1;
  if (dailyMinutes > 0 && calendarDays >= 1) return calendarDays;
  // Continuous: one day per calendar date (return date included), never more than the 12-hour cycles - the same count it is billed at.
  return Math.max(1, Math.min(calendarDays, Math.ceil(durationMinutes / (CHAUFFEUR_CYCLE_HOURS * MINUTES_PER_HOUR))));
}

// Picks the richest length-of-stay tier the trip qualifies for (highest
// minDays that's still <= billableDays) - tiers don't stack, matching
// Airbnb's own weekly/monthly discount behavior (a 30-night stay gets the
// monthly rate, not weekly-on-top-of-monthly).
function pickLengthOfStayTier(tiers, billableDays) {
  if (!tiers?.length) return null;
  const eligible = tiers.filter((t) => t?.minDays > 0 && billableDays >= t.minDays);
  if (!eligible.length) return null;
  return eligible.reduce((best, t) => (t.minDays > best.minDays ? t : best));
}

// The long-trip tier a MODIFICATION may use. The tier is decided by the FIRST booking (bookings.long_trip_discount): a change keeps it, or
// drops to a lower tier of the car when the trip becomes shorter than it needs, but never gains a tier the first booking didn't have - so
// extending a 5-day trip past 14 days does not discount the whole trip. Same rule in modify-booking, the website and wopecar-admin.
export function modifyLengthOfStayTier(lockedTier, carTiers, billableDays) {
  if (!lockedTier || !(Number(lockedTier.minDays) > 0) || !(Number(lockedTier.value) > 0)) return null;
  if (billableDays >= Number(lockedTier.minDays)) return lockedTier;
  return pickLengthOfStayTier((carTiers ?? []).filter((t) => Number(t?.minDays) < Number(lockedTier.minDays)), billableDays);
}

// The long-trip discount on travel add-ons: a percentage tier takes the same % off them as off the rental; a flat tier is a fixed amount
// off the rental only.
export function longTripAddonsDiscount(addonsCost, tier) {
  if (!tier || tier.type !== 'percentage' || !(Number(tier.value) > 0) || !(addonsCost > 0)) return 0;
  return Math.round(Math.min(addonsCost, addonsCost * (Number(tier.value) / 100)) * 100) / 100;
}

// "5% off 14+ days" / "GH₵200 off 7+ days" - a tier's own terms, for the
// long-trip discount line and the "book longer" hint at checkout.
export function describeLengthOfStayTier(tier) {
  const amount = tier.type === 'flat' ? `GH₵${Number(tier.value).toLocaleString('en-GH')}` : `${Number(tier.value)}%`;
  return `${amount} off ${tier.minDays}+ days`;
}

// Breakdown label for an applied tier, e.g. "Long-trip discount (5% off 14+ days)".
export function lengthOfStayLabel(tier) {
  return tier ? `Long-trip discount (${describeLengthOfStayTier(tier)})` : 'Long-trip discount';
}

// The next richer tier the trip does NOT reach yet (lowest minDays above
// billableDays) - for "Book 14+ days to get 5% off".
export function nextLengthOfStayTier(tiers, billableDays) {
  const valid = (tiers ?? []).filter((t) => t?.minDays > 0 && Number(t.value) > 0 && billableDays < t.minDays);
  if (!valid.length) return null;
  return valid.reduce((best, t) => (t.minDays < best.minDays ? t : best));
}

function discountAmount(base, discount) {
  if (!discount || !(discount.value > 0)) return 0;
  const amount = discount.type === 'percentage' ? base * (discount.value / 100) : discount.value;
  return Math.min(base, Math.max(0, amount));
}

// Same enabled + active-window check calculateRentalPricing() uses for the
// blanket discount, exposed for screens that want to show a strikethrough
// price before a trip's actual pickup date is known (e.g. the car listing/
// detail pages) - checked against `date` (defaults to today) instead of a
// booking's pickup date.
export function isBlanketDiscountActive(discount, date = new Date()) {
  if (!discount?.enabled || !(discount.value > 0)) return false;
  const dateOnly = stripTimeToDateOnly(date);
  const startsAt = discount.startsAt ? parseDateOnly(discount.startsAt) : null;
  const endsAt = discount.endsAt ? parseDateOnly(discount.endsAt) : null;
  return (!startsAt || dateOnly >= startsAt) && (!endsAt || dateOnly <= endsAt);
}

// The discounted per-day price for display when isBlanketDiscountActive() is
// true - e.g. the base pricePerDay shown (with strikethrough) on a listing
// before any specific dates are picked.
export function applyBlanketDiscount(base, discount) {
  return base - discountAmount(base, discount);
}

// Same "a car's own discount wins" rule calculateRentalPricing() applies -
// true if EITHER the car's own discount or the app-wide discount is active,
// checking the car's own first. Lets listing/detail screens show the same
// strikethrough price they'd actually get at checkout without duplicating
// the fallback logic themselves.
export function isAnyDiscountActive(discount, appWideDiscount = getAppWideDiscount(), date = new Date()) {
  return isBlanketDiscountActive(discount, date) || isBlanketDiscountActive(appWideDiscount, date);
}

// Discounted price using whichever discount isAnyDiscountActive() picked -
// the car's own if active, else the app-wide one, else `base` unchanged.
export function applyAnyDiscount(base, discount, appWideDiscount = getAppWideDiscount(), date = new Date()) {
  if (isBlanketDiscountActive(discount, date)) return applyBlanketDiscount(base, discount);
  if (isBlanketDiscountActive(appWideDiscount, date)) return applyBlanketDiscount(base, appWideDiscount);
  return base;
}

function stripTimeToDateOnly(date) {
  const d = typeof date === 'string' && DATE_ONLY_PATTERN.test(date) ? parseDateOnly(date) : new Date(date);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

// Calculates billable rental days and cost from pickup/return date + time,
// applying the correct billing cycle for the driven mode, then layers on
// per-date custom pricing and discounts:
//   - getDatePrice(isoDate) - optional lookup for a vendor/admin-set custom
//     price on a specific calendar date; falls back to `dailyRate` for any
//     date it returns nothing for. Each billable day is priced against the
//     calendar date it actually falls on (startDate + i days), not a flat
//     per-booking rate, so a rental spanning a priced "surge" date and a
//     normal date bills each day correctly.
//   - lengthOfStayDiscounts - optional [{minDays, type, value}] tiers (like
//     Airbnb's weekly/monthly discount), applied to the summed rental cost
//     before the blanket discount.
//   - discount - optional {enabled, type, value, startsAt, endsAt} blanket
//     promotional discount, applied after the length-of-stay discount and
//     only when enabled and the pickup date falls inside its window (an
//     unset startsAt/endsAt means no bound on that side).
//   - appWideDiscount - the admin-only, site-wide discount (same shape as
//     `discount`, read live via getAppWideDiscount() unless overridden).
//     Only applied when the car's own `discount` is NOT active for this
//     pickup date - a car's own discount always takes priority, so this
//     never stacks on top of or overrides a vendor/admin's per-car choice.
export function calculateRentalPricing({
  startDate,
  endDate,
  pickupTime,
  returnTime,
  drivenBy,
  dailyRate = 0,
  useGracePeriod = true,
  gracePeriodMinutes = DEFAULT_GRACE_PERIOD_MINUTES,
  getDatePrice,
  lengthOfStayDiscounts,
  // A modification passes the tier it may use instead of picking one from the new length: a tier, null (none), or a function of the
  // billable days (e.g. (days) => modifyLengthOfStayTier(booking.longTripDiscount, car.lengthOfStayDiscounts, days)).
  lengthOfStayTier,
  discount,
  appWideDiscount = getAppWideDiscount(),
}) {
  const pickupAt = combineDateAndTime(startDate, pickupTime);
  const returnAt = combineDateAndTime(endDate, returnTime);
  // Wall-clock minutes (not elapsed milliseconds): a clock change in the viewer's timezone mid-trip adds or removes an hour of elapsed time,
  // which pushed a 96-hour rental to 97 hours - beyond the 29-minute grace - and billed an extra day.
  const wallClockMs = (d) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes());
  const durationMinutes = Math.max(0, Math.round((wallClockMs(returnAt) - wallClockMs(pickupAt)) / (1000 * 60)));

  const isChauffeur = drivenBy === 'Chauffeur';
  const cycleHours = isChauffeur ? CHAUFFEUR_CYCLE_HOURS : SELF_DRIVE_CYCLE_HOURS;
  const cycleMinutes = cycleHours * MINUTES_PER_HOUR;
  const graceMinutes = !isChauffeur && useGracePeriod ? gracePeriodMinutes : 0;

  let billableDays = Math.max(1, Math.ceil((durationMinutes - graceMinutes) / cycleMinutes));
  if (isChauffeur) {
    const dailyMinutes = returnAt.getHours() * MINUTES_PER_HOUR + returnAt.getMinutes() - (pickupAt.getHours() * MINUTES_PER_HOUR + pickupAt.getMinutes());
    const calendarDays = Math.round(
      (Date.UTC(returnAt.getFullYear(), returnAt.getMonth(), returnAt.getDate()) - Date.UTC(pickupAt.getFullYear(), pickupAt.getMonth(), pickupAt.getDate())) / 86400000
    ) + 1;
    if (dailyMinutes > 0 && calendarDays >= 1) {
      // Daytime hire: one day per date, however long the day (one 12-hour shift a day - a 6 AM-8:30 PM day is still 1).
      billableDays = calendarDays;
    } else if (calendarDays >= 1) {
      // Continuous / overnight hire (return time of day at or before pickup, e.g. 10 AM to 10 AM): the driver works ONE 12-hour shift a
      // day, and the return date counts as a day - so one day per calendar date (26 Dec 10 AM - 9 Jan 10 AM is 15 days, not 28). Never more
      // than the 12-hour cycles it spans, so a single overnight shift (7 PM - 7 AM) is still 1 day.
      billableDays = Math.max(1, Math.min(calendarDays, billableDays));
    }
  }

  // Long-trip tiers ("10% off 28+ days") count calendar days, not billing units: a driver trip bills 12-hour shifts, so 10 AM to 10 AM over
  // 14 days is 28 billed units but a 14-day trip. Self-drive bills 24-hour days, so its trip days are its billable days.
  const tripDays = isChauffeur ? chauffeurTripDays(pickupAt, returnAt, durationMinutes) : billableDays;

  const pickupDateOnly = new Date(pickupAt.getFullYear(), pickupAt.getMonth(), pickupAt.getDate());
  const dailyBreakdown = [];
  let baseRentalCost = 0;
  for (let i = 0; i < billableDays; i++) {
    const date = new Date(pickupDateOnly.getFullYear(), pickupDateOnly.getMonth(), pickupDateOnly.getDate() + i);
    const iso = toISODate(date);
    const rate = getDatePrice?.(iso) ?? dailyRate;
    dailyBreakdown.push({ date: iso, rate });
    baseRentalCost += rate;
  }

  const appliedLengthOfStayTier = typeof lengthOfStayTier === 'function'
    ? lengthOfStayTier(tripDays)
    : lengthOfStayTier !== undefined ? lengthOfStayTier : pickLengthOfStayTier(lengthOfStayDiscounts, tripDays);
  const lengthOfStayDiscountAmount = appliedLengthOfStayTier
    ? discountAmount(baseRentalCost, appliedLengthOfStayTier)
    : 0;
  const afterLengthOfStay = baseRentalCost - lengthOfStayDiscountAmount;

  const isDiscountActiveOn = (d) => {
    if (!d?.enabled) return false;
    const startsAt = d.startsAt ? parseDateOnly(d.startsAt) : null;
    const endsAt = d.endsAt ? parseDateOnly(d.endsAt) : null;
    return (!startsAt || pickupDateOnly >= startsAt) && (!endsAt || pickupDateOnly <= endsAt);
  };

  let blanketDiscountAmount = 0;
  let appliedDiscountSource = null;
  if (isDiscountActiveOn(discount)) {
    blanketDiscountAmount = discountAmount(afterLengthOfStay, discount);
    appliedDiscountSource = 'car';
  } else if (isDiscountActiveOn(appWideDiscount)) {
    blanketDiscountAmount = discountAmount(afterLengthOfStay, appWideDiscount);
    appliedDiscountSource = 'app_wide';
  }

  const rentalCost = afterLengthOfStay - blanketDiscountAmount;

  return {
    pickupAt,
    returnAt,
    durationMinutes,
    durationHours: durationMinutes / MINUTES_PER_HOUR,
    cycleHours,
    billableDays,
    tripDays,
    dailyRate,
    dailyBreakdown,
    baseRentalCost,
    appliedLengthOfStayTier,
    lengthOfStayDiscountAmount,
    blanketDiscountAmount,
    appliedDiscountSource,
    totalDiscount: lengthOfStayDiscountAmount + blanketDiscountAmount,
    rentalCost,
  };
}

// --- Modifications: days already booked keep their price -----------------
// Yusif, Dec 24 2026: when a booking is changed, the days it already had keep the price the renter booked them at; only days that are
// new to the trip are charged at today's rates. A later price change (e.g. the December +5% removed on Dec 22) must never move the
// price of days already booked, up or down. WC-2026-5090 booked Dec 20-23 at 1,785/day, was extended to Dec 24 and was re-priced at
// 1,700 for all 5 days - it should have been 4 x 1,785 + 1 x 1,700.
//
// `pricing` is calculateRentalPricing() for the NEW dates (it carries today's per-date rates, the long-trip tier the change may use
// and the car's listing discount). `original` is what the booking holds now:
//   - startDate, billableDays: the days it was priced for (start date + N billed days, the same days calculateRentalPricing walks)
//   - rentalCost: the rental it was charged (net of its long-trip and listing discounts)
//   - longTripRental: the long-trip discount inside that rental (bookings.long_trip_discount_amount - long_trip_discount_addons)
//   - tier: the long-trip tier that rental was priced with (null for none)
// A day kept from the old dates costs its share of the old rental (so whatever discounts it had stay as they were); a new day costs
// today's rate with today's discounts. Only if the change moves the trip to a different long-trip tier (shortened below it) are the kept
// days re-discounted at the new tier. A trip moved to entirely new dates has no kept days and is priced at today's rates as before.
export function keepBookedDayPrices(pricing, original) {
  const oldDays = Math.round(Number(original?.billableDays));
  const oldRental = Number(original?.rentalCost);
  if (!pricing || !original?.startDate || !(oldDays > 0) || !Number.isFinite(oldRental) || oldRental < 0) return pricing;
  const start = parseDateOnly(String(original.startDate).slice(0, 10));
  const oldDates = new Set();
  for (let i = 0; i < oldDays; i++) {
    oldDates.add(toISODate(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i)));
  }
  const kept = pricing.dailyBreakdown.filter((d) => oldDates.has(d.date));
  if (!kept.length) return pricing;
  const added = pricing.dailyBreakdown.filter((d) => !oldDates.has(d.date));

  const oldTier = original.tier ?? null;
  const newTier = pricing.appliedLengthOfStayTier ?? null;
  const sameTier = (!oldTier && !newTier)
    || (!!oldTier && !!newTier && oldTier.type === newTier.type && Number(oldTier.value) === Number(newTier.value));
  const pct = (t) => (t?.type === 'percentage' ? Math.min(Math.max(Number(t.value) / 100, 0), 0.99) : 0);

  const share = kept.length / oldDays;
  let keptRental = oldRental * share;
  let keptLongTrip = Math.max(0, Number(original.longTripRental) || 0) * share;
  if (!sameTier) {
    // Undo the old tier on the kept days, then apply the one the changed trip gets.
    const keptBeforeTier = oldTier?.type === 'percentage' ? keptRental / (1 - pct(oldTier)) : keptRental + keptLongTrip;
    keptLongTrip = keptBeforeTier * pct(newTier);
    keptRental = keptBeforeTier - keptLongTrip;
  }

  // New days: today's rate, less the long-trip tier, less the car's listing discount (the same share calculateRentalPricing took off).
  const addedBase = added.reduce((sum, d) => sum + d.rate, 0);
  const addedLongTrip = addedBase * pct(newTier);
  const afterLengthOfStay = pricing.baseRentalCost - pricing.lengthOfStayDiscountAmount;
  const listingFactor = afterLengthOfStay > 0 ? pricing.rentalCost / afterLengthOfStay : 1;
  const addedRental = (addedBase - addedLongTrip) * listingFactor;

  const keptRate = (keptRental + keptLongTrip) / kept.length;
  let rental = keptRental + addedRental;
  let longTrip = keptLongTrip + addedLongTrip;
  // A flat tier (none are set today) the kept days don't already carry comes off the whole rental once.
  if (newTier?.type === 'flat' && !sameTier) {
    const flat = Math.min(Math.max(Number(newTier.value) || 0, 0), rental);
    rental -= flat;
    longTrip += flat;
  }

  const round2 = (n) => Math.round(n * 100) / 100;
  return {
    ...pricing,
    dailyBreakdown: pricing.dailyBreakdown.map((d) => (oldDates.has(d.date) ? { ...d, rate: round2(keptRate), booked: true } : d)),
    keptDays: kept.length,
    addedDays: added.length,
    lengthOfStayDiscountAmount: round2(longTrip),
    rentalCost: round2(rental),
  };
}

// The `original` keepBookedDayPrices() needs, from a booking as stored. The tier its rental was priced with is the one a modification
// would get for the booking's CURRENT dates (the first booking's tier, or a lower one if an earlier change shortened it).
export function bookedRentalForModify({
  startDate, endDate, pickupTime, returnTime, drivenBy, billableDays, rentalCost, longTripDiscountAmount, longTripDiscountAddons,
  lockedTier, carTiers,
}) {
  if (!startDate || !endDate || rentalCost == null) return null;
  const current = calculateRentalPricing({
    startDate, endDate, pickupTime, returnTime, drivenBy,
    lengthOfStayTier: (tripDays) => modifyLengthOfStayTier(lockedTier ?? null, carTiers ?? [], tripDays),
  });
  const longTripRental = Math.max(0, (Number(longTripDiscountAmount) || 0) - (Number(longTripDiscountAddons) || 0));
  return {
    startDate,
    billableDays: Number(billableDays) > 0 ? Number(billableDays) : current.billableDays,
    rentalCost: Number(rentalCost),
    longTripRental,
    // A booking whose stored discount is 0 was not discounted, whatever its tier says (e.g. made before tiers existed).
    tier: longTripRental > 0 ? current.appliedLengthOfStayTier : null,
  };
}

// --- WopeCare (damage protection add-on) -------------------------------
// WopeCare is a WopeCar-direct damage protection benefit offered at
// checkout - explicitly NOT insurance. Rate is a percentage of the car's
// own pricePerDay, charged per billable day; `coverage` is the maximum
// eligible incidental-damage amount that plan protects against, not a
// price. Colors reference the same brand-fixed COLORS every plan badge
// elsewhere in the app already uses, rather than re-hardcoding hex here.
export const WOPECARE_PLANS = {
  none: {
    id: 'none',
    name: 'No Protection',
    rate: 0,
    coverage: 0,
    description: 'You remain responsible for all damage costs',
  },
  basic: {
    id: 'basic',
    name: 'WopeCare Basic',
    label: 'Essential Protection',
    rate: 0.08,
    coverage: 1500,
    color: COLORS.teal,
    features: [
      'Scratches & scuffs',
      'Minor dents',
      'Minor bumper & body damage',
      '24/7 roadside assistance',
    ],
  },
  plus: {
    id: 'plus',
    name: 'WopeCare Plus',
    label: 'Most Popular',
    rate: 0.12,
    coverage: 3000,
    color: COLORS.navy,
    features: [
      'Scratches & scuffs',
      'Minor dents',
      'Minor bumper & body damage',
      'More protection for unexpected damage',
      '24/7 roadside assistance',
    ],
  },
  premium: {
    id: 'premium',
    name: 'WopeCare Premium',
    label: 'Maximum Protection',
    rate: 0.16,
    coverage: 5000,
    color: COLORS.orange,
    features: [
      'Scratches & scuffs',
      'Minor dents',
      'Minor bumper & body damage',
      'Our highest incidental damage protection',
      '24/7 roadside assistance',
    ],
  },
};

// Total WopeCare cost for the whole trip - `days` should be the same
// billableDays calculateRentalPricing() already computed for this booking,
// not a naive calendar-day count, so WopeCare bills on the same cycle as
// the rental itself.
export function calculateWopeCareCost(pricePerDay, plan, days) {
  if (plan === 'none' || !plan) return 0;
  const dailyRate = pricePerDay * WOPECARE_PLANS[plan].rate;
  return Math.round(dailyRate * days * 100) / 100;
}

// Per-day WopeCare rate for display (e.g. "GH₵17.40/day") - independent of
// trip length, unlike calculateWopeCareCost() above.
export function calculateWopeCareDailyRate(pricePerDay, plan) {
  if (plan === 'none' || !plan) return 0;
  return Math.round(pricePerDay * WOPECARE_PLANS[plan].rate * 100) / 100;
}

// --- Vendor payout (admin-set, per car, hidden from the vendor entirely) --
// A car's payout_per_day (cars.payout_per_day, admin-only - see
// components/ui/RichTextEditor.tsx's sibling fields in wopecar-admin's
// CarFormModal for where it's set) is what WopeCar commits to pay the
// vendor per rental day, independent of what the renter is charged.
// `days` should be the same billableDays calculateRentalPricing() already
// computed for this booking, matching the WopeCare functions above -
// never a naive calendar-day count.
export function calculateVendorPayout(payoutPerDay, days) {
  if (!payoutPerDay || payoutPerDay <= 0) return 0;
  return Math.round(payoutPerDay * days * 100) / 100;
}

// WopeCar's commission on a booking - the full client total (bookings.
// total_cost: rental + add-ons + delivery fee + security deposit +
// WopeCare) minus what the vendor is paid out. Matches the business rule
// as specified: "WopeCar margin = client total − vendor payout total".
export function calculateWopeCarMargin(clientTotal, vendorPayout) {
  return Math.round((clientTotal - vendorPayout) * 100) / 100;
}
