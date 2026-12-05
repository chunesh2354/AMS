import { fixedFeeClaim, fromPaise, hoursValue, PHASE_STATUSES, toPaise, transition } from '@ams/domain';
import { ApiError, conflict, notFound, rethrowTransition, ruleError } from '../../http/errors';
import { assertProjectVisible, authorize, can, visibleProjects } from '../../auth/authorize';
import { audit } from '../../audit/audit';
import { notify } from '../../audit/notify';
import { fenceAggregate } from '../../auth/redaction';
import { hours, list, money } from '../../http/responses';
import { isoDate, isUuid, moneyAmount, required, uuidParam } from '../../http/validation';
import type { Actor } from '../../auth/actor';
import type { Tx } from '../../db/pool';
import type { Api } from '../../http/api';
import { setupRoutes } from './setup.routes';
import { assertPeopleExist, memberRoutes, MEMBER_ROLES, type MemberRole } from './members.routes';
import { applyProjectDetails } from './details.routes';
import { releaseFutureBookings, releaseLine, type Released } from '../planning/release';
import { openingRoutes } from './opening.routes';

export const ACTUAL_SQL = `(approval_state = 'Approved' or (approval_state = 'Amended' and billing_state = 'Billed'))`;

export async function findProject(tx: Tx, code: string) {
  const p = (await tx.query(
    `select p.*, c.name as client_name, pm.ref_code as pm_ref, pm.name as pm_name from project p
     join client c on c.id = p.client_id join person pm on pm.id = p.pm_id where p.code = $1 or p.id::text = $1`, [code],
  )).rows[0];
  if (!p) throw notFound('Project');
  return p;
}

export async function phasesOf(tx: Tx, projectId: string) {
  return (await tx.query(
    `select ph.*, o.ref_code as owner_ref, o.name as owner_name,
       coalesce((select sum(bl.hours) from budget_line bl join budget_version bv on bv.id = bl.budget_version_id where bl.phase_id = ph.id and bv.status = 'Approved'), 0) as budget_hours,
       exists (select 1 from budget_line bl join budget_version bv on bv.id = bl.budget_version_id where bl.phase_id = ph.id and bv.status = 'Approved') as has_budget,
       ph.opening_actual_hours + coalesce((select sum(te.duration_hours) from time_entry te where te.phase_id = ph.id and ${ACTUAL_SQL}), 0) as actual_hours,
       coalesce((select sum(a.amount) from phase_fee_allocation a where a.phase_id = ph.id), 0) as fee
     from phase ph left join person o on o.id = ph.owner_id where ph.project_id = $1 order by ph.sort_order`, [projectId],
  )).rows;
}

/** One phase as GET /projects/:code shows it (also the response of PUT /phases/:id). Dates and budget are null when unset. */
export function phaseView(x: any) {
  return {
    id: x.id, code: x.code, name: x.name, start_date: x.start_date ?? null, end_date: x.end_date ?? null,
    owner: x.owner_id ? { id: x.owner_id, ref_code: x.owner_ref, name: x.owner_name } : null,
    budget_hours: x.has_budget ? hours(x.budget_hours) : null, actual_hours: hours(x.actual_hours), etc_hours: hours(x.etc_hours), forecast_hours: hours(Number(x.actual_hours) + Number(x.etc_hours)),
    delivery_progress_pct: Number(x.delivery_progress_pct), fee: money(x.fee), status: x.status,
    // Moving in (016): hours spent and fees invoiced before Practice. actual_hours already includes opening_hours;
    // opening_billed is fee data and is shown wherever the phase fee is.
    opening_hours: hours(x.opening_actual_hours ?? 0), opening_billed: money(x.opening_billed ?? 0),
  };
}

/**
 * Four separate values (R9). Delivery progress lives on the phase and never feeds these.
 * Fees invoiced before Practice (phase.opening_billed) count as invoiced, drafted and entitled: on a fixed-percent phase the
 * entitlement is the authorized level or the opening billed, whichever is higher; on any other phase it is added.
 */
export async function entitlementOf(tx: Tx, projectId: string) {
  const contracted = (await tx.query(`select coalesce(sum(coalesce(contracted_amount, cap_amount, 0)), 0) as v from fee_component where project_id = $1`, [projectId])).rows[0].v;
  const auth = (await tx.query(
    `select a.amount, ph.opening_billed, (select max(f.cumulative_percent) from fee_authorization f where f.phase_fee_allocation_id = a.id) as pct
     from phase_fee_allocation a join fee_component c on c.id = a.fee_component_id join phase ph on ph.id = a.phase_id where c.project_id = $1 and c.billing_method = 'fixed_percent'`, [projectId],
  )).rows;
  let entitled = auth.reduce((s, r) => s + Math.max(r.pct ? fixedFeeClaim(toPaise(r.amount), r.pct, 0).entitlement : 0, toPaise(r.opening_billed)), 0);
  const opening = (await tx.query(
    `select coalesce(sum(ph.opening_billed), 0) as total,
       coalesce(sum(ph.opening_billed) filter (where not exists (select 1 from phase_fee_allocation a join fee_component c on c.id = a.fee_component_id
         where a.phase_id = ph.id and c.billing_method = 'fixed_percent')), 0) as other
     from phase ph where ph.project_id = $1`, [projectId],
  )).rows[0];
  entitled += toPaise(opening.other);
  entitled += toPaise((await tx.query(
    `select coalesce(sum(m.amount),0) v from billing_milestone m join fee_component c on c.id = m.fee_component_id where c.project_id = $1 and m.status <> 'Planned'`, [projectId],
  )).rows[0].v);
  const claims = (await tx.query(
    `select coalesce(sum(l.current_claim) filter (where l.line_type not in ('recharge','fixed_progress','percent_schedule')),0) as other, coalesce(sum(l.current_claim),0) as drafted
     from billing_line l join billing_draft d on d.id = l.billing_draft_id where d.project_id = $1 and d.approval_state <> 'Rejected'`, [projectId],
  )).rows[0];
  entitled += toPaise(claims.other);
  const invoiced = toPaise((await tx.query(`select coalesce(sum(net),0) v from external_invoice where project_id = $1`, [projectId])).rows[0].v) + toPaise(opening.total);
  const collected = (await tx.query(`select coalesce(sum(s.amount),0) v from settlement s join external_invoice i on i.id = s.external_invoice_id where i.project_id = $1`, [projectId])).rows[0].v;
  return {
    // The figures are cumulative (collected <= invoiced <= drafted <= entitled): opening billed is prior billing at
    // every stage, so it counts as drafted too, not only as invoiced.
    contracted: money(contracted), entitled: money(fromPaise(entitled)), drafted: money(fromPaise(toPaise(claims.drafted) + toPaise(opening.total))), invoiced: money(fromPaise(invoiced)), collected: money(collected),
    opening_billed: money(opening.total),
  };
}

/** Labour cost at the rate stored at approval. A gap is listed, never counted as zero (R22). */
export async function labourOf(tx: Tx, projectId: string) {
  const rows = (await tx.query(
    `select te.person_id, p.name, te.duration_hours, r.amount as cost_rate from time_entry te join person p on p.id = te.person_id
     left join rate_schedule r on r.id = te.cost_rate_schedule_id where te.project_id = $1 and ${ACTUAL_SQL.replace(/approval_state/g, 'te.approval_state').replace(/billing_state/g, 'te.billing_state')}`, [projectId],
  )).rows;
  const missing = new Set<string>();
  let total = 0;
  for (const r of rows) {
    if (r.cost_rate == null) missing.add(`${r.name} cost rate`);
    else total += hoursValue(r.duration_hours, r.cost_rate);
  }
  return { total, missing: [...missing], people: new Set(rows.map((r) => r.person_id)).size };
}

export async function projectView(tx: Tx, p: any, actor: Actor) {
  const phases = await phasesOf(tx, p.id);
  // Cancelled phases stay in the phases list but out of the project's hours and delivery (as schedule/plan.ts).
  const live = phases.filter((x) => x.status !== 'Cancelled');
  const budget = live.reduce((s, x) => s + Number(x.budget_hours), 0);
  const actual = live.reduce((s, x) => s + Number(x.actual_hours), 0);
  const etc = live.reduce((s, x) => s + Number(x.etc_hours), 0);
  const weight = live.reduce((s, x) => s + Number(x.fee), 0);
  const delivery = weight ? live.reduce((s, x) => s + Number(x.delivery_progress_pct) * Number(x.fee), 0) / weight : 0;
  const entitlement = await entitlementOf(tx, p.id);
  const labour = await labourOf(tx, p.id);
  const openingMissing = phases.some((x) => Number(x.opening_actual_hours) > 0) ? ['Imported opening hours have no stored cost']
    // Fees billed before Practice count as entitled, but the labour behind them is not in the cost: never a complete figure.
    : phases.some((x) => Number(x.opening_billed) > 0) ? ['Fees billed before Practice have no stored labour cost'] : [];
  const missing = [...labour.missing, ...openingMissing];
  const contributionValue = toPaise(entitlement.entitled!.amount) - labour.total;
  return {
    id: p.id, code: p.code, name: p.name, client: p.client_name, client_id: p.client_id, status: p.status, hold_reason: p.hold_reason, contract: p.contract_summary,
    pm: { id: p.pm_id, ref_code: p.pm_ref, name: p.pm_name },
    hours: { budget: hours(budget), actual: hours(actual), forecast: hours(actual + etc) },
    delivery_progress_pct: Math.round(delivery),
    entitlement,
    labour_cost: fenceAggregate(actor, labour.people, { value: money(labour.total), complete: missing.length === 0, missing }),
    contribution: { value: money(contributionValue), complete: missing.length === 0, missing, label: 'Management estimate' },
    phases: phases.map(phaseView),
    // Moving in (016): the date the opening balances were taken, and whether this viewer may set them
    // (PUT /phases/:id/opening: projects.create or the project's PM, never on an archived project).
    opening: { as_of: p.opening_as_of ?? null, editable: p.status !== 'Archived' && (can(actor, 'projects.create') || p.pm_id === actor.id) },
    permissions: {
      // An archived project's phases cannot change until it is restored (PUT /phases/:id, /progress and /dates are 409).
      edit_phases: p.status !== 'Archived' && can(actor, 'projects.plan', { projectId: p.id }),
      change_status: can(actor, 'projects.plan', { projectId: p.id }),
      archive: can(actor, 'projects.create'),
    },
  };
}

const BILLING_METHODS = ['fixed_milestone', 'fixed_percent', 'hourly', 'hourly_nte', 'percent_construction', 'consultant_recharge'];
const FIXED = ['fixed_percent', 'fixed_milestone'];
const bad = (field: string, code: string, message: string) => new ApiError(400, 'VALIDATION', message, [{ field, code }]);

/**
 * Hours for a phase budget or ETC: a number (or numeric string) from 0 to 100000. The columns are numeric(7,2), so the
 * largest value they hold is 99999.99; anything above is a 400 naming the field, never a database error.
 */
const HOURS_MAX = 99_999.99;
function hoursAmount(v: unknown, field: string, what: string): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw bad(field, 'number', `${what} must be a number.`);
  if (n < 0 || n > 100_000 || n > HOURS_MAX) throw bad(field, 'range', `${what} must be from 0 to ${HOURS_MAX} h.`);
  return n;
}
const unset = (v: unknown) => v === undefined || v === null || v === '';

/** A phase owner: an active person in this studio (RLS hides other firms, so a foreign id reads as unknown). */
async function assertActivePerson(tx: Tx, id: unknown, field: string) {
  if (!isUuid(id) || !(await tx.query(`select 1 from person where id = $1 and employment_state = 'Active'`, [id])).rowCount) {
    throw bad(field, 'unknown', 'Choose an active person from this studio.');
  }
}

/** A trimmed reason of 1 to 500 characters, or null when none is given and none is needed. */
function reasonOf(v: unknown, needed: boolean, what: string): string | null {
  if (unset(v) && !needed) return null;
  if (typeof v !== 'string' || !v.trim()) throw bad('reason', 'required', `Give a reason ${what}.`);
  const r = v.trim();
  if (r.length > 500) throw bad('reason', 'length', 'A reason is at most 500 characters.');
  return r;
}

/** The phase's hours on the project's current approved budget version (null when it has none there). */
async function currentBudgetVersion(tx: Tx, firmId: string, actor: Actor, projectId: string) {
  const v = (await tx.query(`select id from budget_version where project_id = $1 and status = 'Approved' order by version_no desc limit 1`, [projectId])).rows[0];
  if (v) return v.id as string;
  // Every project gets a baseline at creation; this only covers one made without (none should exist).
  const no = Number((await tx.query('select coalesce(max(version_no), 0) as n from budget_version where project_id = $1', [projectId])).rows[0].n) + 1;
  return (await tx.query(
    `insert into budget_version (firm_id, project_id, version_no, kind, created_by) values ($1,$2,$3,$4,$5) returning id`,
    [firmId, projectId, no, no === 1 ? 'baseline' : 'revision', actor.id],
  )).rows[0].id as string;
}
/** Sets (or with null removes) a phase's hours budget the way POST /projects stores it: one budget_line on the approved version. */
async function setPhaseBudget(tx: Tx, firmId: string, actor: Actor, projectId: string, phaseId: string, value: number | null) {
  const bv = await currentBudgetVersion(tx, firmId, actor, projectId);
  if (value == null) {
    await tx.query('delete from budget_line where budget_version_id = $1 and phase_id = $2', [bv, phaseId]);
    return;
  }
  const r = await tx.query('update budget_line set hours = $3, updated_by = $4, updated_at = now() where budget_version_id = $1 and phase_id = $2', [bv, phaseId, value, actor.id]);
  if (!r.rowCount) await tx.query(`insert into budget_line (firm_id, budget_version_id, phase_id, hours, created_by) values ($1,$2,$3,$4,$5)`, [firmId, bv, phaseId, value, actor.id]);
}

/** Per-phase setup fields on POST /projects: dates (both or neither, start <= end), an hours budget and an owner. */
async function phaseSetup(tx: Tx, ph: any, i: number) {
  const s = ph ?? {};
  const start = unset(s.start_date) ? null : isoDate(s.start_date, `phases[${i}].start_date`);
  const end = unset(s.end_date) ? null : isoDate(s.end_date, `phases[${i}].end_date`);
  if ((start == null) !== (end == null)) throw bad(`phases[${i}].${start == null ? 'start_date' : 'end_date'}`, 'required', 'Give a phase both a start and an end date, or neither.');
  if (start && end && start > end) throw bad(`phases[${i}].start_date`, 'order', 'The start date must be on or before the end date.');
  const budget = unset(s.budget_hours) ? null : hoursAmount(s.budget_hours, `phases[${i}].budget_hours`, 'A phase hours budget');
  const owner = unset(s.owner_id) ? null : (await assertActivePerson(tx, s.owner_id, `phases[${i}].owner_id`), s.owner_id as string);
  return { start, end, budget, owner };
}

const STATUS_TARGETS = ['Active', 'On hold', 'Delivery complete', 'Archived'];
/** What the team is told when a project changes status. */
function statusText(actor: Actor, p: any, from: string, to: string, reason: string | null) {
  const label = `${p.code} ${p.name}`;
  if (to === 'On hold') return `${actor.name} put ${label} on hold: ${reason}`;
  if (to === 'Archived') return `${actor.name} archived ${label}.`;
  if (to === 'Delivery complete') return `${actor.name} marked ${label} delivery complete.`;
  const verb = from === 'Archived' ? 'restored' : from === 'On hold' ? 'resumed' : from === 'Delivery complete' ? 'reopened' : 'activated';
  return `${actor.name} ${verb} ${label}.`;
}

/**
 * Phase fees for a fixed fee. Each is a number of at least zero. A fixed fee needs the contracted fee (above zero) and
 * a fee for every phase (a single phase takes the whole fee when none is given), adding up to the contracted fee in
 * paise, so a fixed-fee project can always be authorized and billed. Returns the contracted amount to store.
 */
function feeAllocations(body: any): string | number | null {
  const contracted = body.contracted_amount == null || body.contracted_amount === '' ? null : Number(body.contracted_amount);
  if (contracted != null && !(Number.isFinite(contracted) && contracted >= 0)) throw bad('contracted_amount', 'range', 'The contracted fee must be zero or more.');
  // Within the money column and at most two decimals, so a huge or fractional-paise amount is a 400, not a database error.
  if (contracted != null) moneyAmount(contracted, 'contracted_amount', 'The contracted fee');
  const fees = (body.phases as any[]).map((ph) => ph?.fee);
  fees.forEach((f, i) => {
    if (f != null && !(typeof f === 'number' || (typeof f === 'string' && f.trim() !== ''))) throw bad(`phases[${i}].fee`, 'number', 'A phase fee must be a number.');
    if (f != null && !(Number.isFinite(Number(f)) && Number(f) >= 0)) throw bad(`phases[${i}].fee`, 'range', 'A phase fee must be zero or more.');
    if (f != null) moneyAmount(f, `phases[${i}].fee`, 'A phase fee');
  });
  if (FIXED.includes(body.billing_method)) {
    if (contracted == null) throw bad('contracted_amount', 'required', 'A fixed fee needs the contracted fee.');
    if (!(contracted > 0)) throw bad('contracted_amount', 'range', 'A fixed fee must be above zero.');
    if (fees.length === 1 && fees[0] == null) { body.phases[0].fee = contracted; fees[0] = contracted; }
    const gap = fees.findIndex((f) => f == null);
    if (gap >= 0) throw bad(`phases[${gap}].fee`, 'required', 'A fixed fee needs a fee for every phase.');
  }
  const given = fees.filter((f) => f != null);
  if (!given.length) return contracted;
  if (!FIXED.includes(body.billing_method) && given.some((f) => Number(f) > 0)) throw bad('phases', 'fee_not_fixed', 'Phase fees apply to a fixed fee only.');
  const sum = given.reduce((s, f) => s + toPaise(Number(f)), 0);
  if (contracted == null) return FIXED.includes(body.billing_method) ? fromPaise(sum) : null;
  if (FIXED.includes(body.billing_method) && sum !== toPaise(contracted)) {
    throw new ApiError(400, 'VALIDATION', `The phase fees add up to ${fromPaise(sum)}, not the contracted fee of ${fromPaise(toPaise(contracted))}.`, [{ field: 'phases', code: 'fee_sum' }]);
  }
  return contracted;
}

/** Percent of construction cost: above 0, at most 100, at most four decimals (numeric(7,4)). */
function feePercent(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0 || n > 100) throw bad('fee_percent', 'range', 'The fee percent is above 0 and at most 100.');
  if (Math.abs(n * 10_000 - Math.round(n * 10_000)) > 1e-6) throw bad('fee_percent', 'precision', 'The fee percent can have at most four decimals.');
  return n;
}

/** The team from the wizard: [{ person_id, role }], role defaulting to contributor. */
function membersOf(body: any): { person_id: string; role: MemberRole }[] {
  if (body.members == null) return [];
  if (!Array.isArray(body.members)) throw bad('members', 'array', 'The team must be a list of people.');
  const seen = new Set<string>();
  const out: { person_id: string; role: MemberRole }[] = [];
  body.members.forEach((m: any, i: number) => {
    const role = m?.role ?? 'contributor';
    if (!m || typeof m.person_id !== 'string') throw bad(`members[${i}].person_id`, 'required', 'Each team member needs a person.');
    if (!MEMBER_ROLES.includes(role)) throw bad(`members[${i}].role`, 'enum', `A team role is one of ${MEMBER_ROLES.join(', ')}.`);
    if (seen.has(m.person_id)) return;
    seen.add(m.person_id);
    out.push({ person_id: m.person_id, role });
  });
  return out;
}

/**
 * The creating principal, else the firm's first active principal (so a PM's own time has someone to go to). Never the
 * PM: their own time must go to someone else. With no other principal it is null and approval routing falls back.
 */
export async function defaultPrincipal(tx: Tx, actor: Actor, pmId: string): Promise<string | null> {
  if (actor.sets.includes('principal') && actor.id !== pmId) return actor.id;
  const r = (await tx.query(
    `select g.person_id from permission_grant g join permission_set s on s.id = g.permission_set_id join person p on p.id = g.person_id
     where s.key = 'principal' and p.login_state = 'Enabled' and p.employment_state = 'Active' and p.id <> $1 order by p.ref_code limit 1`, [pmId],
  )).rows[0];
  return r?.person_id ?? null;
}

/** True when the person holds any of these permission sets. */
async function holdsSet(tx: Tx, personId: string, keys: string[]) {
  return !!(await tx.query(
    `select 1 from permission_grant g join permission_set s on s.id = g.permission_set_id where g.person_id = $1 and s.key = any($2::text[])`, [personId, keys],
  )).rowCount;
}

/** Active people who can sign in, with their permission sets and the project roles they may hold. */
async function projectCandidates(tx: Tx) {
  const rows = (await tx.query(
    `select p.id, p.ref_code, p.name, p.job_title, p.manager_id, p.employment_state, p.login_state,
       coalesce(array_agg(distinct s.key) filter (where s.key is not null), '{}') as sets
     from person p left join permission_grant g on g.person_id = p.id and g.permission_set_id is not null left join permission_set s on s.id = g.permission_set_id
     where p.employment_state = 'Active' and p.login_state <> 'Revoked' group by p.id order by p.ref_code`,
  )).rows;
  return rows.map((r) => {
    const sets = r.sets as string[];
    return { ...r, sets, can_be_pm: sets.includes('pm') || sets.includes('principal'), can_be_principal: sets.includes('principal') };
  });
}

/** A project's fixed-percent fee component with each phase's allocation, its authorized level and what is billed on it. */
async function feeState(tx: Tx, projectId: string) {
  const c = (await tx.query(
    `select id, contracted_amount from fee_component where project_id = $1 and billing_method = 'fixed_percent' order by created_at limit 1 for update`, [projectId],
  )).rows[0];
  if (!c) return null;
  const phases = (await tx.query(
    `select ph.id as phase_id, ph.name, a.id as allocation_id, coalesce(a.amount, 0) as amount,
       coalesce((select max(f.cumulative_percent) from fee_authorization f where f.phase_fee_allocation_id = a.id), 0) as pct,
       ph.opening_billed + coalesce((select sum(l.current_claim) from billing_line l join billing_draft d on d.id = l.billing_draft_id
         where l.phase_id = ph.id and l.fee_component_id = $2 and d.approval_state <> 'Rejected'), 0) as billed
     from phase ph left join phase_fee_allocation a on a.phase_id = ph.id and a.fee_component_id = $2 where ph.project_id = $1 order by ph.sort_order`, [projectId, c.id],
  )).rows;
  return { component: c, phases };
}

export function projectRoutes(api: Api) {
  const { get, post, put } = api;
  setupRoutes(api);
  memberRoutes(api);
  openingRoutes(api);
  get('/projects', async ({ tx, actor, req }) => {
    const v = visibleProjects(actor);
    const rows = (await tx.query(
      `select p.*, c.name as client_name, pm.ref_code as pm_ref, pm.name as pm_name from project p join client c on c.id = p.client_id join person pm on pm.id = p.pm_id
       where ($1::uuid[] is null or p.id = any($1)) order by p.code`, [v === 'all' ? null : v],
    )).rows;
    // One transaction client: run the queries one after another (pg does not queue overlapping calls safely).
    const out: Awaited<ReturnType<typeof projectView>>[] = [];
    for (const p of rows) out.push(await projectView(tx, p, actor));
    return list(req, out);
  });

  get('/projects/:code', async ({ tx, actor, params }) => {
    const p = await findProject(tx, params.code);
    assertProjectVisible(actor, p.id);
    return projectView(tx, p, actor);
  });

  // The wizard's PM and principal pickers: pm_id needs the pm or principal set, principal_id the principal set.
  get('/project-candidates', async ({ tx, actor, req }) => {
    authorize(actor, 'projects.create');
    return list(req, await projectCandidates(tx));
  });

  /**
   * Sets a fixed fee: the contracted amount and every phase's fee, adding up to it. A phase cannot go below what is
   * already authorized or billed on it (422). This is how a project created without fees becomes billable.
   */
  put('/projects/:code/fees', async ({ tx, actor, firmId, params, body }) => {
    const p = await findProject(tx, params.code);
    if (!can(actor, 'projects.create')) authorize(actor, 'changes.manage', { projectId: p.id });
    required(body, ['contracted_amount', 'phases']);
    const contracted = toPaise(moneyAmount(body.contracted_amount, 'contracted_amount', 'The contracted fee', { positive: true }));
    if (!Array.isArray(body.phases) || !body.phases.length) throw bad('phases', 'array', 'Give a fee for every phase.');
    const fees = new Map<string, number>();
    body.phases.forEach((ph: any, i: number) => {
      if (!ph || !isUuid(ph.phase_id)) throw bad(`phases[${i}].phase_id`, 'unknown', 'Choose a phase of this project.');
      if (ph.fee == null || !(typeof ph.fee === 'number' || (typeof ph.fee === 'string' && ph.fee.trim() !== ''))) throw bad(`phases[${i}].fee`, 'number', 'A phase fee must be a number.');
      if (!(Number(ph.fee) >= 0)) throw bad(`phases[${i}].fee`, 'range', 'A phase fee must be zero or more.');
      if (fees.has(ph.phase_id)) throw bad(`phases[${i}].phase_id`, 'duplicate', 'Each phase appears once.');
      fees.set(ph.phase_id, toPaise(moneyAmount(ph.fee, `phases[${i}].fee`, 'A phase fee')));
    });
    const state = await feeState(tx, p.id);
    if (!state) throw ruleError('F13', `${p.code} has no fixed fee. Fees by phase apply to a fixed fee only.`);
    if ([...fees.keys()].some((id) => !state.phases.some((x) => x.phase_id === id))) throw bad('phases', 'unknown', 'Choose phases of this project.');
    const missing = state.phases.find((x) => !fees.has(x.phase_id));
    if (missing) throw bad('phases', 'missing', `Give a fee for every phase, including ${missing.name}.`);
    const sum = [...fees.values()].reduce((s, v) => s + v, 0);
    if (sum !== contracted) {
      throw new ApiError(400, 'VALIDATION', `The phase fees add up to ${fromPaise(sum)}, not the contracted fee of ${fromPaise(contracted)}.`, [{ field: 'phases', code: 'fee_sum' }]);
    }
    const below: { field: string; code: string; phase_id: string; minimum: string }[] = [];
    for (const x of state.phases) {
      const floor = Math.max(fixedFeeClaim(toPaise(x.amount), x.pct, 0).entitlement, toPaise(x.billed));
      if (fees.get(x.phase_id)! < floor) below.push({ field: 'phases', code: 'below_authorized', phase_id: x.phase_id, minimum: fromPaise(floor) });
    }
    if (below.length) {
      const first = state.phases.find((x) => x.phase_id === below[0]!.phase_id)!;
      throw ruleError('F13', `${first.name} has ${below[0]!.minimum} authorized or billed already. Its fee cannot go below that.`, below);
    }
    const previous = { contracted_amount: state.component.contracted_amount, phases: state.phases.map((x) => ({ phase_id: x.phase_id, fee: x.amount })) };
    await tx.query('update fee_component set contracted_amount = $2, updated_by = $3, updated_at = now() where id = $1', [state.component.id, fromPaise(contracted), actor.id]);
    for (const x of state.phases) {
      const fee = fromPaise(fees.get(x.phase_id)!);
      if (x.allocation_id) await tx.query('update phase_fee_allocation set amount = $2, updated_by = $3, updated_at = now() where id = $1', [x.allocation_id, fee, actor.id]);
      else await tx.query('insert into phase_fee_allocation (firm_id, phase_id, fee_component_id, amount, created_by) values ($1,$2,$3,$4,$5)', [firmId, x.phase_id, state.component.id, fee, actor.id]);
    }
    const next = { contracted_amount: fromPaise(contracted), phases: state.phases.map((x) => ({ phase_id: x.phase_id, fee: fromPaise(fees.get(x.phase_id)!) })) };
    const audit_event_id = await audit(tx, actor, firmId, { recordType: 'fee_component', recordId: state.component.id, action: 'set_fees', previous, next });
    return { contracted_amount: money(next.contracted_amount), phases: next.phases.map((x) => ({ phase_id: x.phase_id, fee: money(x.fee) })), audit_event_id };
  });

  get('/clients', async ({ tx, actor, req }) => {
    authorize(actor, 'projects.create');
    // GSTIN and state too, so the create wizard shows an existing client's stored values before anyone changes them.
    return list(req, (await tx.query('select id, name, gstin, state from client order by name')).rows);
  });

  // Creates a project with its first contract version, fee component, phases and PM membership in one transaction.
  post('/projects', async ({ tx, actor, firmId, body }) => {
    authorize(actor, 'projects.create');
    required(body, ['code', 'name', 'client_id', 'pm_id', 'billing_method', 'phases']);
    if (!Array.isArray(body.phases) || !body.phases.length) throw ruleError('F06', 'A project needs at least one phase.');
    if (body.billing_method === 'hourly_nte' && body.cap_amount == null) throw ruleError('F07', 'An hourly NTE component needs a cap.');
    if (!BILLING_METHODS.includes(body.billing_method)) throw new ApiError(400, 'VALIDATION', 'Choose a fee basis.', [{ field: 'billing_method', code: 'enum' }]);
    if (body.cap_amount != null) moneyAmount(body.cap_amount, 'cap_amount', 'The cap', { positive: true });
    if (body.fee_percent != null) feePercent(body.fee_percent);
    const contracted = feeAllocations(body);
    const members = membersOf(body);
    if (!isUuid(body.client_id) || !(await tx.query('select 1 from client where id = $1', [body.client_id])).rowCount) throw bad('client_id', 'unknown', 'Choose a client from this studio.');
    await assertPeopleExist(tx, [body.pm_id], 'pm_id');
    if (!(await holdsSet(tx, body.pm_id, ['pm', 'principal']))) throw bad('pm_id', 'not_eligible', 'The project manager must be a PM or a principal.');
    if (body.principal_id != null) {
      await assertPeopleExist(tx, [body.principal_id], 'principal_id');
      if (!(await holdsSet(tx, body.principal_id, ['principal']))) throw bad('principal_id', 'not_eligible', 'The project principal must be a principal.');
    }
    const principalId = body.principal_id ?? await defaultPrincipal(tx, actor, body.pm_id);
    await assertPeopleExist(tx, members.map((m) => m.person_id), 'members');
    // Every phase's dates, hours budget and owner are checked before anything is written.
    const setups: Awaited<ReturnType<typeof phaseSetup>>[] = [];
    for (const [i, ph] of (body.phases as any[]).entries()) setups.push(await phaseSetup(tx, ph, i));
    const dup = await tx.query('select id from project where code = $1', [body.code]);
    if (dup.rowCount) throw conflict('DUPLICATE_CODE', `Project ${body.code} already exists.`, { conflicting_id: dup.rows[0].id });
    const p = (await tx.query(
      `insert into project (firm_id, code, name, client_id, pm_id, principal_id, contract_summary, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
      [firmId, body.code, body.name, body.client_id, body.pm_id, principalId, body.contract_summary ?? null, actor.id],
    )).rows[0];
    await tx.query(`insert into project_membership (firm_id, project_id, person_id, project_role, created_by) values ($1,$2,$3,'pm',$4)`, [firmId, p.id, body.pm_id, actor.id]);
    // The team picked in the wizard, so staff can see the project and log time on it from day one.
    for (const m of members.filter((x) => x.person_id !== body.pm_id)) {
      await tx.query(`insert into project_membership (firm_id, project_id, person_id, project_role, created_by) values ($1,$2,$3,$4,$5)`, [firmId, p.id, m.person_id, m.role, actor.id]);
    }
    const cv = (await tx.query(`insert into contract_version (firm_id, project_id, version_no, effective_from, created_by) values ($1,$2,1,current_date,$3) returning id`, [firmId, p.id, actor.id])).rows[0];
    const fc = (await tx.query(
      `insert into fee_component (firm_id, contract_version_id, project_id, key, name, billing_method, contracted_amount, fee_percent, cap_amount, created_by)
       values ($1,$2,$3,'main',$4,$5,$6,$7,$8,$9) returning id`,
      [firmId, cv.id, p.id, body.fee_name ?? 'Design services', body.billing_method, contracted, body.fee_percent ?? null, body.cap_amount ?? null, actor.id],
    )).rows[0];
    const bv = (await tx.query(`insert into budget_version (firm_id, project_id, version_no, kind, created_by) values ($1,$2,1,'baseline',$3) returning id`, [firmId, p.id, actor.id])).rows[0];
    let order = 0;
    for (const [i, ph] of (body.phases as any[]).entries()) {
      required(ph, ['code', 'name']);
      const set = setups[i]!;
      const row = (await tx.query(
        `insert into phase (firm_id, project_id, code, name, start_date, end_date, owner_id, sort_order, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
        [firmId, p.id, ph.code, ph.name, set.start, set.end, set.owner, order++, actor.id],
      )).rows[0];
      await tx.query(`insert into phase_fee_allocation (firm_id, phase_id, fee_component_id, amount, created_by) values ($1,$2,$3,$4,$5)`, [firmId, row.id, fc.id, ph.fee ?? 0, actor.id]);
      if (set.budget != null) await tx.query(`insert into budget_line (firm_id, budget_version_id, phase_id, hours, created_by) values ($1,$2,$3,$4,$5)`, [firmId, bv.id, row.id, set.budget, actor.id]);
    }
    const audit_event_id = await audit(tx, actor, firmId, { recordType: 'project', recordId: p.id, action: 'create', next: { code: body.code, name: body.name, principal_id: principalId, members: members.length } });
    // Optional site, area and client details from the wizard (a 400 here rolls the whole project back).
    if (body.details != null) await applyProjectDetails(tx, actor, firmId, p.id, body.details);
    return { id: p.id, code: body.code, principal_id: principalId, audit_event_id };
  });

  /**
   * R8: delivery progress is entered by a PM. Logging hours never touches it. A new progress figure keeps the phase
   * status in step: 100 completes a phase that is not Cancelled, above 0 starts a Not started one, and below 100
   * reopens a Complete one (In progress). Saving the same figure again (say with a new ETC) leaves the status alone.
   * The figure is rounded to two decimals (the column's scale) before it is compared or stored, so 99.996 is 100.
   * An archived project must be restored first (409), as for PUT /phases/:id.
   */
  put('/phases/:id/progress', async ({ tx, actor, firmId, params, body }) => {
    const id = uuidParam(params.id, 'Phase');
    const found = (await tx.query('select project_id from phase where id = $1', [id])).rows[0];
    if (!found) throw notFound('Phase');
    authorize(actor, 'projects.plan', { projectId: found.project_id });
    // Project first, then the phase: the same lock order as PUT /phases/:id and PUT /phases/:id/dates.
    const project = (await tx.query('select status from project where id = $1 for update', [found.project_id])).rows[0];
    if (project.status === 'Archived') throw conflict('PROJECT_CLOSED', 'Restore the project before changing it.');
    const ph = (await tx.query('select id, project_id, delivery_progress_pct, etc_hours, status from phase where id = $1 for update', [id])).rows[0];
    const raw = body.delivery_progress_pct ?? ph.delivery_progress_pct;
    const etc = body.etc_hours == null ? ph.etc_hours : hoursAmount(body.etc_hours, 'etc_hours', 'ETC');
    const rawN = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
    if (!Number.isFinite(rawN) || rawN < 0 || rawN > 100) throw new ApiError(400, 'VALIDATION', 'Delivery progress must be 0 to 100.', [{ field: 'delivery_progress_pct', code: 'range' }]);
    const pctN = Math.round(rawN * 100) / 100;
    // Without a new figure the stored one passes through as it is.
    const pct = body.delivery_progress_pct == null ? ph.delivery_progress_pct : pctN;
    let status = ph.status as string;
    if (body.delivery_progress_pct != null && pctN !== Number(ph.delivery_progress_pct)) {
      if (pctN === 100 && status !== 'Cancelled') status = 'Complete';
      else if (status === 'Complete' && pctN < 100) status = 'In progress';
      else if (status === 'Not started' && pctN > 0) status = 'In progress';
    }
    const changed = status !== ph.status;
    if (changed) {
      try { transition('phaseStatus', ph.status, status); } catch (e) { rethrowTransition(e); }
    }
    await tx.query('update phase set delivery_progress_pct = $2, etc_hours = $3, status = $5, updated_by = $4, updated_at = now() where id = $1', [id, pct, etc, actor.id, status]);
    const audit_event_id = await audit(tx, actor, firmId, {
      recordType: 'phase', recordId: id, action: 'update_progress',
      previous: { delivery_progress_pct: ph.delivery_progress_pct, etc_hours: ph.etc_hours, ...(changed ? { status: ph.status } : {}) },
      next: { delivery_progress_pct: pct, etc_hours: etc, ...(changed ? { status } : {}) },
    });
    return { ok: true, audit_event_id };
  });

  /**
   * Project status. Archiving, or restoring from Archived, needs projects.create firm-wide; every other move needs
   * projects.plan for the project. On hold and Archived need a reason; On hold keeps it as hold_reason, and any other
   * status clears hold_reason. The PM and the team (never the actor) are told once each.
   */
  put('/projects/:code/status', async ({ tx, actor, firmId, params, body }) => {
    const p = await findProject(tx, params.code);
    // A release takes the publish lock; take it before the project row, in the order a publish does, so the two cannot deadlock.
    if (body.release_bookings === true) await tx.query(`select pg_advisory_xact_lock(hashtext('plan_publish:' || $1))`, [firmId]);
    const cur = (await tx.query('select status, hold_reason from project where id = $1 for update', [p.id])).rows[0];
    const to = body.status;
    if (typeof to !== 'string' || !STATUS_TARGETS.includes(to)) throw bad('status', 'enum', `A project status is one of ${STATUS_TARGETS.join(', ')}.`);
    if (to === 'Archived' || cur.status === 'Archived') authorize(actor, 'projects.create');
    else authorize(actor, 'projects.plan', { projectId: p.id });
    const reason = reasonOf(body.reason, to === 'On hold' || to === 'Archived', to === 'On hold' ? 'for the hold' : to === 'Archived' ? 'for archiving' : 'for the change');
    try { transition('projectStatus', cur.status, to); } catch (e) { rethrowTransition(e); }
    // release_bookings (On hold and Archived only): remove the project's bookings from the studio's next Monday on.
    // Removing allocations is planning, so it also needs projects.plan for the project.
    if (body.release_bookings != null && typeof body.release_bookings !== 'boolean') throw bad('release_bookings', 'boolean', 'release_bookings must be true or false.');
    const release = body.release_bookings === true;
    if (release && to !== 'On hold' && to !== 'Archived') throw bad('release_bookings', 'not_applicable', 'Future bookings are released only when a project goes on hold or is archived.');
    if (release) authorize(actor, 'projects.plan', { projectId: p.id });
    const hold = to === 'On hold' ? reason : null;
    await tx.query('update project set status = $2, hold_reason = $3, updated_by = $4, updated_at = now() where id = $1', [p.id, to, hold, actor.id]);
    const audit_event_id = await audit(tx, actor, firmId, {
      recordType: 'project', recordId: p.id, action: 'change_status',
      previous: { status: cur.status, hold_reason: cur.hold_reason }, next: { status: to, hold_reason: hold }, reason: reason ?? undefined,
    });
    const released: Released | null = release ? await releaseFutureBookings(tx, actor, firmId, p, reason) : null;
    const team = new Set<string>([p.pm_id, ...(await tx.query('select person_id from project_membership where project_id = $1', [p.id])).rows.map((r) => r.person_id as string)]);
    // People whose published schedule lost hours hear about it in the same message: one notification each.
    for (const person of released?.published_by_person.keys() ?? []) team.add(person);
    team.delete(actor.id);
    const text = statusText(actor, p, cur.status, to, reason);
    for (const person of team) {
      const lost = released?.published_by_person.get(person);
      await notify(tx, firmId, person, 'project_status_changed', lost ? `${/[.!?]$/.test(text) ? text : `${text}.`} ${releaseLine(released!.from_week, lost)}` : text, { type: 'project', id: p.id });
    }
    if (!released) return { status: to, hold_reason: hold, audit_event_id };
    return {
      status: to, hold_reason: hold, audit_event_id,
      released: {
        from_week: released.from_week, hours: hours(released.hours), allocations: released.allocations, people: released.people.length,
        plan_revision_no: released.plan_revision?.revision_no ?? null, audit_event_id: released.audit_event_id,
      },
    };
  });

  /**
   * Edits a phase after creation, any subset of: status (phaseStatus machine; Complete also sets delivery to 100),
   * owner_id (an active person, or null), budget_hours (the phase's line on the current approved budget version, null
   * removes it) and name. Same gate as PUT /phases/:id/dates. An archived project must be restored first (409).
   * One audit row lists only what changed. Returns the phase as GET /projects/:code shows it.
   */
  put('/phases/:id', async ({ tx, actor, firmId, params, body }) => {
    const id = uuidParam(params.id, 'Phase');
    const found = (await tx.query('select project_id from phase where id = $1', [id])).rows[0];
    if (!found) throw notFound('Phase');
    assertProjectVisible(actor, found.project_id);
    authorize(actor, 'projects.plan', { projectId: found.project_id });
    // Project first, then the phase: the same lock order as PUT /phases/:id/dates, so the two never deadlock.
    const project = (await tx.query('select status from project where id = $1 for update', [found.project_id])).rows[0];
    if (project.status === 'Archived') throw conflict('PROJECT_CLOSED', 'Restore the project before changing it.');
    const ph = (await tx.query('select id, project_id, name, status, owner_id, delivery_progress_pct from phase where id = $1 for update', [id])).rows[0];

    let status: string | null = null;
    if (body.status !== undefined) {
      if (typeof body.status !== 'string' || !(PHASE_STATUSES as readonly string[]).includes(body.status)) throw bad('status', 'enum', `A phase status is one of ${PHASE_STATUSES.join(', ')}.`);
      try { status = transition('phaseStatus', ph.status, body.status); } catch (e) { rethrowTransition(e); }
    }
    let owner: string | null | undefined;
    if (body.owner_id !== undefined) {
      owner = unset(body.owner_id) ? null : (body.owner_id as string);
      if (owner != null) await assertActivePerson(tx, owner, 'owner_id');
    }
    const budget = body.budget_hours === undefined ? undefined : unset(body.budget_hours) ? null : hoursAmount(body.budget_hours, 'budget_hours', 'The hours budget');
    let name: string | undefined;
    if (body.name !== undefined) {
      if (typeof body.name !== 'string' || !body.name.trim()) throw bad('name', 'required', 'A phase needs a name.');
      const trimmed = (body.name as string).trim();
      if (trimmed.length > 120) throw bad('name', 'length', 'A phase name is at most 120 characters.');
      name = trimmed;
    }
    const reason = reasonOf(body.reason, false, 'for the change');

    const previous: Record<string, unknown> = {};
    const next: Record<string, unknown> = {};
    const change = (field: string, from: unknown, to: unknown) => { previous[field] = from; next[field] = to; };
    if (status) {
      change('status', ph.status, status);
      if (status === 'Complete' && Number(ph.delivery_progress_pct) !== 100) change('delivery_progress_pct', Number(ph.delivery_progress_pct), 100);
      await tx.query(`update phase set status = $2, delivery_progress_pct = case when $2 = 'Complete' then 100 else delivery_progress_pct end, updated_by = $3, updated_at = now() where id = $1`, [id, status, actor.id]);
    }
    if (owner !== undefined && owner !== ph.owner_id) {
      change('owner_id', ph.owner_id, owner);
      await tx.query('update phase set owner_id = $2, updated_by = $3, updated_at = now() where id = $1', [id, owner, actor.id]);
    }
    if (name !== undefined && name !== ph.name) {
      change('name', ph.name, name);
      await tx.query('update phase set name = $2, updated_by = $3, updated_at = now() where id = $1', [id, name, actor.id]);
    }
    if (budget !== undefined) {
      const before = phaseView((await phasesOf(tx, ph.project_id)).find((x) => x.id === id)).budget_hours;
      const after = budget == null ? null : hours(budget);
      if (before !== after) {
        change('budget_hours', before, after);
        await setPhaseBudget(tx, firmId, actor, ph.project_id, id, budget);
      }
    }
    if (Object.keys(next).length) await audit(tx, actor, firmId, { recordType: 'phase', recordId: id, action: 'update', previous, next, reason: reason ?? undefined });
    return phaseView((await phasesOf(tx, ph.project_id)).find((x) => x.id === id));
  });

  get('/projects/:code/time', async ({ tx, actor, params, req }) => {
    const p = await findProject(tx, params.code);
    if (!can(actor, 'time.approve', { projectId: p.id, read: true }) && !can(actor, 'reports.project', { projectId: p.id })) authorize(actor, 'reports.project', { projectId: p.id });
    const rows = (await tx.query(
      `select te.person_id, pe.ref_code, pe.name as person, ph.id as phase_id, ph.name as phase,
         coalesce(sum(te.duration_hours) filter (where te.approval_state = 'Draft'),0) as draft,
         coalesce(sum(te.duration_hours) filter (where te.approval_state = 'Submitted'),0) as submitted,
         coalesce(sum(te.duration_hours) filter (where te.approval_state = 'Returned'),0) as returned,
         coalesce(sum(te.duration_hours) filter (where te.approval_state = 'Approved'),0) as approved,
         max(te.return_reason) filter (where te.approval_state = 'Returned') as return_reason
       from time_entry te join person pe on pe.id = te.person_id join phase ph on ph.id = te.phase_id
       where te.project_id = $1 group by te.person_id, pe.ref_code, pe.name, ph.id, ph.name order by pe.ref_code, ph.name`, [p.id],
    )).rows;
    return list(req, rows.map((r) => ({
      person: { id: r.person_id, ref_code: r.ref_code, name: r.person }, phase: { id: r.phase_id, name: r.phase },
      draft: hours(r.draft), submitted: hours(r.submitted), returned: hours(r.returned), approved: hours(r.approved), return_reason: r.return_reason,
    })));
  });
}
