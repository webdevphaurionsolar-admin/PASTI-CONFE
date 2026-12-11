-- Every 5 minutes, ask the send-reminders Edge Function to email reminders for
-- approved meetings starting within 30 minutes. (Not loaded by the PGlite tests:
-- pg_cron / pg_net exist only on Supabase.)
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule(jobid) from cron.job where jobname = 'send-meeting-reminders';
select cron.schedule('send-meeting-reminders', '*/5 * * * *', $$
  select net.http_post(
    url := 'https://kprmzwytnsiwrmkvxdmj.supabase.co/functions/v1/send-reminders',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb,
    timeout_milliseconds := 30000)
$$);
