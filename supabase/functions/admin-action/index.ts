// Admin endpoint: approve / reject / cancel a reservation, or retry a failed email.
// The caller's Supabase Auth JWT is forwarded to the database, where
// decide_reservation() checks is_admin() — knowing the URL is not enough.
import { createClient } from "npm:@supabase/supabase-js@2";
import { cors, dbError, env, json, sendQueued } from "../_shared/common.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const authorization = req.headers.get("Authorization") ?? "";
  const asAdmin = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false },
  });
  const { data: { user } } = await asAdmin.auth.getUser(authorization.replace(/^Bearer /i, ""));
  if (!user) return json({ error: "Please sign in again." }, 401);

  let b: { action?: string; reservation_id?: string; remarks?: string; log_id?: string };
  try { b = await req.json(); } catch { return json({ error: "Invalid request." }, 400); }
  if (!b.reservation_id) return json({ error: "reservation_id is required." }, 400);

  if (b.action === "approve" || b.action === "reject") {
    const { data: status, error } = await asAdmin.rpc("decide_reservation", {
      p_id: b.reservation_id, p_action: b.action, p_remarks: b.remarks ?? null,
    });
    if (error) return dbError(error);
    const emails = await sendQueued(b.reservation_id).catch((e) => (console.error(e), { sent: 0, failed: -1 }));
    return json({ ok: true, status, emails });
  }

  // Approve / reject every pending meeting of a weekly series; one set of emails lists the dates.
  if (b.action === "approve_series" || b.action === "reject_series") {
    const { data: first, error } = await asAdmin.rpc("decide_series", {
      p_id: b.reservation_id, p_action: b.action.replace("_series", ""), p_remarks: b.remarks ?? null,
    });
    if (error) return dbError(error);
    const emails = await sendQueued(first).catch((e) => (console.error(e), { sent: 0, failed: -1 }));
    return json({ ok: true, emails });
  }

  if (b.action === "cancel") {
    const { error } = await asAdmin.rpc("cancel_reservation", { p_id: b.reservation_id, p_remarks: b.remarks ?? null });
    if (error) return dbError(error);
    const emails = await sendQueued(b.reservation_id).catch((e) => (console.error(e), { sent: 0, failed: -1 }));
    return json({ ok: true, status: "cancelled", emails });
  }

  if (b.action === "retry_email" && b.log_id) {
    const { error } = await asAdmin.rpc("log_admin_action", {
      p_reservation_id: b.reservation_id, p_action: "retry_email", p_details: { log_id: b.log_id },
    });
    if (error) return dbError(error); // also the admin check
    const emails = await sendQueued(b.reservation_id, b.log_id);
    if (!emails.sent && !emails.failed) return json({ error: "This email is not in a retryable state." }, 409);
    return json({ ok: true, emails });
  }

  return json({ error: "Unknown action." }, 400);
});
