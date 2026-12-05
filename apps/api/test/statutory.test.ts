import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshApp, type Fresh } from './helpers';
import { overdueSubmissions, studioDate, submissionLabel, waitingText } from '../src/modules/statutory';

/**
 * Statutory approvals (migration 018). In the demo studio Vikram (P02) is PM of PRJ-01 with Rohan (P04), Divya (P05) and
 * Arjun (P08) on the team; Meera (P03) is PM of PRJ-02; Nisha (P09) is not on PRJ-01; Asha (P01) is the principal.
 * The tests run on the real clock, so dates are far in the past or the future.
 */
let f: Fresh;
beforeAll(async () => { f = await freshApp(); });
afterAll(async () => { await f?.close(); });

const phaseId = async (project: string, code: string) => (await f.owner.query(
  'select ph.id from phase ph join project p on p.id = ph.project_id where p.code = $1 and ph.code = $2', [project, code],
)).rows[0].id as string;
const create = (ref: string, project: string, body: Record<string, unknown>) => f.call(ref, 'POST', `/projects/${project}/submissions`, body);
const move = (ref: string, project: string, id: string, body: Record<string, unknown>) => f.call(ref, 'PUT', `/projects/${project}/submissions/${id}/status`, body);
const auditActions = async (id: string) => (await f.owner.query(
  `select action from audit_event where record_type = 'statutory_submission' and record_id = $1 order by created_at, id`, [id],
)).rows.map((r) => r.action as string);

describe('labels', () => {
  it('reads as authority and kind', () => {
    expect(submissionLabel('BBMP', 'Building plan sanction')).toBe('BBMP building plan sanction');
    expect(submissionLabel('Fire', 'NOC')).toBe('Fire NOC');
    expect(submissionLabel('Heritage committee', 'Other')).toBe('Heritage committee approval');
    expect(waitingText('Fire', 'NOC')).toBe('Waiting for Fire NOC');
  });
});

describe('POST /projects/:code/submissions', () => {
  it('lets the PM record a submission, audited, and tells its owner', async () => {
    const wd = await phaseId('PRJ-01', 'WD');
    const r = await create('P02', 'PRJ-01', {
      authority: 'BBMP', kind: 'Building plan sanction', phase_id: wd, reference_no: 'BBMP/BP/2026/0142', expected_by: '2099-03-31', owner_id: f.id('P04'), notes: 'Sanction drawings set A',
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      authority: 'BBMP', kind: 'Building plan sanction', label: 'BBMP building plan sanction', status: 'Preparing', reference_no: 'BBMP/BP/2026/0142',
      submitted_on: null, expected_by: '2099-03-31', decided_on: null, open: true, overdue: false, can_edit: true,
      phase: { id: wd, code: 'WD' }, owner: { id: f.id('P04'), name: 'Rohan Shetty' }, project: { code: 'PRJ-01' },
      next_statuses: ['Submitted', 'Withdrawn'],
    });
    expect(r.body.history).toHaveLength(1);
    expect(r.body.history[0]).toMatchObject({ from: null, to: 'Preparing', by: 'Vikram Nair' });
    expect(await auditActions(r.body.id)).toEqual(['create']);
    const n = (await f.owner.query(`select event_type, text from notification where person_id = $1 and record_type = 'statutory_submission' and record_id = $2`, [f.id('P04'), r.body.id])).rows;
    expect(n).toEqual([{ event_type: 'submission_assigned', text: 'Vikram Nair made you the owner of the BBMP building plan sanction on PRJ-01.' }]);
  });

  it('takes a submission already under way, dating it today when no date is given', async () => {
    const today = (await f.owner.query(`select (now() at time zone 'Asia/Kolkata')::date::text d`)).rows[0].d;
    const r = await create('P02', 'PRJ-01', { authority: 'Fire', kind: 'NOC', status: 'Submitted' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'Submitted', submitted_on: today, label: 'Fire NOC' });
    const approved = await create('P02', 'PRJ-01', { authority: 'Airport authority', kind: 'NOC', status: 'Approved', submitted_on: '2026-01-05', decided_on: '2026-03-02' });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ status: 'Approved', submitted_on: '2026-01-05', decided_on: '2026-03-02', open: false, next_statuses: ['Submitted'] });
  });

  it('validates the fields', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ kind: 'NOC' }, 'authority'],
      [{ authority: '   ', kind: 'NOC' }, 'authority'],
      [{ authority: 'x'.repeat(121), kind: 'NOC' }, 'authority'],
      [{ authority: 'BBMP' }, 'kind'],
      [{ authority: 'BBMP', kind: 'Permit' }, 'kind'],
      [{ authority: 'BBMP', kind: 'NOC', status: 'Pending' }, 'status'],
      [{ authority: 'BBMP', kind: 'NOC', expected_by: '31/03/2099' }, 'expected_by'],
      [{ authority: 'BBMP', kind: 'NOC', submitted_on: '2026-05-10', expected_by: '2026-05-01' }, 'expected_by'],
      [{ authority: 'BBMP', kind: 'NOC', decided_on: '2026-05-01' }, 'decided_on'],
      [{ authority: 'BBMP', kind: 'NOC', status: 'Approved', decided_on: '2099-01-01' }, 'decided_on'],
      [{ authority: 'BBMP', kind: 'NOC', phase_id: 'not-a-uuid' }, 'phase_id'],
      [{ authority: 'BBMP', kind: 'NOC', owner_id: '00000000-0000-4000-8000-000000000000' }, 'owner_id'],
      [{ authority: 'BBMP', kind: 'NOC', reference_no: 'r'.repeat(121) }, 'reference_no'],
      [{ authority: 'BBMP', kind: 'NOC', notes: 'n'.repeat(4001) }, 'notes'],
    ];
    for (const [body, field] of cases) {
      const r = await create('P02', 'PRJ-01', body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body.error.details[0].field).toBe(field);
    }
    const otherPhase = await create('P02', 'PRJ-01', { authority: 'BBMP', kind: 'NOC', phase_id: await phaseId('PRJ-02', 'SD') });
    expect(otherPhase.status).toBe(400);
    expect(otherPhase.body.error.details[0].field).toBe('phase_id');
  });

  it('needs projects.plan for the project', async () => {
    const otherPm = await create('P03', 'PRJ-01', { authority: 'BDA', kind: 'NOC' });
    expect(otherPm.status).toBe(403);
    const staff = await create('P05', 'PRJ-01', { authority: 'BDA', kind: 'NOC' });
    expect(staff.status).toBe(403);
    expect(staff.body.error.capability).toBe('projects.plan');
    const outsider = await create('P09', 'PRJ-01', { authority: 'BDA', kind: 'NOC' });
    expect(outsider.status).toBe(403);
    expect((await f.owner.query(`select count(*)::int n from statutory_submission where authority = 'BDA'`)).rows[0].n).toBe(0);
    const principal = await create('P01', 'PRJ-02', { authority: 'Pollution board', kind: 'NOC' });
    expect(principal.status).toBe(200);
  });

  it('refuses changes on an archived project until it is restored', async () => {
    await f.owner.query(`update project set status = 'Archived' where code = 'PRJ-03'`);
    try {
      const r = await create('P01', 'PRJ-03', { authority: 'Heritage committee', kind: 'Other' });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('PROJECT_CLOSED');
      const listed = await f.call('P01', 'GET', '/projects/PRJ-03/submissions');
      expect(listed.status).toBe(200);
      expect(listed.body.can_edit).toBe(false);
    } finally {
      await f.owner.query(`update project set status = 'On hold' where code = 'PRJ-03'`);
    }
  });
});

describe('GET /projects/:code/submissions', () => {
  it('lists for anyone who can see the project, open first, and refuses everyone else', async () => {
    const staff = await f.call('P05', 'GET', '/projects/PRJ-01/submissions');
    expect(staff.status).toBe(200);
    expect(staff.body.can_edit).toBe(false);
    expect(staff.body.data.length).toBeGreaterThan(0);
    expect(staff.body.data.every((s: any) => s.can_edit === false && s.next_statuses.length === 0)).toBe(true);
    const opens = staff.body.data.map((s: any) => s.open);
    expect(opens).toEqual([...opens].sort((a: boolean, b: boolean) => Number(b) - Number(a)));
    expect(staff.body.kinds).toEqual(['Building plan sanction', 'NOC', 'Occupancy certificate', 'Other']);
    expect(staff.body.authorities).toContain('BBMP');

    const outsider = await f.call('P09', 'GET', '/projects/PRJ-01/submissions');
    expect(outsider.status).toBe(403);
    const one = staff.body.data[0];
    const detail = await f.call('P09', 'GET', `/projects/PRJ-01/submissions/${one.id}`);
    expect(detail.status).toBe(403);
    // A submission is only found under its own project.
    const wrong = await f.call('P01', 'GET', `/projects/PRJ-02/submissions/${one.id}`);
    expect(wrong.status).toBe(404);
  });

  it('?status=open leaves out decided and withdrawn submissions', async () => {
    const r = await f.call('P02', 'GET', '/projects/PRJ-01/submissions?status=open');
    expect(r.status).toBe(200);
    expect(r.body.data.length).toBeGreaterThan(0);
    expect(r.body.data.every((s: any) => s.open)).toBe(true);
    expect(r.body.data.some((s: any) => s.status === 'Approved')).toBe(false);
  });
});

describe('status changes', () => {
  it('moves along the allowed path with dates, a trail and notifications', async () => {
    const s = (await create('P02', 'PRJ-01', { authority: 'BBMP', kind: 'Occupancy certificate', owner_id: f.id('P04') })).body;
    const skip = await move('P02', 'PRJ-01', s.id, { status: 'Approved' });
    expect(skip.status).toBe(409);
    expect(skip.body.error).toMatchObject({ code: 'INVALID_TRANSITION', from: 'Preparing', allowed: ['Submitted', 'Withdrawn'] });

    const submitted = await move('P02', 'PRJ-01', s.id, { status: 'Submitted', on: '2026-02-01' });
    expect(submitted.status).toBe(200);
    expect(submitted.body).toMatchObject({ status: 'Submitted', submitted_on: '2026-02-01', decided_on: null });
    const query = await move('P02', 'PRJ-01', s.id, { status: 'Query raised', note: 'Setback query on the east side' });
    expect(query.body.status).toBe('Query raised');
    const again = await move('P02', 'PRJ-01', s.id, { status: 'Submitted', on: '2026-03-01' });
    // A reply to a query keeps the first submission date.
    expect(again.body.submitted_on).toBe('2026-02-01');
    const early = await move('P02', 'PRJ-01', s.id, { status: 'Approved', on: '2026-01-15' });
    expect(early.status).toBe(400);
    expect(early.body.error.details[0].field).toBe('decided_on');
    const future = await move('P02', 'PRJ-01', s.id, { status: 'Approved', on: '2099-01-15' });
    expect(future.status).toBe(400);
    const approved = await move('P01', 'PRJ-01', s.id, { status: 'Approved', on: '2026-04-10' });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ status: 'Approved', decided_on: '2026-04-10', open: false, overdue: false });
    expect(approved.body.history.map((h: any) => [h.from, h.to])).toEqual([
      [null, 'Preparing'], ['Preparing', 'Submitted'], ['Submitted', 'Query raised'], ['Query raised', 'Submitted'], ['Submitted', 'Approved'],
    ]);
    expect(approved.body.history[2].note).toBe('Setback query on the east side');
    expect(approved.body.history[4]).toMatchObject({ by: 'Asha Rao', on: '2026-04-10' });
    expect(await auditActions(s.id)).toEqual(['create', 'change_status', 'change_status', 'change_status', 'change_status']);

    // The principal's move tells the owner and the PM, once each.
    const told = (await f.owner.query(
      `select person_id from notification where event_type = 'submission_status_changed' and record_id = $1 and text like 'Asha Rao moved%' order by person_id`, [s.id],
    )).rows.map((r) => r.person_id);
    expect(told.sort()).toEqual([f.id('P02'), f.id('P04')].sort());

    // A mistaken approval can be reopened, which clears the decision date.
    const reopened = await move('P02', 'PRJ-01', s.id, { status: 'Submitted' });
    expect(reopened.body).toMatchObject({ status: 'Submitted', decided_on: null, submitted_on: '2026-02-01' });
    const staff = await move('P05', 'PRJ-01', s.id, { status: 'Withdrawn' });
    expect(staff.status).toBe(403);
    const unknown = await move('P02', 'PRJ-01', s.id, { status: 'Lost' });
    expect(unknown.status).toBe(400);
  });

  it('PUT edits the details but never the status', async () => {
    const s = (await create('P02', 'PRJ-01', { authority: 'BDA', kind: 'NOC' })).body;
    const r = await f.call('P02', 'PUT', `/projects/PRJ-01/submissions/${s.id}`, { reference_no: 'BDA/2026/77', expected_by: '2099-06-30', authority: 'BDA zonal office' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ reference_no: 'BDA/2026/77', expected_by: '2099-06-30', authority: 'BDA zonal office', status: 'Preparing' });
    const a = (await f.owner.query(`select previous, new from audit_event where record_type = 'statutory_submission' and record_id = $1 and action = 'update'`, [s.id])).rows[0];
    expect(a.previous).toEqual({ authority: 'BDA', reference_no: null, expected_by: null });
    expect(a.new).toEqual({ authority: 'BDA zonal office', reference_no: 'BDA/2026/77', expected_by: '2099-06-30' });
    const status = await f.call('P02', 'PUT', `/projects/PRJ-01/submissions/${s.id}`, { status: 'Approved' });
    expect(status.status).toBe(400);
    expect(status.body.error.details[0].field).toBe('status');
    const staff = await f.call('P05', 'PUT', `/projects/PRJ-01/submissions/${s.id}`, { reference_no: 'x' });
    expect(staff.status).toBe(403);
  });
});

describe('overdue', () => {
  it('marks open submissions past their expected date, and the helper lists them for the digest', async () => {
    const late = (await create('P02', 'PRJ-01', { authority: 'Heritage committee', kind: 'Other', status: 'Submitted', submitted_on: '2020-01-01', expected_by: '2020-02-01' })).body;
    expect(late).toMatchObject({ open: true, overdue: true });
    expect(late.days_overdue).toBeGreaterThan(365);
    const decided = (await create('P02', 'PRJ-01', { authority: 'Pollution board', kind: 'NOC', status: 'Rejected', submitted_on: '2020-01-01', expected_by: '2020-02-01', decided_on: '2020-03-01' })).body;
    expect(decided).toMatchObject({ open: false, overdue: false });
    const prj2 = (await create('P03', 'PRJ-02', { authority: 'BBMP', kind: 'Building plan sanction', expected_by: '2020-05-01' })).body;
    expect(prj2.overdue).toBe(true);

    const listed = await f.call('P02', 'GET', '/projects/PRJ-01/submissions');
    expect(listed.body.overdue_count).toBeGreaterThanOrEqual(1);
    expect(listed.body.data.find((s: any) => s.id === late.id).overdue).toBe(true);

    const c = await f.appClient();
    try {
      await c.query('begin');
      await c.query(`select set_config('app.firm_id', $1, true)`, [f.firmId]);
      const today = await studioDate(c as any);
      const all = await overdueSubmissions(c as any, { today, projectIds: 'all' });
      expect(all.map((s) => s.id)).toEqual(expect.arrayContaining([late.id, prj2.id]));
      expect(all.map((s) => s.id)).not.toContain(decided.id);
      expect(all.find((s) => s.id === late.id)).toMatchObject({ label: 'Heritage committee approval', project: { code: 'PRJ-01' }, link: '/firm/projects/PRJ-01/statutory' });
      const prj1Id = (await c.query(`select id from project where code = 'PRJ-01'`)).rows[0].id;
      const scoped = await overdueSubmissions(c as any, { today, projectIds: [prj1Id] });
      expect(scoped.map((s) => s.id)).toContain(late.id);
      expect(scoped.map((s) => s.id)).not.toContain(prj2.id);
      expect(await overdueSubmissions(c as any, { today, projectIds: [] })).toEqual([]);
      // Not overdue on a day before the expected date.
      expect((await overdueSubmissions(c as any, { today: '2020-01-15', projectIds: 'all' })).map((s) => s.id)).not.toContain(late.id);
      await c.query('rollback');
    } finally { await c.end(); }
  });
});

describe('dates that the user did not touch never block a move', () => {
  it('moving an overdue Preparing submission to Submitted clears the stale expected date, or takes a new one', async () => {
    const stale = (await create('P02', 'PRJ-01', { authority: 'BBMP', kind: 'NOC', expected_by: '2020-05-01' })).body;
    const moved = await move('P02', 'PRJ-01', stale.id, { status: 'Submitted' });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body).toMatchObject({ status: 'Submitted', expected_by: null });
    const a = (await f.owner.query(`select previous, new from audit_event where record_type = 'statutory_submission' and record_id = $1 and action = 'change_status'`, [stale.id])).rows[0];
    expect(a.previous.expected_by).toBe('2020-05-01');
    expect(a.new.expected_by).toBeNull();

    const renewed = (await create('P02', 'PRJ-01', { authority: 'BDA', kind: 'NOC', expected_by: '2020-05-01' })).body;
    const withDate = await move('P02', 'PRJ-01', renewed.id, { status: 'Submitted', expected_by: '2099-01-31' });
    expect(withDate.status).toBe(200);
    expect(withDate.body).toMatchObject({ status: 'Submitted', expected_by: '2099-01-31', overdue: false });
    const badDate = await move('P02', 'PRJ-01', renewed.id, { status: 'Query raised', expected_by: '2020-01-01' });
    expect(badDate.status).toBe(400);
    expect(badDate.body.error.details[0].field).toBe('expected_by');
  });

  it('creating a submission already under way and overdue, with no submission date, keeps the date unknown', async () => {
    const r = await create('P02', 'PRJ-01', { authority: 'BBMP', kind: 'Building plan sanction', status: 'Submitted', expected_by: '2020-11-01' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ status: 'Submitted', submitted_on: null, expected_by: '2020-11-01', overdue: true });
  });

  it('withdrawing a Preparing submission with a planned future date drops that date', async () => {
    const s = (await create('P02', 'PRJ-01', { authority: 'Fire', kind: 'NOC' })).body;
    expect((await f.call('P02', 'PUT', `/projects/PRJ-01/submissions/${s.id}`, { submitted_on: '2099-01-10' })).status).toBe(200);
    const w = await move('P02', 'PRJ-01', s.id, { status: 'Withdrawn' });
    expect(w.status, JSON.stringify(w.body)).toBe(200);
    expect(w.body).toMatchObject({ status: 'Withdrawn', submitted_on: null });
  });

  it('the owner must be on the project team, as a task assignee', async () => {
    const r = await create('P02', 'PRJ-01', { authority: 'BBMP', kind: 'NOC', owner_id: f.id('P09') });
    expect(r.status).toBe(400);
    expect(r.body.error.details[0]).toMatchObject({ field: 'owner_id', code: 'not_member' });
    const s = (await create('P02', 'PRJ-01', { authority: 'BBMP', kind: 'NOC', owner_id: f.id('P02') })).body;
    expect((await f.call('P02', 'PUT', `/projects/PRJ-01/submissions/${s.id}`, { owner_id: f.id('P09') })).status).toBe(400);
  });

  it('a Done task no longer reads "Waiting for ..."', async () => {
    const s = (await create('P02', 'PRJ-01', { authority: 'Heritage committee', kind: 'Other', status: 'Submitted', submitted_on: '2026-06-01' })).body;
    const t = (await f.call('P02', 'POST', '/projects/PRJ-01/tasks', { title: 'Facade study for the committee', blocked_by_submission_id: s.id })).body;
    expect(t.waiting_for).toBe('Waiting for Heritage committee approval');
    await f.owner.query(`update task set status = 'Done', completed_at = now() where id = $1`, [t.id]);
    const done = await f.call('P02', 'GET', `/tasks/${t.id}`);
    expect(done.body).toMatchObject({ status: 'Done', waiting_for: null, blocked_by_submission: { id: s.id, status: 'Submitted' } });
  });
});

describe('tasks waiting on a submission', () => {
  it('shows "Waiting for ..." until the submission is approved, and tells the assignee', async () => {
    const s = (await create('P02', 'PRJ-01', { authority: 'Fire', kind: 'NOC', status: 'Submitted', submitted_on: '2026-06-01' })).body;
    const t = await f.call('P02', 'POST', '/projects/PRJ-01/tasks', { title: 'Issue fire drawings for tender', assignee_id: f.id('P05'), blocked_by_submission_id: s.id });
    expect(t.status).toBe(200);
    expect(t.body).toMatchObject({ waiting_for: 'Waiting for Fire NOC', blocked_by_submission: { id: s.id, authority: 'Fire', kind: 'NOC', status: 'Submitted' }, status: 'To do' });
    const listed = await f.call('P05', 'GET', '/projects/PRJ-01/tasks');
    expect(listed.body.data.find((x: any) => x.id === t.body.id).waiting_for).toBe('Waiting for Fire NOC');
    const mine = await f.call('P05', 'GET', '/me/tasks');
    expect(mine.body.data.find((x: any) => x.id === t.body.id).waiting_for).toBe('Waiting for Fire NOC');

    const detail = await f.call('P02', 'GET', `/projects/PRJ-01/submissions/${s.id}`);
    expect(detail.body.waiting_tasks).toBe(1);
    expect(detail.body.tasks).toEqual([{ id: t.body.id, title: 'Issue fire drawings for tender', status: 'To do', assignee: { id: f.id('P05'), name: 'Divya Menon' } }]);

    // The assignee cannot set or clear the link.
    const assignee = await f.call('P05', 'PUT', `/tasks/${t.body.id}`, { blocked_by_submission_id: null });
    expect(assignee.status).toBe(403);
    // A submission of another project is refused.
    const other = (await create('P03', 'PRJ-02', { authority: 'BBMP', kind: 'NOC' })).body;
    const wrong = await f.call('P02', 'PUT', `/tasks/${t.body.id}`, { blocked_by_submission_id: other.id });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.details[0].field).toBe('blocked_by_submission_id');
    const wrongCreate = await f.call('P02', 'POST', '/projects/PRJ-01/tasks', { title: 'X', blocked_by_submission_id: other.id });
    expect(wrongCreate.status).toBe(400);

    await move('P02', 'PRJ-01', s.id, { status: 'Approved' });
    const after = await f.call('P05', 'GET', `/tasks/${t.body.id}`);
    expect(after.body.waiting_for).toBeNull();
    expect(after.body.blocked_by_submission.status).toBe('Approved');
    expect(after.body.status).toBe('To do');
    const n = (await f.owner.query(`select text from notification where person_id = $1 and event_type = 'submission_approved'`, [f.id('P05')])).rows;
    expect(n).toEqual([{ text: 'The Fire NOC on PRJ-01 is approved. "Issue fire drawings for tender" no longer waits on it.' }]);

    // A planner can link and unlink an existing task; the change is audited with the task.
    const s2 = (await create('P02', 'PRJ-01', { authority: 'BBMP', kind: 'Building plan sanction' })).body;
    const linked = await f.call('P02', 'PUT', `/tasks/${t.body.id}`, { blocked_by_submission_id: s2.id });
    expect(linked.status).toBe(200);
    expect(linked.body.waiting_for).toBe('Waiting for BBMP building plan sanction');
    const audit = (await f.owner.query(`select new from audit_event where record_type = 'task' and record_id = $1 and action = 'update' order by created_at desc limit 1`, [t.body.id])).rows[0];
    expect(audit.new).toEqual({ blocked_by_submission_id: s2.id });
    const cleared = await f.call('P02', 'PUT', `/tasks/${t.body.id}`, { blocked_by_submission_id: null });
    expect(cleared.body).toMatchObject({ waiting_for: null, blocked_by_submission: null });
  });

  it('the database refuses a link across projects as a backstop', async () => {
    const other = (await f.owner.query(`select s.id from statutory_submission s join project p on p.id = s.project_id where p.code = 'PRJ-02' limit 1`)).rows[0].id;
    const task = (await f.owner.query(`select t.id from task t join project p on p.id = t.project_id where p.code = 'PRJ-01' limit 1`)).rows[0].id;
    await expect(f.owner.query('update task set blocked_by_submission_id = $1 where id = $2', [other, task])).rejects.toThrow(/own project/);
  });
});

describe('firm isolation', () => {
  it('the app role sees no submissions without its firm, or with another firm', async () => {
    expect((await f.owner.query('select count(*)::int n from statutory_submission')).rows[0].n).toBeGreaterThan(0);
    const c = await f.appClient();
    try {
      expect((await c.query('select count(*)::int n from statutory_submission')).rows[0].n).toBe(0);
      await c.query('begin');
      await c.query(`select set_config('app.firm_id', '00000000-0000-4000-8000-000000000001', true)`);
      expect((await c.query('select count(*)::int n from statutory_submission')).rows[0].n).toBe(0);
      await expect(c.query(
        `insert into statutory_submission (firm_id, project_id, authority, kind) select $1, id, 'BBMP', 'NOC' from project limit 1`, [f.firmId],
      )).resolves.toMatchObject({ rowCount: 0 });
      await c.query('rollback');
      const rls = (await f.owner.query(`select relrowsecurity, relforcerowsecurity from pg_class where relname = 'statutory_submission'`)).rows[0];
      expect(rls).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    } finally { await c.end(); }
  });
});
