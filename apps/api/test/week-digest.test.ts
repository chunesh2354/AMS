import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appUrl } from '../src/dev/db';
import { LogTransport, mailSettings, mailTransport, SesTransport, type MailMessage, type MailTransport } from '../src/mail';
import { appBase, renderDigest, sendWeeklyDigests } from '../src/modules/overview/digest';
import { freshApp, type Fresh } from './helpers';

/**
 * GET /overview/week ("This week" on the studio Overview) and the weekly digest email (npm run digest:send), against
 * the demo seed with "today" = Monday 9 November 2026: last week is 2 to 8 November, next week starts 16 November.
 * The seed is shaped in beforeAll so each list has real members and real exclusions.
 */
const MONDAY = '2026-11-09';
const PG_PORT = Number(process.env.AMS_TEST_PG_PORT ?? 54331);
let f: Fresh;
let pool: pg.Pool;
const ids: Record<string, string> = {};

const week = (ref: string, qs = `as_of=${MONDAY}`) => f.call(ref, 'GET', `/overview/week${qs ? `?${qs}` : ''}`);
const section = (body: any, key: string) => body.sections.find((s: any) => s.key === key).items as any[];
const titles = (body: any, key: string) => section(body, key).map((i: any) => i.title);
const q = async (sql: string, params: unknown[] = []) => (await f.owner.query(sql, params)).rows;
const project = async (code: string) => (await q('select id from project where code = $1', [code]))[0].id as string;
const phase = async (code: string, ph: string) => (await q('select ph.id from phase ph join project p on p.id = ph.project_id where p.code = $1 and ph.code = $2', [code, ph]))[0].id as string;

beforeAll(async () => {
  f = await freshApp();
  pool = new pg.Pool({ connectionString: appUrl(PG_PORT, (f.owner as any).database), max: 3 });
  // Everyone joined long before last week (the template is seeded at test time, so created_at is "now").
  await q(`update person set created_at = '2026-01-05T09:00:00+05:30'`);
  for (const code of ['PRJ-01', 'PRJ-02', 'PRJ-03']) ids[code] = await project(code);

  // Phases: PRJ-01 Concept design ended 5 Nov (4 days late); PRJ-02 Schematic design ends Thursday 12 Nov; PRJ-01 Tender
  // ends 15 Nov (Sunday, six days ahead: still "the next 7 days"); PRJ-01 Site supervision ends 16 Nov (outside).
  // Never listed: a Cancelled phase past its end, and a late phase of PRJ-03, which is On hold.
  await q(`update phase set end_date = '2026-11-05' where id = $1`, [await phase('PRJ-01', 'CD')]);
  await q(`update phase set end_date = '2026-11-12' where id = $1`, [await phase('PRJ-02', 'SD')]);
  await q(`update phase set start_date = '2026-11-02', end_date = '2026-11-15' where id = $1`, [await phase('PRJ-01', 'TN')]);
  await q(`update phase set start_date = '2026-11-02', end_date = '2026-11-16' where id = $1`, [await phase('PRJ-01', 'SS')]);
  await q(`update phase set end_date = '2026-10-30', status = 'Cancelled' where id = $1`, [await phase('PRJ-02', 'AS')]);
  await q(`update phase set end_date = '2026-10-01' where id = $1`, [await phase('PRJ-03', 'DD')]);

  // Tasks: one 7 days late on PRJ-01 and one 1 day late on PRJ-02 (with markup in its title, for the email), and
  // never listed: a Done one, one due today, one on PRJ-03 (On hold).
  const task = (code: string, title: string, due: string, status = 'To do', assignee: string | null = 'P04') => q(
    `insert into task (firm_id, project_id, title, due_date, status, assignee_id, completed_at) values ($1,$2,$3,$4,$5,$6,$7)`,
    [f.firmId, ids[code], title, due, status, assignee ? f.id(assignee) : null, status === 'Done' ? new Date() : null],
  );
  await task('PRJ-01', 'Issue door schedule', '2026-11-02', 'In progress');
  await task('PRJ-02', 'Facade <b>mock-up</b> review', '2026-11-08', 'To do', null);
  await task('PRJ-01', 'Done already', '2026-11-01', 'Done');
  await task('PRJ-01', 'Due today', MONDAY);
  await task('PRJ-03', 'Paused with the project', '2026-11-01');

  // Last week's timesheets (2 to 8 Nov): Rohan's is Open with 38.5 h, Arjun's Returned (listed: not submitted again). Karan submits
  // his; Nisha was on approved leave all week, so she had no working hours to log.
  await q(`insert into timesheet (firm_id, person_id, period_start, period_end, status, submitted_at) values ($1,$2,'2026-11-02','2026-11-08','Submitted',now())`, [f.firmId, f.id('P06')]);
  const lt = (await q(`select id from leave_type where key = 'casual'`))[0].id;
  await q(`insert into leave_request (firm_id, person_id, leave_type_id, start_date, end_date, half_day, days, status, approver_id, decided_at) values ($1,$2,$3,'2026-11-02','2026-11-06',false,5,'Approved',$4,now())`, [f.firmId, f.id('P09'), lt, f.id('P03')]);

  // PRJ-03 went On hold on 1 September (the audit trail says so): 69 days by 9 November.
  await q(`insert into audit_event (firm_id, actor_id, at, record_type, record_id, action, previous, new) values ($1,$2,'2026-09-01T10:00:00+05:30','project',$3,'change_status','{"status":"Active"}','{"status":"On hold","hold_reason":"Client funding"}')`, [f.firmId, f.id('P02'), ids['PRJ-03']]);
});
afterAll(async () => { await pool?.end(); await f?.close(); });

describe('GET /overview/week for the principal (firm-wide)', () => {
  it('lists late phases and phases ending in the next 7 days, from Active projects only', async () => {
    const r = await week('P01');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      as_of: MONDAY, timezone: 'Asia/Kolkata', scope: 'firm',
      week: { from: '2026-11-09', to: '2026-11-15' }, last_week: { from: '2026-11-02', to: '2026-11-08' }, next_week: { from: '2026-11-16', to: '2026-11-22' },
    });
    expect(r.body.sections.map((s: any) => s.key)).toEqual(['phases_overdue', 'phases_ending', 'tasks_overdue', 'approvals_waiting', 'missing_timesheets', 'over_capacity', 'projects_on_hold']);
    expect(section(r.body, 'phases_overdue')).toEqual([expect.objectContaining({
      title: 'PRJ-01 Concept design', date: '2026-11-05', days: 4, link: '/firm/projects/PRJ-01/phases', project: expect.objectContaining({ code: 'PRJ-01' }),
      detail: 'Ended 5 Nov, 4 days late · In progress · 60% delivered · Rohan Shetty',
    })]);
    const ending = section(r.body, 'phases_ending');
    expect(ending.map((i) => [i.title, i.days])).toEqual([['PRJ-02 Schematic design', 3], ['PRJ-01 Tender', 6]]);
    expect(ending[0].detail).toBe('Ends Thursday 12 Nov · In progress · 45% delivered · Meera Iyer');
    expect(ending[0].link).toBe('/firm/projects/PRJ-02/phases');
  });

  it('lists open tasks past their due date, latest first, never Done ones, ones due today or ones on a held project', async () => {
    const tasks = section((await week('P01')).body, 'tasks_overdue');
    expect(tasks.map((t) => [t.title, t.days])).toEqual([['Issue door schedule', 7], ['Facade <b>mock-up</b> review', 1]]);
    expect(tasks[0]).toMatchObject({ link: '/firm/projects/PRJ-01/tasks', detail: 'PRJ-01 · due 2 Nov, 7 days late · Rohan Shetty · In progress' });
    expect(tasks[1].detail).toBe('PRJ-02 · due 8 Nov, 1 day late · Unassigned · To do');
  });

  it('lists people whose timesheet for last week is not submitted, with what they logged against what they had', async () => {
    const missing = section((await week('P01')).body, 'missing_timesheets');
    // Not Karan (submitted) or Nisha (on leave all week). Arjun's was returned and not submitted again: still missing.
    expect(missing.map((m) => m.person.ref_code)).toEqual(['P01', 'P02', 'P03', 'P04', 'P05', 'P07', 'P08', 'P10']);
    expect(missing.find((m) => m.person.ref_code === 'P08').detail).toMatch(/^Week of 2 Nov returned, not resubmitted · .* logged of 40 h available$/);
    const rohan = missing.find((m) => m.person.ref_code === 'P04');
    expect(rohan).toMatchObject({ title: 'Rohan Shetty', date: '2026-11-02', link: '/firm/people/P04', detail: 'Week of 2 Nov not submitted · 38.5 h logged of 40 h available' });
    expect(missing.find((m) => m.person.ref_code === 'P01').detail).toBe('Week of 2 Nov not submitted · nothing logged of 40 h available');
  });

  it('keeps a late or ending phase on a Delivery complete project (only On hold ones wait)', async () => {
    await q(`update project set status = 'Delivery complete' where id = $1`, [ids['PRJ-02']]);
    try {
      expect(titles((await week('P01')).body, 'phases_ending')).toContain('PRJ-02 Schematic design');
    } finally {
      await q(`update project set status = 'Active' where id = $1`, [ids['PRJ-02']]);
    }
  });

  it('a project On hold for 30 days or less still shows its late phases (longer holds have their own list)', async () => {
    const dd = await phase('PRJ-03', 'DD');
    await q(`update phase set end_date = '2026-09-10' where id = $1`, [dd]);
    try {
      // Held since 1 September: 19 days on the 20th.
      const late = section((await week('P01', 'as_of=2026-09-20')).body, 'phases_overdue').find((i) => i.title.startsWith('PRJ-03 '));
      expect(late.detail).toMatch(/Ended 10 Sep, 10 days late · .* · project On hold$/);
      expect(section((await week('P01')).body, 'phases_overdue').some((i) => i.title.startsWith('PRJ-03 '))).toBe(false);
    } finally {
      await q(`update phase set end_date = '2026-10-01' where id = $1`, [dd]);
    }
  });

  it('encodes project codes in links', async () => {
    await q(`update project set code = 'BLR/24 07' where id = $1`, [ids['PRJ-01']]);
    try {
      const body = (await week('P01')).body;
      expect(section(body, 'phases_overdue')[0].link).toBe('/firm/projects/BLR%2F24%2007/phases');
      expect(section(body, 'tasks_overdue')[0].link).toBe('/firm/projects/BLR%2F24%2007/tasks');
    } finally {
      await q(`update project set code = 'PRJ-01' where id = $1`, [ids['PRJ-01']]);
    }
    // The On hold link too.
    await q(`update project set code = 'HC#3' where id = $1`, [ids['PRJ-03']]);
    try {
      expect(section((await week('P01')).body, 'projects_on_hold')[0].link).toBe('/firm/projects/HC%233');
    } finally {
      await q(`update project set code = 'PRJ-03' where id = $1`, [ids['PRJ-03']]);
    }
  });

  it('leaves out someone who joined after last week', async () => {
    await q(`update person set created_at = '2026-11-09T09:00:00+05:30' where id = $1`, [f.id('P10')]);
    try {
      expect(section((await week('P01')).body, 'missing_timesheets').map((m) => m.person.ref_code)).not.toContain('P10');
    } finally {
      await q(`update person set created_at = '2026-01-05T09:00:00+05:30' where id = $1`, [f.id('P10')]);
    }
  });

  it('lists people booked over capacity this week or next: Divya next week (30 h confirmed, 28 h available)', async () => {
    expect(section((await week('P01')).body, 'over_capacity')).toEqual([expect.objectContaining({
      title: 'Divya Menon', date: '2026-11-16', link: '/firm/workload', person: expect.objectContaining({ ref_code: 'P05' }),
      detail: 'Next week (from 16 Nov): 30 h booked, 28 h available, 2 h over',
    })]);
  });

  it('lists projects On hold for more than 30 days, with the reason and since when', async () => {
    expect(section((await week('P01')).body, 'projects_on_hold')).toEqual([expect.objectContaining({
      title: 'PRJ-03 Heritage Cafe Refit', date: '2026-09-01', days: 69, link: '/firm/projects/PRJ-03',
      detail: 'On hold since 1 Sep (69 days) · Client funding, allocations retained',
    })]);
    // On 1 October it had been on hold for 30 days: not yet "longer than 30 days".
    expect(section((await week('P01', 'as_of=2026-10-01')).body, 'projects_on_hold')).toEqual([]);
  });

  it('lists the approvals waiting on the viewer, and has no money in it', async () => {
    const p01 = (await week('P01')).body;
    expect(section(p01, 'approvals_waiting')).toEqual([]);
    const p03 = (await week('P03')).body;
    const waiting = section(p03, 'approvals_waiting');
    // Oldest first: the two leave requests seeded on 3 and 4 November, then Sneha's timesheet.
    expect(waiting.map((w) => w.title)).toEqual(['Karan Bhat: Leave', 'Sneha Pillai: Leave', 'Sneha Pillai: Timesheet']);
    expect(waiting.every((w) => w.link === '/firm/approvals')).toBe(true);
    expect(waiting[0]).toMatchObject({ date: '2026-11-03', days: 6, detail: 'No project · waiting 6 days' });
    expect(waiting[2].detail).toMatch(/^PRJ-02 · waiting/);
    for (const body of [p01, p03]) {
      const s = JSON.stringify(body);
      expect(s).not.toMatch(/₹|"amount"|"fee"|INR/);
    }
    expect(p01.total).toBe(p01.sections.reduce((n: number, s: any) => n + s.items.length, 0));
  });
});

describe('GET /overview/week for a project manager (their led projects)', () => {
  it('Vikram sees PRJ-01 and PRJ-03 and the people on them, never PRJ-02', async () => {
    const r = await week('P02');
    expect(r.status).toBe(200);
    expect(r.body.scope).toBe('projects');
    expect(titles(r.body, 'phases_overdue')).toEqual(['PRJ-01 Concept design']);
    expect(titles(r.body, 'phases_ending')).toEqual(['PRJ-01 Tender']);
    expect(titles(r.body, 'tasks_overdue')).toEqual(['Issue door schedule']);
    expect(titles(r.body, 'projects_on_hold')).toEqual(['PRJ-03 Heritage Cafe Refit']);
    expect(section(r.body, 'missing_timesheets').map((m) => m.person.ref_code)).toEqual(['P01', 'P02', 'P04', 'P05', 'P08', 'P10']);
    expect(titles(r.body, 'over_capacity')).toEqual(['Divya Menon']);
    expect(titles(r.body, 'approvals_waiting')).toEqual(['Divya Menon: Timesheet']);
    const s = JSON.stringify(r.body);
    for (const x of ['PRJ-02', 'Facade', 'Karan Bhat', 'Sneha Pillai']) expect(s).not.toContain(x);
  });

  it('Meera sees PRJ-02 only', async () => {
    const r = await week('P03');
    expect(titles(r.body, 'phases_overdue')).toEqual([]);
    expect(titles(r.body, 'phases_ending')).toEqual(['PRJ-02 Schematic design']);
    expect(titles(r.body, 'tasks_overdue')).toEqual(['Facade <b>mock-up</b> review']);
    expect(titles(r.body, 'projects_on_hold')).toEqual([]);
    expect(JSON.stringify(r.body)).not.toContain('PRJ-01');
  });
});

describe('forbidden and validation', () => {
  it('refuses staff, naming budgets.hours.view', async () => {
    const r = await week('P04');
    expect(r.status).toBe(403);
    expect(r.body.error).toMatchObject({ code: 'FORBIDDEN_CAPABILITY', capability: 'budgets.hours.view' });
  });
  it('refuses a bad as_of, naming the field', async () => {
    for (const qs of ['as_of=09-11-2026', 'as_of=2026-13-40', 'as_of=monday']) {
      const r = await week('P01', qs);
      expect(r.status, qs).toBe(400);
      expect(r.body.error.details[0].field).toBe('as_of');
    }
  });
  it('defaults to today in the studio timezone', async () => {
    const r = await week('P01', '');
    expect(r.status).toBe(200);
    expect(r.body.as_of).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(r.body.week.from <= r.body.as_of && r.body.as_of <= r.body.week.to).toBe(true);
  });
});

describe('weekly digest email', () => {
  it('builds one message per principal and project manager, each with their own scope, and records it', async () => {
    const t = new LogTransport();
    const run = await sendWeeklyDigests(pool, t, { asOf: MONDAY, firmIds: [f.firmId], appUrl: 'https://practice.example.in/' });
    expect(run.failed).toEqual([]);
    expect(run.sent.map((s) => s.to).sort()).toEqual(['p01@meridian.demo', 'p02@meridian.demo', 'p03@meridian.demo']);
    expect(run.sent.every((s) => s.week_start === MONDAY)).toBe(true);
    const to = (who: string) => t.sent.find((m) => m.to === who)!;
    const asha = to('p01@meridian.demo');
    expect(asha.subject).toBe(`This week at Studio Meridian (DEMO): ${run.sent.find((s) => s.to === 'p01@meridian.demo')!.items} things to look at`);
    expect(asha.text).toContain('Hello Asha,');
    expect(asha.text).toContain('across the studio');
    expect(asha.text).toContain('Phases past their end date (1)\n- PRJ-01 Concept design: Ended 5 Nov, 4 days late');
    expect(asha.text).toContain('  https://practice.example.in/firm/projects/PRJ-01/phases');
    expect(asha.text).toContain('Open the Overview: https://practice.example.in/firm/overview');
    expect(asha.text).not.toContain('Waiting for your approval');
    // The HTML escapes what people typed.
    expect(asha.html).toContain('Facade &lt;b&gt;mock-up&lt;/b&gt; review');
    expect(asha.html).not.toContain('<b>mock-up</b>');
    const vikram = to('p02@meridian.demo');
    expect(vikram.text).toContain('on the projects you lead');
    expect(vikram.text).not.toContain('PRJ-02');
    expect(to('p03@meridian.demo').text).not.toContain('PRJ-01');
    for (const m of t.sent) expect(`${m.subject}${m.text}${m.html}`).not.toMatch(/₹|INR/);

    const rows = await q('select person_id, week_start, transport, item_count from digest_delivery order by person_id');
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.transport === 'log' && r.week_start === MONDAY && r.item_count > 0)).toBe(true);
    expect(await q(`select 1 from audit_event where record_type = 'digest_delivery' and action = 'send'`)).toHaveLength(3);
  });

  it('does not mail anyone twice in the same week, unless forced', async () => {
    const again = new LogTransport();
    const run = await sendWeeklyDigests(pool, again, { asOf: '2026-11-11', firmIds: [f.firmId] });
    expect(again.sent).toEqual([]);
    expect(run.skipped.map((s) => s.reason)).toEqual(['already sent this week', 'already sent this week', 'already sent this week']);
    const forced = new LogTransport();
    expect((await sendWeeklyDigests(pool, forced, { asOf: '2026-11-11', firmIds: [f.firmId], force: true })).sent).toHaveLength(3);
    expect(forced.sent).toHaveLength(3);
    expect(await q('select 1 from digest_delivery')).toHaveLength(3);
  });

  it('a dry run builds the messages but sends and records nothing', async () => {
    const t = new LogTransport();
    const run = await sendWeeklyDigests(pool, t, { asOf: '2026-11-16', firmIds: [f.firmId], dryRun: true });
    expect(run.previews).toHaveLength(3);
    expect(run.sent).toEqual([]);
    expect(t.sent).toEqual([]);
    expect(run.previews[0].message.text).not.toContain('https://');
    expect(await q(`select 1 from digest_delivery where week_start = '2026-11-16'`)).toHaveLength(0);
  });

  it('one failing message stops no one else, and is not recorded as sent', async () => {
    const good = new LogTransport();
    const flaky: MailTransport = {
      name: 'log',
      async send(m: MailMessage) { if (m.to === 'p02@meridian.demo') throw new Error('mailbox unavailable'); return good.send(m); },
    };
    const run = await sendWeeklyDigests(pool, flaky, { asOf: '2026-11-23', firmIds: [f.firmId] });
    expect(run.failed).toEqual([expect.objectContaining({ to: 'p02@meridian.demo', error: 'mailbox unavailable' })]);
    expect(good.sent.map((m) => m.to).sort()).toEqual(['p01@meridian.demo', 'p03@meridian.demo']);
    expect(await q(`select 1 from digest_delivery where week_start = '2026-11-23'`)).toHaveLength(2);
  });

  it('two runs that overlap mail each person once: the slot is claimed before the send', async () => {
    const out: string[] = [];
    const slow = (): MailTransport => ({
      name: 'log',
      async send(m: MailMessage) { await new Promise((r) => setTimeout(r, 150)); out.push(m.to); return { id: `log-${out.length}` }; },
    });
    const [a, b] = await Promise.all([
      sendWeeklyDigests(pool, slow(), { asOf: '2026-12-21', firmIds: [f.firmId] }),
      sendWeeklyDigests(pool, slow(), { asOf: '2026-12-21', firmIds: [f.firmId] }),
    ]);
    expect(out).toHaveLength(3);
    expect(new Set(out).size).toBe(3);
    expect(a.sent.length + b.sent.length).toBe(3);
    expect([...a.skipped, ...b.skipped].map((s) => s.reason)).toEqual(['already sent this week', 'already sent this week', 'already sent this week']);
    const rows = await q(`select message_id from digest_delivery where week_start = '2026-12-21'`);
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => /^log-\d$/.test(r.message_id))).toBe(true);
  });

  it('covers every active studio, each in its own scope, skips an empty digest and a suspended studio', async () => {
    const one = async (sql: string, params: unknown[]) => (await q(sql, params))[0];
    const other = (await one(`insert into firm (legal_name, trading_name, timezone) values ('Other','Other Studio','UTC') returning id`, [])).id;
    const hash = (await one('select password_hash from person where id = $1', [f.id('P01')])).password_hash;
    const olga = (await one(`insert into person (firm_id, ref_code, name, work_email, job_title, password_hash) values ($1,'P01','Olga Outsider','olga@other.test','Principal',$2) returning id`, [other, hash])).id;
    const set = (await one(`insert into permission_set (firm_id, key, name) values ($1,'principal','principal') returning id`, [other])).id;
    await one(`insert into permission_grant (firm_id, person_id, permission_set_id, granted_by, reason, sensitive) values ($1,$2,$3,$2,'Test',false) returning id`, [other, olga, set]);

    const t = new LogTransport();
    const run = await sendWeeklyDigests(pool, t, { asOf: '2026-11-30', dryRun: true });
    expect(run.firms).toBe(2);
    // Olga joined today and her studio has nothing late: no email.
    expect(run.skipped).toEqual([expect.objectContaining({ firm: 'Other Studio', name: 'Olga Outsider', reason: 'nothing to report' })]);
    for (const p of run.previews) expect(p.message.text).not.toContain('Olga');

    await f.owner.query(`update firm set status = 'Suspended' where id = $1`, [other]);
    expect((await sendWeeklyDigests(pool, t, { asOf: '2026-11-30', dryRun: true })).firms).toBe(1);
  });

  it('npm run digest:send runs as ams_app against the database and the log transport', async () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const out = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, ['--import', 'tsx', 'src/cli/digest-send.ts', '--as-of=2026-12-07', `--firm=${f.firmId}`], {
        cwd: root, timeout: 90_000,
        env: { ...process.env, DATABASE_URL: appUrl(PG_PORT, (f.owner as any).database), AMS_MAIL_TRANSPORT: '', AMS_MAIL_FROM: '', AMS_APP_URL: 'https://practice.example.in' },
      }, (err, stdout, stderr) => resolve({ code: err ? Number((err as any).code ?? 1) : 0, stdout, stderr }));
    });
    expect(out.code, out.stderr).toBe(0);
    expect(out.stdout).toContain('Weekly digest: transport log.');
    expect(out.stdout).toMatch(/\[mail:log\] log-[0-9a-f-]+ to p01@meridian\.demo: This week at Studio Meridian \(DEMO\)/);
    expect(out.stdout).toContain('1 studio: 3 sent, 0 previewed, 0 skipped, 0 failed.');
    expect(await q(`select 1 from digest_delivery where week_start = '2026-12-07'`)).toHaveLength(3);

    const bad = await new Promise<number>((resolve) => {
      execFile(process.execPath, ['--import', 'tsx', 'src/cli/digest-send.ts', '--as-of=7-12-2026'], { cwd: root, timeout: 60_000 }, (err) => resolve(err ? Number((err as any).code ?? 1) : 0));
    });
    expect(bad).toBe(2);
  }, 120_000);
});

describe('mail transports', () => {
  it('sends through SES only when AMS_MAIL_TRANSPORT=ses and a valid AMS_MAIL_FROM are both set', () => {
    expect(mailSettings({})).toMatchObject({ transport: 'log', reason: null });
    expect(mailSettings({ AMS_MAIL_FROM: 'digest@studio.example' })).toMatchObject({ transport: 'log', reason: null });
    expect(mailSettings({ AMS_MAIL_TRANSPORT: 'ses' })).toMatchObject({ transport: 'log', reason: expect.stringContaining('needs AMS_MAIL_FROM') });
    expect(mailSettings({ AMS_MAIL_TRANSPORT: 'ses', AMS_MAIL_FROM: 'not an address' })).toMatchObject({ transport: 'log', reason: expect.stringContaining('not an email address') });
    expect(mailSettings({ AMS_MAIL_TRANSPORT: 'smtp', AMS_MAIL_FROM: 'digest@studio.example' })).toMatchObject({ transport: 'log', reason: expect.stringContaining('not a transport') });
    expect(mailSettings({ AMS_MAIL_TRANSPORT: 'SES', AMS_MAIL_FROM: 'Practice <digest@studio.example>', AMS_MAIL_REGION: 'ap-south-1' }))
      .toEqual({ transport: 'ses', from: 'Practice <digest@studio.example>', region: 'ap-south-1', configurationSet: null, reason: null });
    // The transport follows the settings (building the SES client makes no network call).
    expect(mailTransport(mailSettings({ AMS_MAIL_TRANSPORT: 'ses', AMS_MAIL_FROM: 'digest@studio.example', AMS_MAIL_REGION: 'ap-south-1' }))).toBeInstanceOf(SesTransport);
    expect(mailTransport(mailSettings({ AMS_MAIL_TRANSPORT: 'ses' }))).toBeInstanceOf(LogTransport);
    expect(mailTransport(mailSettings({})).name).toBe('log');
  });

  it('the SES transport sends one SendEmail request with text and HTML, and returns the message id', async () => {
    const calls: any[] = [];
    const ses = new SesTransport('Practice <digest@studio.example>', { send: async (cmd) => { calls.push(cmd.input); return { MessageId: 'ses-123' }; } }, 'digest-events');
    expect(await ses.send({ to: 'asha@studio.example', subject: 'This week', text: 'Hello', html: '<p>Hello</p>' })).toEqual({ id: 'ses-123' });
    expect(calls).toEqual([{
      FromEmailAddress: 'Practice <digest@studio.example>', Destination: { ToAddresses: ['asha@studio.example'] }, ConfigurationSetName: 'digest-events',
      Content: { Simple: { Subject: { Data: 'This week', Charset: 'UTF-8' }, Body: { Text: { Data: 'Hello', Charset: 'UTF-8' }, Html: { Data: '<p>Hello</p>', Charset: 'UTF-8' } } } },
    }]);
  });

  it('refuses a bad recipient or a subject that could carry a header, before anything is sent', async () => {
    const calls: unknown[] = [];
    const ses = new SesTransport('digest@studio.example', { send: async (cmd) => { calls.push(cmd); return {}; } });
    await expect(ses.send({ to: 'nobody', subject: 'x', text: 'y' })).rejects.toThrow(/Not an email address/);
    await expect(ses.send({ to: 'a@b.example', subject: 'x\r\nBcc: c@d.example', text: 'y' })).rejects.toThrow(/one line/);
    await expect(new LogTransport().send({ to: 'a@b.example', subject: 'x', text: ' ' })).rejects.toThrow(/no text/);
    expect(calls).toEqual([]);
  });

  it('renders links only from an absolute http(s) AMS_APP_URL', () => {
    expect(appBase('https://practice.example.in/')).toBe('https://practice.example.in');
    expect(appBase('https://example.in/practice/')).toBe('https://example.in/practice');
    expect(appBase('javascript:alert(1)')).toBeNull();
    expect(appBase('practice.example.in')).toBeNull();
    const d = { as_of: MONDAY, timezone: 'Asia/Kolkata', scope: 'firm' as const, week: { from: MONDAY, to: '2026-11-15' }, last_week: { from: '2026-11-02', to: '2026-11-08' }, next_week: { from: '2026-11-16', to: '2026-11-22' }, total: 1,
      sections: [{ key: 'tasks_overdue' as const, title: 'Overdue tasks', items: [{ id: 't', title: 'A "quoted" task', detail: 'PRJ-01', link: '/firm/projects/PRJ-01/tasks', date: null, days: 1 }] }] };
    const m = renderDigest(d, { firm: 'Studio', name: 'Asha Rao', to: 'a@b.example', appUrl: 'javascript:alert(1)' });
    expect(m.subject).toBe('This week at Studio: one thing to look at');
    expect(m.text).toContain('One thing for the week of 9 Nov across the studio (as of Monday 9 Nov).');
    expect(m.text).not.toContain('javascript');
    expect(m.html).toContain('A &quot;quoted&quot; task');
  });
});
