// Administrator dashboard. Auth = Supabase Auth; authorization is enforced in
// the database (RLS + is_admin()), so hiding this page is not the protection.
const sb = supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);

const st = {
  view: "dashboard",
  reservations: [],
  emails: [],
  audit: [],
  current: null, // reservation open in the drawer
};

const EMAIL_TYPES = {
  admin_new_request: "New request → admin",
  pending_requestor: "Pending → requestor",
  approval_requestor: "Approval → requestor",
  approval_attendee: "Approval → attendee",
  rejection_requestor: "Rejection → requestor",
  reminder_requestor: "30-min reminder → requestor",
  reminder_attendee: "30-min reminder → attendee",
  cancellation_requestor: "Cancellation → requestor",
  cancellation_attendee: "Cancellation → attendee",
};
const timeRange = (r) => `${fmtTime(r.start_time)} – ${fmtTime(r.end_time)}`;
const showOnly = (id) => ["#bootView", "#loginView", "#passwordView", "#appView"].forEach((v) => ($(v).hidden = v !== id));

// ---------- Auth ----------
async function start() {
  $("#adminRoomName").textContent = CFG.ROOM_NAME;
  const { data: { session } } = await sb.auth.getSession();
  if (session && await checkAdmin()) return enterApp(session);
  showOnly("#loginView");
}

async function checkAdmin() {
  const { data, error } = await sb.rpc("is_admin");
  return !error && data === true;
}

$("#loginForm").onsubmit = async (e) => {
  e.preventDefault();
  const btn = e.submitter || $("#loginForm button[type=submit]");
  $("#loginError").hidden = true;
  await busy(btn, async () => {
    const { data, error } = await sb.auth.signInWithPassword({ email: $("#l_email").value.trim(), password: $("#l_password").value });
    if (error) return loginError(error.message === "Invalid login credentials" ? "Incorrect email or password." : error.message);
    if (!(await checkAdmin())) {
      await sb.auth.signOut();
      return loginError("This account is not authorized to access the administrator dashboard.");
    }
    $("#l_password").value = "";
    enterApp(data.session);
  });
};
const loginError = (msg) => { $("#loginError").textContent = msg; $("#loginError").hidden = false; };

$$("[data-signout]").forEach((b) => (b.onclick = async () => { await sb.auth.signOut(); location.hash = ""; showOnly("#loginView"); }));
sb.auth.onAuthStateChange((event) => { if (event === "SIGNED_OUT") showOnly("#loginView"); });

async function enterApp(session) {
  $("#adminEmail").textContent = session.user.email;
  if (session.user.user_metadata?.must_change_password) return showPassword(true);
  const { data: role } = await sb.rpc("my_admin_role");
  st.role = role;
  $("#adminRole").textContent = role === "developer" ? "Developer" : "Administrator";
  $("#navAdmins").hidden = role !== "developer";
  showOnly("#appView");
  await loadAll();
  const m = location.hash.match(/^#r=([0-9a-f-]{36})$/i); // deep link from the admin email
  setView(m ? "requests" : "dashboard", m ? "pending" : undefined);
  if (m) openDetail(m[1]);
}

// ---------- Data ----------
/** Read every row of a table (the API returns at most 1000 rows per request). */
async function fetchAll(table, select, order, ascending = true) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from(table).select(select).order(order, { ascending }).range(from, from + 999);
    if (error) throw error;
    out.push(...data);
    if (data.length < 1000) return out;
  }
}

async function loadAll() {
  const [res, emails, audit] = await Promise.all([
    // shortcut: loads all reservations client-side; add server-side paging past a few thousand rows.
    fetchAll("reservations", "*, meeting_attendees(count)", "created_at", false).then((data) => ({ data }), (error) => ({ error })),
    sb.from("email_logs").select("*, reservations(meeting_title, meeting_date)").order("created_at", { ascending: false }).limit(500),
    sb.from("audit_log").select("*, reservations(meeting_title, meeting_date)").order("created_at", { ascending: false }).limit(500),
  ]);
  const err = res.error || emails.error || audit.error;
  $("#appError").hidden = !err;
  if (err) { $("#appError").textContent = `Could not load data: ${err.message}`; return; }
  st.reservations = res.data.map((r) => ({ ...r, attendee_count: r.meeting_attendees?.[0]?.count ?? 0 }));
  st.emails = emails.data;
  st.audit = audit.data;
  $("#lastLoaded").textContent = `Last updated ${new Date().toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" })}`;
  renderAll();
}

function renderAll() {
  const pending = st.reservations.filter((r) => r.status === "pending").length;
  const failed = st.emails.filter((e) => e.delivery_status === "failed").length;
  $("#pendingBadge").textContent = pending; $("#pendingBadge").hidden = !pending;
  $("#menuBadge").textContent = pending; $("#menuBadge").hidden = !pending; $("#menuBadge").title = `${pending} pending`;
  $("#failedBadge").textContent = failed; $("#failedBadge").hidden = !failed;
  renderDashboard();
  renderRequests();
  renderEmails();
  renderAudit();
}

// ---------- Views ----------
const TITLES = { dashboard: "Dashboard", emails: "Email logs", audit: "Audit trail", backup: "Backup & export", directory: "Email directory", limits: "Meeting limits", admins: "Administrators" };
const STATUS_TITLES = { "": "All reservations", pending: "Pending requests", approved: "Approved reservations", rejected: "Rejected requests", cancelled: "Cancelled reservations" };

function setView(view, status) {
  st.view = view;
  if (status !== undefined) $("#fStatus").value = status;
  $$("[data-section]").forEach((s) => (s.hidden = s.id !== `view-${view}`));
  $$("#nav button").forEach((b) => b.classList.toggle("active",
    b.dataset.view === view && (view !== "requests" || b.dataset.status === $("#fStatus").value)));
  $("#viewTitle").textContent = view === "requests" ? STATUS_TITLES[$("#fStatus").value] : TITLES[view];
  renderRequests();
  if (view === "directory") loadDirectory();
  if (view === "limits") loadLimits();
  if (view === "admins") loadAdmins();
  window.scrollTo(0, 0);
}

function renderDashboard() {
  const today = manilaNow().date, rs = st.reservations;
  const count = (s) => rs.filter((r) => r.status === s).length;
  const todays = rs.filter((r) => r.meeting_date === today && ["pending", "approved"].includes(r.status)).sort((a, b) => a.start_time.localeCompare(b.start_time));
  $("#cTotal").textContent = rs.length;
  $("#cPending").textContent = count("pending");
  $("#cApproved").textContent = count("approved");
  $("#cRejected").textContent = count("rejected");
  $("#cToday").textContent = todays.filter((r) => r.status === "approved").length;
  $("#todayLabel").textContent = fmtDate(today, { weekday: "long", month: "short", day: "numeric" });

  const item = (r, sub) => `<li><div style="min-width:0"><div class="title">${esc(r.meeting_title)}</div><div class="muted small">${sub}</div></div>
    <div style="display:flex;gap:.5rem;align-items:center">${statusPill(r.status)}<button class="btn btn-sm" data-open="${r.id}">View</button></div></li>`;
  $("#todayList").innerHTML = todays.map((r) => item(r, `${timeRange(r)} · ${esc(r.requestor_name)}`)).join("")
    || `<li class="muted">No meetings today.</li>`;
  const pend = rs.filter((r) => r.status === "pending").sort((a, b) => (a.meeting_date + a.start_time).localeCompare(b.meeting_date + b.start_time));
  $("#pendingList").innerHTML = pend.slice(0, 8).map((r) => item(r, `${fmtShortDate(r.meeting_date)}, ${timeRange(r)} · ${esc(r.requestor_name)}`)).join("")
    || `<li class="muted">No pending requests. 🎉</li>`;
}

function renderRequests() {
  const status = $("#fStatus").value, date = $("#fDate").value, q = $("#fSearch").value.trim().toLowerCase();
  const rows = st.reservations.filter((r) =>
    (!status || r.status === status) && (!date || r.meeting_date === date) &&
    (!q || [r.requestor_name, r.requestor_email, r.meeting_title, r.department, r.job_position].some((v) => v.toLowerCase().includes(q))));
  $("#requestRows").innerHTML = rows.map((r) => `
    <tr class="clickable" data-open="${r.id}" tabindex="0">
      <td class="primary-cell" data-label="Requestor"><b>${esc(r.requestor_name)}</b><span class="sub">${esc(r.requestor_email)}</span></td>
      <td data-label="Position" class="hide-sm">${esc(r.job_position)}</td>
      <td data-label="Department">${esc(r.department)}</td>
      <td data-label="Meeting"><b>${esc(r.meeting_title)}</b></td>
      <td class="nowrap" data-label="Date">${fmtShortDate(r.meeting_date)}${r.series_id ? ' <span class="muted small">· weekly</span>' : ""}</td>
      <td class="nowrap" data-label="Start">${fmtTime(r.start_time)}</td>
      <td class="nowrap" data-label="End">${fmtTime(r.end_time)}</td>
      <td data-label="Attendees">${r.attendee_count}</td>
      <td class="nowrap hide-sm" data-label="Submitted">${fmtDateTime(r.created_at)}</td>
      <td data-label="Status">${statusPill(r.status)}</td>
      <td data-label="Processed by" class="small${r.status === "pending" ? " hide-sm" : ""}">${r.status === "pending" ? '<span class="muted">—</span>' : `${esc(r.admin_email || "—")}<div class="muted">${esc(fmtDateTime(r.cancelled_at || r.approved_at || r.rejected_at))}</div>`}</td>
    </tr>`).join("") || `<tr><td colspan="11" class="empty">No reservations match these filters.</td></tr>`;
}

function renderEmails() {
  const f = $("#fEmailStatus").value;
  $("#emailRows").innerHTML = st.emails.filter((e) => !f || e.delivery_status === f).map((e) => `
    <tr>
      <td class="nowrap" data-label="Created">${fmtDateTime(e.created_at)}</td>
      <td class="primary-cell" data-label="Recipient">${esc(e.recipient_email)}</td>
      <td data-label="Type">${esc(EMAIL_TYPES[e.email_type] || e.email_type)}</td>
      <td data-label="Meeting"><a href="#r=${e.reservation_id}" data-open="${e.reservation_id}">${esc(e.reservations?.meeting_title ?? "—")}</a></td>
      <td data-label="Status">${statusPill(e.delivery_status)}</td>
      <td data-label="Attempts">${e.attempts}</td>
      <td class="nowrap" data-label="Sent at">${fmtDateTime(e.sent_at)}</td>
      <td class="err" data-label="Error">${esc(e.error_message || "")}</td>
      <td data-label="">${retryButton(e)}</td>
    </tr>`).join("") || `<tr><td colspan="9" class="empty">No email logs.</td></tr>`;
}

const retryButton = (e) => e.delivery_status === "failed" || (e.delivery_status === "sending" && Date.now() - new Date(e.last_attempt_at) > 5 * 60e3)
  ? `<button class="btn btn-sm" data-retry="${e.id}" data-res="${e.reservation_id}" data-busy="Sending…">Retry</button>` : "";

function renderAudit() {
  const label = { approve: "Approved", reject: "Rejected", retry_email: "Retried email", restore: "Restored backup", cancel: "Cancelled", directory_import: "Imported email directory", set_limit: "Changed meeting limit", remove_limit: "Removed meeting limit",
    directory_edit: "Changed directory departments", directory_delete: "Removed directory emails", admin_create: "Added administrator", admin_remove: "Removed administrator", admin_reset_password: "Reset administrator password" };
  $("#auditRows").innerHTML = st.audit.map((a) => `
    <tr>
      <td class="nowrap" data-label="When">${fmtDateTime(a.created_at)}</td>
      <td class="primary-cell" data-label="Administrator">${esc(a.admin_email || "—")}</td>
      <td data-label="Action">${esc(label[a.action] || a.action)}</td>
      <td data-label="Meeting">${a.reservation_id ? `<a href="#r=${a.reservation_id}" data-open="${a.reservation_id}">${esc(a.reservations?.meeting_title ?? "—")}</a>` : "—"}</td>
      <td data-label="Remarks" style="white-space:pre-wrap">${esc(a.remarks || "")}</td>
    </tr>`).join("") || `<tr><td colspan="5" class="empty">No administrator actions yet.</td></tr>`;
}

// ---------- Detail drawer ----------
async function openDetail(id) {
  if ($("#drawer").hidden) { setModal($("#drawer"), true); $("#closeDrawer").focus(); }
  document.body.style.overflow = "hidden";
  $("#dTitle").textContent = "Loading…";
  $("#dStatus").innerHTML = "";
  $("#dBody").innerHTML = `<div class="loading"><span class="spinner"></span> Loading details…</div>`;
  $("#dFoot").innerHTML = "";
  history.replaceState(null, "", `#r=${id}`);

  const [r, att, logs] = await Promise.all([
    sb.from("reservations").select("*").eq("id", id).maybeSingle(),
    sb.from("meeting_attendees").select("attendee_email").eq("reservation_id", id).order("attendee_email"),
    sb.from("email_logs").select("*").eq("reservation_id", id).order("created_at"),
  ]);
  if (r.error || !r.data) {
    $("#dTitle").textContent = "Reservation not found";
    $("#dBody").innerHTML = `<div class="alert alert-error">${esc(r.error?.message || "It may have been removed.")}</div>`;
    return;
  }
  const res = st.current = r.data;
  const conflicts = res.status === "pending" ? st.reservations.filter((o) => o.id !== res.id && o.status === "approved" &&
    o.meeting_date === res.meeting_date && o.start_time < res.end_time && res.start_time < o.end_time) : [];
  const sibs = res.series_id ? st.reservations.filter((o) => o.series_id === res.series_id).sort((a, b) => a.meeting_date.localeCompare(b.meeting_date)) : [];
  const pendingSibs = sibs.filter((o) => o.status === "pending");
  const dl = (rows) => `<dl class="summary">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}</dl>`;

  $("#dStatus").innerHTML = statusPill(res.status);
  $("#dTitle").textContent = res.meeting_title;
  $("#dBody").innerHTML = `
    ${conflicts.length ? `<div class="alert alert-error">Overlaps an approved meeting: ${conflicts.map((c) => esc(c.meeting_title)).join(", ")}</div>` : ""}
    <section><h3>Meeting</h3>${dl([
      ["Date", esc(fmtDate(res.meeting_date))],
      ["Time", esc(timeRange(res))],
      ["Description", esc(res.meeting_description)],
    ])}</section>
    ${sibs.length ? `<section><h3>Weekly series (${sibs.length} meetings)</h3>
      <ul class="list">${sibs.map((o) => `<li style="padding:.4rem 0"><span>${o.id === res.id ? `<b>${esc(fmtDate(o.meeting_date))} (this one)</b>` : `<a href="#r=${o.id}" data-open-sib="${o.id}">${esc(fmtDate(o.meeting_date))}</a>`}</span>${statusPill(o.status)}</li>`).join("")}</ul>
    </section>` : ""}
    <section><h3>Requestor</h3>${dl([
      ["Name", esc(res.requestor_name)],
      ["Email", `<a href="mailto:${esc(res.requestor_email)}">${esc(res.requestor_email)}</a>`],
      ["Position", esc(res.job_position)],
      ["Department", esc(res.department)],
    ])}</section>
    <section><h3>Attendees (${att.data?.length ?? 0})</h3>
      <div class="chips">${(att.data || []).map((a) => `<span class="chip" style="padding-right:.7rem"><span>${esc(a.attendee_email)}</span></span>`).join("") || "<span class='muted'>None</span>"}</div>
    </section>
    <section><h3>Submission</h3>${dl([
      ["Submitted", esc(fmtDateTime(res.created_at))],
      ["Reservation ID", `<code>${esc(res.id)}</code>`],
      ["Session ID", `<code>${esc(res.anon_session_id)}</code>`],
      ["IP address", esc(res.ip_address || "—")],
      ["Browser", `<span class="small">${esc(res.user_agent || "—")}</span>`],
    ])}</section>
    ${res.status !== "pending" ? `<section><h3>Decision</h3>${dl([
      ["Status", statusPill(res.status)],
      [{ approved: "Approved by", rejected: "Rejected by", cancelled: "Cancelled by" }[res.status] || "Processed by", esc(res.admin_email || "—")],
      ["On", esc(fmtDateTime(res.cancelled_at || res.approved_at || res.rejected_at))],
      ["Remarks", esc(res.admin_remarks || "—")],
    ])}</section>` : ""}
    <section><h3>Email notifications</h3>
      ${(logs.data || []).length ? `<ul class="list">${logs.data.map((e) => `<li style="padding:.5rem 0">
        <div style="min-width:0"><div>${esc(e.recipient_email)}</div><div class="muted small">${esc(EMAIL_TYPES[e.email_type])}${e.error_message ? ` · <span style="color:var(--bad)">${esc(e.error_message)}</span>` : ""}</div></div>
        <div style="display:flex;gap:.5rem;align-items:center">${statusPill(e.delivery_status)}${retryButton(e)}</div></li>`).join("")}</ul>`
        : `<p class="muted small">No emails yet.</p>`}
    </section>`;

  $("#dFoot").innerHTML = res.status === "pending" ? `
    <div class="field" style="margin:0">
      <label for="dRemarks">Administrator remarks <span class="muted" style="font-weight:400">(required when rejecting)</span></label>
      <textarea id="dRemarks" maxlength="1000" style="min-height:70px" placeholder="Optional for approval. Explain the reason when rejecting."></textarea>
    </div>
    <div class="actions">
      <button class="btn btn-danger" id="rejectBtn" data-busy="Rejecting…">Reject${pendingSibs.length > 1 ? " this date" : ""}</button>
      <button class="btn btn-success" id="approveBtn" data-busy="Approving…">Approve${pendingSibs.length > 1 ? " this date" : ""}</button>
    </div>${pendingSibs.length > 1 ? `
    <div class="actions">
      <button class="btn btn-danger" id="rejectAllBtn" data-busy="Rejecting…">Reject all ${pendingSibs.length} pending</button>
      <button class="btn btn-success" id="approveAllBtn" data-busy="Approving…">Approve all ${pendingSibs.length} pending</button>
    </div>` : ""}` : res.status === "approved" ? `
    <div class="field" style="margin:0">
      <label for="dRemarks">Reason for cancelling <span class="muted" style="font-weight:400">(required; emailed to the requestor and attendees)</span></label>
      <textarea id="dRemarks" maxlength="1000" style="min-height:70px" placeholder="e.g. The room is needed for an urgent meeting."></textarea>
    </div>
    <div class="actions">
      <button class="btn" id="closeDrawer2">Close</button>
      <button class="btn btn-danger" id="cancelResBtn" data-busy="Cancelling…">Cancel reservation</button>
    </div>` : `<button class="btn btn-block" id="closeDrawer2">Close</button>`;
  $("#approveBtn") && ($("#approveBtn").onclick = (e) => decide("approve", e.currentTarget));
  $("#rejectBtn") && ($("#rejectBtn").onclick = (e) => decide("reject", e.currentTarget));
  $("#cancelResBtn") && ($("#cancelResBtn").onclick = (e) => decide("cancel", e.currentTarget));
  $("#approveAllBtn") && ($("#approveAllBtn").onclick = (e) => decide("approve_series", e.currentTarget, pendingSibs.length));
  $("#rejectAllBtn") && ($("#rejectAllBtn").onclick = (e) => decide("reject_series", e.currentTarget, pendingSibs.length));
  $$("[data-open-sib]").forEach((a) => (a.onclick = (e) => { e.preventDefault(); openDetail(a.dataset.openSib); }));
  $("#closeDrawer2") && ($("#closeDrawer2").onclick = closeDetail);
}

function closeDetail() {
  setModal($("#drawer"), false);
  document.body.style.overflow = "";
  st.current = null;
  history.replaceState(null, "", location.pathname);
}

async function callAdmin(body) {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) { showOnly("#loginView"); throw new Error("Your session expired. Please sign in again."); }
  return postJSON("/functions/v1/admin-action", body, { Authorization: `Bearer ${session.access_token}` });
}

async function decide(action, btn, count = 0) {
  const res = st.current, remarks = $("#dRemarks").value.trim();
  if (!action.startsWith("approve") && !remarks) {
    const f = $("#dRemarks").closest(".field");
    f.classList.add("invalid");
    f.querySelector(".field-error") || f.insertAdjacentHTML("beforeend", `<div class="field-error">${action === "cancel" ? "A reason is required to cancel." : "Remarks are required when rejecting a request."}</div>`);
    $("#dRemarks").focus();
    return;
  }
  const msg = action === "approve_series"
    ? `Approve all ${count} pending meetings of "${res.meeting_title}"?\n\nIf any date overlaps an approved meeting, nothing is approved. The requestor and attendees get one email listing every date.`
    : action === "reject_series"
    ? `Reject all ${count} pending meetings of "${res.meeting_title}"?\n\nThe requestor gets one email with your remarks.`
    : action === "approve"
    ? `Approve "${res.meeting_title}"?\n\nThe requestor and all attendees will be emailed.`
    : action === "cancel"
    ? `Cancel the approved reservation "${res.meeting_title}"?\n\nThe requestor and all attendees will be emailed, and the time slot becomes free.`
    : `Reject "${res.meeting_title}"?\n\nOnly the requestor will be emailed, with your remarks.`;
  if (!confirm(msg)) return;
  $$("#dFoot button").forEach((b) => b !== btn && (b.disabled = true)); // block the other action too
  try {
    const out = await busy(btn, () => callAdmin({ action, reservation_id: res.id, remarks }));
    const e = out.emails || {};
    toast(`${out.status ? `Reservation ${out.status}` : `${count} meetings ${action === "approve_series" ? "approved" : "rejected"}`}. ${e.failed ? `${e.failed} email(s) failed — see Email logs.` : `${e.sent ?? 0} email(s) sent.`}`, e.failed ? "error" : "success");
    await loadAll();
    openDetail(res.id);
  } catch (err) {
    toast(err.message, "error");
    $$("#dFoot button").forEach((b) => (b.disabled = false));
    await loadAll();
  }
}

async function retry(btn) {
  try {
    const out = await busy(btn, () => callAdmin({ action: "retry_email", reservation_id: btn.dataset.res, log_id: btn.dataset.retry }));
    toast(out.emails.sent ? "Email sent." : "Email failed again — check the error message.", out.emails.sent ? "success" : "error");
  } catch (err) { toast(err.message, "error"); }
  await loadAll();
  if (st.current) openDetail(st.current.id);
}

// ---------- Backup, restore & Excel export ----------
const stamp = () => manilaNow().date;
function download(name, blob) {
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Everything needed to rebuild the data (admins are not included: they are Supabase Auth users). */
async function readEverything() {
  const [reservations, meeting_attendees, email_logs, audit_log] = await Promise.all([
    fetchAll("reservations", "*", "id"),
    fetchAll("meeting_attendees", "*", "id"),
    fetchAll("email_logs", "*", "id"),
    fetchAll("audit_log", "*", "id"),
  ]);
  return { reservations, meeting_attendees, email_logs, audit_log };
}

async function downloadBackup() {
  const data = await readEverything();
  const backup = { format: "crs-backup", version: 1, exported_at: new Date().toISOString(), room: CFG.ROOM_NAME, ...data };
  download(`conference-room-backup-${stamp()}.json`, new Blob([JSON.stringify(backup, null, 1)], { type: "application/json" }));
  toast(`Backup downloaded: ${data.reservations.length} reservations.`, "success");
}

let restoreData = null;
async function previewRestore(file) {
  restoreData = null;
  $("#restoreBtn").disabled = true;
  if (!file) return ($("#restorePreview").innerHTML = "");
  try {
    const b = JSON.parse(await file.text());
    if (b.format !== "crs-backup" || !Array.isArray(b.reservations)) throw new Error();
    restoreData = b;
    $("#restorePreview").innerHTML = `<div class="alert alert-info">Backup from <b>${esc(fmtDateTime(b.exported_at))}</b>:
      ${b.reservations.length} reservations, ${b.meeting_attendees?.length ?? 0} attendees,
      ${b.email_logs?.length ?? 0} email logs, ${b.audit_log?.length ?? 0} audit entries.</div>`;
    $("#restoreBtn").disabled = false;
  } catch {
    $("#restorePreview").innerHTML = `<div class="alert alert-error">This is not a valid Conference Room backup file.</div>`;
  }
}

async function restoreBackup(btn) {
  if (!restoreData || !confirm(`Restore ${restoreData.reservations.length} reservations from this backup?\n\nExisting records are kept; nothing is deleted. No emails are sent.`)) return;
  try {
    const { data: r, error } = await busy(btn, () => sb.rpc("restore_backup", { p_backup: restoreData }));
    if (error) throw error;
    $("#restorePreview").innerHTML = `<div class="alert alert-info"><b>Restore finished.</b><br>
      Reservations added: <b>${r.reservations_added}</b> · already existed: ${r.reservations_existing}
      · skipped (overlapping): ${r.reservations_overlapping} · skipped (invalid): ${r.reservations_invalid}<br>
      Attendees added: ${r.attendees_added} · email logs: ${r.email_logs_added} · audit entries: ${r.audit_entries_added}</div>`;
    restoreData = null;
    $("#restoreFile").value = "";
    btn.disabled = true;
    await loadAll();
  } catch (e) {
    toast(`Restore failed: ${e.message}`, "error");
  }
}

// SheetJS is loaded only when someone exports, to keep the page fast.
const loadXLSX = () => window.XLSX ? Promise.resolve() : new Promise((ok, fail) => {
  const s = Object.assign(document.createElement("script"), { src: "https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js" });
  s.onload = ok;
  s.onerror = () => fail(new Error("Could not load the Excel library. Check your internet connection."));
  document.head.append(s);
});

async function exportExcel() {
  const from = $("#xFrom").value, to = $("#xTo").value, status = $("#xStatus").value;
  if (from && to && from > to) return toast("The 'from' date must be before the 'to' date.", "error");
  const [, all] = await Promise.all([loadXLSX(), readEverything()]);
  const res = all.reservations
    .filter((r) => (!from || r.meeting_date >= from) && (!to || r.meeting_date <= to) && (!status || r.status === status))
    .sort((a, b) => (a.meeting_date + a.start_time).localeCompare(b.meeting_date + b.start_time));
  if (!res.length) return toast("No reservations match these filters.", "error");
  const byId = new Map(res.map((r) => [r.id, r]));
  const att = all.meeting_attendees.filter((a) => byId.has(a.reservation_id));
  const emailsOf = (id) => att.filter((a) => a.reservation_id === id).map((a) => a.attendee_email);
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const meet = (id) => byId.get(id) || {};

  const reservations = res.map((r) => ({
    "Meeting Date": r.meeting_date,
    "Day": fmtDate(r.meeting_date, { weekday: "long" }),
    "Start": fmtTime(r.start_time),
    "End": fmtTime(r.end_time),
    "Hours": +((toMin(r.end_time) - toMin(r.start_time)) / 60).toFixed(2),
    "Status": cap(r.status),
    "Meeting Title": r.meeting_title,
    "Description": r.meeting_description,
    "Requestor": r.requestor_name,
    "Requestor Email": r.requestor_email,
    "Position": r.job_position,
    "Department": r.department,
    "No. of Attendees": emailsOf(r.id).length,
    "Attendees": emailsOf(r.id).join(", "),
    "Submitted": fmtDateTime(r.created_at),
    "Processed By": r.admin_email || "",
    "Decided On": r.cancelled_at || r.approved_at || r.rejected_at ? fmtDateTime(r.cancelled_at || r.approved_at || r.rejected_at) : "",
    "Admin Remarks": r.admin_remarks || "",
    "Reservation ID": r.id,
  }));
  const attendees = att.map((a) => ({
    "Meeting Date": meet(a.reservation_id).meeting_date, "Meeting Title": meet(a.reservation_id).meeting_title,
    "Status": cap(meet(a.reservation_id).status), "Attendee Email": a.attendee_email,
  }));
  const audit = all.audit_log.filter((a) => byId.has(a.reservation_id)).map((a) => ({
    "When": fmtDateTime(a.created_at), "Administrator": a.admin_email || "", "Action": a.action,
    "Meeting Date": meet(a.reservation_id).meeting_date, "Meeting Title": meet(a.reservation_id).meeting_title, "Remarks": a.remarks || "",
  }));
  const emails = all.email_logs.filter((e) => byId.has(e.reservation_id)).map((e) => ({
    "Created": fmtDateTime(e.created_at), "Recipient": e.recipient_email, "Type": EMAIL_TYPES[e.email_type] || e.email_type,
    "Meeting Title": meet(e.reservation_id).meeting_title, "Status": cap(e.delivery_status), "Attempts": e.attempts,
    "Sent At": e.sent_at ? fmtDateTime(e.sent_at) : "", "Error": e.error_message || "",
  }));
  const count = (f) => res.filter(f).length;
  const depts = [...new Set(res.map((r) => r.department))].sort();
  const summary = [
    ["Conference Room History", CFG.ROOM_NAME], ["Exported", fmtDateTime(new Date().toISOString())],
    ["Meeting dates", `${from ? fmtShortDate(from) : "All"} – ${to ? fmtShortDate(to) : "All"}`], ["Status filter", status ? cap(status) : "All"], [],
    ["Total reservations", res.length], ["Approved", count((r) => r.status === "approved")],
    ["Pending", count((r) => r.status === "pending")], ["Rejected", count((r) => r.status === "rejected")], ["Cancelled", count((r) => r.status === "cancelled")],
    ["Approved meeting hours", +res.filter((r) => r.status === "approved").reduce((h, r) => h + (toMin(r.end_time) - toMin(r.start_time)) / 60, 0).toFixed(2)], [],
    ["Department", "Reservations", "Approved"],
    ...depts.map((d) => [d, count((r) => r.department === d), count((r) => r.department === d && r.status === "approved")]),
  ];

  const wb = XLSX.utils.book_new();
  const sheet = (rows, name) => {
    const ws = XLSX.utils.json_to_sheet(rows);
    const keys = Object.keys(rows[0] || {});
    ws["!cols"] = keys.map((k) => ({ wch: Math.min(60, Math.max(k.length, ...rows.map((r) => String(r[k] ?? "").length)) + 2) }));
    if (keys.length) ws["!autofilter"] = { ref: ws["!ref"] };
    XLSX.utils.book_append_sheet(wb, ws, name);
  };
  const ws = XLSX.utils.aoa_to_sheet(summary);
  ws["!cols"] = [{ wch: 28 }, { wch: 30 }, { wch: 12 }];
  XLSX.utils.book_append_sheet(wb, ws, "Summary");
  sheet(reservations, "Reservations");
  sheet(attendees.length ? attendees : [{ "Attendee Email": "" }], "Attendees");
  sheet(audit.length ? audit : [{ "When": "" }], "Audit Trail");
  sheet(emails.length ? emails : [{ "Created": "" }], "Email Logs");
  XLSX.writeFile(wb, `conference-room-history-${from || "all"}${to ? `-to-${to}` : ""}-${stamp()}.xlsx`);
  toast(`Excel file downloaded: ${res.length} reservations.`, "success");
}

// ---------- Own password (forced after a temporary password) ----------
function showPassword(forced) {
  $("#pwIntro").textContent = forced ? "You signed in with a temporary password. Choose your own password to continue." : "Choose a new password.";
  $("#pwCancel").hidden = forced;
  $("#pwError").hidden = true; $("#pw1").value = ""; $("#pw2").value = "";
  showOnly("#passwordView");
  $("#pw1").focus();
}
$("#changePw").onclick = () => showPassword(false);
$("#pwCancel").onclick = () => showOnly("#appView");
$("#passwordForm").onsubmit = async (e) => {
  e.preventDefault();
  const p1 = $("#pw1").value, err = (m) => { $("#pwError").textContent = m; $("#pwError").hidden = false; };
  if (p1.length < 10) return err("Use at least 10 characters.");
  if (p1 !== $("#pw2").value) return err("The two passwords don't match.");
  const btn = e.submitter || $("#passwordForm button[type=submit]");
  const { data, error } = await busy(btn, () => sb.auth.updateUser({ password: p1, data: { must_change_password: false } }));
  if (error) return err(error.message);
  toast("Password saved.", "success");
  const { data: { session } } = await sb.auth.getSession();
  enterApp(session || { user: data.user });
};

// ---------- Administrators (developer only; enforced by the manage-admins function) ----------
const manageAdmins = async (body) => {
  const { data: { session } } = await sb.auth.getSession();
  return postJSON("/functions/v1/manage-admins", body, { Authorization: `Bearer ${session?.access_token}` });
};
const tempPassword = () => {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  return [...crypto.getRandomValues(new Uint32Array(14))].map((n) => abc[n % abc.length]).join("");
};
async function loadAdmins() {
  const { data, error } = await sb.from("admins").select("*").order("created_at");
  if (error) return toast(error.message, "error");
  const me = (await sb.auth.getSession()).data.session?.user.id;
  $("#adminRows").innerHTML = data.map((a) => `<tr>
    <td class="primary-cell" data-label="Email">${esc(a.email)}${a.user_id === me ? ' <span class="muted small">(you)</span>' : ""}</td>
    <td data-label="Name">${esc(a.full_name || "—")}</td>
    <td data-label="Role">${a.role === "developer" ? "Developer" : "Administrator"}</td>
    <td data-label="Added" class="nowrap">${fmtDateTime(a.created_at)}</td>
    <td>${a.role === "developer" ? "" : `<div style="display:flex;gap:.4rem;flex-wrap:wrap">
      <button class="btn btn-sm" data-reset-admin="${a.user_id}" data-email="${esc(a.email)}">Reset password</button>
      <button class="btn btn-sm btn-danger" data-remove-admin="${a.user_id}" data-email="${esc(a.email)}">Remove</button></div>`}</td></tr>`).join("");
}
$("#naGen").onclick = () => { $("#naPw").type = "text"; $("#naPw").value = tempPassword(); };
$("#newAdminForm").onsubmit = async (e) => {
  e.preventDefault();
  const email = $("#naEmail").value.trim(), password = $("#naPw").value;
  if (!EMAIL_RE.test(email)) return toast("Enter a valid email address.", "error");
  if (password.length < 10) return toast("The temporary password must be at least 10 characters.", "error");
  try {
    await busy(e.submitter || $("#newAdminForm button[type=submit]"), () => manageAdmins({ action: "create", email, full_name: $("#naName").value.trim(), password }));
    toast(`${email} can now sign in with the temporary password.`, "success");
    e.target.reset(); $("#naPw").type = "password";
    loadAdmins();
  } catch (err) { toast(err.message, "error"); }
};
$("#adminRows").onclick = async (e) => {
  const reset = e.target.closest("[data-reset-admin]"), remove = e.target.closest("[data-remove-admin]");
  try {
    if (remove && confirm(`Remove ${remove.dataset.email} as administrator?\n\nThey will no longer be able to open the admin page.`)) {
      await busy(remove, () => manageAdmins({ action: "remove", user_id: remove.dataset.removeAdmin }));
      toast("Administrator removed.", "success");
      loadAdmins();
    } else if (reset) {
      const password = tempPassword();
      if (!confirm(`Give ${reset.dataset.email} this new temporary password?\n\n${password}\n\nWrite it down before pressing OK. They must change it at their next sign-in.`)) return;
      await busy(reset, () => manageAdmins({ action: "reset_password", user_id: reset.dataset.resetAdmin, password }));
      toast("Temporary password set.", "success");
    }
  } catch (err) { toast(err.message, "error"); }
};

// ---------- Weekly meeting limits ----------
let limits = [];
const limText = (n) => (n == null ? "No limit" : `${n} per week`);
async function loadLimits() {
  const { data, error } = await sb.from("department_limits").select("*").order("department");
  if (error) return toast(error.message, "error");
  limits = data;
  const def = limits.find((l) => l.department === "*");
  const defVal = def ? def.weekly_limit : 5;
  $("#limDefaultNow").textContent = limText(defVal);
  $("#limDefault").value = defVal ?? ""; $("#limDefaultNone").checked = defVal == null; $("#limDefault").disabled = defVal == null;
  // Active meetings per department in the current week (Mon–Sun, Manila time)
  const today = manilaNow().date, dow = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
  const mon = addDays(today, -dow), sun = addDays(mon, 6), used = {}, names = {};
  for (const r of st.reservations) {
    const k = r.department.trim().toLowerCase();
    names[k] ??= r.department.trim();
    if (["pending", "approved"].includes(r.status) && r.meeting_date >= mon && r.meeting_date <= sun) used[k] = (used[k] || 0) + 1;
  }
  $("#limDeptList").innerHTML = Object.values(names).sort().map((d) => `<option value="${esc(d)}"></option>`).join("");
  const rows = limits.filter((l) => l.department !== "*");
  $("#limRows").innerHTML = rows.map((l) => `<tr><td class="primary-cell" data-label="Department">${esc(names[l.department] || l.department)}</td>
      <td data-label="Limit">${esc(limText(l.weekly_limit))}</td><td data-label="This week">${used[l.department] || 0}</td>
      <td><button class="btn btn-sm" data-remove-limit="${esc(l.department)}">Remove</button></td></tr>`).join("")
    || `<tr><td colspan="4" class="empty">No department overrides. Every department uses the default.</td></tr>`;
}
async function saveLimit(btn, dept, valueEl, noneEl) {
  const none = noneEl.checked, n = Number(valueEl.value);
  if (!dept.trim()) return toast("Enter a department.", "error");
  if (!none && !(Number.isInteger(n) && n >= 1 && n <= 1000)) return toast("Enter a number from 1 to 1000, or tick No limit.", "error");
  const { error } = await busy(btn, () => sb.rpc("set_department_limit", { p_department: dept, p_limit: none ? null : n }));
  if (error) return toast(error.message, "error");
  toast(`${dept === "*" ? "Default" : dept}: ${limText(none ? null : n)}.`, "success");
  if (dept !== "*") $("#limDept").value = "";
  await loadLimits();
}
$("#limDefaultNone").onchange = (e) => ($("#limDefault").disabled = e.target.checked);
$("#limNone").onchange = (e) => ($("#limValue").disabled = e.target.checked);
$("#limDefaultSave").onclick = (e) => saveLimit(e.currentTarget, "*", $("#limDefault"), $("#limDefaultNone"));
$("#limSave").onclick = (e) => saveLimit(e.currentTarget, $("#limDept").value.trim(), $("#limValue"), $("#limNone"));
$("#limRows").onclick = async (e) => {
  const b = e.target.closest("[data-remove-limit]");
  if (!b || !confirm("Remove this department's limit? It will use the default again.")) return;
  const { error } = await sb.rpc("remove_department_limit", { p_department: b.dataset.removeLimit });
  if (error) return toast(error.message, "error");
  await loadLimits();
};

// ---------- GBF email directory ----------
let directory = [];
async function loadDirectory() {
  try { directory = await fetchAll("directory", "*", "email"); } catch (e) { return toast(e.message, "error"); }
  renderDirectory();
}
const dirTicked = new Set();
function renderDirectory() {
  const q = $("#dirSearch").value.trim().toLowerCase(), f = $("#dirFilter").value;
  const depts = [...new Set(directory.map((d) => d.department).filter(Boolean))].sort();
  const keep = f; // keep the chosen filter while rebuilding the options
  $("#dirFilter").innerHTML = `<option value="">Everyone</option><option value="-">No department yet</option>` + depts.map((d) => `<option>${esc(d)}</option>`).join("");
  $("#dirFilter").value = depts.includes(keep) || keep === "-" ? keep : "";
  $("#dirDeptList").innerHTML = depts.map((d) => `<option value="${esc(d)}"></option>`).join("");
  const rows = directory.filter((d) => (!q || `${d.email} ${d.full_name ?? ""} ${d.department ?? ""}`.toLowerCase().includes(q))
    && (!f || (f === "-" ? !d.department : d.department === f)));
  $("#dirCount").textContent = `(${directory.length})`;
  $("#dirSel").textContent = dirTicked.size;
  $("#dirAll").checked = rows.length > 0 && rows.every((d) => dirTicked.has(d.email));
  $("#dirRows").innerHTML = rows.slice(0, 500).map((d) => `<tr><td><input type="checkbox" data-tick="${esc(d.email)}" aria-label="Tick ${esc(d.email)}" style="width:auto"${dirTicked.has(d.email) ? " checked" : ""}></td>
    <td class="primary-cell" data-label="Email">${esc(d.email)}</td>
    <td data-label="Name">${esc(d.full_name || "—")}</td><td data-label="Department">${esc(d.department || "—")}</td></tr>`).join("")
    || `<tr><td colspan="4" class="empty">${directory.length ? "No matches." : "No emails yet. Import your GBF list on the left."}</td></tr>`;
  renderDirectory.shown = rows;
}
$("#dirFilter").onchange = renderDirectory;
$("#dirRows").onchange = (e) => {
  const t = e.target.dataset.tick;
  if (t) { e.target.checked ? dirTicked.add(t) : dirTicked.delete(t); $("#dirSel").textContent = dirTicked.size; }
};
$("#dirAll").onchange = (e) => { (renderDirectory.shown || []).forEach((d) => (e.target.checked ? dirTicked.add(d.email) : dirTicked.delete(d.email))); renderDirectory(); };
$("#dirApplyDept").onclick = async (e) => {
  if (!dirTicked.size) return toast("Tick the emails first.", "error");
  const dept = $("#dirSetDept").value.trim();
  if (!dept && !confirm(`Clear the department of ${dirTicked.size} email(s)?`)) return;
  const { data, error } = await busy(e.currentTarget, () => sb.rpc("set_directory_department", { p_emails: [...dirTicked], p_department: dept }));
  if (error) return toast(error.message, "error");
  toast(`${data} email(s) set to ${dept || "no department"}.`, "success");
  dirTicked.clear(); $("#dirSetDept").value = "";
  await loadDirectory();
};
$("#dirDelete").onclick = async (e) => {
  if (!dirTicked.size) return toast("Tick the emails first.", "error");
  if (!confirm(`Remove ${dirTicked.size} email(s) from the directory?`)) return;
  const { data, error } = await busy(e.currentTarget, () => sb.rpc("delete_directory_entries", { p_emails: [...dirTicked] }));
  if (error) return toast(error.message, "error");
  toast(`${data} email(s) removed.`, "success");
  dirTicked.clear();
  await loadDirectory();
};
/** Lines of "email[, name[, department]]", separated by commas, semicolons or tabs (Excel paste). */
function parseDirectory(text) {
  return text.split(/\r?\n/).map((line) => {
    const parts = line.split(/\t|,|;/).map((p) => p.trim()).filter(Boolean);
    const i = parts.findIndex((p) => p.includes("@"));
    if (i < 0) return null;
    const [full_name = "", department = ""] = parts.filter((_, j) => j !== i);
    return { email: parts[i].toLowerCase(), full_name, department };
  }).filter(Boolean);
}
async function importDirectory(btn) {
  const rows = parseDirectory($("#dirPaste").value);
  if (!rows.length) return toast("No email addresses found in the pasted text.", "error");
  const replace = $("#dirReplace").checked;
  if (replace && !confirm(`Replace the whole directory with these ${rows.length} people?\n\nEveryone not in this list will be removed.`)) return;
  const { data, error } = await busy(btn, () => sb.rpc("import_directory", { p_rows: rows, p_replace: replace }));
  if (error) return toast(error.message, "error");
  $("#dirResult").innerHTML = `<div class="alert alert-info">Saved <b>${data.saved}</b>${data.removed ? ` · removed ${data.removed}` : ""} · directory now has <b>${data.total}</b> people.</div>`;
  $("#dirPaste").value = "";
  await loadDirectory();
}
$("#dirImport").onclick = (e) => importDirectory(e.currentTarget);
$("#dirSearch").oninput = renderDirectory;

const guard = (fn) => (e) => fn(e.currentTarget).catch((err) => toast(err.message || String(err), "error"));
$("#exportExcel").onclick = guard((btn) => busy(btn, exportExcel));
$("#downloadBackup").onclick = guard((btn) => busy(btn, downloadBackup));
$("#restoreFile").onchange = (e) => previewRestore(e.target.files[0]);
$("#restoreBtn").onclick = (e) => restoreBackup(e.currentTarget);

// ---------- Events ----------
$("#nav").onclick = (e) => { const b = e.target.closest("button"); if (b) { setView(b.dataset.view, b.dataset.status); toggleMenu(false); } };
// Phones/tablets: the sidebar collapses into a Menu button (sections, change password, sign out).
function toggleMenu(open = !$(".sidebar").classList.contains("menu-open")) {
  $(".sidebar").classList.toggle("menu-open", open);
  $("#menuBtn").setAttribute("aria-expanded", open);
}
$("#menuBtn").onclick = () => toggleMenu();
$("#changePw").addEventListener("click", () => toggleMenu(false));
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $(".sidebar").classList.contains("menu-open")) { toggleMenu(false); $("#menuBtn").focus(); } });
$("#refreshBtn").onclick = (e) => busy(e.currentTarget, loadAll);
["#fStatus", "#fDate", "#fSearch"].forEach((s) => ($(s).oninput = () => { if (s === "#fStatus") setView("requests"); else renderRequests(); }));
$("#clearFilters").onclick = () => { $("#fDate").value = ""; $("#fSearch").value = ""; setView("requests", ""); };
$("#fEmailStatus").onchange = renderEmails;
$("[data-goto]").onclick = () => setView("requests", "pending");
document.addEventListener("click", (e) => {
  const retryBtn = e.target.closest("[data-retry]");
  if (retryBtn) return retry(retryBtn);
  const open = e.target.closest("[data-open]");
  if (open) { e.preventDefault(); openDetail(open.dataset.open); }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.matches("tr[data-open]")) openDetail(e.target.dataset.open);
  if (e.key === "Escape" && !$("#drawer").hidden) closeDetail();
});
$("#closeDrawer").onclick = closeDetail;
$("#drawer").onclick = (e) => { if (e.target.id === "drawer") closeDetail(); };

// Auto-refresh so new requests appear without pressing Refresh.
async function autoRefresh() {
  if ($("#appView").hidden || document.visibilityState !== "visible" || $(".btn .spinner")) return;
  const before = st.reservations.filter((r) => r.status === "pending").length;
  await loadAll().catch(() => {});
  const after = st.reservations.filter((r) => r.status === "pending").length;
  if (after > before) toast(`${after - before} new reservation request${after - before > 1 ? "s" : ""}.`, "success");
}
setInterval(autoRefresh, (CFG.REFRESH_SECONDS || 30) * 1000);
document.addEventListener("visibilitychange", autoRefresh);

start();

// "Show password" checkboxes
document.addEventListener("change", (e) => {
  const ids = e.target.dataset?.showPw;
  if (ids) $$(ids).forEach((i) => (i.type = e.target.checked ? "text" : "password"));
});
