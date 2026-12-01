// Groups the Documents Hub's trip paperwork (rental agreements + vehicle
// inspection reports) into one entry per booking, newest trip first, so
// app/documents.js can show a collapsible card per trip labelled with the
// car and dates instead of a flat list of raw booking uuids.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const DOC_ORDER = { rental_agreement: 0, vir_pre: 1, vir_post: 2 };

function parseDate(value) {
  // bookings.start_date/end_date are plain 'YYYY-MM-DD' - read them as local
  // calendar dates so a timezone offset can't shift the day.
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value ?? '');
  if (!match) return null;
  return { year: Number(match[1]), month: Number(match[2]) - 1, day: Number(match[3]) };
}

/** "12 – 15 Nov 2026", "28 Nov – 2 Dec 2026", "30 Dec 2026 – 2 Jan 2027". */
export function formatTripDates(startDate, endDate) {
  const start = parseDate(startDate);
  const end = parseDate(endDate);
  if (!start && !end) return null;
  const fmt = (d, withYear) => `${d.day} ${MONTHS[d.month]}${withYear ? ` ${d.year}` : ''}`;
  if (!start || !end) return fmt(start ?? end, true);
  if (start.year !== end.year) return `${fmt(start, true)} – ${fmt(end, true)}`;
  if (start.month !== end.month) return `${fmt(start, false)} – ${fmt(end, true)}`;
  if (start.day === end.day) return fmt(end, true);
  return `${start.day} – ${fmt(end, true)}`;
}

/**
 * @param docs normalized trip + VIR documents (services/documentsApi.js),
 *   each with bookingId and an optional booking { id, ref, startDate, endDate, carName }
 * @returns [{ bookingId, carName, ref, dates, startDate, docs }] newest trip first
 */
export function groupTripDocuments(docs) {
  const byBooking = new Map();
  (docs ?? []).forEach((doc) => {
    const key = doc.bookingId ?? null;
    if (!byBooking.has(key)) {
      byBooking.set(key, { bookingId: key, booking: doc.booking ?? null, latest: doc.createdAt ?? '', docs: [] });
    }
    const group = byBooking.get(key);
    if (!group.booking && doc.booking) group.booking = doc.booking;
    if ((doc.createdAt ?? '') > group.latest) group.latest = doc.createdAt;
    group.docs.push(doc);
  });

  return Array.from(byBooking.values())
    .map(({ bookingId, booking, latest, docs: list }) => ({
      bookingId,
      carName: booking?.carName ?? null,
      ref: booking?.ref ?? null,
      startDate: booking?.startDate ?? null,
      dates: formatTripDates(booking?.startDate, booking?.endDate),
      latest,
      docs: [...list].sort((a, b) => (DOC_ORDER[a.type] ?? 9) - (DOC_ORDER[b.type] ?? 9)),
    }))
    .sort((a, b) => {
      const byStart = (b.startDate ?? '').localeCompare(a.startDate ?? '');
      return byStart !== 0 ? byStart : (b.latest ?? '').localeCompare(a.latest ?? '');
    });
}

export function tripDocumentLabel(type) {
  if (type === 'rental_agreement') return 'Rental Agreement';
  if (type === 'vir_pre') return 'Pick-up Inspection Report';
  if (type === 'vir_post') return 'Return Inspection Report';
  return 'Document';
}
