import { addDays, weekStart } from '@ams/domain';
import { audit } from '../../audit/audit';
import type { Actor } from '../../auth/actor';
import type { Tx } from '../../db/pool';
import { round2, studioClock } from './availability';

/**
 * Releasing a project's future bookings when it goes On hold or is Archived (PUT /projects/:code/status with
 * release_bookings: true). One definition serves the preview the reason sheet shows (GET /projects/:code/future-bookings)
 * and the release itself, so the hours offered are the hours released.
 *
 *   cutoff   = the studio's next Monday (the Monday after the current week, in the firm's timezone): this week stays
 *   released = every allocation of the project with week_start >= cutoff in the draft plan (allocation) or the
 *              published plan (allocation_published), keyed by allocation id; its hours are the draft's when the draft
 *              row is in the set, else the published row's
 *
 * The release deletes those rows from both plans. It does not publish anything else: other unpublished drafts of the
 * project stay pending. Published rows that go are written to one project-scope plan_revision (the publish log), so the
 * plan history shows the release. Only people whose published schedule lost hours are told (staff never saw drafts);
 * the caller sends each of them one message, together with the status change.
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const shortWeek = (iso: string) => { const [, m, d] = iso.split('-').map(Number); return `${String(d).padStart(2, '0')} ${MONTHS[m - 1]}`; };

/** The first week a release removes: the Monday after the studio's current week. */
export async function releaseCutoff(tx: Tx) {
  const { today } = await studioClock(tx);
  return addDays(weekStart(today), 7);
}

type Row = { id: string; person_id: string | null; phase_id: string | null; week_start: string; hours: number; state: string; note: string | null };
type Slot = { draft: Row | null; published: Row | null };

async function futureRows(tx: Tx, projectId: string, fromWeek: string, lock: boolean) {
  const cols = 'person_id, phase_id, week_start, hours, state, note';
  const forUpdate = lock ? ' for update' : '';
  const draft = (await tx.query(`select id, ${cols} from allocation where project_id = $1 and week_start >= $2${forUpdate}`, [projectId, fromWeek])).rows;
  const published = (await tx.query(`select allocation_id as id, ${cols} from allocation_published where project_id = $1 and week_start >= $2${forUpdate}`, [projectId, fromWeek])).rows;
  const slots = new Map<string, Slot>();
  for (const r of draft) slots.set(r.id, { draft: { ...r, hours: Number(r.hours) }, published: null });
  for (const r of published) slots.set(r.id, { draft: slots.get(r.id)?.draft ?? null, published: { ...r, hours: Number(r.hours) } });
  return slots;
}

const slotHours = (s: Slot) => (s.draft ?? s.published)!.hours;

export type FutureBookings = {
  from_week: string;
  hours: number;
  allocations: number;
  people: { id: string; ref_code: string; name: string; hours: number }[];
  /** Hours each person loses from their published schedule (what they were told about). */
  published_by_person: Map<string, number>;
};

function summarize(slots: Map<string, Slot>, fromWeek: string, names: Map<string, { ref_code: string; name: string }>): FutureBookings {
  const byPerson = new Map<string, number>();
  const publishedByPerson = new Map<string, number>();
  let total = 0;
  for (const s of slots.values()) {
    const h = slotHours(s);
    total += h;
    const person = (s.draft ?? s.published)!.person_id;
    if (person) byPerson.set(person, (byPerson.get(person) ?? 0) + h);
    if (s.published?.person_id) publishedByPerson.set(s.published.person_id, round2((publishedByPerson.get(s.published.person_id) ?? 0) + s.published.hours));
  }
  return {
    from_week: fromWeek, hours: round2(total), allocations: slots.size,
    people: [...byPerson.entries()].map(([id, h]) => ({ id, ref_code: names.get(id)?.ref_code ?? '', name: names.get(id)?.name ?? '', hours: round2(h) }))
      .sort((a, b) => a.ref_code.localeCompare(b.ref_code)),
    published_by_person: publishedByPerson,
  };
}

async function namesOf(tx: Tx, slots: Map<string, Slot>) {
  const ids = [...new Set([...slots.values()].flatMap((s) => [s.draft?.person_id, s.published?.person_id]).filter((x): x is string => !!x))];
  if (!ids.length) return new Map<string, { ref_code: string; name: string }>();
  const rows = (await tx.query('select id, ref_code, name from person where id = any($1::uuid[])', [ids])).rows;
  return new Map(rows.map((r) => [r.id as string, { ref_code: r.ref_code as string, name: r.name as string }]));
}

/** What a release would remove now: the preview for the reason sheet. */
export async function futureBookings(tx: Tx, projectId: string): Promise<FutureBookings> {
  const fromWeek = await releaseCutoff(tx);
  const slots = await futureRows(tx, projectId, fromWeek, false);
  return summarize(slots, fromWeek, await namesOf(tx, slots));
}

export type Released = FutureBookings & { plan_revision: { id: string; revision_no: number } | null; audit_event_id: string | null };

/**
 * Removes the project's bookings from the studio's next Monday on, from the draft and the published plan, in the
 * caller's transaction. Writes a project-scope plan_revision for the published rows removed and one audit event.
 * Notifications are the caller's (one per person, with the status change).
 */
export async function releaseFutureBookings(tx: Tx, actor: Actor, firmId: string, project: { id: string; code: string }, reason: string | null): Promise<Released> {
  // Same lock as a publish: revision numbers stay consecutive and a concurrent publish cannot re-add what goes here.
  await tx.query(`select pg_advisory_xact_lock(hashtext('plan_publish:' || $1))`, [firmId]);
  const fromWeek = await releaseCutoff(tx);
  const slots = await futureRows(tx, project.id, fromWeek, true);
  const summary = summarize(slots, fromWeek, await namesOf(tx, slots));
  if (!slots.size) return { ...summary, plan_revision: null, audit_event_id: null };

  const draftIds = [...slots.values()].filter((s) => s.draft).map((s) => s.draft!.id);
  const publishedRows = [...slots.values()].filter((s) => s.published).map((s) => s.published!);
  const note = `Future bookings released: ${project.code} ${reason ? `(${reason})` : ''}`.trim().slice(0, 1000);

  let revision: { id: string; revision_no: number } | null = null;
  if (publishedRows.length) {
    const no = Number((await tx.query('select coalesce(max(revision_no), 0) + 1 as n from plan_revision')).rows[0].n);
    // The same change shape as POST /allocations/publish records.
    const changes = publishedRows
      .sort((a, b) => a.week_start.localeCompare(b.week_start) || a.id.localeCompare(b.id))
      .map((r) => ({
        allocation_id: r.id, kind: 'removed', project: { id: project.id, code: project.code },
        before: { person_id: r.person_id, phase_id: r.phase_id, week_start: r.week_start, hours: r.hours.toFixed(2), state: r.state, note: r.note },
        after: null,
      }));
    const rev = (await tx.query(
      `insert into plan_revision (firm_id, revision_no, scope, project_id, project_ids, note, published_by, change_count, changes, created_by)
       values ($1,$2,'project',$3,$4,$5,$6,$7,$8,$6) returning id`,
      [firmId, no, project.id, [project.id], note, actor.id, changes.length, JSON.stringify(changes)],
    )).rows[0];
    revision = { id: rev.id, revision_no: no };
  }
  if (draftIds.length) await tx.query('delete from allocation where id = any($1::uuid[])', [draftIds]);
  if (publishedRows.length) await tx.query('delete from allocation_published where allocation_id = any($1::uuid[])', [publishedRows.map((r) => r.id)]);

  const audit_event_id = await audit(tx, actor, firmId, {
    recordType: 'project', recordId: project.id, action: 'release_bookings',
    previous: {
      allocations: [...slots.values()].map((s) => {
        const r = (s.draft ?? s.published)!;
        return { allocation_id: r.id, person_id: r.person_id, phase_id: r.phase_id, week_start: r.week_start, hours: r.hours.toFixed(2), state: r.state, published: !!s.published };
      }),
    },
    next: {
      from_week: fromWeek, hours: summary.hours.toFixed(2), allocations: summary.allocations, people: summary.people.length,
      plan_revision_no: revision?.revision_no ?? null,
    },
    reason: reason ?? undefined,
  });
  return { ...summary, plan_revision: revision, audit_event_id };
}

/** The line added to a person's status notification when their published bookings were released. */
export const releaseLine = (fromWeek: string, h: number) =>
  `Your bookings on it from the week of ${shortWeek(fromWeek)} were released (${Number(h.toFixed(2))} h).`;
