import { formatTripDates, groupTripDocuments, tripDocumentLabel } from './tripDocuments';

describe('formatTripDates', () => {
  it('collapses the shared month and year', () => {
    expect(formatTripDates('2026-11-12', '2026-11-15')).toBe('12 – 15 Nov 2026');
  });
  it('spans months', () => {
    expect(formatTripDates('2026-11-28', '2026-12-02')).toBe('28 Nov – 2 Dec 2026');
  });
  it('spans years', () => {
    expect(formatTripDates('2026-12-30', '2027-01-02')).toBe('30 Dec 2026 – 2 Jan 2027');
  });
  it('handles a single day and missing dates', () => {
    expect(formatTripDates('2026-11-12', '2026-11-12')).toBe('12 Nov 2026');
    expect(formatTripDates(null, null)).toBeNull();
  });
});

describe('groupTripDocuments', () => {
  const booking = (id, startDate, carName) => ({ id, ref: `WC-${id}`, startDate, endDate: startDate, carName });

  it('puts every document for a booking in one trip, newest trip first, agreement first', () => {
    const groups = groupTripDocuments([
      { id: 'v1', type: 'vir_post', bookingId: 'a', booking: booking('a', '2026-10-01', 'Corolla'), createdAt: '2026-10-05' },
      { id: 'r2', type: 'rental_agreement', bookingId: 'b', booking: booking('b', '2026-11-20', 'Prado'), createdAt: '2026-11-20' },
      { id: 'r1', type: 'rental_agreement', bookingId: 'a', booking: booking('a', '2026-10-01', 'Corolla'), createdAt: '2026-10-01' },
    ]);
    expect(groups.map((g) => g.bookingId)).toEqual(['b', 'a']);
    expect(groups[1].carName).toBe('Corolla');
    expect(groups[1].ref).toBe('WC-a');
    expect(groups[1].docs.map((d) => d.id)).toEqual(['r1', 'v1']);
  });

  it('copes with no documents', () => {
    expect(groupTripDocuments([])).toEqual([]);
    expect(groupTripDocuments(undefined)).toEqual([]);
  });
});

describe('tripDocumentLabel', () => {
  it('names each type', () => {
    expect(tripDocumentLabel('rental_agreement')).toBe('Rental Agreement');
    expect(tripDocumentLabel('vir_pre')).toBe('Pick-up Inspection Report');
    expect(tripDocumentLabel('vir_post')).toBe('Return Inspection Report');
  });
});
