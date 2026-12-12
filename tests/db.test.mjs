// Database self-check: runs the real migration in an in-memory Postgres (PGlite)
// with a tiny stub of Supabase's auth schema/roles, then exercises the rules.
// Run: npm install && npm test
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const db = new PGlite();
await db.exec(`
  create role anon; create role authenticated; create role service_role bypassrls;
  create schema auth;
  create table auth.users (id uuid primary key, email text);
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema public, auth to anon, authenticated, service_role;
  grant select on all tables in schema auth to authenticated;
`);
await db.exec(readFileSync(new URL("../supabase/migrations/20261206000000_init.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("../supabase/migrations/20261206010000_grants.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("../supabase/migrations/20261206020000_backup_restore.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("../supabase/migrations/20261206030000_cancel.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("../supabase/migrations/20261206040000_pending_email.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("../supabase/migrations/20261207000000_public_department.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("../supabase/migrations/20261211000000_directory_limit_reminders.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("../supabase/migrations/20261211010000_department_limits.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("../supabase/migrations/20261211020000_admin_roles.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("../supabase/migrations/20261212000000_directory_picker.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("../supabase/migrations/20261212010000_series.sql", import.meta.url), "utf8"));

const ADMIN = "00000000-0000-0000-0000-00000000000a", USER = "00000000-0000-0000-0000-00000000000b";
await db.exec(`
  insert into auth.users values ('${ADMIN}', 'admin@example.com'), ('${USER}', 'someone@example.com');
  insert into public.admins (user_id, email) values ('${ADMIN}', 'admin@example.com');
`);
const day = (await db.query(`select ((now() at time zone 'Asia/Manila')::date + 1)::text d`)).rows[0].d;

let n = 0;
const submit = (start, end, extra = {}) => db.query(
  `select public.submit_reservation($1,$2,$3,$4,$5,$6,$7::date,$8::time,$9::time,$10::text[],$11,$12::inet,$13,$14) id`,
  [extra.name ?? "Juan Dela Cruz", extra.email ?? "Juan@Example.com", "Engineer", extra.dept ?? `Dept-${n}`, "Weekly sync", "Private agenda",
   extra.date ?? day, start, end, extra.att ?? ["a@example.com", "B@example.com", "a@example.com"],
   extra.session ?? `session-${String(n++).padStart(12, "0")}`, extra.ip ?? "10.0.0.1", "test", "admin@example.com"]
).then(r => r.rows[0].id);
const rejects = async (p, code, label) => {
  await assert.rejects(p, e => { assert.equal(e.code, code, `${label}: ${e.message}`); return true; }, label);
};
const asUser = async (uid, sql, params) => {
  await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub', '${uid}', false);`);
  try { return await db.query(sql, params); } finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false);`); }
};

// 1. Valid submission
const id1 = await submit("09:00", "10:00");
const att = await db.query(`select attendee_email from meeting_attendees where reservation_id=$1 order by 1`, [id1]);
assert.deepEqual(att.rows.map(r => r.attendee_email), ["a@example.com", "b@example.com"], "attendees deduped + lowercased");
assert.equal((await db.query(`select count(*)::int c from email_logs where reservation_id=$1 and email_type='admin_new_request'`, [id1])).rows[0].c, 1);
const subLogs = (await db.query(`select email_type, recipient_email from email_logs where reservation_id=$1 and email_type <> 'admin_new_request'`, [id1])).rows;
assert.deepEqual(subLogs.map(l => l.email_type), ["pending_requestor"], "pending: requestor only, no attendee emails");
assert.ok(!att.rows.some(a => subLogs.some(l => l.recipient_email === a.attendee_email)), "attendees not emailed while pending");

// 2. Overlap with a PENDING reservation is refused; adjacent slot is fine
await rejects(submit("09:30", "10:30"), "P0409", "overlap pending");
await rejects(submit("09:59", "10:07"), "P0409", "odd-minute overlap");
await rejects(submit("08:00", "12:00"), "P0409", "enclosing overlap");
const id2 = await submit("10:00", "11:00");

// 3. Exclusion constraint itself blocks a raw overlapping insert (concurrency guard)
await rejects(db.query(`insert into reservations (requestor_name, requestor_email, job_position, department, meeting_title,
  meeting_description, meeting_date, start_time, end_time, anon_session_id)
  values ('X Y','x@y.co','p','d','Title','desc',$1,'09:15','09:45','raw-session-0000000')`, [day]), "23P01", "raw overlap");

// 4. Validation
await rejects(submit("11:00", "11:00"), "P0001", "end == start");
await rejects(submit("06:00", "07:30"), "P0001", "before opening");
await rejects(submit("09:00", "10:00", { date: "2020-01-01" }), "P0001", "past date");
await rejects(submit("12:00", "13:00", { email: "not-an-email" }), "P0001", "bad email");
await rejects(submit("12:00", "13:00", { att: [] }), "P0001", "no attendees");
await rejects(submit("12:00", "13:00", { session: "x" }), "P0001", "bad session");

// 5. Rate limit per browser session (3/hour)
for (const [s, e] of [["13:00", "13:30"], ["13:30", "14:00"], ["14:00", "14:30"]]) await submit(s, e, { session: "same-session-123456" });
await rejects(submit("15:00", "15:30", { session: "same-session-123456" }), "P0429", "rate limit");

// 6. Non-admins cannot decide or read
await rejects(asUser(USER, `select decide_reservation($1,'approve')`, [id1]), "42501", "non-admin decide");
assert.equal((await asUser(USER, `select count(*)::int c from reservations`)).rows[0].c, 0, "non-admin sees no rows");
await db.exec(`set role anon`);
await rejects(db.query(`select * from reservations`), "42501", "anon table read");
await rejects(db.query(`select submit_reservation(null,null,null,null,null,null,null,null,null,null,null,null,null,null)`), "42501", "anon direct submit");
const pub = (await db.query(`select * from get_public_schedule($1::date)`, [day])).rows;
await db.exec(`reset role`);
assert.ok(pub.length >= 2 && pub.every(r => r.meeting_title === null), "pending titles hidden publicly");
assert.ok(pub.every(r => !("meeting_description" in r) && !("requestor_email" in r)), "no private columns");
assert.ok(pub.every(r => r.department), "department shown publicly");
await db.exec(`set role anon`); await db.query(`select * from get_public_schedule($1::date)`, [day]); await db.exec(`reset role`); // anon can still call it

// 7. Approve: emails queued for requestor + attendees, second click refused, no duplicates
assert.equal((await asUser(ADMIN, `select decide_reservation($1,'approve','ok') s`, [id1])).rows[0].s, "approved");
await rejects(asUser(ADMIN, `select decide_reservation($1,'approve')`, [id1]), "P0409", "double approve");
const logs = (await db.query(`select email_type, recipient_email from email_logs where reservation_id=$1 order by 1,2`, [id1])).rows;
assert.deepEqual(logs.map(l => l.email_type), ["admin_new_request", "approval_attendee", "approval_attendee", "approval_requestor", "pending_requestor"]);
const r1 = (await db.query(`select admin_id, approved_at from reservations where id=$1`, [id1])).rows[0];
assert.equal(r1.admin_id, ADMIN); assert.ok(r1.approved_at);
assert.equal((await db.query(`select meeting_title from get_public_schedule($1::date) where status='approved'`, [day])).rows[0].meeting_title, "Weekly sync");

// 8. Reject requires remarks, only emails the requestor, frees the slot
await rejects(asUser(ADMIN, `select decide_reservation($1,'reject','  ')`, [id2]), "P0001", "reject w/o remarks");
await asUser(ADMIN, `select decide_reservation($1,'reject','Room under maintenance')`, [id2]);
const rlogs = (await db.query(`select email_type from email_logs where reservation_id=$1 and email_type not in ('admin_new_request','pending_requestor')`, [id2])).rows;
assert.deepEqual(rlogs.map(l => l.email_type), ["rejection_requestor"]);
await submit("10:00", "11:00"); // slot free again

// 9. Email claiming is exactly-once
const first = (await db.query(`select * from claim_email_logs($1)`, [id1])).rows.length;
const second = (await db.query(`select * from claim_email_logs($1)`, [id1])).rows.length;
assert.equal(first, 5); assert.equal(second, 0);

// 10. Cancel an approved reservation: remarks required, admins only, everyone emailed, slot freed
await rejects(asUser(USER, `select cancel_reservation($1,'x')`, [id1]), "42501", "non-admin cancel");
await rejects(asUser(ADMIN, `select cancel_reservation($1,' ')`, [id1]), "P0001", "cancel w/o remarks");
await rejects(asUser(ADMIN, `select cancel_reservation($1,'x')`, [id2]), "P0409", "cancel a rejected one");
await asUser(ADMIN, `select cancel_reservation($1,'Room needed for an audit')`, [id1]);
await rejects(asUser(ADMIN, `select cancel_reservation($1,'x')`, [id1]), "P0409", "double cancel");
const clogs = (await db.query(`select email_type from email_logs where reservation_id=$1 and email_type like 'cancel%' order by 1`, [id1])).rows;
assert.deepEqual(clogs.map(l => l.email_type), ["cancellation_attendee", "cancellation_attendee", "cancellation_requestor"]);
assert.ok(!(await db.query(`select 1 from get_public_schedule($1::date) where status='approved'`, [day])).rows.length, "cancelled hidden publicly");
const idC = await submit("09:00", "10:00"); // id1's old slot is free again
await asUser(ADMIN, `select decide_reservation($1,'reject','test cleanup')`, [idC]);

// 11. Audit trail recorded
assert.equal((await db.query(`select count(*)::int c from audit_log where admin_id=$1`, [ADMIN])).rows[0].c, 4);


// 12. GBF email directory: admin import, limited public search, no table access
const dirRows = [{ email: " Juan.Santos@GBF.com ", full_name: "Juan Santos", department: "Finance" },
  { email: "maria.cruz@gbf.com", full_name: "Maria Cruz", department: "HR" }, { email: "not an email" },
  ...Array.from({ length: 12 }, (_, i) => ({ email: `staff${i}@gbf.com`, department: "Operations" }))];
await rejects(asUser(USER, `select import_directory($1)`, [JSON.stringify(dirRows)]), "42501", "non-admin import");
const imp = (await asUser(ADMIN, `select import_directory($1) o`, [JSON.stringify(dirRows)])).rows[0].o;
assert.equal(imp.saved, 14); assert.equal(imp.total, 14);
const search = async (q) => { await db.exec(`set role anon`); try { return (await db.query(`select * from search_directory($1)`, [q])).rows; } finally { await db.exec(`reset role`); } };
assert.equal((await search("ju")).length, 0, "needs 3+ characters");
assert.equal((await search("juan"))[0].email, "juan.santos@gbf.com");
assert.equal((await search("SANTOS"))[0].department, "Finance", "search by name, any case");
assert.equal((await search("staff")).length, 8, "at most 8 results");
assert.equal((await search("%%%")).length, 0, "wildcards are literal");
await db.exec(`set role anon`);
await rejects(db.query(`select * from directory`), "42501", "anon cannot list directory");
assert.deepEqual((await db.query(`select * from list_departments() d`)).rows.map(r => r.d), ["Finance", "HR", "Operations"]);
await db.exec(`reset role`);
const rep2 = (await asUser(ADMIN, `select import_directory($1, true) o`, [JSON.stringify([{ email: "maria.cruz@gbf.com" }])])).rows[0].o;
assert.equal(rep2.removed, 13); assert.equal(rep2.total, 1);
assert.equal((await db.query(`select department from directory`)).rows[0].department, "HR", "merge keeps department");
await asUser(ADMIN, `select import_directory($1)`, [JSON.stringify([{ email: "x1@gbf.com" }, { email: "x2@gbf.com" }])]);
await rejects(asUser(USER, `select set_directory_department(array['x1@gbf.com'], 'IT')`), "42501", "non-admin dept edit");
assert.equal((await asUser(ADMIN, `select set_directory_department(array['X1@gbf.com ','x2@gbf.com'], ' IT ') n`)).rows[0].n, 2);
await db.exec(`set role anon`);
const pubDir = (await db.query(`select * from list_directory()`)).rows;
await db.exec(`reset role`);
assert.deepEqual(pubDir.map(r => [r.email, r.department]), [["maria.cruz@gbf.com", "HR"], ["x1@gbf.com", "IT"], ["x2@gbf.com", "IT"]]);
await rejects(asUser(USER, `select delete_directory_entries(array['x1@gbf.com'])`), "42501", "non-admin delete");
assert.equal((await asUser(ADMIN, `select delete_directory_entries(array['x1@gbf.com','x2@gbf.com']) n`)).rows[0].n, 2);

// 13. Max 5 active meetings per department per week
const wk = (await db.query(`select ($1::date + 14)::text d`, [day])).rows[0].d;
const sales = [];
for (const [s, e] of [["08:00", "08:30"], ["09:00", "09:30"], ["10:00", "10:30"], ["11:00", "11:30"], ["13:00", "13:30"]])
  sales.push(await submit(s, e, { date: wk, dept: "Sales", ip: "10.0.0.2" }));
await rejects(submit("14:00", "14:30", { date: wk, dept: " sales ", ip: "10.0.0.2" }), "P0001", "6th in a week");
const other = (await db.query(`select ($1::date + 7)::text d`, [wk])).rows[0].d;
await submit("14:00", "14:30", { date: other, dept: "Sales", ip: "10.0.0.2" }); // next week is fine
await asUser(ADMIN, `select decide_reservation($1,'reject','limit test')`, [sales[0]]);
await submit("14:00", "14:30", { date: wk, dept: "Sales", ip: "10.0.0.2" }); // a rejected one frees a place
// Admin can raise, remove or set per-department limits ('*' = default)
await rejects(asUser(USER, `select set_department_limit('Sales', null)`), "42501", "non-admin limit");
await rejects(asUser(ADMIN, `select set_department_limit('Sales', 0)`), "P0001", "limit 0");
await rejects(submit("15:00", "15:30", { date: wk, dept: "Sales", ip: "10.0.0.2" }), "P0001", "still 5");
await asUser(ADMIN, `select set_department_limit(' SALES ', null)`); // unlimited for Sales
await submit("15:00", "15:30", { date: wk, dept: "Sales", ip: "10.0.0.2" });
await submit("16:00", "16:30", { date: wk, dept: "Sales", ip: "10.0.0.2" });
await asUser(ADMIN, `select set_department_limit('*', 1)`); // default 1 for everyone else
await submit("08:00", "08:30", { date: other, dept: "Legal", ip: "10.0.0.2" });
await rejects(submit("09:00", "09:30", { date: other, dept: "Legal", ip: "10.0.0.2" }), "P0001", "default limit 1");
await asUser(ADMIN, `select remove_department_limit('Sales')`);
await rejects(submit("17:00", "17:30", { date: wk, dept: "Sales", ip: "10.0.0.2" }), "P0001", "Sales back to default");
await asUser(ADMIN, `select set_department_limit('*', null)`); // default unlimited
await submit("09:00", "09:30", { date: other, dept: "Legal", ip: "10.0.0.2" });
await db.exec(`set role anon`);
await rejects(db.query(`select * from department_limits`), "42501", "anon cannot read limits");
await rejects(db.query(`select department_weekly_limit('x')`), "42501", "anon cannot call limit lookup");
await db.exec(`reset role`);

// 14. 30-minute reminders: once per person, skipped if approved too late
const mkMeeting = async (approvedAgo) => (await db.query(`
  with t as (select (now() at time zone 'Asia/Manila') + interval '20 minutes' ts)
  insert into reservations (requestor_name, requestor_email, job_position, department, meeting_title, meeting_description,
    meeting_date, start_time, end_time, status, anon_session_id, approved_at)
  select 'Rem Inder', 'rem@example.com', 'QA', 'QA', 'Reminder test', 'x', ts::date, ts::time, '23:59:59', 'approved',
    'reminder-session-000001', now() - $1::interval from t returning id`, [approvedAgo])).rows[0].id;
const remId = await mkMeeting("2 hours");
await db.query(`insert into meeting_attendees (reservation_id, attendee_email) values ($1, 'att@example.com'), ($1, 'rem@example.com')`, [remId]);
assert.deepEqual((await db.query(`select * from queue_due_reminders() id`)).rows.map(r => r.id), [remId]);
assert.deepEqual((await db.query(`select email_type t from email_logs where reservation_id=$1 order by 1`, [remId])).rows.map(r => r.t),
  ["reminder_attendee", "reminder_requestor"]);
assert.equal((await db.query(`select * from queue_due_reminders()`)).rows.length, 0, "no second reminder");
await db.exec(`update reservations set status = 'rejected', admin_remarks = 'x' where id = '${remId}'`);
await mkMeeting("5 minutes");
assert.equal((await db.query(`select * from queue_due_reminders()`)).rows.length, 0, "approved too late: no reminder");
await db.exec(`set role anon`);
await rejects(db.query(`select * from queue_due_reminders()`), "42501", "anon cannot queue reminders");
assert.ok(Array.isArray((await db.query(`select * from get_public_month($1::date, $1::date + 30)`, [day])).rows), "month view for anon");
await db.exec(`reset role`);

// 15. Roles: admins default to 'admin'; only the service role can look up auth users
assert.equal((await asUser(ADMIN, `select my_admin_role() r`)).rows[0].r, "admin");
assert.equal((await asUser(USER, `select my_admin_role() r`)).rows[0].r, null);
await rejects(asUser(ADMIN, `select auth_user_id_by_email('admin@example.com')`), "42501", "admin cannot look up users");
await db.exec(`set role anon`);
await rejects(db.query(`select my_admin_role()`), "42501", "anon role lookup");
await db.exec(`reset role`);

// 16. Weekly series: all-or-nothing, one set of emails, counts as one request for rate limits
const swk = (k) => (new Date(Date.parse(day) + k * 7 * 864e5)).toISOString().slice(0, 10);
const series = (dates, sess, extra = {}) => db.query(
  `select public.submit_reservation_series($1,$2,$3,$4,$5,$6,$7::date[],$8::time,$9::time,$10::text[],$11,$12::inet,$13,$14) id`,
  ["Series Person", "series@example.com", "Lead", extra.dept ?? "SeriesDept", "Weekly", "Agenda", dates, extra.s ?? "18:05", extra.e ?? "18:50",
   ["x@example.com"], sess, "10.9.9.9", "test", "admin@example.com"]).then(r => r.rows[0].id);
await rejects(series([swk(2)], "series-session-000001"), "P0001", "one date is not a series");
await db.query(`insert into department_limits values ('seriesdept', null) on conflict (department) do update set weekly_limit = null`).catch(() => {});
const blocker = await submit("18:30", "18:55", { date: swk(4), dept: "Other" });
await assert.rejects(series([swk(2), swk(3), swk(4)], "series-session-000002"), (e) => e.code === "P0409" && /^\w{3}, \w+ \d+: /.test(e.message), "overlap names the date");
assert.equal((await db.query(`select count(*)::int c from reservations where requestor_email = 'series@example.com'`)).rows[0].c, 0, "nothing saved when one date fails");
await db.query(`delete from reservations where id = $1`, [blocker]);
const sid = await series([swk(4), swk(2), swk(3), swk(5)], "series-session-000003");
const rows16 = (await db.query(`select id, meeting_date::text d, series_id from reservations where requestor_email = 'series@example.com' order by meeting_date`)).rows;
assert.equal(rows16.length, 4); assert.equal(rows16[0].id, sid, "first date returned");
assert.equal(new Set(rows16.map(r => r.series_id)).size, 1);
assert.equal((await db.query(`select count(*)::int c from email_logs e join reservations r on r.id = e.reservation_id where r.series_id = $1`, [rows16[0].series_id])).rows[0].c, 2, "only first meeting's 2 emails");
await series([swk(6), swk(7)], "series-session-000003", { s: "08:00", e: "09:00" });
await series([swk(8), swk(9)], "series-session-000003", { s: "08:00", e: "09:00" }); // 3rd request from this device: allowed
await rejects(series([swk(10), swk(11)], "series-session-000003", { s: "08:00", e: "09:00" }), "P0429", "4th request rate limited");
await rejects(asUser(USER, `select decide_series($1, 'approve')`, [sid]), "42501", "non-admin series decide");
await db.query(`update reservations set status = 'rejected', admin_remarks = 'x' where id = $1`, [rows16[1].id]); // decided individually earlier
const sFirst = (await asUser(ADMIN, `select decide_series($1, 'approve') f`, [rows16[3].id])).rows[0].f;
assert.equal(sFirst, rows16[0].id);
assert.deepEqual((await db.query(`select status::text s from reservations where series_id = $1 order by meeting_date`, [rows16[0].series_id])).rows.map(r => r.s), ["approved", "rejected", "approved", "approved"]);
assert.equal((await db.query(`select count(*)::int c from email_logs e join reservations r on r.id = e.reservation_id where r.series_id = $1 and e.email_type like 'approval%' and e.reservation_id <> $2`, [rows16[0].series_id, sFirst])).rows[0].c, 0, "approval emails only on first");
await rejects(asUser(ADMIN, `select decide_series($1, 'approve')`, [sid]), "P0409", "nothing pending left");

// 11. Backup -> wipe -> restore round trip (merge, never overwrite)
const backup = (await db.query(`select jsonb_build_object('format','crs-backup','version',1,
  'reservations', (select jsonb_agg(to_jsonb(r)) from reservations r),
  'meeting_attendees', (select jsonb_agg(to_jsonb(a)) from meeting_attendees a),
  'email_logs', (select jsonb_agg(to_jsonb(e)) from email_logs e),
  'audit_log', (select jsonb_agg(to_jsonb(l)) from audit_log l)) b`)).rows[0].b;
const counts = async () => (await db.query(`select (select count(*) from reservations)::int r, (select count(*) from meeting_attendees)::int a,
  (select count(*) from email_logs)::int e, (select count(*) from audit_log where action <> 'restore')::int l`)).rows[0];
const before = await counts();
await rejects(asUser(USER, `select restore_backup($1)`, [backup]), "42501", "non-admin restore");
await rejects(asUser(ADMIN, `select restore_backup('{"format":"nope"}')`), "P0001", "wrong file");
await db.exec(`delete from audit_log; delete from reservations;`);
const out = (await asUser(ADMIN, `select restore_backup($1) o`, [backup])).rows[0].o;
assert.equal(out.reservations_added, before.r, "all reservations restored");
assert.deepEqual(await counts(), before, "everything restored");
const again = (await asUser(ADMIN, `select restore_backup($1) o`, [backup])).rows[0].o;
assert.equal(again.reservations_added, 0); assert.equal(again.reservations_existing, before.r);
assert.deepEqual(await counts(), before, "second restore adds nothing");
await db.exec(`insert into audit_log (action) values ('after-restore')`); // identity sequence still valid

console.log("All database checks passed.");
