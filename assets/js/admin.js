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
  approval_requestor: "Approval → requestor",
  approval_attendee: "Approval → attendee",
  rejection_requestor: "Rejection → requestor",
};
const timeRange = (r) => `${fmtTime(r.start_time)} – ${fmtTime(r.end_time)}`;
const showOnly = (id) => ["#bootView", "#loginView", "#appView"].forEach((v) => ($(v).hidden = v !== id));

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
  showOnly("#appView");
  await loadAll();
  const m = location.hash.match(/^#r=([0-9a-f-]{36})$/i); // deep link from the admin email
  setView(m ? "requests" : "dashboard", m ? "pending" : undefined);
  if (m) openDetail(m[1]);
}

// ---------- Data ----------
async function loadAll() {
  const [res, emails, audit] = await Promise.all([
    // shortcut: loads all reservations client-side; add server-side paging past a few thousand rows.
    sb.from("reservations").select("*, meeting_attendees(count)").order("created_at", { ascending: false }),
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
  $("#failedBadge").textContent = failed; $("#failedBadge").hidden = !failed;
  renderDashboard();
  renderRequests();
  renderEmails();
  renderAudit();
}

// ---------- Views ----------
const TITLES = { dashboard: "Dashboard", emails: "Email logs", audit: "Audit trail" };
const STATUS_TITLES = { "": "All reservations", pending: "Pending requests", approved: "Approved reservations", rejected: "Rejected requests" };

function setView(view, status) {
  st.view = view;
  if (status !== undefined) $("#fStatus").value = status;
  $$("[data-section]").forEach((s) => (s.hidden = s.id !== `view-${view}`));
  $$("#nav button").forEach((b) => b.classList.toggle("active",
    b.dataset.view === view && (view !== "requests" || b.dataset.status === $("#fStatus").value)));
  $("#viewTitle").textContent = view === "requests" ? STATUS_TITLES[$("#fStatus").value] : TITLES[view];
  renderRequests();
  window.scrollTo(0, 0);
}

function renderDashboard() {
  const today = manilaNow().date, rs = st.reservations;
  const count = (s) => rs.filter((r) => r.status === s).length;
  const todays = rs.filter((r) => r.meeting_date === today && r.status !== "rejected").sort((a, b) => a.start_time.localeCompare(b.start_time));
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
      <td data-label="Position">${esc(r.job_position)}</td>
      <td data-label="Department">${esc(r.department)}</td>
      <td data-label="Meeting"><b>${esc(r.meeting_title)}</b></td>
      <td class="nowrap" data-label="Date">${fmtShortDate(r.meeting_date)}</td>
      <td class="nowrap" data-label="Start">${fmtTime(r.start_time)}</td>
      <td class="nowrap" data-label="End">${fmtTime(r.end_time)}</td>
      <td data-label="Attendees">${r.attendee_count}</td>
      <td class="nowrap" data-label="Submitted">${fmtDateTime(r.created_at)}</td>
      <td data-label="Status">${statusPill(r.status)}</td>
    </tr>`).join("") || `<tr><td colspan="10" class="empty">No reservations match these filters.</td></tr>`;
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
  const label = { approve: "Approved", reject: "Rejected", retry_email: "Retried email" };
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
  $("#drawer").hidden = false;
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
      ["By", esc(res.admin_email || "—")],
      ["On", esc(fmtDateTime(res.approved_at || res.rejected_at))],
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
      <button class="btn btn-danger" id="rejectBtn" data-busy="Rejecting…">Reject</button>
      <button class="btn btn-success" id="approveBtn" data-busy="Approving…">Approve</button>
    </div>` : `<button class="btn btn-block" id="closeDrawer2">Close</button>`;
  $("#approveBtn") && ($("#approveBtn").onclick = (e) => decide("approve", e.currentTarget));
  $("#rejectBtn") && ($("#rejectBtn").onclick = (e) => decide("reject", e.currentTarget));
  $("#closeDrawer2") && ($("#closeDrawer2").onclick = closeDetail);
}

function closeDetail() {
  $("#drawer").hidden = true;
  document.body.style.overflow = "";
  st.current = null;
  history.replaceState(null, "", location.pathname);
}

async function callAdmin(body) {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) { showOnly("#loginView"); throw new Error("Your session expired. Please sign in again."); }
  return postJSON("/functions/v1/admin-action", body, { Authorization: `Bearer ${session.access_token}` });
}

async function decide(action, btn) {
  const res = st.current, remarks = $("#dRemarks").value.trim();
  if (action === "reject" && !remarks) {
    const f = $("#dRemarks").closest(".field");
    f.classList.add("invalid");
    f.querySelector(".field-error") || f.insertAdjacentHTML("beforeend", `<div class="field-error">Remarks are required when rejecting a request.</div>`);
    $("#dRemarks").focus();
    return;
  }
  const msg = action === "approve"
    ? `Approve "${res.meeting_title}"?\n\nThe requestor and all attendees will be emailed.`
    : `Reject "${res.meeting_title}"?\n\nOnly the requestor will be emailed, with your remarks.`;
  if (!confirm(msg)) return;
  $$("#dFoot button").forEach((b) => b !== btn && (b.disabled = true)); // block the other action too
  try {
    const out = await busy(btn, () => callAdmin({ action, reservation_id: res.id, remarks }));
    const e = out.emails || {};
    toast(`Reservation ${out.status}. ${e.failed ? `${e.failed} email(s) failed — see Email logs.` : `${e.sent ?? 0} email(s) sent.`}`, e.failed ? "error" : "success");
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

// ---------- Events ----------
$("#nav").onclick = (e) => { const b = e.target.closest("button"); if (b) setView(b.dataset.view, b.dataset.status); };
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

start();
