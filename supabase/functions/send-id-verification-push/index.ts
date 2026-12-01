// Supabase Edge Function - weekly push reminding app users who haven't
// uploaded their ID to do it, repeating every week until they do. Push only
// (no email, no Inbox row): the app already shows a "Get verified" card on
// Home and Account (components/IdVerificationReminder.js), and renters with a
// paid booking also get send-missing-document-reminders' weekly email + Inbox.
//
// Who gets it: role = 'renter' users with a registered push token (anyone
// without one can't receive a push anyway, which also leaves out the dormant
// migrated accounts that never installed the app) who are missing their
// driver's licence (front or back) or their national ID. The rule is the same
// as the app's utils/idVerification.js: a document counts as done when it is
// in `documents` or when an admin has verified it. Rejected/expired copies on
// file are not chased here (the status stays 'rejected' after a re-upload
// until an admin reviews it again).
//
// users.id_reminder_push_sent_at is a lookback guard (same idiom as
// missing_documents_reminder_sent_at): 6 days, so a weekly cron can't
// double-send within the same week but does fire again the next.
//
// Tapping the push opens the Documents screen (data.url = '/documents').
//
// Deploy with: supabase functions deploy send-id-verification-push --no-verify-jwt

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { isTrustedInternalCaller, unauthorizedResponse } from '../_shared/cronAuth.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// PostgREST returns at most 1000 rows per request - page through everything.
const PAGE_SIZE = 1000;
// Users per .in() lookup and per send-push-notification call (same size
// send-promo-notifications uses).
const BATCH = 200;
const LOOKBACK_DAYS = 6;
const ID_DOC_TYPES = ['license_front', 'license_back', 'national_id'];

const TITLE = 'Get verified on WopeCar';
const BODIES = {
  both: "Upload your driver's licence and Ghana Card so we can verify you and hand over your car without delays.",
  licence: "Upload your driver's licence (front and back) so we can verify you and hand over your car without delays.",
  nationalId: 'Upload your Ghana Card or national ID so we can verify you and hand over your car without delays.',
};

type UserRow = {
  id: string;
  role: string;
  license_verification_status: string | null;
  national_id_status: string | null;
  id_reminder_push_sent_at: string | null;
};

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// deno-lint-ignore no-explicit-any
async function fetchAll<T>(makeQuery: (from: number, to: number) => any): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await makeQuery(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...((data ?? []) as T[]));
    if (!data || data.length < PAGE_SIZE) break;
  }
  return rows;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  // Internal-only (cron): reject anyone without the shared secret.
  if (!(await isTrustedInternalCaller(req))) return unauthorizedResponse();

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const adminClient = createClient(supabaseUrl, serviceRoleKey);

    const now = new Date();
    const lookbackIso = new Date(now.getTime() - LOOKBACK_DAYS * 86400000).toISOString();

    const tokenRows = await fetchAll<{ user_id: string }>((from, to) =>
      adminClient.from('push_tokens').select('user_id').order('id').range(from, to));
    const tokenUserIds = [...new Set(tokenRows.map((r) => r.user_id))];

    const docRows = await fetchAll<{ user_id: string; type: string }>((from, to) =>
      adminClient.from('documents').select('user_id, type').in('type', ID_DOC_TYPES).order('id').range(from, to));
    const docsByUser = new Map<string, Set<string>>();
    for (const d of docRows) {
      if (!docsByUser.has(d.user_id)) docsByUser.set(d.user_id, new Set());
      docsByUser.get(d.user_id)!.add(d.type);
    }

    const groups: Record<keyof typeof BODIES, string[]> = { both: [], licence: [], nationalId: [] };
    let checked = 0;
    for (const ids of chunk(tokenUserIds, BATCH)) {
      const { data, error } = await adminClient
        .from('users')
        .select('id, role, license_verification_status, national_id_status, id_reminder_push_sent_at')
        .in('id', ids);
      if (error) throw error;
      for (const u of (data ?? []) as UserRow[]) {
        if (u.role !== 'renter') continue;
        checked++;
        if (u.id_reminder_push_sent_at && u.id_reminder_push_sent_at >= lookbackIso) continue;
        const docs = docsByUser.get(u.id) ?? new Set<string>();
        const missingLicence = u.license_verification_status !== 'verified' && (!docs.has('license_front') || !docs.has('license_back'));
        const missingNationalId = u.national_id_status !== 'verified' && !docs.has('national_id');
        if (missingLicence && missingNationalId) groups.both.push(u.id);
        else if (missingLicence) groups.licence.push(u.id);
        else if (missingNationalId) groups.nationalId.push(u.id);
      }
    }

    let notified = 0;
    let pushesSent = 0;
    let pushesFailed = 0;
    for (const key of Object.keys(groups) as (keyof typeof BODIES)[]) {
      for (const ids of chunk(groups[key], BATCH)) {
        // functions.invoke() resolves with { error } rather than throwing.
        const { data: pushResult, error: pushError } = await adminClient.functions.invoke('send-push-notification', {
          body: { notifications: ids.map((id) => ({ userId: id, title: TITLE, body: BODIES[key], data: { url: '/documents' } })) },
        });
        if (pushError) {
          // Leave sent_at alone so next week's run tries these users again.
          console.error('id verification push: batch failed', pushError);
          continue;
        }
        pushesSent += pushResult?.sent ?? 0;
        pushesFailed += pushResult?.failed ?? 0;

        const { error: updateError } = await adminClient
          .from('users')
          .update({ id_reminder_push_sent_at: now.toISOString() })
          .in('id', ids);
        if (updateError) console.error('id verification push: could not record sent_at', updateError);
        notified += ids.length;
      }
    }

    const summary = { checked, notified, pushesSent, pushesFailed, missingBoth: groups.both.length, missingLicence: groups.licence.length, missingNationalId: groups.nationalId.length };
    console.log('id verification push run', JSON.stringify(summary));
    return jsonResponse({ success: true, ...summary });
  } catch (e) {
    return jsonResponse({ error: e instanceof Error ? e.message : 'Unexpected error.' }, 500);
  }
});
