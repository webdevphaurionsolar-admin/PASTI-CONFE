// Developer-only endpoint: create an administrator, reset an administrator's
// password, or remove an administrator. The caller's session is verified and
// their role is read from public.admins with the service role, so only a
// 'developer' can use it. New admins must change the temporary password at
// their first sign-in.
import { cors, env, json, service } from "../_shared/common.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const audit = (adminId: string, adminEmail: string, action: string, details: Record<string, unknown>) =>
  service.from("audit_log").insert({ admin_id: adminId, admin_email: adminEmail, action, details });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer /i, "");
  const anon = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), { auth: { persistSession: false } });
  const { data: { user } } = await anon.auth.getUser(token);
  if (!user) return json({ error: "Please sign in again." }, 401);
  const { data: me } = await service.from("admins").select("role").eq("user_id", user.id).maybeSingle();
  if (me?.role !== "developer") return json({ error: "Only the developer can manage administrators." }, 403);

  let b: { action?: string; email?: string; full_name?: string; password?: string; user_id?: string };
  try { b = await req.json(); } catch { return json({ error: "Invalid request." }, 400); }
  const password = typeof b.password === "string" ? b.password : "";
  const weak = password.length < 10 ? "The temporary password must be at least 10 characters." : "";

  if (b.action === "create") {
    const email = String(b.email ?? "").trim().toLowerCase();
    const fullName = String(b.full_name ?? "").trim().slice(0, 120) || null;
    if (!EMAIL_RE.test(email) || email.length > 254) return json({ error: "Enter a valid email address." }, 400);
    if (weak) return json({ error: weak }, 400);

    let userId: string | null = null;
    const { data: created, error } = await service.auth.admin.createUser({
      email, password, email_confirm: true, user_metadata: { must_change_password: true, full_name: fullName },
    });
    if (created?.user) userId = created.user.id;
    else {
      // Already has a login (e.g. a removed admin): reuse it with the new temporary password.
      const { data: existing } = await service.rpc("auth_user_id_by_email", { p_email: email });
      if (!existing) { console.error(error); return json({ error: "Could not create the account." }, 500); }
      userId = existing as string;
      const { error: upErr } = await service.auth.admin.updateUserById(userId, { password, user_metadata: { must_change_password: true } });
      if (upErr) { console.error(upErr); return json({ error: "Could not update the existing account." }, 500); }
    }
    const { data: already } = await service.from("admins").select("user_id").eq("user_id", userId).maybeSingle();
    if (already) return json({ error: "This person is already an administrator." }, 409);
    const { error: insErr } = await service.from("admins").insert({ user_id: userId, email, full_name: fullName, role: "admin" });
    if (insErr) { console.error(insErr); return json({ error: "Could not add the administrator." }, 500); }
    await audit(user.id, user.email ?? "", "admin_create", { email });
    return json({ ok: true });
  }

  if ((b.action === "reset_password" || b.action === "remove") && b.user_id) {
    const { data: target } = await service.from("admins").select("user_id, email, role").eq("user_id", b.user_id).maybeSingle();
    if (!target) return json({ error: "Administrator not found." }, 404);
    if (b.action === "remove") {
      if (target.role === "developer") return json({ error: "A developer account cannot be removed here." }, 400);
      const { error } = await service.from("admins").delete().eq("user_id", target.user_id);
      if (error) { console.error(error); return json({ error: "Could not remove the administrator." }, 500); }
      await audit(user.id, user.email ?? "", "admin_remove", { email: target.email });
      return json({ ok: true });
    }
    if (weak) return json({ error: weak }, 400);
    if (target.user_id === user.id) return json({ error: "Change your own password from the account menu." }, 400);
    const { error } = await service.auth.admin.updateUserById(target.user_id, { password, user_metadata: { must_change_password: true } });
    if (error) { console.error(error); return json({ error: "Could not reset the password." }, 500); }
    await audit(user.id, user.email ?? "", "admin_reset_password", { email: target.email });
    return json({ ok: true });
  }

  return json({ error: "Unknown action." }, 400);
});
