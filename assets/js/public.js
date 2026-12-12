// Public schedule + reservation request (no login).
const OPEN = CFG.OPEN_HOUR * 60, CLOSE = CFG.CLOSE_HOUR * 60;

const state = {
  date: manilaNow().date, // date being viewed
  followToday: true,      // keep showing "today" when the day rolls over
  items: [],              // bookings for state.date
  attendees: [],
  formItems: [],          // bookings for the date chosen in the form
  payload: null,
  submitting: false,
};

// ---------- Anonymous session ID (random, stored in this browser) ----------
const sessionId = (() => {
  const make = () => crypto.randomUUID ? crypto.randomUUID()
    : [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  try {
    let id = localStorage.getItem("crs_session_id");
    if (!id) { id = make(); localStorage.setItem("crs_session_id", id); }
    return id;
  } catch { return make(); } // private mode: per-page-load ID
})();

// ---------- Data ----------
const fetchSchedule = (date) => postJSON("/rest/v1/rpc/get_public_schedule", { p_date: date })
  .then((rows) => rows.map((r) => ({ ...r, s: toMin(r.start_time), e: toMin(r.end_time) })));

async function loadSchedule({ quiet = false } = {}) {
  if (cal.month !== state.date.slice(0, 7)) cal.month = state.date.slice(0, 7);
  loadMonth();
  if (!quiet) $("#timeline").innerHTML = `<li class="loading"><span class="spinner"></span> Loading schedule…</li>`;
  try {
    const date = state.date;
    const items = await fetchSchedule(date);
    if (date !== state.date) return; // user moved on meanwhile
    state.items = items;
    $("#scheduleError").hidden = true;
    $("#updated").textContent = `Updated ${new Date().toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" })} · Philippine Time`;
    render();
  } catch (e) {
    $("#scheduleError").textContent = `Could not load the schedule. ${e.message}`;
    $("#scheduleError").hidden = false;
    if (!quiet) $("#timeline").innerHTML = "";
  }
}

// ---------- Month calendar ----------
const cal = { month: state.date.slice(0, 7), counts: {} };
const shiftMonth = (m, n) => { const [y, mo] = m.split("-").map(Number); return new Date(Date.UTC(y, mo - 1 + n, 1)).toISOString().slice(0, 7); };
async function loadMonth() {
  const m = cal.month, from = `${m}-01`, to = addDays(`${shiftMonth(m, 1)}-01`, -1);
  try {
    const rows = await postJSON("/rest/v1/rpc/get_public_month", { p_from: from, p_to: to });
    if (m !== cal.month) return;
    cal.counts = Object.fromEntries(rows.map((r) => [r.meeting_date, r]));
  } catch { /* the day view shows the error */ }
  renderCal();
}
function renderCal() {
  const [y, mo] = cal.month.split("-").map(Number);
  const lead = (new Date(Date.UTC(y, mo - 1, 1)).getUTCDay() + 6) % 7; // weeks start on Monday
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate(), today = manilaNow().date;
  $("#calTitle").textContent = new Date(Date.UTC(y, mo - 1, 1)).toLocaleDateString("en-US", { timeZone: "UTC", month: "long", year: "numeric" });
  let html = "<span></span>".repeat(lead);
  for (let d = 1; d <= days; d++) {
    const date = `${cal.month}-${String(d).padStart(2, "0")}`, c = cal.counts[date], n = c ? c.approved + c.pending : 0;
    const cls = `${date === state.date ? " selected" : ""}${date === today ? " today" : ""}${date < today ? " past" : ""}`;
    html += `<button type="button" class="cal-day${cls}" data-date="${date}" aria-pressed="${date === state.date}"
      aria-label="${esc(fmtDate(date))}${n ? `, ${n} booking${n > 1 ? "s" : ""}` : ""}"><span>${d}</span>${n ? `<i class="cal-dots">${
      c.approved ? `<b class="d-ok">${c.approved}<span class="w"> reserved</span></b>` : ""}${c.pending ? `<b class="d-pend">${c.pending}<span class="w"> pending</span></b>` : ""}</i>` : ""}</button>`;
  }
  $("#calDays").innerHTML = html;
}

// ---------- Rendering ----------
/** Split the day into free gaps and booking blocks. */
function segments(items) {
  const out = [];
  let cur = OPEN;
  const free = (to) => {
    if (cur < to) out.push({ free: true, s: cur, e: to });
    cur = Math.max(cur, to);
  };
  for (const b of [...items].sort((a, z) => a.s - z.s)) {
    if (b.e <= OPEN || b.s >= CLOSE) continue;
    free(Math.min(b.s, CLOSE));
    out.push(b);
    cur = Math.max(cur, b.e);
  }
  free(CLOSE);
  return out;
}

function render() {
  const now = manilaNow();
  const isToday = state.date === now.date, isPast = state.date < now.date;
  $("#dayTitle").textContent = (isToday ? "Today · " : "") + fmtDate(state.date);
  $("#datePicker").value = state.date;

  // Past slots are hidden so the upcoming ones get the space; a meeting in progress stays.
  const segs = isPast ? [] : segments(state.items).filter((g) => !(isToday && g.e <= now.minutes))
    // A free gap that has started is shown from now (next 5 minutes) on.
    .map((g) => g.free && isToday && g.s < now.minutes ? { ...g, s: Math.min(g.e, Math.ceil((now.minutes + 1) / 5) * 5) } : g)
    .filter((g) => g.e > g.s);
  $("#timeline").innerHTML = segs.map((g) => {
    // Compact range: "10:00 – 10:30 AM" when both ends share AM/PM.
    const [a, b] = [fmtTime(g.s), fmtTime(g.e)], same = a.slice(-2) === b.slice(-2);
    const time = `<time>${same ? a.slice(0, -3) : a} – ${b}</time>`;
    const nowCls = isToday && g.s <= now.minutes && now.minutes < g.e ? " slot-now" : "";
    if (g.free) {
      return `<li><button type="button" class="slot slot-free${nowCls}" data-start="${g.s}" data-end="${g.e}" aria-label="Available ${fmtTime(g.s)} to ${fmtTime(g.e)}. Request this time.">${time}<span class="pill pill-available">Available</span></button></li>`;
    }
    const approved = g.status === "approved";
    return `<li><div class="slot slot-${approved ? "approved" : "pending"}${nowCls}">${time}
      <div><div class="slot-title">${approved ? esc(g.meeting_title) : "Awaiting approval"}</div>
      <div class="slot-meta">${g.department ? `<span class="slot-dept">${esc(g.department)}</span> · ` : ""}${approved ? "Reserved" : "Held by a pending request"}</div></div>
      <span class="pill pill-${approved ? "reserved" : "pending"}">${approved ? "Reserved" : "Pending"}</span></div></li>`;
  }).join("") || `<li class="empty">${isPast ? "This date has passed." : "No more time slots today. Use › to see tomorrow."}</li>`;

  // Side summary
  const booked = state.items.reduce((sum, b) => sum + Math.max(0, Math.min(b.e, CLOSE) - Math.max(b.s, OPEN)), 0);
  $("#statMeetings").textContent = state.items.filter((b) => b.status === "approved").length;
  $("#statFree").textContent = +((CLOSE - OPEN - booked) / 60).toFixed(1);

  let label = "Right now", st, detail;
  if (isToday) {
    const cur = state.items.find((b) => b.s <= now.minutes && now.minutes < b.e);
    const next = state.items.filter((b) => b.s > now.minutes).sort((a, z) => a.s - z.s)[0];
    if (cur) {
      st = cur.status === "approved" ? ["busy", "In use"] : ["pending", "Held (pending)"];
      detail = `${cur.status === "approved" ? esc(cur.meeting_title) + " · " : ""}until ${fmtTime(cur.e)}`;
    } else if (now.minutes < OPEN || now.minutes >= CLOSE) {
      st = ["free", "Outside office hours"];
      detail = `Bookable ${fmtTime(OPEN)} – ${fmtTime(CLOSE)}`;
    } else {
      st = ["free", "Available"];
      detail = next ? `Next meeting at ${fmtTime(next.s)}` : "No more meetings today";
    }
  } else {
    label = isPast ? "Past date" : "Selected date";
    st = state.items.length ? ["busy", `${state.items.length} booking${state.items.length > 1 ? "s" : ""}`] : ["free", "Fully available"];
    detail = fmtDate(state.date, { weekday: "short", month: "short", day: "numeric" });
  }
  $("#nowLabel").textContent = label;
  $("#nowState").innerHTML = `<span class="dot dot-${st[0]}"></span> ${st[1]}`;
  $("#nowDetail").innerHTML = detail;
  renderCal();
}

function tickClock() {
  const d = new Date();
  $("#clockTime").textContent = d.toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit", second: "2-digit" });
  $("#clockDate").textContent = d.toLocaleDateString("en-US", { timeZone: TZ, weekday: "long", month: "long", day: "numeric", year: "numeric" });
  const today = manilaNow().date;
  if (state.followToday && state.date !== today) { state.date = today; loadSchedule(); }
}

function goTo(date) {
  state.date = date;
  state.followToday = date === manilaNow().date;
  loadSchedule();
}

// ---------- Request form ----------
const form = $("#requestForm");

function showStep(step) {
  form.hidden = step !== "form";
  $("#reviewStep").hidden = step !== "review";
  $("#doneStep").hidden = step !== "done";
  $$(".steps [data-step]").forEach((s) => s.classList.toggle("active", s.dataset.step === step));
  $("#requestSheet").scrollTop = 0;
}

function openSheet(prefill = {}) {
  const today = manilaNow().date;
  if (!$("#requestSheet").hidden) return;
  form.reset();
  state.attendees = [];
  renderChips();
  clearErrors();
  $("#f_date").min = today;
  $("#f_date").max = addDays(today, 180);
  $("#f_date").value = prefill.date || (state.date >= today ? state.date : today);
  $("#f_start").value = prefill.start != null ? toHHMM(prefill.start) : "";
  $("#f_end").value = prefill.end != null ? toHHMM(prefill.end) : "";
  $("#repeatBox").hidden = true;
  loadFormAvailability();
  showStep("form");
  setModal($("#requestSheet"), true);
  document.body.style.overflow = "hidden";
  if (location.hash !== "#request") history.pushState(null, "", "#request");
  setTimeout(() => $("#f_name").focus(), 50);
}

function closeSheet(fromPop = false) {
  if (state.submitting) return;
  setModal($("#requestSheet"), false);
  document.body.style.overflow = "";
  if (!fromPop && location.hash === "#request") history.back();
}

/** Any-minute start/end: fill a default end, then flag hours, past or overlap right away. */
function checkTimes(fromStart = false) {
  const st = $("#f_start"), en = $("#f_end");
  const s = st.value ? toMin(st.value) : null;
  if (fromStart && s != null && (!en.value || toMin(en.value) <= s)) en.value = toHHMM(Math.min(s + 30, CLOSE));
  const e = en.value ? toMin(en.value) : null;
  setFieldError(st, ""); setFieldError(en, "");
  if (s == null) return;
  const now = manilaNow(), clash = e != null && state.formItems.find((b) => b.s < e && s < b.e);
  if (s < OPEN || s >= CLOSE) setFieldError(st, `Start between ${fmtTime(OPEN)} and ${fmtTime(CLOSE)}.`);
  else if ($("#f_date").value === now.date && s < now.minutes) setFieldError(st, "This start time has already passed.");
  else if (e != null && e <= s) setFieldError(en, "End must be later than the start.");
  else if (e != null && e > CLOSE) setFieldError(en, `End by ${fmtTime(CLOSE)}.`);
  else if (clash) setFieldError(st, `Overlaps a booking from ${fmtTime(clash.s)} to ${fmtTime(clash.e)}.`);
}

async function loadFormAvailability() {
  const date = $("#f_date").value;
  if (!date) return;
  $("#availabilityHint").textContent = "Checking availability…";
  try {
    state.formItems = date === state.date ? state.items : await fetchSchedule(date);
    $("#availabilityHint").textContent = state.formItems.length
      ? `Booked or pending on this date: ${state.formItems.map((b) => `${fmtTime(b.s)}–${fmtTime(b.e)}`).join(", ")}`
      : "The room is fully available on this date.";
  } catch {
    state.formItems = [];
    $("#availabilityHint").textContent = "Could not check availability; it will be checked when you submit.";
  }
  checkTimes();
}

/** Re-check the chosen time against fresh data, so a slot taken meanwhile is reported at once. */
async function recheckForm() {
  const date = $("#f_date").value;
  if (!date || state.submitting || !$("#doneStep").hidden) return;
  let items;
  try { items = await fetchSchedule(date); } catch { return; }
  if ($("#requestSheet").hidden || date !== $("#f_date").value) return;
  const s = $("#f_start").value && toMin($("#f_start").value), e = $("#f_end").value && toMin($("#f_end").value);
  const clash = s !== "" && e !== "" && items.some((b) => b.s < e && s < b.e);
  state.formItems = items;
  if (date === state.date) { state.items = items; render(); }
  if (!clash) return;
  const msg = `Sorry, ${fmtTime(s)} – ${fmtTime(e)} was just taken by another request. Please choose a different time.`;
  showStep("form");
  setFieldError($("#f_start"), msg);
  $("#formError").textContent = msg;
  $("#formError").hidden = false;
  $("#f_start").focus();
}

// ---------- GBF email directory: pick by department, or type to filter ----------
let directory = []; // [{ email, full_name, department }]
const deptOf = (d) => d.department || "Other";
const matches = (q, pool = directory) => {
  q = q.toLowerCase();
  return pool.filter((d) => !q || d.email.includes(q) || (d.full_name || "").toLowerCase().includes(q)).slice(0, 50);
};

/** Dropdown under an input, filled by source(text). Opens on focus, so people can just choose. */
function attachSuggest(input, source, onPick) {
  const wrap = document.createElement("div"), list = document.createElement("ul");
  wrap.className = "suggest"; list.className = "suggest-list"; list.hidden = true; list.setAttribute("role", "listbox");
  input.replaceWith(wrap); wrap.append(input, list);
  input.setAttribute("autocomplete", "off"); input.setAttribute("aria-autocomplete", "list");
  let items = [], active = -1;
  const close = () => { list.hidden = true; active = -1; };
  const draw = () => {
    list.innerHTML = items.map((d, i) => `<li role="option" data-i="${i}"${i === active ? ' class="active" aria-selected="true"' : ""}>
      <b>${esc(d.email)}</b>${d.full_name || d.department ? `<span>${esc([d.full_name, d.department].filter(Boolean).join(" · "))}</span>` : ""}</li>`).join("");
    list.hidden = !items.length;
  };
  const open = () => { items = directory.length ? source(input.value.trim().split(/[,;\s]+/).pop() || "") : []; active = -1; draw(); };
  const pick = (d) => { close(); onPick(d); };
  input.addEventListener("input", open);
  input.addEventListener("focus", open);
  input.addEventListener("keydown", (e) => {
    if (list.hidden) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      active = (active + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      draw();
      list.children[active]?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" && active >= 0) { e.preventDefault(); e.stopImmediatePropagation(); pick(items[active]); }
    else if (e.key === "Escape") { e.stopPropagation(); close(); }
  });
  list.addEventListener("pointerdown", (e) => { const li = e.target.closest("li"); if (li) { e.preventDefault(); pick(items[+li.dataset.i]); } });
  input.addEventListener("blur", () => setTimeout(close, 150));
}
// Requestor: their department's people first (if chosen), else everyone.
attachSuggest($("#f_email"), (q) => {
  const dept = $("#f_department").value.trim().toLowerCase();
  const own = directory.filter((d) => (d.department || "").toLowerCase() === dept);
  return matches(q, own.length ? own : directory);
}, (d) => {
  $("#f_email").value = d.email;
  if (!$("#f_name").value.trim() && d.full_name) $("#f_name").value = d.full_name;
  if (d.department) $("#f_department").value = d.department;
  setFieldError($("#f_email"), "");
});
attachSuggest($("#f_attendee"), (q) => matches(q).filter((d) => !state.attendees.includes(d.email)), (d) => {
  const input = $("#f_attendee");
  input.value = input.value.replace(/[^,;\s]*$/, d.email);
  addAttendees(input.value);
  input.focus();
});

// Attendee picker: one dropdown with every directory email; a department filter
// whose header checkbox adds or removes that whole department.
function renderPicker() {
  const sel = new Set(state.attendees), q = $("#pickSearch").value.trim().toLowerCase(), only = $("#pickDept").value;
  const n = directory.filter((d) => sel.has(d.email)).length;
  $("#pickLabel").textContent = n ? `${n} selected from the GBF list` : "Select attendees from the GBF list";
  if ($("#pickPanel").hidden) return;
  const groups = {};
  for (const d of directory) {
    if (only && deptOf(d) !== only) continue;
    if (q && !d.email.includes(q) && !(d.full_name || "").toLowerCase().includes(q)) continue;
    (groups[deptOf(d)] ??= []).push(d);
  }
  const names = Object.keys(groups).sort((a, z) => (a === "Other") - (z === "Other") || a.localeCompare(z));
  $("#pickList").innerHTML = names.map((g) => {
    const people = groups[g], all = people.every((d) => sel.has(d.email)), some = people.some((d) => sel.has(d.email));
    return `<label class="pick-dept"><input type="checkbox" data-pick-dept="${esc(g)}"${all ? " checked" : ""}${!all && some ? ' data-mixed="1"' : ""}>
        <span><b>${esc(g)}</b><small>${people.length} ${people.length === 1 ? "person" : "people"} · tick to select all</small></span></label>` +
      people.map((d) => `<label><input type="checkbox" data-pick="${esc(d.email)}"${sel.has(d.email) ? " checked" : ""}>
        <span><b>${esc(d.full_name || d.email)}</b>${d.full_name ? `<small>${esc(d.email)}</small>` : ""}</span></label>`).join("");
  }).join("") || `<div class="muted small" style="padding:.75rem">No matches.</div>`;
  $$("#pickList [data-mixed]").forEach((c) => (c.indeterminate = true));
}
function togglePicker(open = $("#pickPanel").hidden) {
  $("#pickPanel").hidden = !open;
  $("#pickToggle").setAttribute("aria-expanded", open);
  if (open) { renderPicker(); $("#pickSearch").focus(); }
}
$("#pickToggle").onclick = () => togglePicker();
$("#pickDone").onclick = () => togglePicker(false);
$("#pickSearch").oninput = renderPicker;
$("#pickDept").onchange = renderPicker;
$("#pickPanel").addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); togglePicker(false); $("#pickToggle").focus(); } });
document.addEventListener("pointerdown", (e) => { if (!$("#pickPanel").hidden && !e.target.closest("#picker")) togglePicker(false); });
$("#pickList").onchange = (e) => {
  const t = e.target, g = t.dataset.pickDept;
  const q = $("#pickSearch").value.trim().toLowerCase();
  const emails = g != null
    ? directory.filter((d) => deptOf(d) === g && (!q || d.email.includes(q) || (d.full_name || "").toLowerCase().includes(q))).map((d) => d.email)
    : [t.dataset.pick];
  for (const em of emails) {
    const i = state.attendees.indexOf(em);
    if (t.checked && i < 0 && state.attendees.length < 50) state.attendees.push(em);
    if (!t.checked && i >= 0) state.attendees.splice(i, 1);
  }
  renderChips();
  if (state.attendees.length) setFieldError($("#f_attendee"), "");
};
postJSON("/rest/v1/rpc/list_directory", {}).then((rows) => {
  directory = rows;
  const depts = [...new Set(rows.map(deptOf))].sort((a, b) => (a === "Other") - (b === "Other") || a.localeCompare(b));
  $("#deptList").innerHTML = depts.filter((d) => d !== "Other").map((d) => `<option value="${esc(d)}"></option>`).join("");
  $("#pickDept").innerHTML = `<option value="">All departments</option>` +
    depts.map((d) => `<option value="${esc(d)}">${esc(d)} (${rows.filter((r) => deptOf(r) === d).length})</option>`).join("");
  $("#picker").hidden = !rows.length;
  renderPicker();
}).catch(() => { /* typing addresses still works */ });

// Attendee chips
function addAttendees(raw) {
  const bad = [];
  for (const part of raw.split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (!EMAIL_RE.test(part) || part.length > 254) bad.push(part);
    else if (!state.attendees.includes(part) && state.attendees.length < 50) state.attendees.push(part);
  }
  renderChips();
  setFieldError($("#f_attendee"), bad.length ? `Invalid email: ${bad.join(", ")}` : "");
  $("#f_attendee").value = bad.join(", ");
}
function renderChips() {
  $("#attendeeChips").innerHTML = state.attendees.map((a, i) =>
    `<span class="chip"><span>${esc(a)}</span><button type="button" data-remove="${i}" aria-label="Remove ${esc(a)}">×</button></span>`).join("");
  renderPicker();
}

// Validation
function setFieldError(input, msg) {
  const field = input.closest(".field");
  field.classList.toggle("invalid", !!msg);
  field.querySelector(".field-error")?.remove();
  if (msg) field.insertAdjacentHTML("beforeend", `<div class="field-error">${esc(msg)}</div>`);
}
function clearErrors() {
  $$(".field", form).forEach((f) => { f.classList.remove("invalid"); f.querySelector(".field-error")?.remove(); });
  $("#formError").hidden = true;
}

// ---------- Weekly batch request ----------
const MAX_SERIES = 26;
/** Every same-weekday date from the meeting date up to "until" (max 26), or [] when not repeating. */
function seriesDates() {
  const first = $("#f_date").value, until = $("#f_until").value;
  if (!$("#f_repeat").checked || !first || !until || until <= first) return [];
  const out = [];
  for (let d = first; d <= until && out.length < MAX_SERIES; d = addDays(d, 7)) out.push(d);
  return out;
}
function updateRepeat() {
  const on = $("#f_repeat").checked, first = $("#f_date").value;
  $("#repeatBox").hidden = !on;
  if (!on || !first) return;
  $("#f_until").min = addDays(first, 7);
  $("#f_until").max = addDays(manilaNow().date, 180);
  if (!$("#f_until").value || $("#f_until").value <= first) $("#f_until").value = addDays(first, 28);
  const dates = seriesDates();
  $("#repeatHint").textContent = dates.length > 1
    ? `${dates.length} meetings, every ${fmtDate(first, { weekday: "long" })}: ${dates.map((d) => fmtDate(d, { month: "short", day: "numeric" })).join(", ")}. If any date is taken, nothing is booked and you'll be told which date.`
    : "Choose an end date at least one week after the meeting date.";
}
$("#f_repeat").onchange = updateRepeat;
$("#f_until").onchange = updateRepeat;
$("#f_date").addEventListener("change", updateRepeat);

function validate() {
  clearErrors();
  if ($("#f_attendee").value.trim()) addAttendees($("#f_attendee").value);
  const v = Object.fromEntries(new FormData(form));
  for (const k in v) v[k] = String(v[k]).trim();
  const errs = [];
  const err = (id, msg) => { setFieldError($(id), msg); errs.push(msg); };

  if (v.requestor_name.length < 2) err("#f_name", "Enter your full name.");
  if (!EMAIL_RE.test(v.requestor_email)) err("#f_email", "Enter a valid email address.");
  if (!v.job_position) err("#f_position", "Enter your position.");
  if (!v.department) err("#f_department", "Enter your department.");
  if (!state.attendees.length && !$(".field.invalid #f_attendee")) err("#f_attendee", "Add at least one attendee email.");
  if (v.meeting_title.length < 3) err("#f_title", "Enter a meeting title (at least 3 characters).");
  if (!v.meeting_description) err("#f_desc", "Enter a meeting description.");
  const now = manilaNow();
  if (!v.meeting_date) err("#f_date", "Select a date.");
  else if (v.meeting_date < now.date) err("#f_date", "The date has already passed.");
  if (!v.start_time) err("#f_start", "Select a start time.");
  if (!v.end_time) err("#f_end", "Select an end time.");
  if (v.start_time && v.end_time) {
    const s = toMin(v.start_time), e = toMin(v.end_time);
    if (s < OPEN || e > CLOSE) err("#f_start", `Choose a time between ${fmtTime(OPEN)} and ${fmtTime(CLOSE)}.`);
    else if (e <= s) err("#f_end", "End time must be later than the start time.");
    else if (v.meeting_date === now.date && s < now.minutes) err("#f_start", "This start time has already passed.");
    else if (state.formItems.some((b) => b.s < e && s < b.e)) err("#f_start", "This time overlaps an existing reservation.");
  }
  const dates = seriesDates();
  if ($("#f_repeat").checked && dates.length < 2) err("#f_until", "Choose a repeat end date at least one week after the meeting date.");
  if ($(".field.invalid #f_attendee")) errs.push("attendee");
  if (errs.length) {
    $("#formError").textContent = "Please correct the highlighted fields.";
    $("#formError").hidden = false;
    $(".field.invalid input, .field.invalid select, .field.invalid textarea")?.focus();
    return null;
  }
  return { ...v, attendees: [...state.attendees], session_id: sessionId, ...(dates.length > 1 && { dates }) };
}

function showReview(p) {
  const rows = [
    ["Full name", p.requestor_name], ["Email", p.requestor_email], ["Position", p.job_position], ["Department", p.department],
    ["Meeting title", p.meeting_title], ["Description", p.meeting_description],
    p.dates ? [`Dates (${p.dates.length}, weekly)`, p.dates.map((d) => fmtDate(d)).join("\n")] : ["Date", fmtDate(p.meeting_date)], ["Time", `${fmtTime(p.start_time)} – ${fmtTime(p.end_time)}`],
    [`Attendees (${p.attendees.length})`, p.attendees.join("\n")],
  ];
  $("#summary").innerHTML = rows.map(([k, val]) => `<dt>${esc(k)}</dt><dd>${esc(val)}</dd>`).join("");
  $("#submitError").hidden = true;
  showStep("review");
}

async function submit(btn) {
  state.submitting = true;
  try {
    await busy(btn, () => postJSON("/functions/v1/submit-reservation", state.payload));
    const p = state.payload;
    $("#doneSummary").textContent = `${p.meeting_title} · ${p.dates ? `every ${fmtDate(p.meeting_date, { weekday: "long" })}, ${p.dates.length} meetings from ${fmtDate(p.meeting_date)}` : fmtDate(p.meeting_date)}, ${fmtTime(p.start_time)} – ${fmtTime(p.end_time)}`;
    if (p.dates) loadMonth();
    showStep("done");
    if (p.meeting_date === state.date) loadSchedule({ quiet: true });
  } catch (e) {
    $("#submitError").textContent = e.message;
    $("#submitError").hidden = false;
  } finally {
    state.submitting = false;
  }
}

// ---------- Events ----------
$("#roomName").textContent = CFG.ROOM_NAME;
document.title = `${CFG.ROOM_NAME} · Schedule`;
$("#prevDay").onclick = () => goTo(addDays(state.date, -1));
$("#nextDay").onclick = () => goTo(addDays(state.date, 1));
$("#todayBtn").onclick = () => goTo(manilaNow().date);
$("#datePicker").onchange = (e) => e.target.value && goTo(e.target.value);
$$("[data-request]").forEach((b) => (b.onclick = () => openSheet()));
$("#calPrev").onclick = () => { cal.month = shiftMonth(cal.month, -1); loadMonth(); };
$("#calNext").onclick = () => { cal.month = shiftMonth(cal.month, 1); loadMonth(); };
$("#calDays").onclick = (e) => {
  const b = e.target.closest("[data-date]");
  if (!b) return;
  goTo(b.dataset.date);
  if (matchMedia("(max-width: 960px)").matches) $("#dayPanel").scrollIntoView({ behavior: "smooth", block: "start" });
};
$("#timeline").addEventListener("click", (e) => {
  const slot = e.target.closest("button.slot-free");
  // Pre-fill one hour (or less, if the free gap is shorter); the user can change both times.
  if (slot) openSheet({ date: state.date, start: +slot.dataset.start, end: Math.min(+slot.dataset.end, +slot.dataset.start + 60) });
});

$("#closeSheet").onclick = () => closeSheet();
$$("[data-close]").forEach((b) => (b.onclick = () => closeSheet()));
window.addEventListener("popstate", () => { if (location.hash !== "#request" && !$("#requestSheet").hidden) closeSheet(true); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#requestSheet").hidden) closeSheet(); });

$("#f_date").onchange = loadFormAvailability;
$("#f_start").onchange = () => checkTimes(true);
$("#f_end").onchange = () => checkTimes();
$("#addAttendee").onclick = () => { addAttendees($("#f_attendee").value); $("#f_attendee").focus(); };
$("#f_attendee").addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === ",") { e.preventDefault(); addAttendees($("#f_attendee").value); }
});
$("#f_attendee").addEventListener("paste", () => setTimeout(() => /[,;\s]/.test($("#f_attendee").value.trim()) && addAttendees($("#f_attendee").value)));
$("#attendeeChips").onclick = (e) => {
  const i = e.target.dataset.remove;
  if (i != null) { state.attendees.splice(+i, 1); renderChips(); }
};

form.onsubmit = (e) => {
  e.preventDefault();
  const p = validate();
  if (p) { state.payload = p; showReview(p); }
};
$("#backToForm").onclick = () => showStep("form");
$("#confirmSubmit").onclick = (e) => submit(e.currentTarget);

// ---------- Start ----------
if (location.hash === "#request") history.replaceState(null, "", location.pathname);
tickClock();
setInterval(tickClock, 1000);
loadSchedule();
// shortcut: polling instead of Supabase Realtime (anon has no table access by design); fine for one room.
setInterval(() => document.visibilityState === "visible" && loadSchedule({ quiet: true }), CFG.REFRESH_SECONDS * 1000);
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && loadSchedule({ quiet: true }));
setInterval(() => !$("#timeline .loading") && render(), 60000); // move the "now" highlight
// While the request form is open, re-check the chosen time every few seconds.
setInterval(() => document.visibilityState === "visible" && !$("#requestSheet").hidden && recheckForm(), 5000);
