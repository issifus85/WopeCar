-- Reminders for renters who started a booking but left before paying
-- (send-unpaid-booking-reminders), and a timing fix for the Save & Pay Later
-- reminder (send-website-cart-abandonment-reminders).
--
-- Run on PREPROD first, then PROD. Deploy both functions before step 3:
--   supabase functions deploy send-unpaid-booking-reminders --no-verify-jwt
--   supabase functions deploy send-website-cart-abandonment-reminders --no-verify-jwt
--
-- NOTE: the net.http_post URL + anon key in step 2 are project-specific - fill
-- in each project's own values (same as 0187 / 0197). Copy them from the
-- existing 'cart-reminders' job: select command from cron.job where jobname = 'cart-reminders';

-- 1) One-shot guards: each unpaid booking gets reminder 1 (2h after it was
--    left unpaid) and reminder 2 (3 days after reminder 1) at most once.
alter table public.bookings add column if not exists unpaid_reminder_1_sent_at timestamptz;
alter table public.bookings add column if not exists unpaid_reminder_2_sent_at timestamptz;

-- 2) Hourly, at :15 (away from the :00 promo/cart jobs).
select cron.schedule(
  'unpaid-booking-reminders',
  '15 * * * *',
  $$
  select net.http_post(
    url := 'https://<PROJECT-REF>.supabase.co/functions/v1/send-unpaid-booking-reminders',
    headers := jsonb_build_object(
      'x-cron-secret', (select value from public.internal_secrets where name = 'cron'),
      'Content-Type', 'application/json',
      'Authorization', 'Bearer <PROJECT-ANON-JWT>'
    ),
    body := '{}'::jsonb
  );
  $$
);

-- 3) Save & Pay Later reminder: daily 10:00 UTC -> hourly at :30, so it can
--    land inside the ~24h hold (the function now sends 3h+ after saving and
--    1h+ before the hold ends). Only the schedule changes; the job's command
--    (URL + secret) is kept as it is on each project.
select cron.alter_job(jobid, schedule := '30 * * * *')
from cron.job
where jobname = 'website-cart-abandonment-reminders';

-- Undo:
--   select cron.unschedule('unpaid-booking-reminders');
--   select cron.alter_job(jobid, schedule := '0 10 * * *') from cron.job where jobname = 'website-cart-abandonment-reminders';
