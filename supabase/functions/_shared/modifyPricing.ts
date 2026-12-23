// Server-side re-pricing for modify-booking. The clients send their own totals, and nothing used to check them: a tampered request could
// pay for a tiny difference, and the clients themselves disagreed on add-on days, the security deposit, the promo and the driver cost
// after a change. These are the parts of a booking's price that follow simple, shared rules and are worked out here from what the server
// knows (stored add-on days, the car's current add-on prices, app_settings, the promo row), so every surface ends up with the same
// numbers. The rental cost and WopeCare cost still come from the client (seasonal prices and discounts live in the clients), but the
// caller range-checks the rental cost.

export type RegionalAddon = { name: string; type: string; price: number };
export type LengthOfStayTier = { minDays: number; type: string; value: number };

/** The richest tier the trip length qualifies for (tiers don't stack). Same as the clients' pickLengthOfStayTier. */
export function pickLengthOfStayTier(tiers: LengthOfStayTier[] | null | undefined, billableDays: number): LengthOfStayTier | null {
  const eligible = (tiers ?? []).filter((t) => Number(t?.minDays) > 0 && Number(t?.value) > 0 && billableDays >= Number(t.minDays));
  if (!eligible.length) return null;
  return eligible.reduce((best, t) => (Number(t.minDays) > Number(best.minDays) ? t : best));
}

/**
 * The long-trip tier a MODIFICATION may use. It is decided by the FIRST booking (bookings.long_trip_discount): a change keeps it, or drops to
 * a lower tier of the car when the trip becomes shorter than it needs, but never gains one the first booking didn't have (extending a 5-day
 * trip past 14 days must not discount the whole trip). Same rule in the app, the website and wopecar-admin.
 */
export function modifyLengthOfStayTier(locked: LengthOfStayTier | null | undefined, carTiers: LengthOfStayTier[] | null | undefined, billableDays: number): LengthOfStayTier | null {
  if (!locked || !(Number(locked.minDays) > 0) || !(Number(locked.value) > 0)) return null;
  if (billableDays >= Number(locked.minDays)) return locked;
  return pickLengthOfStayTier((carTiers ?? []).filter((t) => Number(t?.minDays) < Number(locked.minDays)), billableDays);
}

/**
 * The trip length long-trip tiers count: calendar days, not billing units. A driver (chauffeur) trip bills 12-hour shifts, so 10 AM to 10 AM
 * over 14 days used to bill 28 units. Daytime hire (return time of day later than pickup) = one day per date hired; a continuous or
 * overnight hire = one day per date (return date included), never more than its 12-hour cycles. Self-drive keeps its billable days. Same rule in the app's
 * constants/pricing.js (chauffeurTripDays) and the website's lib/data/pricing.ts.
 */
export function longTripDays(driveType: string | null, billableDays: number, pickupAt: Date, returnAt: Date): number {
  if (driveType !== 'Chauffeur') return billableDays;
  const wallClock = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes());
  const minutes = Math.max(0, Math.round((wallClock(returnAt) - wallClock(pickupAt)) / 60000));
  const dailyMinutes = returnAt.getHours() * 60 + returnAt.getMinutes() - (pickupAt.getHours() * 60 + pickupAt.getMinutes());
  const calendarDays = Math.round((Date.UTC(returnAt.getFullYear(), returnAt.getMonth(), returnAt.getDate()) - Date.UTC(pickupAt.getFullYear(), pickupAt.getMonth(), pickupAt.getDate())) / 86400000) + 1;
  if (dailyMinutes > 0 && calendarDays >= 1) return calendarDays;
  // Continuous: one day per calendar date (return date included), never more than the 12-hour cycles.
  return Math.max(1, Math.min(calendarDays, Math.ceil(minutes / 720)));
}

/** The long-trip discount on travel add-ons: a percentage tier takes the same % off them; a flat tier is a fixed amount off the rental only. */
export function longTripAddonsDiscount(addonsCost: number, tier: LengthOfStayTier | null): number {
  if (!tier || tier.type !== 'percentage' || !(Number(tier.value) > 0) || !(addonsCost > 0)) return 0;
  return Math.round(Math.min(addonsCost, addonsCost * (Number(tier.value) / 100)) * 100) / 100;
}

export type ModifyPricingInput = {
  /** 'Chauffeur' or 'Self-drive' (the car's drive type). */
  driveType: string | null;
  /** New billable days, already computed by the client with the shared billing rule. */
  billableDays: number;
  /** Rental cost for the new dates (after seasonal prices and discounts, before the promo). */
  rentalCost: number;
  wopecareTotalCost: number;
  /** The driver after this change: cost and days (null days = every billable day). */
  driver: { active: boolean; cost: number; days: number | null };
  /** Add-ons as stored on the booking (parallel arrays) and the car's current add-on definitions. */
  addonNames: string[] | null;
  addonDays: number[] | null;
  addonDefs: RegionalAddon[] | null;
  /** Fallback when an add-on can't be re-priced (definition removed): keep this cost. */
  currentAddonsCost: number;
  currentDeliveryFee: number;
  promo: { discountType: string | null; discountValue: number } | null;
  settings: Record<string, unknown>;
  /** The long-trip tier this change may use (modifyLengthOfStayTier); it also comes off the re-priced add-ons. */
  longTripTier?: LengthOfStayTier | null;
};

export type ModifyPricing = {
  addonDays: number[] | null;
  addonsCost: number;
  deliveryFee: number;
  securityDeposit: number;
  promoDiscount: number;
  totalCost: number;
  driverCoversAll: boolean;
  /** Long-trip discount taken off the add-ons (already inside addonsCost). */
  longTripAddons: number;
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

export function computeModifyPricing(i: ModifyPricingInput): ModifyPricing {
  const billable = Math.max(1, Math.round(i.billableDays));
  const isChauffeur = i.driveType === 'Chauffeur';

  // Add-ons: a per-day add-on can never run longer than the rental is billed for.
  let addonDays: number[] | null = null;
  let addonsCost = i.currentAddonsCost;
  let repriced = false;
  const names = i.addonNames ?? [];
  if (names.length > 0) {
    const defs = i.addonDefs ?? [];
    const days = names.map((_, idx) => Math.min(Math.max(1, Math.round(num(i.addonDays?.[idx], billable))), billable));
    const allPriced = names.every((n) => defs.some((d) => d.name === n));
    addonDays = days;
    if (allPriced) {
      repriced = true;
      addonsCost = round2(names.reduce((sum, name, idx) => {
        const def = defs.find((d) => d.name === name)!;
        return sum + (def.type === 'per_day' ? Number(def.price) * days[idx] : Number(def.price));
      }, 0));
    }
  } else {
    addonsCost = 0;
  }
  // The long-trip discount covers the travel add-ons too (only when they were re-priced here; a kept legacy cost stays as it was).
  let longTripAddons = 0;
  if (repriced) {
    longTripAddons = longTripAddonsDiscount(addonsCost, i.longTripTier ?? null);
    addonsCost = round2(addonsCost - longTripAddons);
  }

  // Delivery: self-drive only, and free while a WopeCar driver covers every day.
  const driverCoversAll = i.driver.active && !isChauffeur && (i.driver.days == null || i.driver.days >= billable);
  const standardDelivery = num(i.settings.self_drive_delivery_fee, 200);
  const deliveryFee = isChauffeur || driverCoversAll ? 0 : i.currentDeliveryFee > 0 ? i.currentDeliveryFee : standardDelivery;

  // Deposit: flat chauffeur amount for chauffeured / fully-driven trips, else 25% of rental + add-ons at or above the threshold, else flat.
  const subtotal = i.rentalCost + addonsCost;
  const securityDeposit = isChauffeur || driverCoversAll
    ? num(i.settings.chauffeur_security_deposit, 500)
    : subtotal < num(i.settings.security_deposit_threshold, 2000)
      ? num(i.settings.security_deposit_flat, 500)
      : round2(subtotal * num(i.settings.security_deposit_percentage, 0.25));

  // Promo: same base the app uses (rental + add-ons), a flat code stays flat, never more than that base.
  let promoDiscount = 0;
  if (i.promo) {
    const raw = i.promo.discountType === 'percentage' ? subtotal * (i.promo.discountValue / 100) : i.promo.discountValue;
    promoDiscount = round2(Math.min(subtotal, Math.max(0, raw)));
  }

  const totalCost = round2(i.rentalCost + addonsCost + deliveryFee + securityDeposit + i.wopecareTotalCost + i.driver.cost - promoDiscount);
  return { addonDays, addonsCost, deliveryFee, securityDeposit, promoDiscount, totalCost, driverCoversAll, longTripAddons };
}
