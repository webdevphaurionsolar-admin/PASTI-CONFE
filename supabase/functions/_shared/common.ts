// Shared helpers for the Edge Functions: CORS, JSON responses, the
// service-role client, Gmail SMTP sending and HTML email templates.
// Secrets come ONLY from Edge Function secrets (never the frontend).
import { createClient } from "npm:@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6.9.16";

export const env = (k: string) => Deno.env.get(k) ?? "";

export const cors = {
  "Access-Control-Allow-Origin": env("ALLOWED_ORIGIN") || "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

// Service-role client: bypasses RLS, server-side only.
export const service = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), {
  auth: { persistSession: false },
});

// Map database errors to safe HTTP responses. Our own RAISE messages are
// user-facing; anything else is hidden behind a generic message.
export function dbError(error: { code?: string; message: string }) {
  const status = { P0001: 400, P0409: 409, P0429: 429, "42501": 403 }[error.code ?? ""];
  if (status) return json({ error: error.message }, status);
  // e.g. "2027-02-30" or "25:00": Postgres rejects it as out of range / bad format
  if (error.code === "22008" || error.code === "22007") return json({ error: "Invalid date or time." }, 400);
  console.error("Database error", error);
  return json({ error: "Something went wrong. Please try again." }, 500);
}

// ---------------------------------------------------------------- SMTP
// Gmail SMTP over implicit TLS (port 465). Supabase Edge Functions block
// outbound ports 25/587, so 465 is the one that works.
const transporter = nodemailer.createTransport({
  host: "smtp.gmail.com",
  port: 465,
  secure: true,
  auth: { user: env("GMAIL_USER"), pass: env("GMAIL_APP_PASSWORD") },
});

// ------------------------------------------------------------ Templates
const SYSTEM = () => env("SYSTEM_NAME") || "Conference Room Reservation System";
const ROOM = () => env("ROOM_NAME") || "Conference Room";

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

export const fmtDate = (d: string) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", {
    timeZone: "UTC", weekday: "long", year: "numeric", month: "long", day: "numeric",
  });

export const fmtTime = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};

type Reservation = {
  id: string; requestor_name: string; requestor_email: string; job_position: string; department: string;
  meeting_title: string; meeting_description: string; meeting_date: string; start_time: string; end_time: string;
  admin_remarks: string | null; meeting_attendees: { attendee_email: string }[];
  status: string; series_dates?: string[]; // other dates of a weekly series with the same status
};

function layout(accent: string, heading: string, intro: string, rows: [string, string][], extra = "") {
  const tr = rows.map(([k, v]) => `
    <tr><td style="padding:8px 0;color:#64748b;font-size:13px;width:140px;vertical-align:top">${esc(k)}</td>
        <td style="padding:8px 0;color:#0f172a;font-size:14px;vertical-align:top">${v}</td></tr>`).join("");
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#fbfbfb;font-family:Inter,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fbfbfb;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border:1px solid #e5e7eb;border-radius:18px;overflow:hidden">
  <tr><td style="background:#0f0f0f;padding:20px 24px;color:#ffffff">
    <div style="font-size:11px;letter-spacing:1.2px;text-transform:uppercase;opacity:.6">${esc(SYSTEM())}</div>
    <div style="font-size:20px;font-weight:600;margin-top:4px;letter-spacing:-0.2px">${esc(ROOM())}</div></td></tr>
  <tr><td style="height:4px;background:${accent}"></td></tr>
  <tr><td style="padding:24px">
    <h1 style="margin:0 0 8px;font-size:22px;color:#1c1c1c;letter-spacing:-0.3px">${esc(heading)}</h1>
    <p style="margin:0 0 16px;color:#334155;font-size:14px;line-height:1.5">${intro}</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #e2e8f0">${tr}</table>
    ${extra}
  </td></tr>
  <tr><td style="padding:14px 24px;background:#f4f4f4;color:#707070;font-size:12px">
    This is an automated message from the ${esc(SYSTEM())}. Times are Philippine Time (Asia/Manila).</td></tr>
</table></td></tr></table></body></html>`;
}

const pre = (s: string) => `<span style="white-space:pre-wrap">${esc(s)}</span>`;
const when = (r: Reservation) => [
  (r.series_dates?.length ?? 0) > 1
    ? [`Dates (${r.series_dates!.length}, weekly)`, r.series_dates!.map((d) => esc(fmtDate(d))).join("<br>")]
    : ["Date", esc(fmtDate(r.meeting_date))],
  ["Time", `${esc(fmtTime(r.start_time))} – ${esc(fmtTime(r.end_time))}`],
] as [string, string][];
const onDate = (r: Reservation) => (r.series_dates?.length ?? 0) > 1
  ? `every ${new Date(`${r.series_dates![0]}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long" })}, ${r.series_dates!.length} meetings from ${fmtDate(r.series_dates![0])}`
  : fmtDate(r.meeting_date);
const button = (href: string, label: string) => href
  ? `<p style="margin:20px 0 0"><a href="${esc(href)}" style="display:inline-block;background:#242424;color:#fff;text-decoration:none;padding:12px 22px;border-radius:10px;font-size:14px">${esc(label)}</a></p>`
  : "";

export function buildEmail(type: string, r: Reservation) {
  const attendees = r.meeting_attendees.map((a) => esc(a.attendee_email)).join("<br>");
  switch (type) {
    case "admin_new_request":
      return {
        subject: `New reservation request: ${r.meeting_title} (${onDate(r)})`,
        html: layout("#b45309", "New reservation awaiting approval",
          "A new conference room reservation has been submitted and is waiting for your approval.", [
            ["Requestor", esc(r.requestor_name)], ["Email", esc(r.requestor_email)],
            ["Position", esc(r.job_position)], ["Department", esc(r.department)],
            ["Meeting title", esc(r.meeting_title)], ["Description", pre(r.meeting_description)],
            ...when(r), ["Attendees", attendees],
          ], button(env("ADMIN_URL") && `${env("ADMIN_URL")}#r=${r.id}`, "Review request")),
      };
    case "pending_requestor":
      return {
        subject: `Request received (pending approval): ${r.meeting_title} – ${onDate(r)}`,
        html: layout("#b45309", "Reservation request received",
          "We received your conference room request. It is <b>pending</b> and <b>not yet confirmed</b>. You will get another email once the administrator approves or rejects it. Your attendees will be notified only if it is approved.", [
            ["Meeting title", esc(r.meeting_title)], ...when(r), ["Location", esc(ROOM())],
            ["Attendees", attendees],
          ]),
      };
    case "reminder_requestor":
    case "reminder_attendee":
      return {
        subject: `Reminder: ${r.meeting_title} starts at ${fmtTime(r.start_time)} today`,
        html: layout("#242424", "Your meeting starts in about 30 minutes",
          `This is a reminder for your approved meeting in the ${esc(ROOM())}.`, [
            ["Meeting title", esc(r.meeting_title)], ...when(r), ["Location", esc(ROOM())],
            ["Requested by", `${esc(r.requestor_name)} (${esc(r.requestor_email)})`],
            ["Department", esc(r.department)],
          ]),
      };
    case "approval_requestor":
    case "approval_attendee":
      return {
        subject: `Approved: ${r.meeting_title} – ${onDate(r)}, ${fmtTime(r.start_time)}`,
        html: layout("#15803d", "Conference room reservation approved",
          type === "approval_requestor"
            ? "Your conference room reservation has been <b>approved</b>. The meeting details are below."
            : `You are invited to a meeting in the ${esc(ROOM())}. The reservation has been <b>approved</b>.`, [
            ["Meeting title", esc(r.meeting_title)], ["Description", pre(r.meeting_description)],
            ...when(r), ["Location", esc(ROOM())],
            ["Requested by", `${esc(r.requestor_name)} (${esc(r.requestor_email)})`],
            ["Department", esc(r.department)],
            ...(r.admin_remarks ? [["Admin remarks", pre(r.admin_remarks)] as [string, string]] : []),
          ]),
      };
    case "rejection_requestor":
      return {
        subject: `Not approved: ${r.meeting_title} – ${onDate(r)}`,
        html: layout("#dc2626", "Conference room reservation not approved",
          "Unfortunately, your conference room reservation request was <b>not approved</b>. Please see the administrator's remarks below.", [
            ["Meeting title", esc(r.meeting_title)], ...when(r),
            ["Remarks", pre(r.admin_remarks ?? "")],
          ], `<p style="margin:16px 0 0;color:#334155;font-size:14px">You may submit a new request for a different date or time.</p>`),
      };
    case "cancellation_requestor":
    case "cancellation_attendee":
      return {
        subject: `Cancelled: ${r.meeting_title} – ${fmtDate(r.meeting_date)}, ${fmtTime(r.start_time)}`,
        html: layout("#dc2626", "Conference room reservation cancelled",
          type === "cancellation_requestor"
            ? "Your approved conference room reservation has been <b>cancelled</b> by the administrator."
            : `A meeting you were invited to in the ${esc(ROOM())} has been <b>cancelled</b>.`, [
            ["Meeting title", esc(r.meeting_title)], ...when(r), ["Location", esc(ROOM())],
            ["Requested by", `${esc(r.requestor_name)} (${esc(r.requestor_email)})`],
            ["Reason", pre(r.admin_remarks ?? "")],
          ]),
      };
    default:
      throw new Error(`Unknown email type ${type}`);
  }
}

// Send every queued email of a reservation (or retry one log). Rows are
// claimed atomically in the database, so a double click never sends twice.
export async function sendQueued(reservationId: string, logId: string | null = null) {
  const { data: logs, error } = await service.rpc("claim_email_logs", { p_reservation_id: reservationId, p_log_id: logId });
  if (error) throw error;
  if (!logs?.length) return { sent: 0, failed: 0 };

  const { data: r, error: rErr } = await service.from("reservations")
    .select("*, meeting_attendees(attendee_email)").eq("id", reservationId).single();
  if (rErr) throw rErr;
  // Series emails (request / decision) cover every date that shares this meeting's status.
  if (r.series_id && !logs.every((l: { email_type: string }) => /^(reminder|cancellation)_/.test(l.email_type))) {
    const { data: sib } = await service.from("reservations").select("meeting_date")
      .eq("series_id", r.series_id).eq("status", r.status).order("meeting_date");
    r.series_dates = (sib ?? []).map((s: { meeting_date: string }) => s.meeting_date);
  }

  let sent = 0, failed = 0;
  for (const log of logs) {
    try {
      const { subject, html } = buildEmail(log.email_type, r);
      await transporter.sendMail({
        from: `"${SYSTEM()}" <${env("GMAIL_USER")}>`,
        to: log.recipient_email,
        replyTo: log.email_type === "admin_new_request" ? r.requestor_email : undefined,
        subject, html,
      });
      await service.from("email_logs").update({ delivery_status: "sent", sent_at: new Date().toISOString(), error_message: null }).eq("id", log.id);
      sent++;
    } catch (e) {
      console.error("Email failed", log.id, e);
      await service.from("email_logs").update({ delivery_status: "failed", error_message: String((e as Error)?.message ?? e).slice(0, 500) }).eq("id", log.id);
      failed++;
    }
  }
  return { sent, failed };
}
