// Sends the 30-minute meeting reminders. Called every 5 minutes by pg_cron
// (see migration ..._reminder_cron.sql). Safe to call by anyone, any number of
// times: it only sends reminders that are due and never the same one twice.
import { json, sendQueued, service } from "../_shared/common.ts";

Deno.serve(async () => {
  const { data: ids, error } = await service.rpc("queue_due_reminders");
  if (error) { console.error(error); return json({ error: "Could not queue reminders." }, 500); }
  let sent = 0, failed = 0;
  for (const id of ids ?? []) {
    const r = await sendQueued(id).catch((e) => (console.error(e), { sent: 0, failed: 1 }));
    sent += r.sent; failed += r.failed;
  }
  return json({ ok: true, meetings: ids?.length ?? 0, sent, failed });
});
