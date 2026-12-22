// Supabase Edge Function - reminds renters who started a booking (app or
// website) but left before paying. Two reminders, email + push:
//
//   1. "Finish your booking" - 2 hours after the unpaid booking was created,
//      while it is still pending (expire_unpaid_bookings cancels unpaid
//      bookings with "Not paid in time" after 24 hours).
//   2. "Still need a car?" - 3 days after reminder 1, once the booking has been
//      released (cancelled "Not paid in time"). It invites them to book again.
//
// Neither reminder can pay the old booking itself (there is no "pay this
// unpaid booking" screen on either surface); both link to the car page, and a
// fresh attempt for the same car and dates replaces the old unpaid row
// (supersede_unpaid_bookings, 0160).
//
// Who is skipped:
//   - admin-created bookings (booking_source = 'admin') and staff accounts
//   - bookings replaced by a newer attempt ("Replaced by a newer booking
//     attempt..."): the newer attempt gets its own reminders
//   - reminder 1: anyone who has paid for any booking created at or after this one
//   - reminder 2: anyone who has made ANY booking (paid or not) after this one
//
// One message per renter per run: several unpaid cars from one checkout are
// listed together. bookings.unpaid_reminder_1_sent_at / _2_sent_at are one-shot
// guards (migration 0205), so each booking gets each reminder at most once.
// Reminder 2 needs reminder 1, so turning this on never emails old backlogs.
//
// Pass {"dryRun": true} to get back who would be reminded without sending or
// stamping anything.
//
// Deploy with: supabase functions deploy send-unpaid-booking-reminders --no-verify-jwt

import { createClient, SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { getInternalSecret, isTrustedInternalCaller, unauthorizedResponse } from '../_shared/cronAuth.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// Reminder 1 goes out once a booking is this old, and only while it is still
// inside the 24h hold (with an hour's margin before the cancel).
const FIRST_AFTER_MS = 2 * HOUR;
const FIRST_LATEST_MS = 23 * HOUR;
// Reminder 2 goes out this long after reminder 1. The upper bound stops a
// paused cron from sending very late reminders when it is switched back on.
const SECOND_AFTER_MS = 3 * DAY;
const SECOND_LATEST_MS = 6 * DAY;

const SITE_URL = 'https://wopecar.com';
const SUPPORT_EMAIL = 'support@wopecar.com';

type BookingRow = {
  id: string;
  booking_ref: string | null;
  renter_id: string;
  car_id: string;
  start_date: string;
  end_date: string;
  created_at: string;
  booking_source: string | null;
  cars: { name?: string; slug?: string | null } | null;
  renter: { email?: string | null; full_name?: string | null; role?: string | null } | null;
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function escapeHtml(value: unknown) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

function formatDate(isoDate: string) {
  // start_date / end_date are plain dates; pin to UTC so the day never shifts.
  return new Date(`${isoDate}T00:00:00Z`).toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}

function dateRange(row: BookingRow) {
  return row.start_date === row.end_date ? formatDate(row.start_date) : `${formatDate(row.start_date)} – ${formatDate(row.end_date)}`;
}

function carName(row: BookingRow) {
  return row.cars?.name?.trim() || 'your car';
}

function carUrl(row: BookingRow) {
  return row.cars?.slug ? `${SITE_URL}/book-a-car/${encodeURIComponent(row.cars.slug)}` : `${SITE_URL}/book-a-car`;
}

function firstName(fullName: string | null | undefined) {
  const first = (fullName ?? '').trim().split(/\s+/)[0];
  return first || 'there';
}

function emailShell(bodyHtml: string) {
  return `
  <div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;background:#f5f5f5;padding:32px 16px;">
    <div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:16px;overflow:hidden;">
      <div style="background:#154B59;padding:28px 24px;text-align:center;">
        <img src="https://qvactycnufaowwsiqdrz.supabase.co/functions/v1/logo-mark" alt="WopeCar" width="180" style="display:inline-block;height:auto;max-width:180px;" />
      </div>
      ${bodyHtml}
    </div>
  </div>`;
}

function buildEmailHtml({
  heading,
  paragraphs,
  rows,
  ctaHref,
  ctaLabel,
}: {
  heading: string;
  paragraphs: string[];
  rows: [string, string][];
  ctaHref: string;
  ctaLabel: string;
}) {
  const body = `
      <div style="padding:28px 24px;">
        <h1 style="font-size:18px;color:#154B59;margin:0 0 12px;text-align:center;">${escapeHtml(heading)}</h1>
        ${paragraphs.map((p) => `<p style="font-size:14px;line-height:1.5;color:#444444;margin:0 0 12px;">${escapeHtml(p)}</p>`).join('')}
        <table style="width:100%;border-collapse:collapse;font-size:14px;margin:8px 0 16px;">
          ${rows
            .map(
              ([label, value]) =>
                `<tr><td style="padding:6px 0;color:#5b6b6c;">${escapeHtml(label)}</td><td style="padding:6px 0;text-align:right;color:#154B59;">${escapeHtml(value)}</td></tr>`
            )
            .join('')}
        </table>
        <div style="text-align:center;margin-top:20px;">
          <a href="${escapeHtml(ctaHref)}" style="display:inline-block;background:#154B59;color:#ffffff;font-weight:bold;font-size:14px;padding:12px 28px;border-radius:10px;text-decoration:none;">${escapeHtml(ctaLabel)}</a>
        </div>
        <p style="font-size:12px;color:#888888;margin:20px 0 0;text-align:center;">Had trouble paying? Just reply to this email and our team will help you finish.</p>
      </div>`;
  return emailShell(body);
}

async function sendResendEmail(resendApiKey: string, payload: Record<string, unknown>) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${resendApiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Resend error: ${await res.text()}`);
}

export function firstReminderContent(name: string | null | undefined, rows: BookingRow[]) {
  const multi = rows.length > 1;
  const car = carName(rows[0]);
  return {
    subject: multi ? 'Your WopeCar booking isn’t finished yet' : `Your ${car} booking isn’t finished yet`,
    heading: 'Finish your booking',
    paragraphs: [
      `Hi ${firstName(name)},`,
      multi
        ? 'You started booking these cars on WopeCar but the payment wasn’t completed, so they aren’t reserved for you yet.'
        : `You started booking the ${car} on WopeCar but the payment wasn’t completed, so it isn’t reserved for you yet.`,
      'Unpaid bookings are released after 24 hours. Finish your booking now to lock in your dates.',
    ],
    ctaLabel: 'Finish my booking',
    pushTitle: 'Finish your booking',
    pushBody: multi
      ? 'Your cars aren’t reserved yet. Complete payment to lock in your dates.'
      : `The ${car} isn’t reserved yet. Complete payment to lock in your dates.`,
  };
}

export function secondReminderContent(name: string | null | undefined, rows: BookingRow[]) {
  const multi = rows.length > 1;
  const car = carName(rows[0]);
  return {
    subject: multi ? 'Still need a car?' : `Still need the ${car}?`,
    heading: 'Still need a car?',
    paragraphs: [
      `Hi ${firstName(name)},`,
      multi
        ? 'Your recent WopeCar booking wasn’t paid, so it has been released.'
        : `Your recent booking for the ${car} wasn’t paid, so it has been released.`,
      'If you still need a car, you can book again in a few minutes. Popular cars get booked fast, so book soon to get the one you want.',
    ],
    ctaLabel: 'Book again',
    pushTitle: 'Still need a car?',
    pushBody: multi
      ? 'Your unpaid booking was released. Book again in a few minutes.'
      : `Your unpaid booking for the ${car} was released. Book again in a few minutes.`,
  };
}

const SELECT = 'id, booking_ref, renter_id, car_id, start_date, end_date, created_at, booking_source, cars(name, slug), renter:renter_id(email, full_name, role)';

function groupByRenter(rows: BookingRow[]) {
  const groups = new Map<string, BookingRow[]>();
  for (const row of rows) {
    if (!groups.has(row.renter_id)) groups.set(row.renter_id, []);
    groups.get(row.renter_id)!.push(row);
  }
  return groups;
}

function isStaff(row: BookingRow) {
  const role = (row.renter?.role ?? '').toLowerCase();
  return role === 'admin' || role === 'super_admin' || role === 'staff';
}

/** Renter ids (of the given ones) that have a booking created after `since` matching `paidOnly`. */
async function rentersWithLaterBooking(
  admin: SupabaseClient,
  rows: BookingRow[],
  paidOnly: boolean,
): Promise<Set<string>> {
  const out = new Set<string>();
  if (rows.length === 0) return out;
  const renterIds = [...new Set(rows.map((r) => r.renter_id))];
  const earliest = rows.reduce((min, r) => (r.created_at < min ? r.created_at : min), rows[0].created_at);
  let query = admin
    .from('bookings')
    .select('id, renter_id, created_at, payment_status')
    .in('renter_id', renterIds)
    .gte('created_at', earliest);
  if (paidOnly) query = query.neq('payment_status', 'unpaid');
  const { data, error } = await query;
  if (error) throw error;
  const reminded = new Set(rows.map((r) => r.id));
  for (const later of data ?? []) {
    if (reminded.has(later.id)) continue;
    // Later than THIS renter's unpaid booking (paid counts at or after).
    const mine = rows.filter((r) => r.renter_id === later.renter_id);
    if (mine.some((r) => (paidOnly ? later.created_at >= r.created_at : later.created_at > r.created_at))) {
      out.add(later.renter_id);
    }
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (!(await isTrustedInternalCaller(req))) return unauthorizedResponse();

  try {
    const body = await req.json().catch(() => ({}));
    const dryRun = body?.dryRun === true;

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const resendApiKey = Deno.env.get('RESEND_API_KEY');
    const admin = createClient(supabaseUrl, serviceRoleKey);
    // send-push-notification rejects a bare service-role invoke (401 "Invalid
    // or expired session" on prod, Dec 22 2026); the internal secret passes.
    const internalSecret = await getInternalSecret();
    const now = Date.now();

    // Reminder 1: still pending and unpaid, 2-23 hours old.
    const { data: firstRaw, error: firstError } = await admin
      .from('bookings')
      .select(SELECT)
      .eq('status', 'pending')
      .eq('payment_status', 'unpaid')
      .is('unpaid_reminder_1_sent_at', null)
      .lte('created_at', new Date(now - FIRST_AFTER_MS).toISOString())
      .gte('created_at', new Date(now - FIRST_LATEST_MS).toISOString())
      .limit(500);
    if (firstError) throw firstError;

    // Reminder 2: released for non-payment, reminder 1 sent 3-6 days ago.
    const { data: secondRaw, error: secondError } = await admin
      .from('bookings')
      .select(SELECT)
      .eq('payment_status', 'unpaid')
      .eq('status', 'cancelled')
      .eq('cancellation_reason', 'Not paid in time')
      .is('unpaid_reminder_2_sent_at', null)
      .lte('unpaid_reminder_1_sent_at', new Date(now - SECOND_AFTER_MS).toISOString())
      .gte('unpaid_reminder_1_sent_at', new Date(now - SECOND_LATEST_MS).toISOString())
      .limit(500);
    if (secondError) throw secondError;

    const eligible = (rows: BookingRow[]) =>
      rows.filter((r) => (r.booking_source ?? '') !== 'admin' && !isStaff(r));

    const firstRows = eligible((firstRaw ?? []) as unknown as BookingRow[]);
    const secondRows = eligible((secondRaw ?? []) as unknown as BookingRow[]);

    const paidSince = await rentersWithLaterBooking(admin, firstRows, true);
    const rebookedSince = await rentersWithLaterBooking(admin, secondRows, false);

    const plan = [
      { step: 1 as const, rows: firstRows, skip: paidSince, column: 'unpaid_reminder_1_sent_at', content: firstReminderContent },
      { step: 2 as const, rows: secondRows, skip: rebookedSince, column: 'unpaid_reminder_2_sent_at', content: secondReminderContent },
    ];

    const report: Record<string, unknown>[] = [];
    let sent = 0;

    for (const { step, rows, skip, column, content } of plan) {
      for (const [renterId, group] of groupByRenter(rows)) {
        const renter = group[0].renter;
        const skipped = skip.has(renterId);
        const msg = content(renter?.full_name, group);
        report.push({
          step,
          renterId,
          email: renter?.email ?? null,
          bookings: group.map((r) => r.booking_ref ?? r.id),
          skipped: skipped ? (step === 1 ? 'paid since' : 'booked again since') : null,
          subject: msg.subject,
        });
        if (dryRun) continue;

        if (!skipped) {
          const rowsHtml: [string, string][] = group.map((r) => [carName(r), dateRange(r)]);
          if (renter?.email && resendApiKey) {
            await sendResendEmail(resendApiKey, {
              from: 'WopeCar <bookings@wopecar.com>',
              to: [renter.email],
              reply_to: SUPPORT_EMAIL,
              subject: msg.subject,
              html: buildEmailHtml({
                heading: msg.heading,
                paragraphs: msg.paragraphs,
                rows: rowsHtml,
                ctaHref: carUrl(group[0]),
                ctaLabel: msg.ctaLabel,
              }),
            }).catch((e) => console.error(`unpaid reminder ${step} email failed for ${renterId}:`, e));
          }

          await admin.from('notifications').insert({
            user_id: renterId,
            type: 'booking_reminder',
            title: msg.pushTitle,
            body: msg.pushBody,
          }).then(() => {}, () => {});

          await admin.functions
            .invoke('send-push-notification', {
              headers: { 'x-cron-secret': internalSecret ?? '' },
              body: { notifications: [{ userId: renterId, title: msg.pushTitle, body: msg.pushBody, data: { url: `/car/${group[0].car_id}` } }] },
            })
            .catch(() => {});
          sent++;
        }

        // Stamp skipped ones too, so they are not re-checked every hour.
        await admin
          .from('bookings')
          .update({ [column]: new Date().toISOString() })
          .in('id', group.map((r) => r.id));
      }
    }

    return jsonResponse({ success: true, dryRun, first: firstRows.length, second: secondRows.length, sent, report });
  } catch (e) {
    console.error('send-unpaid-booking-reminders failed:', e);
    return jsonResponse({ error: e instanceof Error ? e.message : 'Unexpected error.' }, 500);
  }
});
