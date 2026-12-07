// Public schedule + reservation request (no login).
const OPEN = CFG.OPEN_HOUR * 60, CLOSE = CFG.CLOSE_HOUR * 60, SLOT = CFG.SLOT_MINUTES;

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

// ---------- Rendering ----------
/** Split the day into free 30-min slots and booking blocks. */
function segments(items) {
  const out = [];
  let cur = OPEN;
  const free = (to) => {
    while (cur < to) {
      const next = Math.min(to, (Math.floor(cur / SLOT) + 1) * SLOT);
      out.push({ free: true, s: cur, e: next });
      cur = next;
    }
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
  const segs = isPast ? [] : segments(state.items).filter((g) => !(isToday && g.e <= now.minutes));
  $("#timeline").innerHTML = segs.map((g) => {
    const time = `<time>${fmtTime(g.s)} – ${fmtTime(g.e)}</time>`;
    const nowCls = isToday && g.s <= now.minutes && now.minutes < g.e ? " slot-now" : "";
    if (g.free) {
      return `<li><button type="button" class="slot slot-free${nowCls}" data-start="${g.s}" data-end="${g.e}" aria-label="Available ${fmtTime(g.s)} to ${fmtTime(g.e)}. Request this time.">${time}<div class="slot-label">Tap to request</div><span class="pill pill-available">Available</span></button></li>`;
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
  fillTimes();
  loadFormAvailability().then(() => {
    if (prefill.start != null) {
      $("#f_start").value = toHHMM(prefill.start);
      fillEnd();
      $("#f_end").value = toHHMM(prefill.end);
    }
  });
  showStep("form");
  $("#requestSheet").hidden = false;
  document.body.style.overflow = "hidden";
  if (location.hash !== "#request") history.pushState(null, "", "#request");
  setTimeout(() => $("#f_name").focus(), 50);
}

function closeSheet(fromPop = false) {
  if (state.submitting) return;
  $("#requestSheet").hidden = true;
  document.body.style.overflow = "";
  if (!fromPop && location.hash === "#request") history.back();
}

/** Start/end <select> options, with past and booked times disabled. */
function fillTimes() {
  const now = manilaNow(), date = $("#f_date").value;
  const busy = (t) => state.formItems.some((b) => b.s <= t && t < b.e);
  const prev = $("#f_start").value;
  let html = `<option value="">Select…</option>`;
  for (let t = OPEN; t < CLOSE; t += SLOT) {
    const past = date < now.date || (date === now.date && t < now.minutes);
    const taken = busy(t);
    html += `<option value="${toHHMM(t)}"${past || taken ? " disabled" : ""}>${fmtTime(t)}${taken ? " (booked)" : past ? " (past)" : ""}</option>`;
  }
  $("#f_start").innerHTML = html;
  if (prev && !$(`#f_start option[value="${prev}"]`)?.disabled) $("#f_start").value = prev;
  fillEnd();
}

function fillEnd() {
  const start = $("#f_start").value ? toMin($("#f_start").value) : null;
  const prev = $("#f_end").value;
  let html = `<option value="">Select…</option>`;
  if (start != null) {
    // End can go up to the next booking (or closing time).
    const limit = Math.min(CLOSE, ...state.formItems.filter((b) => b.s >= start + 1).map((b) => b.s));
    for (let t = start + SLOT; t <= CLOSE; t += SLOT) {
      const blocked = t > limit;
      html += `<option value="${toHHMM(t)}"${blocked ? " disabled" : ""}>${fmtTime(t)}${blocked ? " (conflict)" : ""}</option>`;
    }
  }
  $("#f_end").innerHTML = html;
  if (prev && $(`#f_end option[value="${prev}"]`) && !$(`#f_end option[value="${prev}"]`).disabled) $("#f_end").value = prev;
  else if (start != null && !$("#f_end").value) {
    const first = $$("#f_end option").find((o) => o.value && !o.disabled);
    if (first) $("#f_end").value = first.value;
  }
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
  fillTimes();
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
  fillTimes();
  setFieldError($("#f_start"), msg);
  $("#formError").textContent = msg;
  $("#formError").hidden = false;
  $("#f_start").focus();
}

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
    if (e <= s) err("#f_end", "End time must be later than the start time.");
    else if (v.meeting_date === now.date && s < now.minutes) err("#f_start", "This start time has already passed.");
    else if (state.formItems.some((b) => b.s < e && s < b.e)) err("#f_start", "This time overlaps an existing reservation.");
  }
  if ($(".field.invalid #f_attendee")) errs.push("attendee");
  if (errs.length) {
    $("#formError").textContent = "Please correct the highlighted fields.";
    $("#formError").hidden = false;
    $(".field.invalid input, .field.invalid select, .field.invalid textarea")?.focus();
    return null;
  }
  return { ...v, attendees: [...state.attendees], session_id: sessionId };
}

function showReview(p) {
  const rows = [
    ["Full name", p.requestor_name], ["Email", p.requestor_email], ["Position", p.job_position], ["Department", p.department],
    ["Meeting title", p.meeting_title], ["Description", p.meeting_description],
    ["Date", fmtDate(p.meeting_date)], ["Time", `${fmtTime(p.start_time)} – ${fmtTime(p.end_time)}`],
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
    $("#doneSummary").textContent = `${p.meeting_title} · ${fmtDate(p.meeting_date)}, ${fmtTime(p.start_time)} – ${fmtTime(p.end_time)}`;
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
$("#timeline").addEventListener("click", (e) => {
  const slot = e.target.closest("button.slot-free");
  if (slot) openSheet({ date: state.date, start: +slot.dataset.start, end: +slot.dataset.end });
});

$("#closeSheet").onclick = () => closeSheet();
$$("[data-close]").forEach((b) => (b.onclick = () => closeSheet()));
window.addEventListener("popstate", () => { if (location.hash !== "#request" && !$("#requestSheet").hidden) closeSheet(true); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#requestSheet").hidden) closeSheet(); });

$("#f_date").onchange = loadFormAvailability;
$("#f_start").onchange = fillEnd;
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
