-- Weekly push to app users who haven't uploaded their ID yet
-- (send-id-verification-push). Push only - the in-app "Get verified" card
-- (components/IdVerificationReminder.js) and the Wednesday email + Inbox
-- reminder (send-missing-document-reminders, 0187) are unchanged.
--
-- NOTE: the net.http_post URL + anon key below are project-specific - fill in
-- each project's own values when running this on preprod and on prod (never
-- copy one project's into the other's run), same as 0187.

alter table public.users add column if not exists id_reminder_push_sent_at timestamptz;

select cron.schedule(
  'id-verification-push',
  '0 11 * * 6', -- Saturday 11:00 UTC (11 AM Accra), away from the 10:00 daily promo push and Wednesday's document email
  $$
  select net.http_post(
    url := 'https://<PROJECT-REF>.supabase.co/functions/v1/send-id-verification-push',
    headers := jsonb_build_object(
      'x-cron-secret', (select value from public.internal_secrets where name = 'cron'),
      'Content-Type', 'application/json',
      'Authorization', 'Bearer <PROJECT-ANON-JWT>'
    ),
    body := '{}'::jsonb
  );
  $$
);
