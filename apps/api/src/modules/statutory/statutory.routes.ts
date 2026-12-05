import { ApiError, conflict, notFound } from '../../http/errors';
import { audit } from '../../audit/audit';
import { notify } from '../../audit/notify';
import { assertProjectVisible, authorize, can } from '../../auth/authorize';
import type { Actor } from '../../auth/actor';
import { list } from '../../http/responses';
import { isoDate, isUuid, uuidParam } from '../../http/validation';
import type { Tx } from '../../db/pool';
import type { Api } from '../../http/api';
import { findProject } from '../projects/projects.routes';

/**
 * Statutory approvals (migration 018): a project's submissions to the authorities, from preparation to a decision.
 * Reads follow project visibility; every write needs projects.plan for the project (principal, operations, its PM or a
 * lead). An archived project must be restored before its submissions change (409 PROJECT_CLOSED). Status moves go
 * through PUT .../status, along STATUS_MOVES; each one is audited, and the audit rows are the trail the app shows.
 */

export const SUBMISSION_STATUSES = ['Preparing', 'Submitted', 'Query raised', 'Approved', 'Rejected', 'Withdrawn'] as const;
export type SubmissionStatus = (typeof SUBMISSION_STATUSES)[number];
export const SUBMISSION_KINDS = ['Building plan sanction', 'NOC', 'Occupancy certificate', 'Other'] as const;
/** The authorities the app suggests. Any other name is fine. */
export const COMMON_AUTHORITIES = ['BBMP', 'BDA', 'Fire', 'Heritage committee', 'Pollution board', 'Airport authority'] as const;
/** Still waiting on someone: the studio or the authority. */
export const OPEN_STATUSES: readonly SubmissionStatus[] = ['Preparing', 'Submitted', 'Query raised'];
const DECIDED: readonly SubmissionStatus[] = ['Approved', 'Rejected'];

/**
 * Where a submission can go from each status. Query raised goes back to Submitted when the studio replies; a rejection
 * or a withdrawal can be prepared again; an approval recorded by mistake can go back to Submitted.
 */
export const STATUS_MOVES: Record<SubmissionStatus, readonly SubmissionStatus[]> = {
  Preparing: ['Submitted', 'Withdrawn'],
  Submitted: ['Query raised', 'Approved', 'Rejected', 'Withdrawn'],
  'Query raised': ['Submitted', 'Approved', 'Rejected', 'Withdrawn'],
  Approved: ['Submitted'],
  Rejected: ['Preparing', 'Submitted'],
  Withdrawn: ['Preparing'],
};

const AUTHORITY_MAX = 120;
const REFERENCE_MAX = 120;
const NOTES_MAX = 4000;
const NOTE_MAX = 500;

const bad = (field: string, message: string, code = 'invalid') => new ApiError(400, 'VALIDATION', message, [{ field, code }]);

/** "BBMP building plan sanction", "Fire NOC", "Heritage committee approval". */
export function submissionLabel(authority: string, kind: string) {
  const what = kind === 'NOC' ? 'NOC' : kind === 'Other' ? 'approval' : kind.toLowerCase();
  return `${authority} ${what}`;
}
/** What a task waiting on a submission says until the submission is Approved. */
export const waitingText = (authority: string, kind: string) => `Waiting for ${submissionLabel(authority, kind)}`;

/** The studio's date (firm time zone), as YYYY-MM-DD. */
export async function studioDate(tx: Tx): Promise<string> {
  const r = (await tx.query(`select (now() at time zone coalesce(nullif(timezone, ''), 'Asia/Kolkata'))::date::text as today from firm`)).rows[0];
  return (r?.today as string | undefined) ?? new Date().toISOString().slice(0, 10);
}

export const isOpen = (status: string) => (OPEN_STATUSES as readonly string[]).includes(status);
export const isOverdue = (r: { status: string; expected_by: string | null }, today: string) => isOpen(r.status) && !!r.expected_by && r.expected_by < today;
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

const SUBMISSION_SQL = `
  select s.*, p.code as project_code, p.name as project_name, ph.code as phase_code, ph.name as phase_name,
    o.ref_code as owner_ref, o.name as owner_name,
    (select count(*) from task t where t.blocked_by_submission_id = s.id and t.status <> 'Done')::int as waiting_tasks
  from statutory_submission s join project p on p.id = s.project_id left join phase ph on ph.id = s.phase_id left join person o on o.id = s.owner_id`;

export function submissionView(r: any, today: string, canEdit: boolean) {
  const overdue = isOverdue(r, today);
  return {
    id: r.id as string,
    project: { id: r.project_id as string, code: r.project_code as string, name: r.project_name as string },
    phase: r.phase_id ? { id: r.phase_id as string, code: r.phase_code as string, name: r.phase_name as string } : null,
    authority: r.authority as string,
    kind: r.kind as string,
    label: submissionLabel(r.authority, r.kind),
    reference_no: r.reference_no as string | null,
    submitted_on: r.submitted_on as string | null,
    expected_by: r.expected_by as string | null,
    decided_on: r.decided_on as string | null,
    status: r.status as SubmissionStatus,
    notes: r.notes as string | null,
    owner: r.owner_id ? { id: r.owner_id as string, ref_code: r.owner_ref as string, name: r.owner_name as string } : null,
    open: isOpen(r.status),
    overdue,
    days_overdue: overdue ? daysBetween(r.expected_by, today) : 0,
    waiting_tasks: Number(r.waiting_tasks ?? 0),
    next_statuses: canEdit ? [...STATUS_MOVES[r.status as SubmissionStatus]] : [],
    can_edit: canEdit,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}
export type SubmissionView = ReturnType<typeof submissionView>;

const mayPlan = (actor: Actor, projectId: string) => can(actor, 'projects.plan', { projectId });

function text(v: unknown, field: string, what: string, max: number, opts: { required?: boolean } = {}): string | null {
  if (v == null || (typeof v === 'string' && v.trim() === '')) {
    if (opts.required) throw bad(field, `${what} is required.`, 'required');
    return null;
  }
  if (typeof v !== 'string') throw bad(field, `${what} must be text.`);
  if (v.trim().length > max) throw bad(field, `${what} can be at most ${max} characters.`, 'length');
  return v.trim();
}
const dateOf = (v: unknown, field: string) => (v == null || v === '' ? null : isoDate(v, field));
function oneOf<T extends string>(v: unknown, values: readonly T[], field: string, what: string): T {
  if (!values.includes(v as T)) throw bad(field, `${what} is one of ${values.join(', ')}.`, 'enum');
  return v as T;
}

async function phaseOf(tx: Tx, projectId: string, v: unknown): Promise<string | null> {
  if (v == null || v === '') return null;
  if (!isUuid(v) || !(await tx.query('select 1 from phase where id = $1 and project_id = $2', [v, projectId])).rowCount) {
    throw bad('phase_id', 'Choose a phase of this project.', 'unknown');
  }
  return v as string;
}
/**
 * An owner is an active person of this studio whose account is not deactivated, and who is on the project's team (its
 * PM, its principal or a member), as a task assignee must be: an owner is told about the submission and opens it.
 */
async function ownerOf(tx: Tx, project: { id: string; code: string; pm_id: string; principal_id: string | null }, v: unknown): Promise<string | null> {
  if (v == null || v === '') return null;
  if (!isUuid(v)) throw bad('owner_id', 'Choose a person from this studio.', 'unknown');
  const p = (await tx.query('select id, name, employment_state, login_state from person where id = $1', [v])).rows[0];
  if (!p) throw bad('owner_id', 'Choose a person from this studio.', 'unknown');
  if (p.employment_state === 'Ended' || p.login_state === 'Revoked') throw bad('owner_id', `${p.name} is no longer active in the studio.`, 'inactive');
  const onTeam = p.id === project.pm_id || p.id === project.principal_id
    || !!(await tx.query('select 1 from project_membership where project_id = $1 and person_id = $2', [project.id, p.id])).rowCount;
  if (!onTeam) throw bad('owner_id', `${p.name} is not on the ${project.code} team. Add them to the team first.`, 'not_member');
  return p.id as string;
}

/** Dates in order, and a decision date only for a decision, never after today. */
function checkDates(s: { status: string; submitted_on: string | null; expected_by: string | null; decided_on: string | null }, today: string) {
  if (s.submitted_on && s.expected_by && s.expected_by < s.submitted_on) throw bad('expected_by', 'The expected date must be on or after the submission date.', 'order');
  if (s.decided_on && !(DECIDED as readonly string[]).includes(s.status)) throw bad('decided_on', 'A decision date is only for an approved or rejected submission.', 'not_decided');
  if (s.decided_on && s.submitted_on && s.decided_on < s.submitted_on) throw bad('decided_on', 'The decision date must be on or after the submission date.', 'order');
  if (s.decided_on && s.decided_on > today) throw bad('decided_on', 'The decision date cannot be in the future.', 'future');
  if (s.submitted_on && s.status !== 'Preparing' && s.submitted_on > today) throw bad('submitted_on', 'The submission date cannot be in the future.', 'future');
}

async function loadSubmission(tx: Tx, projectId: string, id: string, lock = false) {
  if (lock) await tx.query('select 1 from statutory_submission where id = $1 and project_id = $2 for update', [id, projectId]);
  const r = (await tx.query(`${SUBMISSION_SQL} where s.id = $1 and s.project_id = $2`, [id, projectId])).rows[0];
  if (!r) throw notFound('Submission');
  return r;
}

/** The project for a write: visible to the actor, projects.plan for it, and not archived. */
async function projectForWrite(tx: Tx, actor: Actor, code: string) {
  const p = await findProject(tx, code);
  assertProjectVisible(actor, p.id);
  authorize(actor, 'projects.plan', { projectId: p.id });
  if (p.status === 'Archived') throw conflict('PROJECT_CLOSED', 'Restore the project before changing its submissions.');
  return p;
}

/** The status trail of a submission, oldest first, from the audit rows of its creation and status changes. */
async function historyOf(tx: Tx, id: string) {
  return (await tx.query(
    `select a.id, a.action, a.previous, a.new, a.reason, a.created_at, p.name as actor_name
     from audit_event a left join person p on p.id = a.actor_id
     where a.record_type = 'statutory_submission' and a.record_id = $1 and a.action in ('create', 'change_status')
     order by a.created_at, a.id`, [id],
  )).rows.map((a) => ({
    id: a.id as string,
    from: a.action === 'create' ? null : ((a.previous?.status as string | undefined) ?? null),
    to: (a.new?.status as string | undefined) ?? null,
    on: (a.new?.on as string | undefined) ?? null,
    note: (a.reason as string | null) ?? null,
    by: (a.actor_name as string | null) ?? null,
    at: a.created_at,
  }));
}

async function waitingTasksOf(tx: Tx, id: string) {
  return (await tx.query(
    `select t.id, t.title, t.status, t.assignee_id, a.name as assignee_name from task t left join person a on a.id = t.assignee_id
     where t.blocked_by_submission_id = $1 order by t.status = 'Done', t.due_date nulls last, t.title`, [id],
  )).rows.map((t) => ({ id: t.id as string, title: t.title as string, status: t.status as string, assignee: t.assignee_id ? { id: t.assignee_id as string, name: t.assignee_name as string } : null }));
}

/** The owner and the project's PM hear about a status change, never the actor, once each. */
async function tellAboutStatus(tx: Tx, actor: Actor, firmId: string, p: any, s: any, to: string) {
  const people = new Set<string>([s.owner_id, p.pm_id].filter(Boolean));
  people.delete(actor.id);
  const message = `${actor.name} moved the ${submissionLabel(s.authority, s.kind)} on ${p.code} from ${s.status} to ${to}.`;
  for (const id of people) await notify(tx, firmId, id, 'submission_status_changed', message, { type: 'statutory_submission', id: s.id });
  if (to !== 'Approved') return;
  // Assignees of tasks that waited on this approval can go ahead.
  const waiting = (await tx.query(
    `select id, title, assignee_id from task where blocked_by_submission_id = $1 and status <> 'Done' and assignee_id is not null`, [s.id],
  )).rows;
  for (const t of waiting) {
    if (t.assignee_id === actor.id) continue;
    await notify(tx, firmId, t.assignee_id, 'submission_approved', `The ${submissionLabel(s.authority, s.kind)} on ${p.code} is approved. "${t.title}" no longer waits on it.`, { type: 'task', id: t.id });
  }
}

/**
 * Overdue statutory submissions: still open (Preparing, Submitted, Query raised) with expected_by before `today`.
 * For the weekly digest and similar readers. `projectIds` 'all' reads the whole studio; otherwise only those projects.
 * Runs in the caller's firm transaction (RLS). Most overdue first.
 */
export async function overdueSubmissions(tx: Tx, opts: { today: string; projectIds: 'all' | string[] }) {
  if (opts.projectIds !== 'all' && opts.projectIds.length === 0) return [];
  const rows = (await tx.query(
    `${SUBMISSION_SQL}
     where s.status = any($1::text[]) and s.expected_by is not null and s.expected_by < $2::date
       and p.status <> 'Archived' and ($3::uuid[] is null or s.project_id = any($3::uuid[]))
     order by s.expected_by, p.code, s.authority`,
    [OPEN_STATUSES, opts.today, opts.projectIds === 'all' ? null : opts.projectIds],
  )).rows;
  return rows.map((r) => ({
    id: r.id as string,
    project: { id: r.project_id as string, code: r.project_code as string, name: r.project_name as string },
    authority: r.authority as string,
    kind: r.kind as string,
    label: submissionLabel(r.authority, r.kind),
    status: r.status as SubmissionStatus,
    expected_by: r.expected_by as string,
    days_overdue: daysBetween(r.expected_by, opts.today),
    owner: r.owner_id ? { id: r.owner_id as string, name: r.owner_name as string } : null,
    link: `/firm/projects/${encodeURIComponent(r.project_code)}/statutory`,
  }));
}

/**
 * For task writes: the submission a task waits on, or null to clear it. It must be a submission of the task's project.
 * Returns the id. A 400 names blocked_by_submission_id otherwise.
 */
export async function submissionForTask(tx: Tx, projectId: string, v: unknown): Promise<string | null> {
  if (v == null || v === '') return null;
  if (!isUuid(v) || !(await tx.query('select 1 from statutory_submission where id = $1 and project_id = $2', [v, projectId])).rowCount) {
    throw bad('blocked_by_submission_id', 'Choose a statutory submission of this project.', 'unknown');
  }
  return v as string;
}

export function statutoryRoutes({ get, post, put }: Api) {
  /** The project's submissions, open first, then by expected date. ?status=open lists only the open ones. */
  get('/projects/:code/submissions', async ({ tx, actor, params, query, req }) => {
    const p = await findProject(tx, params.code);
    assertProjectVisible(actor, p.id);
    const today = await studioDate(tx);
    const onlyOpen = query?.status === 'open';
    const rows = (await tx.query(
      `${SUBMISSION_SQL} where s.project_id = $1 ${onlyOpen ? 'and s.status = any($2::text[])' : ''}
       order by case when s.status = any($2::text[]) then 0 else 1 end, s.expected_by nulls last, s.created_at`,
      [p.id, OPEN_STATUSES],
    )).rows;
    const canEdit = mayPlan(actor, p.id) && p.status !== 'Archived';
    const data = rows.map((r) => submissionView(r, today, canEdit));
    return {
      ...list(req, data), today, can_edit: canEdit,
      open_count: data.filter((s) => s.open).length,
      overdue_count: data.filter((s) => s.overdue).length,
      kinds: SUBMISSION_KINDS, authorities: COMMON_AUTHORITIES, statuses: SUBMISSION_STATUSES,
    };
  });

  get('/projects/:code/submissions/:id', async ({ tx, actor, params }) => {
    const p = await findProject(tx, params.code);
    assertProjectVisible(actor, p.id);
    const r = await loadSubmission(tx, p.id, uuidParam(params.id, 'Submission'));
    const today = await studioDate(tx);
    return { ...submissionView(r, today, mayPlan(actor, p.id) && p.status !== 'Archived'), history: await historyOf(tx, r.id), tasks: await waitingTasksOf(tx, r.id) };
  });

  post('/projects/:code/submissions', async ({ tx, actor, firmId, params, body }) => {
    const p = await projectForWrite(tx, actor, params.code);
    const today = await studioDate(tx);
    const authority = text(body.authority, 'authority', 'The authority', AUTHORITY_MAX, { required: true })!;
    if (body.kind == null || body.kind === '') throw bad('kind', 'Choose what is being submitted.', 'required');
    const kind = oneOf(body.kind, SUBMISSION_KINDS, 'kind', 'The kind');
    // A studio moving in records submissions already under way, so any status can be the first one.
    const status = body.status == null || body.status === '' ? 'Preparing' : oneOf(body.status, SUBMISSION_STATUSES, 'status', 'The status');
    const s = {
      status,
      submitted_on: dateOf(body.submitted_on, 'submitted_on'),
      expected_by: dateOf(body.expected_by, 'expected_by'),
      decided_on: dateOf(body.decided_on, 'decided_on'),
    };
    if ((DECIDED as readonly string[]).includes(status) && !s.decided_on) s.decided_on = today;
    if (status !== 'Preparing' && !s.submitted_on) {
      // Submitted (or further) without a date: today, unless that would put it after a decision already recorded or
      // after the expected date (a submission already under way and overdue): then the date stays unknown.
      if ((!s.decided_on || s.decided_on >= today) && (!s.expected_by || s.expected_by >= today)) s.submitted_on = today;
    }
    checkDates(s, today);
    const phaseId = await phaseOf(tx, p.id, body.phase_id);
    const ownerId = await ownerOf(tx, p, body.owner_id);
    const reference = text(body.reference_no, 'reference_no', 'The reference number', REFERENCE_MAX);
    const notes = text(body.notes, 'notes', 'Notes', NOTES_MAX);

    const id = (await tx.query(
      `insert into statutory_submission (firm_id, project_id, phase_id, authority, kind, reference_no, submitted_on, expected_by, decided_on, status, notes, owner_id, created_by, updated_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13) returning id`,
      [firmId, p.id, phaseId, authority, kind, reference, s.submitted_on, s.expected_by, s.decided_on, status, notes, ownerId, actor.id],
    )).rows[0].id as string;
    const audit_event_id = await audit(tx, actor, firmId, {
      recordType: 'statutory_submission', recordId: id, action: 'create',
      next: { project: p.code, authority, kind, status, reference_no: reference, submitted_on: s.submitted_on, expected_by: s.expected_by, decided_on: s.decided_on, phase_id: phaseId, owner_id: ownerId, on: s.decided_on ?? s.submitted_on ?? today },
    });
    if (ownerId && ownerId !== actor.id) {
      await notify(tx, firmId, ownerId, 'submission_assigned', `${actor.name} made you the owner of the ${submissionLabel(authority, kind)} on ${p.code}.`, { type: 'statutory_submission', id });
    }
    const r = await loadSubmission(tx, p.id, id);
    return { ...submissionView(r, today, true), history: await historyOf(tx, id), tasks: [], audit_event_id };
  });

  /** Edits anything but the status (PUT .../status moves it). decided_on can be corrected while it is a decision. */
  put('/projects/:code/submissions/:id', async ({ tx, actor, firmId, params, body }) => {
    const p = await projectForWrite(tx, actor, params.code);
    const prev = await loadSubmission(tx, p.id, uuidParam(params.id, 'Submission'), true);
    if (body.status !== undefined && body.status !== prev.status) throw bad('status', 'Change the status with PUT /projects/:code/submissions/:id/status.', 'use_status');
    const today = await studioDate(tx);
    const next = {
      authority: prev.authority as string, kind: prev.kind as string, reference_no: prev.reference_no as string | null,
      submitted_on: prev.submitted_on as string | null, expected_by: prev.expected_by as string | null, decided_on: prev.decided_on as string | null,
      notes: prev.notes as string | null, phase_id: prev.phase_id as string | null, owner_id: prev.owner_id as string | null,
    };
    if (body.authority !== undefined) next.authority = text(body.authority, 'authority', 'The authority', AUTHORITY_MAX, { required: true })!;
    if (body.kind !== undefined) next.kind = oneOf(body.kind, SUBMISSION_KINDS, 'kind', 'The kind');
    if (body.reference_no !== undefined) next.reference_no = text(body.reference_no, 'reference_no', 'The reference number', REFERENCE_MAX);
    if (body.submitted_on !== undefined) next.submitted_on = dateOf(body.submitted_on, 'submitted_on');
    if (body.expected_by !== undefined) next.expected_by = dateOf(body.expected_by, 'expected_by');
    if (body.decided_on !== undefined) next.decided_on = dateOf(body.decided_on, 'decided_on');
    if (body.notes !== undefined) next.notes = text(body.notes, 'notes', 'Notes', NOTES_MAX);
    if (body.phase_id !== undefined) next.phase_id = await phaseOf(tx, p.id, body.phase_id);
    if (body.owner_id !== undefined && (body.owner_id || null) !== prev.owner_id) next.owner_id = await ownerOf(tx, p, body.owner_id);
    if ((DECIDED as readonly string[]).includes(prev.status) && !next.decided_on) throw bad('decided_on', 'An approved or rejected submission keeps its decision date.', 'required');
    if (prev.status !== 'Preparing' && prev.submitted_on && !next.submitted_on) throw bad('submitted_on', 'A submitted application keeps its submission date.', 'required');
    checkDates({ status: prev.status, ...next }, today);

    const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => next[k] !== prev[k]);
    if (!changed.length) return { ...submissionView(prev, today, true), history: await historyOf(tx, prev.id), tasks: await waitingTasksOf(tx, prev.id), audit_event_id: null };
    await tx.query(
      `update statutory_submission set authority = $2, kind = $3, reference_no = $4, submitted_on = $5, expected_by = $6, decided_on = $7, notes = $8,
         phase_id = $9, owner_id = $10, updated_by = $11, updated_at = now() where id = $1`,
      [prev.id, next.authority, next.kind, next.reference_no, next.submitted_on, next.expected_by, next.decided_on, next.notes, next.phase_id, next.owner_id, actor.id],
    );
    const audit_event_id = await audit(tx, actor, firmId, {
      recordType: 'statutory_submission', recordId: prev.id, action: 'update',
      previous: Object.fromEntries(changed.map((k) => [k, prev[k]])), next: Object.fromEntries(changed.map((k) => [k, next[k]])),
    });
    if (changed.includes('owner_id') && next.owner_id && next.owner_id !== actor.id) {
      await notify(tx, firmId, next.owner_id, 'submission_assigned', `${actor.name} made you the owner of the ${submissionLabel(next.authority, next.kind)} on ${p.code}.`, { type: 'statutory_submission', id: prev.id });
    }
    const r = await loadSubmission(tx, p.id, prev.id);
    return { ...submissionView(r, today, true), history: await historyOf(tx, prev.id), tasks: await waitingTasksOf(tx, prev.id), audit_event_id };
  });

  /**
   * Moves the status along STATUS_MOVES (409 INVALID_TRANSITION otherwise). `on` is the date of the event (default:
   * the studio's today): the submission date when it becomes Submitted for the first time or again after a rejection
   * or withdrawal, the decision date for Approved or Rejected. Leaving a decision clears the decision date. An optional
   * expected_by sets the new expected date with the move (null clears it); without one, an expected date before a new
   * submission date no longer applies and is cleared. Withdrawn from Preparing was never submitted, so it keeps no
   * submission date. An optional note (at most 500 characters) goes on the trail. The owner and the PM are told; on approval, so are the assignees
   * of tasks waiting on it.
   */
  put('/projects/:code/submissions/:id/status', async ({ tx, actor, firmId, params, body }) => {
    const p = await projectForWrite(tx, actor, params.code);
    const prev = await loadSubmission(tx, p.id, uuidParam(params.id, 'Submission'), true);
    const to = oneOf(body.status, SUBMISSION_STATUSES, 'status', 'The status');
    const allowed = STATUS_MOVES[prev.status as SubmissionStatus];
    if (!allowed.includes(to)) {
      throw new ApiError(409, 'INVALID_TRANSITION', `A submission that is ${prev.status} cannot move to ${to}.`, [], { from: prev.status, action: to, allowed });
    }
    const today = await studioDate(tx);
    const on = body.on == null || body.on === '' ? today : isoDate(body.on, 'on');
    if (on > today) throw bad('on', 'The date cannot be in the future.', 'future');
    const note = text(body.note, 'note', 'The note', NOTE_MAX);

    let submittedOn = prev.submitted_on as string | null;
    let decidedOn: string | null = null;
    const newSubmission = to === 'Submitted' && (!submittedOn || prev.status === 'Rejected' || prev.status === 'Withdrawn' || prev.status === 'Preparing');
    if (newSubmission) submittedOn = on;
    if ((DECIDED as readonly string[]).includes(to)) decidedOn = on;
    if (to === 'Preparing') submittedOn = null;
    if (to === 'Withdrawn' && prev.status === 'Preparing') submittedOn = null;
    let expectedBy = prev.expected_by as string | null;
    if (body.expected_by !== undefined) expectedBy = dateOf(body.expected_by, 'expected_by');
    else if (newSubmission && expectedBy && submittedOn && expectedBy < submittedOn) expectedBy = null;
    checkDates({ status: to, submitted_on: submittedOn, expected_by: expectedBy, decided_on: decidedOn }, today);

    await tx.query(
      'update statutory_submission set status = $2, submitted_on = $3, decided_on = $4, expected_by = $5, updated_by = $6, updated_at = now() where id = $1',
      [prev.id, to, submittedOn, decidedOn, expectedBy, actor.id],
    );
    const expectedChanged = expectedBy !== (prev.expected_by ?? null);
    const audit_event_id = await audit(tx, actor, firmId, {
      recordType: 'statutory_submission', recordId: prev.id, action: 'change_status',
      previous: { status: prev.status, submitted_on: prev.submitted_on, decided_on: prev.decided_on, ...(expectedChanged ? { expected_by: prev.expected_by } : {}) },
      next: { status: to, submitted_on: submittedOn, decided_on: decidedOn, on, ...(expectedChanged ? { expected_by: expectedBy } : {}) },
      reason: note ?? undefined,
    });
    await tellAboutStatus(tx, actor, firmId, p, prev, to);
    const r = await loadSubmission(tx, p.id, prev.id);
    return { ...submissionView(r, today, true), history: await historyOf(tx, prev.id), tasks: await waitingTasksOf(tx, prev.id), audit_event_id };
  });
}
