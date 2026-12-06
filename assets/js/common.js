// Shared helpers for the public and admin pages (no framework).
const CFG = window.APP_CONFIG;
const TZ = "Asia/Manila";

/** Escape text before putting it into innerHTML. */
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** Current date (YYYY-MM-DD) and minutes-since-midnight in Philippine time. */
function manilaNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const fmtDate = (iso, opts = { weekday: "long", year: "numeric", month: "long", day: "numeric" }) =>
  iso ? new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", ...opts }) : "";
const fmtShortDate = (iso) => fmtDate(iso, { month: "short", day: "numeric", year: "numeric" });
const toMin = (t) => { const [h, m] = String(t).split(":").map(Number); return h * 60 + m; };
const toHHMM = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
const fmtTime = (t) => {
  const min = typeof t === "number" ? t : toMin(t);
  const h = Math.floor(min / 60), m = min % 60;
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 || h === 24 ? "AM" : "PM"}`;
};
const fmtDateTime = (ts) => ts ? new Date(ts).toLocaleString("en-US", {
  timeZone: TZ, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
}) : "—";

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** Headers for Supabase REST / Functions with the public key. */
function apiHeaders(extra = {}) {
  const h = { apikey: CFG.SUPABASE_ANON_KEY, "Content-Type": "application/json", ...extra };
  // Legacy anon keys are JWTs and also go in Authorization; new publishable keys don't.
  if (!h.Authorization && CFG.SUPABASE_ANON_KEY.startsWith("eyJ")) h.Authorization = `Bearer ${CFG.SUPABASE_ANON_KEY}`;
  return h;
}

/** POST JSON and return the parsed body, throwing an Error with a friendly message. */
async function postJSON(path, body, headers = {}) {
  let res;
  try {
    res = await fetch(`${CFG.SUPABASE_URL}${path}`, { method: "POST", headers: apiHeaders(headers), body: JSON.stringify(body) });
  } catch {
    throw new Error("Network error. Please check your connection and try again.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || data?.message || `Request failed (${res.status}).`);
  return data;
}

const statusPill = (s) => `<span class="pill pill-${esc(s)}">${esc(s.charAt(0).toUpperCase() + s.slice(1))}</span>`;

/** Small toast message at the bottom of the screen. */
function toast(msg, type = "info") {
  let box = $("#toasts");
  if (!box) { box = Object.assign(document.createElement("div"), { id: "toasts", className: "toasts" }); box.setAttribute("aria-live", "polite"); document.body.append(box); }
  const t = Object.assign(document.createElement("div"), { className: `toast toast-${type}`, textContent: msg });
  box.append(t);
  setTimeout(() => t.remove(), 5000);
}

/** Disable a button and show a spinner while an async task runs. */
async function busy(btn, fn) {
  if (btn.disabled) return;
  const html = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner" aria-hidden="true"></span> ${btn.dataset.busy || "Please wait…"}`;
  try { return await fn(); } finally { btn.disabled = false; btn.innerHTML = html; }
}
