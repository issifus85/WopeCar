import { useState, useEffect, useMemo } from 'react';
import { StyleSheet, Text, View, TextInput, TouchableOpacity, ActivityIndicator, ScrollView, Platform } from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { FONTS } from '../../constants/theme';
import { useAppTheme } from '../../contexts/ThemeContext';
import { useCurrency } from '../../contexts/CurrencyContext';
import {
  formatCurrency,
  useSelfDriveDeliveryFee,
  useWithDriverFeePerDay,
  calculateWithDriver,
  calculateSecurityDeposit,
  calculateRentalPricing,
  WOPECARE_PLANS,
  calculateWopeCareCost,
  calculateWopeCareDailyRate, applyDriverMode,
  lengthOfStayLabel,
  describeLengthOfStayTier,
  nextLengthOfStayTier,
  longTripAddonsDiscount } from '../../constants/pricing';
import { fetchCarById } from '../../services/carsApi';
import { getDatePriceMap } from '../../services/carPricingApi';
import { validatePromoCode } from '../../services/promoApi';
import { useCheckout } from '../../contexts/CheckoutContext';
import CheckoutHeader from '../../components/CheckoutHeader';
import CheckoutFooterButton from '../../components/CheckoutFooterButton';
import { parseDateOnly } from '../../constants/dateUtils';
import { logCheckoutStep } from '../../services/analytics';

function formatDate(iso) {
  return parseDateOnly(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function toISODate(value) {
  const d = new Date(value);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export default function CheckoutSummaryScreen() {
  const { carId } = useLocalSearchParams();
  const router = useRouter();
  const { colors } = useAppTheme();
  const { activeCurrency } = useCurrency();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { draft, updateDraft } = useCheckout();

  // The car as fetched, viewed under the driver choice made on the first step (a self-drive car with a driver follows chauffeur rules).
  const [carData, setCarData] = useState(null);
  const car = useMemo(() => applyDriverMode(carData, !!draft.withDriver), [carData, draft.withDriver]);
  const [isLoading, setIsLoading] = useState(true);
  const [datePriceMap, setDatePriceMap] = useState({});

  useEffect(() => {
    logCheckoutStep({ step: 4, stepName: 'summary', carId });
  }, [carId]);

  useEffect(() => {
    fetchCarById(carId)
      .then(setCarData)
      .finally(() => setIsLoading(false));
  }, [carId]);

  // Per-date custom pricing for just this trip's range - falls back to the
  // car's base price_per_day for any date without an override (see
  // calculateRentalPricing's getDatePrice).
  // The price shown (and charged) depends on this lookup - December's +5% lives in it - so Proceed is
  // held until it has actually loaded. It used to be fire-and-forget with errors swallowed: on a slow or
  // failed fetch the renter silently saw (and could pay) the flat rate.
  const [datePricesStatus, setDatePricesStatus] = useState('loading'); // 'loading' | 'ready' | 'error'
  const [datePricesAttempt, setDatePricesAttempt] = useState(0);
  useEffect(() => {
    if (!carId || !draft.startDate || !draft.endDate) return;
    let cancelled = false;
    setDatePricesStatus('loading');
    getDatePriceMap(carId, { fromDate: toISODate(draft.startDate), toDate: toISODate(draft.endDate) })
      .then((map) => {
        if (cancelled) return;
        setDatePriceMap(map);
        setDatePricesStatus('ready');
      })
      .catch(() => {
        if (!cancelled) setDatePricesStatus('error');
      });
    return () => {
      cancelled = true;
    };
  }, [carId, draft.startDate, draft.endDate, datePricesAttempt]);

  const pricing = useMemo(() => {
    if (!draft.startDate || !draft.endDate || !car) return null;
    return calculateRentalPricing({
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
  }, [draft.startDate, draft.endDate, draft.pickupTime, draft.returnTime, car, datePriceMap]);

  const days = pricing?.billableDays ?? 0;

  // Pairs each selected addon with the day count chosen on the previous
  // screen (draft.addons is {name, days}[]) - a per_day addon is billed for
  // that many days, not the full trip length.
  const selectedAddons = useMemo(() => {
    if (!car) return [];
    return (car.regionalAddons ?? [])
      .map((addon) => {
        const selection = draft.addons.find((a) => a.name === addon.name);
        return selection ? { ...addon, days: selection.days } : null;
      })
      .filter(Boolean);
  }, [car, draft.addons]);

  const isSelfDrive = car?.drivenBy === 'Self-drive';

  // Days grouped by the rate they bill at, so a trip that includes
  // seasonal custom-priced dates (car_date_prices, e.g. December) reads
  // "Standard rate x N + Seasonal rate x M" instead of leaving the renter to
  // wonder why the total isn't the car's listed daily rate x days. Only built
  // when at least one day differs from the car's normal rate; amounts are
  // pre-discount (the discount rows below subtract any promo/length-of-trip
  // reduction), so the groups sum to baseRentalCost.
  const rateGroups = useMemo(() => {
    if (!pricing?.dailyBreakdown?.length || !car) return [];
    const groups = [];
    pricing.dailyBreakdown.forEach(({ rate }) => {
      const seasonal = rate !== car.pricePerDay;
      const existing = groups.find((g) => g.rate === rate);
      if (existing) existing.days += 1;
      else groups.push({ rate, days: 1, seasonal });
    });
    return groups.some((g) => g.seasonal) ? groups : [];
  }, [pricing, car]);

  const rentalCost = pricing?.rentalCost ?? 0;
  const baseRentalCost = pricing?.baseRentalCost ?? 0;
  // The next long-trip tier this trip doesn't reach yet (e.g. "Book 14+ days to get 5% off").
  const nextTier = pricing && car ? nextLengthOfStayTier(car.lengthOfStayDiscounts, (pricing.tripDays ?? pricing.billableDays)) : null;
  const addonsGross = selectedAddons.reduce((sum, addon) => {
    return sum + (addon.type === 'per_day' ? addon.price * addon.days : addon.price);
  }, 0);
  // The long-trip discount covers the travel add-ons too (same % as the rental); one "Long-trip discount" row shows both parts.
  const longTripAddons = longTripAddonsDiscount(addonsGross, pricing?.appliedLengthOfStayTier ?? null);
  const longTripTotal = (pricing?.lengthOfStayDiscountAmount ?? 0) + longTripAddons;
  const addonsCost = addonsGross - longTripAddons;
  const subtotal = rentalCost + addonsCost;
  // Waived when a WopeCar driver is already coming with the car - there's
  // no separate self-service handover left to charge a delivery fee for.
  const liveSelfDriveDeliveryFee = useSelfDriveDeliveryFee();
  // A WopeCar driver for only SOME of the days leaves the renter self-driving the rest, so delivery fee and the normal
  // self-drive deposit still apply; only a driver for the whole trip waives delivery and uses the flat chauffeur deposit.
  const liveWithDriverFeePerDay = useWithDriverFeePerDay();
  const driverCalc = calculateWithDriver(draft.withDriver, draft.withDriverDays, days, liveWithDriverFeePerDay);
  const driverCoversAll = driverCalc.coversAll;
  const deliveryFee = isSelfDrive && !driverCoversAll ? liveSelfDriveDeliveryFee : 0;
  const securityDeposit = calculateSecurityDeposit(subtotal, car?.drivenBy, driverCoversAll);

  // Recomputed live from this screen's own `days` (not trusted from
  // draft.wopeCareDetails, a snapshot taken back on the addons screen) so
  // it stays correct if the renter goes back and changes dates after
  // picking a plan - same reasoning as rentalCost/addonsCost above.
  const wopeCarePlan = car && draft.wopeCare && draft.wopeCare !== 'none' ? WOPECARE_PLANS[draft.wopeCare] : null;
  const wopeCareDailyRate = wopeCarePlan ? calculateWopeCareDailyRate(car.pricePerDay, draft.wopeCare) : 0;
  const wopeCareCost = wopeCarePlan ? calculateWopeCareCost(car.pricePerDay, draft.wopeCare, days) : 0;

  // Self-drive-only add-on, recomputed live from the current admin-set rate
  // (same "never trust a stale draft snapshot" reasoning as the fields
  // above) - see constants/pricing.js's useWithDriverFeePerDay().
  const withDriverDailyRate = draft.withDriver ? liveWithDriverFeePerDay : 0;
  const withDriverCost = driverCalc.cost;

  // Recomputed from the promo's own discount shape (not a stored amount) so
  // it stays correct if the renter goes back and changes dates/addons after
  // applying a code - see the comment on CheckoutContext's EMPTY_DRAFT.
  const promoDiscountAmount = useMemo(() => {
    if (!draft.promoCode) return 0;
    const amount = draft.promoDiscountType === 'percentage'
      ? subtotal * (draft.promoDiscountValue / 100)
      : draft.promoDiscountValue;
    return Math.min(subtotal, Math.max(0, amount));
  }, [draft.promoCode, draft.promoDiscountType, draft.promoDiscountValue, subtotal]);

  const total = subtotal - promoDiscountAmount + deliveryFee + securityDeposit + wopeCareCost + withDriverCost;

  const [promoInput, setPromoInput] = useState('');
  const [isApplyingPromo, setIsApplyingPromo] = useState(false);
  const [promoError, setPromoError] = useState(null);

  const handleApplyPromo = async () => {
    if (!promoInput.trim()) return;
    setIsApplyingPromo(true);
    setPromoError(null);
    try {
      const result = await validatePromoCode(promoInput.trim(), days, toISODate(draft.startDate), toISODate(draft.endDate));
      updateDraft({ promoCode: result.code, promoDiscountType: result.discountType, promoDiscountValue: result.discountValue, promoMinDays: result.minDays });
      setPromoInput('');
    } catch (e) {
      setPromoError(e.message || 'Invalid promo code.');
    } finally {
      setIsApplyingPromo(false);
    }
  };

  // A code with a minimum length stops applying if the dates are later shortened below it.
  useEffect(() => {
    if (draft.promoCode && draft.promoMinDays && days > 0 && days < draft.promoMinDays) {
      setPromoError(`${draft.promoCode} needs a booking of at least ${draft.promoMinDays} days, so it was removed.`);
      updateDraft({ promoCode: null, promoDiscountType: null, promoDiscountValue: 0, promoMinDays: null });
    }
  }, [days, draft.promoCode, draft.promoMinDays]);

  const handleRemovePromo = () => {
    setPromoError(null);
    updateDraft({ promoCode: null, promoDiscountType: null, promoDiscountValue: 0, promoMinDays: null });
  };

  const handleContinue = () => {
    if (datePricesStatus !== 'ready') return;
    updateDraft({ totalCost: total });
    router.push({ pathname: '/checkout/form', params: { carId } });
  };

  if (isLoading || !car) {
    return (
      <View style={styles.centerState}>
        <ActivityIndicator size="large" color={colors.teal} />
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <CheckoutHeader title="Cost Breakdown" step={4} />

      <KeyboardAvoidingView
        style={styles.flex}
        // RN core's KeyboardAvoidingView 'height' behavior relies on
        // Android's classic windowSoftInputMode="adjustResize" window
        // resize to know the keyboard height - but this app's always-on
        // edgeToEdgeEnabled disables that classic resize path entirely
        // (edge-to-edge and adjustResize are fundamentally incompatible on
        // Android, not just on Android 15+), which is why the fixed "Proceed"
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
        <Text style={styles.carName}>{car.name}</Text>

        <View style={styles.tripCard}>
          <View style={styles.tripRow}>
            <Text style={styles.tripLabel}>Pickup</Text>
            <Text style={styles.tripValue}>{formatDate(draft.startDate)} · {draft.pickupTime}</Text>
          </View>
          <View style={styles.tripRow}>
            <Text style={styles.tripLabel}>Return</Text>
            <Text style={styles.tripValue}>{formatDate(draft.endDate)} · {draft.returnTime}</Text>
          </View>
          <View style={styles.tripRow}>
            <Text style={styles.tripLabel}>Location</Text>
            <Text style={styles.tripValue} numberOfLines={1}>{draft.pickupLocation}</Text>
          </View>
        </View>

        <Text style={styles.sectionTitle}>Cost Breakdown</Text>
        <View style={styles.costCard}>
          <View style={styles.costRow}>
            <Text style={styles.costLabel}>Rental ({days} {days === 1 ? 'day' : 'days'})</Text>
            {/* Before discounts: the discount rows below are taken off, so the rows add up to the total. */}
            <Text style={styles.costValue}>{formatCurrency(baseRentalCost, activeCurrency)}</Text>
          </View>

          {rateGroups.map((g) => (
            <View style={styles.costRow} key={`${g.seasonal}-${g.rate}`}>
              <Text style={[styles.costLabel, styles.rateLineLabel]}>
                {g.seasonal ? 'Seasonal rate' : 'Standard rate'}: {formatCurrency(g.rate, activeCurrency)} × {g.days} {g.days === 1 ? 'day' : 'days'}
              </Text>
              <Text style={[styles.costValue, styles.rateLineValue]}>{formatCurrency(g.rate * g.days, activeCurrency)}</Text>
            </View>
          ))}


          {selectedAddons.map((addon) => (
            <View style={styles.costRow} key={addon.name}>
              <Text style={styles.costLabel}>
                {addon.name}{addon.type === 'per_day' ? ` x ${addon.days} ${addon.days === 1 ? 'day' : 'days'}` : ''}
              </Text>
              <Text style={styles.costValue}>
                {formatCurrency(addon.type === 'per_day' ? addon.price * addon.days : addon.price, activeCurrency)}
              </Text>
            </View>
          ))}

          {longTripTotal > 0 && (
            <View style={styles.costRow}>
              <Text style={[styles.costLabel, styles.discountLabel]}>{lengthOfStayLabel(pricing.appliedLengthOfStayTier)}</Text>
              <Text style={styles.discountValue}>-{formatCurrency(longTripTotal, activeCurrency)}</Text>
            </View>
          )}

          {pricing?.blanketDiscountAmount > 0 && (
            <View style={styles.costRow}>
              <Text style={[styles.costLabel, styles.discountLabel]}>Listing discount</Text>
              <Text style={styles.discountValue}>-{formatCurrency(pricing.blanketDiscountAmount, activeCurrency)}</Text>
            </View>
          )}

          {!!nextTier && (
            <Text style={styles.longTripHint}>
              Book {nextTier.minDays}+ days to get {describeLengthOfStayTier(nextTier).replace(/ off .*$/, '')} off the rental{selectedAddons.length && nextTier.type === 'percentage' ? ' and travel add-ons' : ''}.
            </Text>
          )}

          {!!draft.withDriver && (
            <View style={styles.costRow}>
              <Text style={styles.costLabel}>With Driver ({driverCalc.driverDays === days ? `${days} ${days === 1 ? 'day' : 'days'}` : `${driverCalc.driverDays} of ${days} days`})</Text>
              <Text style={styles.costValue}>{formatCurrency(withDriverCost, activeCurrency)}</Text>
            </View>
          )}

          {wopeCarePlan ? (
            <View style={styles.costRow}>
              <Text style={styles.costLabel}>
                {wopeCarePlan.name} ({formatCurrency(wopeCareDailyRate, activeCurrency)}/day)
              </Text>
              <Text style={styles.costValue}>{formatCurrency(wopeCareCost, activeCurrency)}</Text>
            </View>
          ) : (
            <View style={styles.costRow}>
              <Text style={[styles.costLabel, styles.noProtectionLabel]}>No Protection Selected</Text>
              <TouchableOpacity onPress={() => router.push({ pathname: '/checkout/wopecare', params: { carId } })}>
                <Text style={styles.addProtectionLink}>Add Protection →</Text>
              </TouchableOpacity>
            </View>
          )}

          {isSelfDrive && (
            <View style={styles.costRow}>
              <Text style={styles.costLabel}>Delivery fee</Text>
              {driverCoversAll ? (
                <Text style={styles.costValue}>Waived (Driver Included)</Text>
              ) : (
                <Text style={styles.costValue}>{formatCurrency(deliveryFee, activeCurrency)}</Text>
              )}
            </View>
          )}

          <View style={styles.costRow}>
            <Text style={styles.costLabel}>Security deposit (refundable)</Text>
            <Text style={styles.costValue}>{formatCurrency(securityDeposit, activeCurrency)}</Text>
          </View>

          {promoDiscountAmount > 0 && (
            <View style={styles.costRow}>
              <Text style={[styles.costLabel, styles.discountLabel]}>Promo code ({draft.promoCode})</Text>
              <Text style={styles.discountValue}>-{formatCurrency(promoDiscountAmount, activeCurrency)}</Text>
            </View>
          )}

          <View style={styles.divider} />

          <View style={styles.costRow}>
            <Text style={styles.totalLabel}>Total</Text>
            <Text style={styles.totalValue}>{formatCurrency(total, activeCurrency)}</Text>
          </View>
        </View>

        <View style={styles.promoCard}>
          <Text style={styles.promoTitle}>Promo Code</Text>
          {draft.promoCode ? (
            <View style={styles.promoAppliedRow}>
              <View style={styles.promoAppliedInfo}>
                <Ionicons name="pricetag" size={16} color={colors.success} />
                <Text style={styles.promoAppliedText}>{draft.promoCode} applied</Text>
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
                editable={!isApplyingPromo}
              />
              <TouchableOpacity
                style={[styles.promoApplyButton, (!promoInput.trim() || isApplyingPromo) && styles.promoApplyButtonDisabled]}
                onPress={handleApplyPromo}
                disabled={!promoInput.trim() || isApplyingPromo}
              >
                {isApplyingPromo
                  ? <ActivityIndicator size="small" color={colors.white} />
                  : <Text style={styles.promoApplyButtonText}>Apply</Text>}
              </TouchableOpacity>
            </View>
          )}
          {!!promoError && <Text style={styles.promoErrorText}>{promoError}</Text>}
        </View>
      </ScrollView>

      <CheckoutFooterButton
        label={datePricesStatus === 'error' ? 'Retry loading prices' : datePricesStatus === 'loading' ? 'Loading prices…' : 'Proceed'}
        onPress={datePricesStatus === 'error' ? () => setDatePricesAttempt((n) => n + 1) : handleContinue}
        disabled={datePricesStatus === 'loading'}
      />
      </KeyboardAvoidingView>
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
  centerState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  carName: {
    fontFamily: FONTS.bold,
    fontSize: 18,
    color: colors.textPrimary,
    marginBottom: 16,
  },
  tripCard: {
    backgroundColor: colors.background,
    borderRadius: 12,
    padding: 16,
    marginBottom: 24,
    gap: 10,
  },
  tripRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 12,
  },
  tripLabel: {
    fontFamily: FONTS.medium,
    fontSize: 13,
    color: colors.textSubtle,
  },
  tripValue: {
    fontFamily: FONTS.semiBold,
    fontSize: 13,
    color: colors.textPrimary,
    flexShrink: 1,
    textAlign: 'right',
  },
  sectionTitle: {
    fontFamily: FONTS.bold,
    fontSize: 16,
    color: colors.textPrimary,
    marginBottom: 12,
  },
  costCard: {
    backgroundColor: colors.background,
    borderRadius: 12,
    padding: 16,
  },
  costRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  costLabel: {
    fontFamily: FONTS.regular,
    fontSize: 13,
    color: colors.textMuted,
    flexShrink: 1,
    paddingRight: 8,
  },
  costValue: {
    fontFamily: FONTS.medium,
    fontSize: 13,
    color: colors.textPrimary,
  },
  costValueGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  strikethroughValue: {
    fontFamily: FONTS.regular,
    fontSize: 12,
    color: colors.textSubtle,
    textDecorationLine: 'line-through',
  },
  discountLabel: {
    color: colors.success,
  },
  longTripHint: {
    fontFamily: FONTS.medium,
    fontSize: 12,
    color: colors.success,
    marginBottom: 8,
  },
  // Indented, lighter sub-lines under "Rental (N days)" itemising rate groups.
  rateLineLabel: {
    paddingLeft: 12,
    fontSize: 12,
    color: colors.textSubtle,
  },
  rateLineValue: {
    fontSize: 12,
    color: colors.textSubtle,
  },
  noProtectionLabel: {
    color: colors.textSubtle,
  },
  addProtectionLink: {
    fontFamily: FONTS.semiBold,
    fontSize: 13,
    color: colors.teal,
  },
  discountValue: {
    fontFamily: FONTS.semiBold,
    fontSize: 13,
    color: colors.success,
  },
  divider: {
    height: 1,
    backgroundColor: colors.border,
    marginVertical: 4,
    marginBottom: 12,
  },
  totalLabel: {
    fontFamily: FONTS.bold,
    fontSize: 15,
    color: colors.textPrimary,
  },
  totalValue: {
    fontFamily: FONTS.bold,
    fontSize: 17,
    color: colors.textPrimary,
  },
  promoCard: {
    backgroundColor: colors.background,
    borderRadius: 12,
    padding: 16,
    marginTop: 16,
  },
  promoTitle: {
    fontFamily: FONTS.semiBold,
    fontSize: 14,
    color: colors.textPrimary,
    marginBottom: 10,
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
  });
}
