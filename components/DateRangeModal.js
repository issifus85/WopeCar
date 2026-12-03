import { useState, useEffect, useMemo } from 'react';
import { StyleSheet, Text, View, TouchableOpacity, Modal, Pressable } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { FONTS } from '../constants/theme';
import { useAppTheme } from '../contexts/ThemeContext';
import { useCurrency } from '../contexts/CurrencyContext';
import { formatDayPrice } from '../constants/pricing';
import { useCarDailyPrices } from '../services/carPricingApi';
import { toISODate } from '../services/vendorCalendar';

const WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function isSameDay(a, b) {
  return !!a && !!b &&
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
}

function stripTime(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function buildMonthGrid(viewMonth) {
  const year = viewMonth.getFullYear();
  const month = viewMonth.getMonth();
  const firstDay = new Date(year, month, 1);
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const startWeekday = firstDay.getDay();

  const cells = [];
  for (let i = 0; i < startWeekday; i++) {
    cells.push(null);
  }
  for (let day = 1; day <= daysInMonth; day++) {
    cells.push(new Date(year, month, day));
  }
  return cells;
}

export function formatDateShort(date) {
  if (!date) return null;
  return `${MONTH_NAMES[date.getMonth()].slice(0, 3)} ${date.getDate()}`;
}

/**
 * minDate: the earliest selectable day (default today). Days before it are greyed out and the
 * previous-month arrow stops at its month.
 * allowedDates: days that stay selectable even if they fall before minDate or on a Sunday - used by
 * Modify Booking so a trip that has already started (possibly in an earlier month) can keep its
 * ORIGINAL pickup date while the return date is moved, without opening up every other past day.
 * preserveStartOnEdit: Modify Booking opens this already anchored to an existing, confirmed trip
 * (both startDate/endDate set) - a tap there means "adjust this end of my trip", never "start a
 * brand-new range". Without this, the plain fresh-pick state machine below treats "both dates
 * already set" the same as "nothing set yet", so literally any tap (including one meant only to
 * push the return date out) silently replaced the pickup date too - confirmed live on booking
 * WC-2026-9880, where a renter trying to extend their return date ended up with their pickup date
 * shifted forward by a day as well. A fresh pick (checkout, home search) has no existing trip to
 * protect, so it keeps the old "two dates picked -> next tap starts over" behavior.
 * carId + basePrice: when picking dates for one car (Modify Booking), each open day shows that day's rate under
 * the date - its car_date_prices price, else basePrice - like the admin Availability calendar. Home search has no
 * car, so it passes neither and shows no prices.
 * isDateBlocked: (day) => true for a day that can't be picked on top of the past-day rule. Defaults to "every Sunday", which
 * is right for a self-drive trip only: Modify Booking passes isSundayBlockedForCar() for the booking's current rule set (with
 * a WopeCar driver, or a chauffeur car, Sundays are open), and home search passes () => false because it covers every car.
 */
const blockEverySunday = (day) => day.getDay() === 0;

export default function DateRangeModal({ visible, onClose, startDate, endDate, onApply, minDate, allowedDates, preserveStartOnEdit, carId, basePrice, isDateBlocked = blockEverySunday }) {
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const today = stripTime(new Date());
  const minDay = minDate ? stripTime(minDate) : today;
  const allowed = (allowedDates ?? []).filter(Boolean).map(stripTime);
  const isAllowed = (day) => allowed.some((d) => isSameDay(d, day));
  const isDayDisabled = (day) => !isAllowed(day) && (day < minDay || isDateBlocked(day));
  // The calendar can go back as far as the earliest day that can actually be picked.
  const earliest = allowed.reduce((min, d) => (d < min ? d : min), minDay);
  const [viewMonth, setViewMonth] = useState(startDate ? stripTime(startDate) : today);
  const { activeCurrency } = useCurrency();
  const base = Number(basePrice) || 0;
  const dailyPrices = useCarDailyPrices(carId && base > 0 ? carId : null, toISODate(earliest));
  const hasSeasonalPrices = !!dailyPrices && Object.values(dailyPrices).some((p) => p !== base);
  const [tempStart, setTempStart] = useState(startDate ?? null);
  const [tempEnd, setTempEnd] = useState(endDate ?? null);

  useEffect(() => {
    if (visible) {
      setTempStart(startDate ?? null);
      setTempEnd(endDate ?? null);
      setViewMonth(startDate ? stripTime(startDate) : today);
    }
  }, [visible]);

  const goToMonth = (offset) => {
    setViewMonth(new Date(viewMonth.getFullYear(), viewMonth.getMonth() + offset, 1));
  };

  const canGoPrev =
    viewMonth.getFullYear() > earliest.getFullYear() ||
    (viewMonth.getFullYear() === earliest.getFullYear() && viewMonth.getMonth() > earliest.getMonth());

  const handleDayPress = (day) => {
    if (isDayDisabled(day)) return;
    if (preserveStartOnEdit && tempStart && tempEnd) {
      // Editing an already-confirmed trip: adjust whichever end of the range the tap is nearer
      // to extending/shrinking, instead of discarding the other date. "Clear" is still the way
      // to abandon this range and pick an entirely new one.
      if (day < tempStart) {
        setTempStart(day);
      } else {
        setTempEnd(day);
      }
      return;
    }
    if (!tempStart || (tempStart && tempEnd)) {
      setTempStart(day);
      setTempEnd(null);
    } else if (day < tempStart) {
      setTempStart(day);
      setTempEnd(null);
    } else {
      setTempEnd(day);
    }
  };

  const handleClear = () => {
    setTempStart(null);
    setTempEnd(null);
  };

  const handleApply = () => {
    if (tempStart && tempEnd) {
      onApply(tempStart, tempEnd);
      onClose();
    }
  };

  const cells = buildMonthGrid(viewMonth);

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable style={styles.sheet} onPress={(e) => e.stopPropagation()}>
          <View style={styles.header}>
            <Text style={styles.headerTitle}>Select Dates</Text>
            <TouchableOpacity onPress={onClose} hitSlop={10}>
              <Ionicons name="close" size={24} color={colors.textPrimary} />
            </TouchableOpacity>
          </View>

          <View style={styles.monthNav}>
            <TouchableOpacity
              onPress={() => goToMonth(-1)}
              disabled={!canGoPrev}
              hitSlop={10}
            >
              <Ionicons
                name="chevron-back"
                size={22}
                color={canGoPrev ? colors.textPrimary : colors.disabled}
              />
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
              if (!day) {
                return <View key={`empty-${index}`} style={styles.dayCell} />;
              }
              const isDisabled = isDayDisabled(day);
              const isStart = isSameDay(day, tempStart);
              const isEnd = isSameDay(day, tempEnd);
              const isInRange = tempStart && tempEnd && day > tempStart && day < tempEnd;
              const isToday = isSameDay(day, today);
              const dayPrice = dailyPrices && !isDisabled ? (dailyPrices[toISODate(day)] ?? base) : null;
              const isSpecialRate = dayPrice != null && dayPrice !== base;

              return (
                <TouchableOpacity
                  key={day.toISOString()}
                  style={[dailyPrices ? styles.dayCellPriced : styles.dayCell, isInRange && styles.dayCellInRange]}
                  onPress={() => handleDayPress(day)}
                  disabled={isDisabled}
                >
                  <View style={[
                    styles.dayCircle,
                    (isStart || isEnd) && styles.dayCircleSelected,
                    isToday && !isStart && !isEnd && styles.dayCircleToday,
                  ]}>
                    <Text style={[
                      styles.dayText,
                      isDisabled && styles.dayTextPast,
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

          {dailyPrices && (
            <Text style={styles.priceCaption}>
              Daily rates in {activeCurrency?.symbol ?? 'GH₵'}
              {hasSeasonalPrices ? ' · orange = seasonal rate' : ''}
            </Text>
          )}

          <View style={styles.footer}>
            <TouchableOpacity onPress={handleClear}>
              <Text style={styles.clearText}>Clear</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.applyButton, !(tempStart && tempEnd) && styles.applyButtonDisabled]}
              onPress={handleApply}
              disabled={!(tempStart && tempEnd)}
            >
              <Text style={styles.applyButtonText}>
                {tempStart && tempEnd
                  ? `${formatDateShort(tempStart)} - ${formatDateShort(tempEnd)}`
                  : 'Check Availability'}
              </Text>
            </TouchableOpacity>
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

function createStyles(colors) {
  return StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    padding: 20,
    paddingBottom: 30,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 16,
  },
  headerTitle: {
    fontFamily: FONTS.bold,
    fontSize: 18,
    color: colors.textPrimary,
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
    height: 52,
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
  dayTextSelected: {
    fontFamily: FONTS.semiBold,
    color: colors.white,
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 20,
  },
  clearText: {
    fontFamily: FONTS.semiBold,
    fontSize: 15,
    color: colors.textMuted,
  },
  applyButton: {
    backgroundColor: colors.orange,
    paddingHorizontal: 24,
    paddingVertical: 14,
    borderRadius: 10,
  },
  applyButtonDisabled: {
    backgroundColor: colors.disabled,
  },
  applyButtonText: {
    fontFamily: FONTS.semiBold,
    color: colors.white,
    fontSize: 15,
  },
  });
}
