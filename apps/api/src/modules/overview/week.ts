import { addDays, weekStart } from '@ams/domain';
import { authorize, can, visibleProjects } from '../../auth/authorize';
import { isoDate } from '../../http/validation';
import type { Actor } from '../../auth/actor';
import type { Tx } from '../../db/pool';
import type { Api } from '../../http/api';
import { localDate } from '../time/time.routes';
import { availableHours, dailyAvailability, loadAllocations, round2, weekLoad, weeklyAvailability } from '../planning/availability';

/**
 * GET /overview/week: "This week", the Monday view at the top of the studio Overview, and the body of the weekly digest
 * email (npm run digest:send). One list per question a principal asks on Monday morning:
 *
 *   phases_overdue      phases past their end date, not Complete or Cancelled, on any project except one On hold for
 *                       more than HOLD_DAYS days (that one is in projects_on_hold instead; a shorter hold is listed
 *                       here, marked "project On hold"; a phase still open on a Delivery complete project counts)
 *   phases_ending       phases ending from today to six days ahead (the next 7 days), same filters
 *   tasks_overdue       open tasks past their due date, same projects
 *   approvals_waiting   approvals waiting for the viewer's own decision (their queue, as GET /approvals)
 *   missing_timesheets  people with working hours last week whose timesheet for it is not submitted (or was returned
 *                       and not submitted again)
 *   over_capacity       people whose confirmed bookings exceed their available hours this week or next (the planning
 *                       definition and the draft plan, as the workload grid; Archived projects' bookings left out)
 *   projects_on_hold    projects On hold for more than HOLD_DAYS days, with the reason
 *
 * Scope follows GET /overview: budgets.hours.view firm-wide (principal, operations, finance) sees every project and
 * every active person; scoped (a PM) sees the projects they lead and the people on them; staff are refused.
 * No money appears anywhere in it. Every date is the studio's (firm.timezone).
 */

export const HOLD_DAYS = 30;
export const ENDING_DAYS = 7;

export type WeekSectionKey = 'phases_overdue' | 'phases_ending' | 'tasks_overdue' | 'approvals_waiting' | 'missing_timesheets' | 'over_capacity' | 'projects_on_hold';
export const WEEK_SECTIONS: { key: WeekSectionKey; title: string }[] = [
  { key: 'phases_overdue', title: 'Phases past their end date' },
  { key: 'phases_ending', title: `Phases ending in the next ${ENDING_DAYS} days` },
  { key: 'tasks_overdue', title: 'Overdue tasks' },
  { key: 'approvals_waiting', title: 'Waiting for your approval' },
  { key: 'missing_timesheets', title: 'Timesheets not submitted for last week' },
  { key: 'over_capacity', title: 'Booked over capacity' },
  { key: 'projects_on_hold', title: `On hold for more than ${HOLD_DAYS} days` },
];

type Ref = { id: string; code: string; name: string };
type PersonRef = { id: string; ref_code: string; name: string };
export type WeekItem = {
  id: string; title: string; detail: string;
  /** The screen that deals with it, or null when the viewer has none. */
  link: string | null;
  /** The date the item is about (end date, due date, week, since), YYYY-MM-DD. */
  date: string | null;
  /** Days late, days left, days waiting or days on hold, depending on the section. */
  days: number | null;
  project?: Ref | null; person?: PersonRef | null;
};
export type WeekSection = { key: WeekSectionKey; title: string; items: WeekItem[] };
export type WeekDigest = {
  as_of: string; timezone: string; scope: 'firm' | 'projects';
  week: { from: string; to: string }; last_week: { from: string; to: string }; next_week: { from: string; to: string };
  sections: WeekSection[]; total: number;
};

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const utc = (iso: string) => { const [y, m, d] = iso.split('-').map(Number); return Date.UTC(y, m - 1, d); };
/** Whole days from `from` to `to` (both YYYY-MM-DD), never below zero. */
const daysBetween = (from: string, to: string) => Math.max(0, Math.round((utc(to) - utc(from)) / 86400000));
const dayName = (iso: string) => DAYS[new Date(utc(iso)).getUTCDay()];
export const shortDate = (iso: string) => { const [, m, d] = iso.split('-').map(Number); return `${d} ${MONTHS[m - 1]}`; };
const h = (n: number) => `${round2(n).toFixed(2).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')} h`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const dateIn = (tz: string, at: Date | string | null) => (at ? localDate(tz, new Date(at)) : null);

const TYPE_LABEL: Record<string, string> = {
  time: 'Timesheet', internal_time: 'Internal time', leave: 'Leave', expense: 'Expense', supplier_bill: 'Supplier bill', change: 'Change', billing_draft: 'Billing draft',
};

/** The same gate as GET /overview: budgets.hours.view firm-wide or scoped. Throws 403 otherwise. */
export function assertWeekReader(actor: Actor) {
  const level = actor.caps['budgets.hours.view'];
  if (level !== 'firm' && level !== 'scoped') authorize(actor, 'budgets.hours.view');
}
export const readsWeek = (actor: Actor) => ['firm', 'scoped'].includes(actor.caps['budgets.hours.view'] ?? '');

export async function studioTimezone(tx: Tx) {
  return ((await tx.query('select timezone from firm')).rows[0]?.timezone as string | undefined) || 'Asia/Kolkata';
}

/** The "This week" lists for this viewer on `today` (a date in the studio's calendar). The caller checks the gate. */
export async function weekDigest(tx: Tx, actor: Actor, today: string, tz: string): Promise<WeekDigest> {
  const firmWide = actor.caps['budgets.hours.view'] === 'firm';
  const visible = visibleProjects(actor);
  const projectFilter = firmWide ? (visible === 'all' ? null : visible) : actor.ledProjects.filter((id) => visible === 'all' || visible.includes(id));
  const projects = (await tx.query(
    `select p.id, p.code, p.name, p.status, p.hold_reason, p.updated_at,
       (select max(e.at) from audit_event e where e.record_type = 'project' and e.record_id = p.id::text and e.action = 'change_status' and e.new->>'status' = 'On hold') as held_at
     from project p where p.status <> 'Archived' and ($1::uuid[] is null or p.id = any($1)) order by p.code`,
    [projectFilter],
  )).rows;
  const scopeIds: string[] = projects.map((p) => p.id);
  const projectRef = new Map<string, Ref>(projects.map((p) => [p.id, { id: p.id, code: p.code, name: p.name }]));
  // Late and ending phases, and overdue tasks, come from every project except one On hold for more than HOLD_DAYS days,
  // which has its own list (and its work waits with it). A project held for less is still listed here, so nothing late
  // falls between the two lists; a phase still open on a Delivery complete project is a real loose end.
  const heldDays = new Map<string, number>(projects.filter((p) => p.status === 'On hold').map((p) => [p.id as string, daysBetween(dateIn(tz, p.held_at ?? p.updated_at) ?? today, today)]));
  const live = projects.filter((p) => p.status !== 'On hold' || heldDays.get(p.id)! <= HOLD_DAYS).map((p) => p.id as string);
  const projectPath = (code: string) => `/firm/projects/${encodeURIComponent(code)}`;

  const thisMonday = weekStart(today);
  const lastFrom = addDays(thisMonday, -7); const lastTo = addDays(lastFrom, 6);
  const nextMonday = addDays(thisMonday, 7);
  const sections = new Map<WeekSectionKey, WeekItem[]>(WEEK_SECTIONS.map((s) => [s.key, []]));
  const add = (key: WeekSectionKey, item: WeekItem) => sections.get(key)!.push(item);

  // ---- Phases: late, and ending within the next ENDING_DAYS days.
  const horizon = addDays(today, ENDING_DAYS - 1);
  const phases = live.length ? (await tx.query(
    `select ph.id, ph.project_id, ph.code, ph.name, ph.status, ph.end_date, ph.delivery_progress_pct, o.name as owner_name
     from phase ph left join person o on o.id = ph.owner_id
     where ph.project_id = any($1::uuid[]) and ph.end_date is not null and ph.end_date <= $2 and ph.status not in ('Complete', 'Cancelled')
     order by ph.end_date, ph.sort_order`, [live, horizon],
  )).rows : [];
  for (const ph of phases) {
    const project = projectRef.get(ph.project_id)!;
    const base = { project, person: null, link: `${projectPath(project.code)}/phases`, date: ph.end_date as string, title: `${project.code} ${ph.name}` };
    const owner = `${ph.owner_name ? ` · ${ph.owner_name}` : ''}${heldDays.has(ph.project_id) ? ' · project On hold' : ''}`;
    const progress = `${Math.round(Number(ph.delivery_progress_pct))}% delivered`;
    if (ph.end_date < today) {
      const late = daysBetween(ph.end_date, today);
      add('phases_overdue', { ...base, id: `phase-late:${ph.id}`, days: late, detail: `Ended ${shortDate(ph.end_date)}, ${plural(late, 'day')} late · ${ph.status} · ${progress}${owner}` });
    } else {
      const left = daysBetween(today, ph.end_date);
      const when = left === 0 ? 'today' : left === 1 ? 'tomorrow' : `${dayName(ph.end_date)} ${shortDate(ph.end_date)}`;
      add('phases_ending', { ...base, id: `phase-ending:${ph.id}`, days: left, detail: `Ends ${when} · ${ph.status} · ${progress}${owner}` });
    }
  }
  sections.get('phases_overdue')!.sort((a, b) => b.days! - a.days! || a.title.localeCompare(b.title));

  // ---- Tasks past their due date, not Done (projects On hold are paused, so their tasks wait too).
  const tasks = live.length ? (await tx.query(
    `select t.id, t.project_id, t.title, t.due_date, t.status, a.name as assignee from task t left join person a on a.id = t.assignee_id
     where t.project_id = any($1::uuid[]) and t.status <> 'Done' and t.due_date is not null and t.due_date < $2
     order by t.due_date, t.title`, [live, today],
  )).rows : [];
  for (const t of tasks) {
    const project = projectRef.get(t.project_id)!;
    const late = daysBetween(t.due_date, today);
    add('tasks_overdue', {
      id: `task:${t.id}`, title: t.title, project, person: null, date: t.due_date, days: late, link: `${projectPath(project.code)}/tasks`,
      detail: `${project.code} · due ${shortDate(t.due_date)}, ${plural(late, 'day')} late · ${t.assignee ?? 'Unassigned'} · ${t.status}`,
    });
  }

  // ---- Approvals waiting for the viewer's own decision.
  const waiting = (await tx.query(
    `select a.id, a.type, a.created_at, s.name as submitter, pr.code as project_code from approval_request a join person s on s.id = a.submitter_id
       left join project pr on pr.id = a.project_id
     where (a.approver_id = $1 or a.delegated_to_id = $1) and a.status = 'Pending' order by a.created_at`, [actor.id],
  )).rows;
  for (const r of waiting) {
    const since = dateIn(tz, r.created_at) ?? today;
    const age = daysBetween(since, today);
    add('approvals_waiting', {
      id: `approval:${r.id}`, title: `${r.submitter}: ${TYPE_LABEL[r.type] ?? r.type}`, project: null, person: null, date: since, days: age, link: '/firm/approvals',
      detail: `${r.project_code ?? 'No project'} · waiting ${age === 0 ? 'since today' : plural(age, 'day')}`,
    });
  }

  // ---- People in scope: every active person firm-wide, else the people on the viewer's projects.
  const people = (await tx.query(
    `select pe.id, pe.ref_code, pe.name, pe.created_at from person pe where pe.employment_state = 'Active' and pe.login_state <> 'Revoked'
       and ($1::boolean or exists (select 1 from project_membership m where m.person_id = pe.id and m.project_id = any($2::uuid[]))) order by pe.ref_code`,
    [firmWide, scopeIds],
  )).rows;
  const personIds: string[] = people.map((p) => p.id);
  const personLink = (ref: string) => (can(actor, 'people.view', { read: true }) ? `/firm/people/${encodeURIComponent(ref)}` : null);

  // ---- Last week's timesheets: not submitted (Open, or never started), or returned and not resubmitted, by someone who
  // had working hours that week.
  if (personIds.length) {
    const sheets = new Map<string, string>((await tx.query(
      'select person_id, status from timesheet where period_start = $1 and person_id = any($2::uuid[])', [lastFrom, personIds],
    )).rows.map((r) => [r.person_id as string, r.status as string]));
    const logged = new Map<string, number>((await tx.query(
      `select person_id, sum(duration_hours) as h from time_entry where person_id = any($1::uuid[]) and service_date between $2 and $3 and approval_state <> 'Amended' group by person_id`,
      [personIds, lastFrom, lastTo],
    )).rows.map((r) => [r.person_id as string, Number(r.h)]));
    const avail = await dailyAvailability(tx, personIds, lastFrom, lastTo);
    for (const p of people) {
      const joined = dateIn(tz, p.created_at);
      if (joined && joined > lastTo) continue;
      const status = sheets.get(p.id) ?? 'Open';
      const available = availableHours(avail.get(p.id) ?? []);
      if ((status !== 'Open' && status !== 'Returned') || available <= 0) continue;
      const hrs = logged.get(p.id) ?? 0;
      add('missing_timesheets', {
        id: `timesheet:${p.id}:${lastFrom}`, title: p.name, project: null, person: { id: p.id, ref_code: p.ref_code, name: p.name },
        date: lastFrom, days: null, link: personLink(p.ref_code),
        detail: `Week of ${shortDate(lastFrom)} ${status === 'Returned' ? 'returned, not resubmitted' : 'not submitted'} · ${hrs > 0 ? `${h(hrs)} logged` : 'nothing logged'} of ${h(available)} available`,
      });
    }

    // ---- Over capacity this week and next: confirmed bookings above available hours (the workload grid's conflict).
    const weeks = await weeklyAvailability(tx, personIds, today, 2);
    const allocs = (await loadAllocations(tx, 'draft', { fromWeek: thisMonday, toWeek: nextMonday, personIds })).filter((a) => a.project_status !== 'Archived');
    const mayWorkload = ['firm', 'view'].includes(actor.caps['capacity.manage'] ?? '');
    for (const p of people) {
      for (const w of weeks.get(p.id) ?? []) {
        const load = weekLoad(w.available, allocs.filter((a) => a.person_id === p.id && a.week_start === w.week_start));
        if (!load.conflict) continue;
        const which = w.week_start === thisMonday ? 'This week' : 'Next week';
        add('over_capacity', {
          id: `capacity:${p.id}:${w.week_start}`, title: p.name, project: null, person: { id: p.id, ref_code: p.ref_code, name: p.name },
          date: w.week_start, days: null, link: mayWorkload ? '/firm/workload' : personLink(p.ref_code),
          detail: `${which} (from ${shortDate(w.week_start)}): ${h(load.confirmed_allocations)} booked, ${h(w.available)} available, ${h(load.over_hours)} over`,
        });
      }
    }
    sections.get('over_capacity')!.sort((a, b) => a.date!.localeCompare(b.date!) || a.title.localeCompare(b.title));
  }

  // ---- Projects On hold for more than HOLD_DAYS days. "Since" is the latest move to On hold in the audit trail.
  for (const p of projects.filter((x) => x.status === 'On hold')) {
    const since = dateIn(tz, p.held_at ?? p.updated_at) ?? today;
    const days = daysBetween(since, today);
    if (days <= HOLD_DAYS) continue;
    add('projects_on_hold', {
      id: `hold:${p.id}`, title: `${p.code} ${p.name}`, project: projectRef.get(p.id)!, person: null, date: since, days, link: projectPath(p.code),
      detail: `On hold since ${shortDate(since)} (${plural(days, 'day')}) · ${p.hold_reason ? p.hold_reason : 'No reason recorded'}`,
    });
  }
  sections.get('projects_on_hold')!.sort((a, b) => b.days! - a.days!);

  const out = WEEK_SECTIONS.map((s) => ({ key: s.key, title: s.title, items: sections.get(s.key)! }));
  return {
    as_of: today, timezone: tz, scope: firmWide ? 'firm' : 'projects',
    week: { from: thisMonday, to: addDays(thisMonday, 6) }, last_week: { from: lastFrom, to: lastTo }, next_week: { from: nextMonday, to: addDays(nextMonday, 6) },
    sections: out, total: out.reduce((s, x) => s + x.items.length, 0),
  };
}

export function weekRoutes({ get }: Api) {
  get('/overview/week', async ({ tx, actor, query }) => {
    assertWeekReader(actor);
    const tz = await studioTimezone(tx);
    const asOf = query.as_of != null && query.as_of !== '' ? isoDate(query.as_of, 'as_of') : localDate(tz);
    return weekDigest(tx, actor, asOf, tz);
  });
}
