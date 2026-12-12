# Conference Room Scheduling & Reservation System

Employees scan a QR code at the room door → see today's schedule (Philippine time) → request the room, with no account needed. The administrator signs in, approves or rejects requests, and the system sends the emails through Gmail.

## Architecture

```
Browser (static HTML/CSS/vanilla JS)        Supabase
┌──────────────────────────┐   rpc   ┌───────────────────────────────────────────┐
│ index.html  public page  │───────▶│ get_public_schedule()  times + approved    │
│                          │         │                        titles only         │
│                          │  POST   │ Edge Fn submit-reservation ─▶ submit_      │
│                          │───────▶│   reservation() (validate, rate-limit,     │
│                          │         │   exclusion constraint) ─▶ Gmail to admin  │
│ admin.html  dashboard    │  Auth   │ Supabase Auth (email + password)           │
│ (Supabase Auth session)  │───────▶│ RLS: admins can read; nobody writes        │
│                          │  POST   │ Edge Fn admin-action ─▶ decide_reservation()│
│                          │───────▶│   (admin check, row lock, re-check) ─▶ Gmail│
└──────────────────────────┘         └───────────────────────────────────────────┘
```

- **No double booking.** A Postgres `EXCLUDE` constraint on the meeting's time range covers every `pending` and `approved` row. Postgres enforces it, so two simultaneous submissions cannot both succeed. A rejected request stops blocking its slot. When an admin approves, the server checks availability again.
- **Anonymous visitors** get no table access. They can call only `get_public_schedule()`, which returns times, status, the department and approved titles (no names, descriptions or emails), and the `submit-reservation` function.
- **Anonymous identity.** A random UUID is stored in `localStorage` (`crs_session_id`). The server also records the IP address and user agent for auditing and rate limiting. The limits are 3 requests per hour per browser and 20 per hour per IP. A hidden honeypot field also catches bots. The public page shows a privacy notice about this.
- **Admins** are Supabase Auth users listed in the `admins` table. Every admin action goes through `decide_reservation()`, which checks `is_admin()` in the database, so knowing the URL is not enough.
- **Cancelling.** An admin can cancel an *approved* reservation from its detail panel. A reason is required. The requestor and every attendee are emailed (unless the meeting is already over), the slot becomes free, and the record stays in history as `cancelled`.
- **Weekly batch requests.** In the form, "Repeat every week" + an end date books the same time on that weekday every week (up to 26 meetings). All dates are saved or none: if any date overlaps, breaks the department limit, etc., the error names that date. Each meeting is its own reservation (so one date can be cancelled alone and reminders go out per meeting); a series counts as one request for the rate limit, and the requestor/admin get one email listing every date. Admins can approve or reject a single date or all pending dates at once (all-or-nothing). Note: restoring a backup keeps the meetings but not their series link.
- **Who gets which email.** New request: the admin, plus a "pending" copy to the requestor. Approved: requestor and attendees. Rejected: requestor only. Cancelled: requestor and attendees.
- **Weekly limit.** By default each department can have at most 5 active (pending or approved) meetings per week (Monday–Sunday). Admin → **Meeting limits** changes the default or sets a per-department limit, including **No limit**. Rejected and cancelled ones don't count. Department names are compared ignoring case and spaces.
- **GBF email directory.** Admin → **Email directory**: paste the list (`email`, or `email, name, department`; Excel columns work). Admins can tick emails and set their department in bulk. In the request form employees open one dropdown listing every email, grouped by department: tick single people, or tick a department heading (or filter to a department) to add everyone in it; their own email opens as a dropdown, filtered to their department. The directory (email, name, department) is therefore readable by the public page. Any other address can still be typed.
- **30-minute reminders.** A `pg_cron` job calls the `send-reminders` Edge Function every 5 minutes. Requestor and attendees of an approved meeting get one reminder about 30 minutes before it starts (skipped if it was approved less than 30 minutes before).
- **Emails** are written to `email_logs` (status `queued`) in the same transaction as the decision, then sent. An `unique(reservation, recipient, type)` constraint and an atomic claim prevent duplicates. A reservation can be decided only once. Failed emails can be retried from **Email logs**.

## Files

| Path | Purpose |
|---|---|
| `index.html`, `assets/js/public.js` | Public schedule, request form → review → confirmation |
| `admin.html`, `assets/js/admin.js` | Admin login, dashboard, requests, detail, email logs, audit trail |
| `assets/js/config.js` | **Public** settings: Supabase URL + anon key, room name, hours |
| `assets/js/common.js`, `assets/css/styles.css` | Shared helpers and responsive styles |
| `supabase/migrations/20261206000000_init.sql` | Tables, constraints, indexes, RLS, functions |
| `supabase/functions/submit-reservation` | Public request endpoint + admin notification |
| `supabase/functions/admin-action` | Approve / reject / cancel / retry email |
| `supabase/functions/send-reminders` | 30-minute reminders (run by pg_cron) |
| `supabase/functions/_shared/common.ts` | Gmail SMTP + HTML email templates |
| `supabase/.env.example` | Secret names for the Edge Functions |
| `tests/db.test.mjs` | Automated database tests (runs the real SQL in PGlite) |

## Setup

### 1. Database
Supabase Dashboard → **SQL Editor** → paste all of `supabase/migrations/20261206000000_init.sql` → **Run**.
(Or with the CLI after linking: `npx supabase db push`.)

### 2. Administrator account
1. **Authentication → Sign In / Providers → Email**: keep Email enabled. Turn **off** "Allow new users to sign up" so the public can't create accounts.
2. **Authentication → Users → Add user → Create new user**: enter the admin Gmail address and a strong password, and tick **Auto Confirm User**.
3. In the **SQL Editor**, run this, using the same email:
   ```sql
   insert into public.admins (user_id, email, full_name)
   select id, email, 'Administrator' from auth.users where email = 'YOUR-ADMIN-EMAIL@gmail.com';
   ```
   To make someone the **developer** (who can add, reset and remove administrators from the admin page → **Administrators**), run `update public.admins set role = 'developer' where email = '…';`. Later admins can be added from that screen instead of repeating steps 2 and 3.
   To add more admins later, repeat steps 2 and 3. To remove one, run `delete from public.admins where email = '…';`.
4. **Authentication → URL Configuration**: set the **Site URL** to your hosted site (see step 5).

### 3. Gmail SMTP (App Password)
1. Sign in to the Gmail account → <https://myaccount.google.com/security> → turn on **2-Step Verification**.
2. Open <https://myaccount.google.com/apppasswords> → create one named "Conference Room" → copy the 16-character password.
   (If the page says App Passwords are unavailable, the account is a Workspace account with them disabled by its admin, or 2-Step Verification is off.)
3. The system sends through `smtp.gmail.com:465` (SSL). Supabase Edge Functions block ports 25 and 587, so it uses 465.
   Gmail allows about 500 recipients per day on a personal account.

### 4. Edge Functions + secrets
Install nothing globally; `npx` runs the Supabase CLI. From the repo folder:

```powershell
npx supabase login
```
```powershell
npx supabase init
```
(Answer "N" to the editor-settings questions. `init` only adds `supabase/config.toml`; it doesn't touch the existing files.)
```powershell
npx supabase link --project-ref YOUR-PROJECT-REF
```
Copy `supabase/.env.example` to `supabase/.env`, fill it in, then:
```powershell
npx supabase secrets set --env-file supabase/.env
```
```powershell
npx supabase functions deploy submit-reservation --no-verify-jwt
```
```powershell
npx supabase functions deploy admin-action --no-verify-jwt
```
`--no-verify-jwt` is intentional. `submit-reservation` is public by design. `admin-action` checks the caller's session itself, and `decide_reservation()` checks `is_admin()` again inside the database.

**Environment variables (Edge Function secrets)**

| Name | Example | Notes |
|---|---|---|
| `GMAIL_USER` | `your-account@gmail.com` | Sender account |
| `GMAIL_APP_PASSWORD` | `abcdefghijklmnop` | From step 3. **Never commit it.** |
| `ADMIN_EMAIL` | `your-account@gmail.com` | Gets the "new request" emails |
| `ADMIN_URL` | `https://…/admin.html` | Link in the admin email (opens that request) |
| `ALLOWED_ORIGIN` | `https://…` | Your site's origin, for CORS (`*` if unset) |
| `SYSTEM_NAME`, `ROOM_NAME` | | Shown in the email header |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | | Provided automatically by Supabase. Don't set these. |

### 5. Frontend config + hosting
1. Edit `assets/js/config.js` and set `SUPABASE_URL` and `SUPABASE_ANON_KEY` (Dashboard → **Project Settings → API**). Use the **anon / publishable** key. It is public by design. **Never** use the service_role / secret key here.
2. Commit and push to GitHub.
3. Host the repository root as a static site. Pick one:
   - **GitHub Pages**: repo **Settings → Pages → Source: Deploy from a branch → `main` / root** → Save. URL: `https://webdevphaurionsolar-admin.github.io/PASTI-CONFE/`.
   - **Netlify / Vercel / Cloudflare Pages**: "Import from GitHub" → pick `PASTI-CONFE` → no build command, publish directory `/`. Every push redeploys.
4. Update the `ADMIN_URL` and `ALLOWED_ORIGIN` secrets and the Auth **Site URL** to the final URL. Run `npx supabase secrets set …` again; secrets take effect without redeploying.

Opening times (7:00 AM–7:00 PM) are set in two places: `config.js` and the `submit_reservation()` SQL. Change both together.

## QR code
1. Use the **public site root URL**, for example `https://webdevphaurionsolar-admin.github.io/PASTI-CONFE/`. Don't add a date or anything else. The page always opens on *today* in Philippine time.
2. Generate it:
   ```powershell
   npx --yes qrcode -o conference-room-qr.png -w 1024 "https://webdevphaurionsolar-admin.github.io/PASTI-CONFE/"
   ```
   Any reputable QR generator also works. Use a *static* QR code, not a "dynamic" one that redirects through a third party.
3. Print it at least 5 × 5 cm with a caption such as "Scan to see today's schedule & reserve this room". Laminate it and post it at the entrance.
4. Test it with both an Android and an iPhone camera before posting.
5. If the site URL ever changes, generate and print a new QR code. A custom domain avoids this.

## Testing

**Automated database tests**, which run the real migration in an in-memory Postgres:
```powershell
npm install
```
```powershell
npm test
```
They cover these cases:
- valid submission
- pending and approved overlap refusal
- raw concurrent-insert guard
- all validation rules
- rate limit
- RLS: anonymous users and non-admins can't read tables
- public schedule hides private data
- approve: attendee emails queued, second click refused
- reject: remarks required, only the requestor emailed, slot freed
- exactly-once email claiming
- audit trail

**End-to-end checklist on the deployed site:**
1. Open the site on a phone. Today's date, weekday, live clock and slots appear.
2. Tap an available slot, fill in the form, review and submit. The confirmation shows **Pending**, and the slot turns amber "Pending".
3. The admin Gmail receives "New reservation request", and its button opens that request.
4. Submit another request overlapping the same time. It is refused with a conflict message.
5. Sign in to `admin.html` and approve. The requestor and every attendee get "Approved" emails, and the public page shows the title within 30 s.
6. Make a new request and reject it with remarks. Only the requestor gets the email, it includes the remarks, and the slot becomes available again.
7. Click approve or reject twice quickly. Only one action and one set of emails happen.
8. Sign in with a Supabase user that is not in `admins`. Access is refused.
9. Check **Email logs**: all entries are `sent`. To test a retry, set a wrong `GMAIL_APP_PASSWORD`, trigger an email, restore the password, then press Retry.
10. Check the layouts on a phone (Android Chrome and iOS Safari), a tablet and a desktop.

## Backup, restore & Excel export
Open the admin page and go to **Backup & export**.
- **Download Excel (.xlsx)** saves the conference room history. You can filter it by meeting date and status. The workbook has these sheets:
  - Summary: totals and a breakdown by department
  - Reservations: every detail, including the attendees
  - Attendees
  - Audit Trail
  - Email Logs
- **Download backup (.json)** saves a complete copy of all the data. Make one regularly and store it safely.
- **Restore** adds the records from a backup file back in. It only adds: existing records are kept, nothing is deleted, overlapping bookings are skipped and no emails are sent. Each restore is recorded in the Audit trail.
- Admin accounts are not part of the backup. On a new Supabase project, repeat step 2 of the setup to create them.

## Security notes
- Secrets (Gmail App Password, service-role key) live only in Edge Function secrets. `.gitignore` excludes `supabase/.env`.
- The `anon` role has `REVOKE ALL` on every table. Admin reads go through RLS policies that use `is_admin()`. There are no insert, update or delete policies; all writes go through `SECURITY DEFINER` functions that validate the input.
- All user-supplied text is HTML-escaped in the pages and in the emails.
