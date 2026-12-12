// Public endpoint: create a reservation request (no login).
// Deploy with --no-verify-jwt; all writes happen through the service role
// inside submit_reservation(), which validates, rate-limits and blocks overlaps.
import { cors, dbError, env, json, sendQueued, service } from "../_shared/common.ts";

const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return json({ error: "Invalid request." }, 400); }

  // Honeypot: real users never fill the hidden "website" field.
  if (str(b.website, 200)) return json({ ok: true });

  const attendees = Array.isArray(b.attendees) ? b.attendees.slice(0, 60).map((a) => str(a, 254)) : [];
  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim();
  const isDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
  // A weekly series sends "dates"; the database saves all of them or none.
  const dates = Array.isArray(b.dates) ? b.dates.slice(0, 30).filter(isDate) : [];
  const series = dates.length > 1;

  const { data: id, error } = await service.rpc(series ? "submit_reservation_series" : "submit_reservation", {
    p_requestor_name: str(b.requestor_name, 120),
    p_requestor_email: str(b.requestor_email, 254),
    p_job_position: str(b.job_position, 120),
    p_department: str(b.department, 120),
    p_meeting_title: str(b.meeting_title, 150),
    p_meeting_description: str(b.meeting_description, 2000),
    ...(series ? { p_dates: dates } : { p_meeting_date: isDate(b.meeting_date) ? b.meeting_date : null }),
    p_start_time: /^\d{2}:\d{2}$/.test(str(b.start_time, 5)) ? str(b.start_time, 5) : null,
    p_end_time: /^\d{2}:\d{2}$/.test(str(b.end_time, 5)) ? str(b.end_time, 5) : null,
    p_attendees: attendees,
    p_session_id: str(b.session_id, 64),
    p_ip: /^[0-9a-fA-F:.]+$/.test(ip) ? ip : null,
    p_user_agent: str(req.headers.get("user-agent"), 300),
    p_admin_email: env("ADMIN_EMAIL") || env("GMAIL_USER"),
  });
  if (error) return dbError(error);

  // Notify the admin in the background so the employee isn't kept waiting.
  // A failure is recorded in email_logs and can be retried from the dashboard.
  const notify = sendQueued(id).catch((e) => console.error("Admin notification failed", e));
  // @ts-ignore EdgeRuntime is provided by Supabase
  if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(notify); else await notify;

  return json({ ok: true, id });
});
