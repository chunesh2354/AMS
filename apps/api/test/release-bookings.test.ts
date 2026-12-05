import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { freshApp, type Fresh } from './helpers';

/**
 * Releasing future bookings when a project goes On hold or is Archived (PUT /projects/:code/status release_bookings),
 * the preview GET /projects/:code/future-bookings, and Archived projects leaving the workload load and conflicts.
 *
 * Seed facts (weeks from Mon 2 Nov 2026): Vikram (P02) is PM of PRJ-01 and PRJ-03, Meera (P03) of PRJ-02. On PRJ-01 from
 * the week of 23 Nov: P02 WD 24; P04 WD 16 and an unpublished tentative TN 16 (30 Nov); P05 WD 24 and TN 16, 16, 8;
 * P08 WD 32 and TN 16, 16. Unpublished on PRJ-01 before that: the unassigned 5 h (2 Nov) and P05's 30 h (16 Nov).
 * PRJ-03 is On hold with P02 8 h a week for four weeks, published. Studio holiday Fri 20 Nov.
 * The studio's clock is faked: "today" decides the next Monday a release starts from.
 */
const REFS = ['P01', 'P02', 'P03', 'P04', 'P05', 'P08', 'P10'];

async function at<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(`${iso}T06:00:00Z`));
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}
const count = async (f: Fresh, table: 'allocation' | 'allocation_published', code: string, cmp: '<' | '>=', week: string) => Number((await f.owner.query(
  `select count(*)::int as n from ${table} a join project p on p.id = a.project_id where p.code = $1 and a.week_start ${cmp} $2`, [code, week],
)).rows[0].n);
const projectId = async (f: Fresh, code: string) => (await f.owner.query('select id from project where code = $1', [code])).rows[0].id as string;
const statusNotes = async (f: Fresh, code: string) => (await f.owner.query(
  `select person_id, text from notification where event_type = 'project_status_changed' and record_id = $1 order by person_id`, [await projectId(f, code)],
)).rows as { person_id: string; text: string }[];
const row = (body: any, ref: string) => body.people.find((p: any) => p.person.ref_code === ref);

afterEach(() => { vi.useRealTimers(); });

describe('release on hold: PRJ-01 from the week of 23 Nov', () => {
  let f: Fresh;
  beforeAll(async () => { f = await freshApp(); for (const r of REFS) await f.login(r); });
  afterAll(async () => { await f?.close(); });

  it('previews the hours, then releases exactly them, telling each person once', async () => {
    const keptDraft = await count(f, 'allocation', 'PRJ-01', '<', '2026-11-23');
    const keptPublished = await count(f, 'allocation_published', 'PRJ-01', '<', '2026-11-23');
    // Wednesday 18 Nov: this week stays, the release starts on Monday 23 Nov.
    const preview = await at('2026-11-18', () => f.call('P02', 'GET', '/projects/PRJ-01/future-bookings'));
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body).toMatchObject({ project: { code: 'PRJ-01', status: 'Active' }, from_week: '2026-11-23', hours: '184.00', allocations: 10 });
    expect(preview.body.people.map((p: any) => [p.ref_code, p.hours])).toEqual([['P02', '24.00'], ['P04', '32.00'], ['P05', '64.00'], ['P08', '64.00']]);

    const r = await at('2026-11-18', () => f.call('P02', 'PUT', '/projects/PRJ-01/status', { status: 'On hold', reason: 'Client funding review', release_bookings: true }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      status: 'On hold', hold_reason: 'Client funding review',
      released: { from_week: '2026-11-23', hours: '184.00', allocations: 10, people: 4, plan_revision_no: 2 },
    });
    expect(r.body.released.hours).toBe(preview.body.hours);

    // Gone from both plans from 23 Nov; everything before stays.
    expect(await count(f, 'allocation', 'PRJ-01', '>=', '2026-11-23')).toBe(0);
    expect(await count(f, 'allocation_published', 'PRJ-01', '>=', '2026-11-23')).toBe(0);
    expect(await count(f, 'allocation', 'PRJ-01', '<', '2026-11-23')).toBe(keptDraft);
    expect(await count(f, 'allocation_published', 'PRJ-01', '<', '2026-11-23')).toBe(keptPublished);
    // Nothing is left to release.
    expect((await at('2026-11-18', () => f.call('P02', 'GET', '/projects/PRJ-01/future-bookings'))).body).toMatchObject({ hours: '0.00', allocations: 0, people: [] });
  });

  it('notifies each person whose published schedule lost hours once, in the status message; the actor is not told', async () => {
    const notes = await statusNotes(f, 'PRJ-01');
    const by = (ref: string) => notes.filter((n) => n.person_id === f.id(ref));
    expect(by('P02')).toEqual([]);
    // Rohan loses 16 h published (his unpublished tentative 16 h was never on his schedule).
    expect(by('P04')).toHaveLength(1);
    expect(by('P04')[0].text).toMatch(/^.+ put PRJ-01 .+ on hold: Client funding review\. Your bookings on it from the week of 23 Nov were released \(16 h\)\.$/);
    expect(by('P05')).toHaveLength(1);
    expect(by('P05')[0].text).toContain('were released (64 h).');
    expect(by('P08')).toHaveLength(1);
    expect(by('P08')[0].text).toContain('were released (64 h).');
    // No separate plan.published message for the release.
    expect((await f.owner.query(`select count(*)::int as n from notification where event_type = 'plan.published'`)).rows[0].n).toBe(0);
  });

  it('records a project-scope plan revision for the published removals and audits the release', async () => {
    const rev = (await f.owner.query(`select scope, change_count, changes, project_ids from plan_revision where revision_no = 2`)).rows[0];
    expect(rev).toMatchObject({ scope: 'project', change_count: 9, project_ids: [await projectId(f, 'PRJ-01')] });
    expect(rev.changes.every((c: any) => c.kind === 'removed' && c.after === null && c.before.week_start >= '2026-11-23')).toBe(true);
    const plans = await f.call('P02', 'GET', '/plans');
    expect(plans.body.data[0]).toMatchObject({ revision_no: 2, scope: 'project', project: { code: 'PRJ-01' }, change_count: 9 });

    const a = (await f.owner.query(
      `select actor_id, new, reason, previous from audit_event where record_type = 'project' and action = 'release_bookings' and record_id = $1`, [await projectId(f, 'PRJ-01')],
    )).rows;
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ actor_id: f.id('P02'), reason: 'Client funding review', new: { from_week: '2026-11-23', hours: '184.00', allocations: 10, people: 4, plan_revision_no: 2 } });
    expect(a[0].previous.allocations).toHaveLength(10);
  });

  it('publishes nothing else: the other unpublished drafts of the project stay pending', async () => {
    const pending = await f.call('P02', 'GET', '/allocations/pending?project=PRJ-01');
    expect(pending.status).toBe(200);
    expect(pending.body.data.map((c: any) => [c.kind, c.after?.week_start, c.after?.hours])).toEqual([
      ['added', '2026-11-02', '5.00'], ['added', '2026-11-16', '30.00'],
    ]);
  });
});

describe('Archived projects stop counting; On hold keeps its bookings unless released', () => {
  let f: Fresh;
  beforeAll(async () => { f = await freshApp(); for (const r of REFS) await f.login(r); });
  afterAll(async () => { await f?.close(); });
  const W16 = '2026-11-16';
  const vikram = async (view = 'draft') => row((await f.call('P01', 'GET', `/workload?from=${W16}&weeks=1&view=${view}`)).body, 'P02').weeks[0];

  it('archiving drops the load and the conflict, the overallocation check follows, and Restore brings them back', async () => {
    // Vikram's week of 16 Nov: 40 - 8 holiday = 32 available; PRJ-01 20 h + PRJ-03 8 h. 16 h more on PRJ-03 is 12 h over.
    const add = await f.call('P01', 'POST', '/allocations', { project_id: 'PRJ-03', person_id: f.id('P02'), week_start: W16, hours: 16, overallocation_reason: 'Submission crunch' });
    expect(add.status, JSON.stringify(add.body)).toBe(200);
    expect(await vikram()).toMatchObject({ available: '32.00', allocated: '44.00', conflict: true, over_hours: '12.00' });
    const extra = { project_id: 'PRJ-01', person_id: f.id('P02'), week_start: W16, hours: 12 };
    expect((await f.call('P01', 'POST', '/allocations', extra)).body.error).toMatchObject({ code: 'RULE_VIOLATION', rule: 'OVERALLOCATION' });

    const archived = await f.call('P01', 'PUT', '/projects/PRJ-03/status', { status: 'Archived', reason: 'Client withdrew' });
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    expect(archived.body).not.toHaveProperty('released');
    const w = await vikram();
    expect(w).toMatchObject({ allocated: '20.00', conflict: false, over_hours: '0.00', other_hours: '0.00' });
    expect(w.allocations.map((a: any) => a.project.code)).toEqual(['PRJ-01']);
    expect((await f.call('P01', 'GET', `/workload?from=${W16}&weeks=1`)).body.conflicts.some((c: any) => c.person.ref_code === 'P02')).toBe(false);
    expect(await vikram('published')).toMatchObject({ allocated: '20.00' });
    // My schedule and the studio-wide list leave them out; the project's own listing and the rows themselves stay.
    expect((await f.call('P02', 'GET', `/me/schedule?from=${W16}&weeks=1`)).body.weeks[0]).toMatchObject({ allocated: '20.00' });
    expect((await f.call('P01', 'GET', `/allocations?from=${W16}&weeks=1`)).body.data.some((a: any) => a.project.code === 'PRJ-03')).toBe(false);
    expect((await f.call('P01', 'GET', `/allocations?from=${W16}&weeks=1&project=PRJ-03`)).body.data.map((a: any) => a.hours).sort()).toEqual(['16.00', '8.00']);
    // The archived 24 h no longer count against a new allocation: 20 + 12 = 32, no reason needed.
    const ok = await f.call('P01', 'POST', '/allocations', extra);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.person_week).toMatchObject({ allocated: '32.00', conflict: false });
    // A booking on the archived project cannot be edited (as it cannot be added): no overallocation check on hours
    // that no longer count.
    const held = (await f.call('P01', 'GET', `/allocations?from=${W16}&weeks=1&project=PRJ-03`)).body.data.find((a: any) => a.hours === '16.00');
    const edit = await f.call('P01', 'PUT', `/allocations/${held.id}`, { hours: 20 });
    expect(edit.status, JSON.stringify(edit.body)).toBe(422);
    expect(edit.body.error).toMatchObject({ code: 'RULE_VIOLATION', rule: 'PROJECT_CLOSED' });

    expect((await f.call('P01', 'PUT', '/projects/PRJ-03/status', { status: 'Active' })).status).toBe(200);
    expect(await vikram()).toMatchObject({ allocated: '56.00', conflict: true, over_hours: '24.00' });
  });

  it('On hold without release_bookings keeps every booking and returns no release', async () => {
    const before = await count(f, 'allocation', 'PRJ-02', '>=', '2026-01-05');
    const r = await at('2026-11-04', () => f.call('P03', 'PUT', '/projects/PRJ-02/status', { status: 'On hold', reason: 'Permit wait', release_bookings: false }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).not.toHaveProperty('released');
    expect(await count(f, 'allocation', 'PRJ-02', '>=', '2026-01-05')).toBe(before);
    const meera = row((await f.call('P01', 'GET', '/workload?from=2026-11-09&weeks=1')).body, 'P03').weeks[0];
    expect(meera.allocations.find((a: any) => a.project.code === 'PRJ-02')).toMatchObject({ on_hold: true, hours: '24.00' });
  });

  it('archive with release from an On hold project removes the future weeks and keeps the current one', async () => {
    // Back on hold, then archived on Wednesday 11 Nov: the weeks of 16 Nov on go, 9 Nov stays.
    expect((await f.call('P01', 'PUT', '/projects/PRJ-03/status', { status: 'On hold', reason: 'Funding' })).status).toBe(200);
    const preview = await at('2026-11-11', () => f.call('P01', 'GET', '/projects/PRJ-03/future-bookings'));
    // P02: 16 Nov 8 + 16, 23 Nov 8.
    expect(preview.body).toMatchObject({ from_week: '2026-11-16', hours: '32.00', allocations: 3, people: [{ ref_code: 'P02', hours: '32.00' }] });
    const r = await at('2026-11-11', () => f.call('P01', 'PUT', '/projects/PRJ-03/status', { status: 'Archived', reason: 'Closed', release_bookings: true }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // The 16 h added in the first test was never published: the revision lists the two published weeks only.
    expect(r.body.released).toMatchObject({ hours: '32.00', allocations: 3, people: 1 });
    expect(await count(f, 'allocation', 'PRJ-03', '>=', '2026-11-16')).toBe(0);
    expect(await count(f, 'allocation_published', 'PRJ-03', '>=', '2026-11-16')).toBe(0);
    expect(await count(f, 'allocation_published', 'PRJ-03', '<', '2026-11-16')).toBe(2);
    const rev = (await f.owner.query(`select change_count from plan_revision where revision_no = $1`, [r.body.released.plan_revision_no])).rows[0];
    expect(rev.change_count).toBe(2);
    // Vikram is told once, in the archive message; 16 h of his were published (the other 16 h were a draft).
    const notes = (await statusNotes(f, 'PRJ-03')).filter((n) => n.person_id === f.id('P02') && n.text.includes('released'));
    expect(notes).toHaveLength(1);
    expect(notes[0].text).toMatch(/^.+ archived PRJ-03 .+\. Your bookings on it from the week of 16 Nov were released \(16 h\)\.$/);
  });
});

describe('release_bookings: validation, permissions and nothing to release', () => {
  let f: Fresh;
  beforeAll(async () => { f = await freshApp(); for (const r of REFS) await f.login(r); });
  afterAll(async () => { await f?.close(); });

  it('must be true or false', async () => {
    const r = await f.call('P02', 'PUT', '/projects/PRJ-01/status', { status: 'On hold', reason: 'x', release_bookings: 'yes' });
    expect(r.status).toBe(400);
    expect(r.body.error.details[0]).toEqual({ field: 'release_bookings', code: 'boolean' });
  });

  it('applies to On hold and Archived only, and a refused change releases nothing', async () => {
    const before = await count(f, 'allocation', 'PRJ-01', '>=', '2026-01-05');
    const r = await at('2026-11-04', () => f.call('P02', 'PUT', '/projects/PRJ-01/status', { status: 'Delivery complete', release_bookings: true }));
    expect(r.status).toBe(400);
    expect(r.body.error.details[0]).toEqual({ field: 'release_bookings', code: 'not_applicable' });
    // PRJ-03 is already On hold: the move is refused before anything is removed.
    const again = await at('2026-11-04', () => f.call('P02', 'PUT', '/projects/PRJ-03/status', { status: 'On hold', reason: 'x', release_bookings: true }));
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(await count(f, 'allocation', 'PRJ-01', '>=', '2026-01-05')).toBe(before);
    expect(await count(f, 'allocation', 'PRJ-03', '>=', '2026-01-05')).toBe(4);
    expect((await f.call('P01', 'GET', '/projects/PRJ-01')).body.status).toBe('Active');
  });

  it('the preview is for planners of the project', async () => {
    expect((await f.call('P02', 'GET', '/projects/PRJ-01/future-bookings')).status).toBe(200);
    expect((await f.call('P01', 'GET', '/projects/PRJ-02/future-bookings')).status).toBe(200);
    // Staff on the team, finance/operations without a grant, and a PM of another project.
    expect((await f.call('P04', 'GET', '/projects/PRJ-01/future-bookings')).status).toBe(403);
    expect([403, 404]).toContain((await f.call('P03', 'GET', '/projects/PRJ-01/future-bookings')).status);
    expect([403, 404]).toContain((await f.call('P02', 'GET', '/projects/PRJ-02/future-bookings')).status);
    expect((await f.call('P01', 'GET', '/projects/NOPE-99/future-bookings')).status).toBe(404);
  });

  it('a PM cannot release by archiving (archiving needs projects.create firm-wide)', async () => {
    const r = await f.call('P02', 'PUT', '/projects/PRJ-03/status', { status: 'Archived', reason: 'Done', release_bookings: true });
    expect(r.status).toBe(403);
    expect(await count(f, 'allocation', 'PRJ-03', '>=', '2026-01-05')).toBe(4);
  });

  it('with nothing ahead it releases 0 h, writes no plan revision and still changes the status', async () => {
    const revs = Number((await f.owner.query('select count(*)::int as n from plan_revision')).rows[0].n);
    const r = await at('2027-06-02', () => f.call('P03', 'PUT', '/projects/PRJ-02/status', { status: 'On hold', reason: 'Paused', release_bookings: true }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ status: 'On hold', released: { from_week: '2027-06-07', hours: '0.00', allocations: 0, people: 0, plan_revision_no: null, audit_event_id: null } });
    expect(Number((await f.owner.query('select count(*)::int as n from plan_revision')).rows[0].n)).toBe(revs);
  });

  it('archiving with release also needs projects.plan: operations granted projects.create only may archive, not release', async () => {
    await f.owner.query(
      `insert into permission_grant (firm_id, person_id, capability, scope_type, reason, sensitive, granted_by) values ($1, $2, 'projects.create', 'firm', 'test', false, $3)`,
      [f.firmId, f.id('P10'), f.id('P01')],
    );
    const refused = await at('2026-11-11', () => f.call('P10', 'PUT', '/projects/PRJ-03/status', { status: 'Archived', reason: 'Done', release_bookings: true }));
    expect(refused.status).toBe(403);
    expect(await count(f, 'allocation', 'PRJ-03', '>=', '2026-01-05')).toBe(4);
    expect((await f.call('P01', 'GET', '/projects/PRJ-03')).body.status).toBe('On hold');
    expect((await f.call('P10', 'GET', '/projects/PRJ-03/future-bookings')).status).toBe(403);
    const archived = await at('2026-11-11', () => f.call('P10', 'PUT', '/projects/PRJ-03/status', { status: 'Archived', reason: 'Done' }));
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    expect(await count(f, 'allocation', 'PRJ-03', '>=', '2026-01-05')).toBe(4);
    expect((await f.call('P01', 'PUT', '/projects/PRJ-03/status', { status: 'Active' })).status).toBe(200);
  });

  it('a published booking whose draft was already deleted is still released, and its person told', async () => {
    const gone = (await f.owner.query(
      `select a.id from allocation a join project p on p.id = a.project_id where p.code = 'PRJ-03' and a.week_start = '2026-11-23'`,
    )).rows[0].id as string;
    expect((await f.call('P01', 'DELETE', `/allocations/${gone}`)).status).toBe(200);
    // Still on Vikram's published schedule until a publish: the preview counts it.
    const preview = await at('2026-11-11', () => f.call('P01', 'GET', '/projects/PRJ-03/future-bookings'));
    expect(preview.body).toMatchObject({ from_week: '2026-11-16', hours: '16.00', allocations: 2 });
    const r = await at('2026-11-11', () => f.call('P01', 'PUT', '/projects/PRJ-03/status', { status: 'On hold', reason: 'Client review', release_bookings: true }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.released).toMatchObject({ hours: '16.00', allocations: 2, people: 1 });
    expect(await count(f, 'allocation_published', 'PRJ-03', '>=', '2026-11-16')).toBe(0);
    expect((await f.owner.query('select change_count from plan_revision where revision_no = $1', [r.body.released.plan_revision_no])).rows[0].change_count).toBe(2);
    const notes = (await statusNotes(f, 'PRJ-03')).filter((n) => n.person_id === f.id('P02') && n.text.includes('released'));
    expect(notes.map((n) => n.text.split('. ').at(-1))).toEqual(['Your bookings on it from the week of 16 Nov were released (16 h).']);
  });
});
