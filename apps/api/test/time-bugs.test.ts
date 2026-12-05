import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { freshApp, type Fresh } from './helpers';

/**
 * Time bugs from the UX sweep (docs/ux-button-sweep.md), the API side:
 * - the Log time picker reads GET /me/time/options: only projects the person can log on (team, PM or principal),
 *   never an Archived project or a Cancelled phase;
 * - GET /me/time gives each Approved entry the total its work stands at (total_hours), which is what Request
 *   correction's "corrected total" replaces, even when a billed original makes the correction entry a difference;
 * - the billing cutoff defaults to the studio's date, not the UTC date.
 */
let f: Fresh;
let clientId: string;
beforeAll(async () => {
  f = await freshApp();
  clientId = (await f.call('P01', 'GET', '/clients')).body.data[0].id;
});
afterAll(async () => { await f?.close(); });

const create = async (code: string, extra: Record<string, unknown> = {}) => {
  const r = await f.call('P01', 'POST', '/projects', {
    code, name: `Time bugs ${code}`, client_id: clientId, pm_id: f.id('P02'), billing_method: 'fixed_percent', contracted_amount: 1000000,
    phases: [{ code: 'CD', name: 'Concept design', fee: 400000 }, { code: 'SD', name: 'Schematic design', fee: 600000 }],
    members: [{ person_id: f.id('P04') }], ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};
const phaseOf = async (code: string, phase: string) =>
  (await f.owner.query('select ph.id from phase ph join project p on p.id = ph.project_id where p.code = $1 and ph.code = $2', [code, phase])).rows[0].id as string;
const options = async (ref: string) => {
  const r = await f.call(ref, 'GET', '/me/time/options');
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.data as { id: string; code: string; name: string; phases: { id: string; code: string; name: string }[] }[];
};

describe('GET /me/time/options: only projects the person can log time on', () => {
  it('offers the team, the PM and the principal; not finance or operations who only see the project', async () => {
    await create('TB-01');
    const cd = await phaseOf('TB-01', 'CD');
    const codes = async (ref: string) => (await options(ref)).map((p) => p.code);
    expect(await codes('P04')).toContain('TB-01');
    expect(await codes('P02')).toContain('TB-01');
    // P01 created it and is its principal (not on the team as a member row).
    expect(await codes('P01')).toContain('TB-01');
    // P10 (finance) can read every project but is not on this one: not offered, and the API would refuse the time.
    expect((await f.call('P10', 'GET', '/projects/TB-01')).status).toBe(200);
    expect(await codes('P10')).not.toContain('TB-01');
    const refused = await f.call('P10', 'POST', '/time-entries', { service_date: '2026-10-05', duration_hours: 1, phase_id: cd });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('NOT_PROJECT_MEMBER');
  });

  it('every phase offered is one the person can actually log on', async () => {
    for (const ref of ['P01', 'P02', 'P04', 'P10']) {
      for (const p of await options(ref)) {
        const ph = p.phases[0];
        const r = await f.call(ref, 'POST', '/time-entries', { service_date: '2026-09-01', duration_hours: 0.25, phase_id: ph.id });
        expect(r.status, `${ref} ${p.code} ${JSON.stringify(r.body)}`).toBe(200);
        expect((await f.call(ref, 'DELETE', `/time-entries/${r.body.id}`)).status).toBe(200);
      }
    }
  });

  it('leaves out Cancelled phases, and Archived projects or projects with no open phase altogether', async () => {
    await create('TB-02');
    await create('TB-03');
    await create('TB-04');
    await f.owner.query(`update phase set status = 'Cancelled' where id = $1`, [await phaseOf('TB-02', 'CD')]);
    await f.owner.query(`update project set status = 'Archived' where code = 'TB-03'`);
    await f.owner.query(`update phase set status = 'Cancelled' where project_id = (select id from project where code = 'TB-04')`);
    const mine = await options('P04');
    const tb2 = mine.find((p) => p.code === 'TB-02');
    expect(tb2?.phases.map((ph) => ph.code)).toEqual(['SD']);
    expect(mine.some((p) => p.code === 'TB-03')).toBe(false);
    expect(mine.some((p) => p.code === 'TB-04')).toBe(false);
    // On hold still takes time (late touches happen), so it stays.
    await f.owner.query(`update project set status = 'On hold' where code = 'TB-02'`);
    expect((await options('P04')).some((p) => p.code === 'TB-02')).toBe(true);
  });

  it('needs a session', async () => {
    const r = await f.app.inject({ method: 'GET', url: '/api/v1/me/time/options' });
    expect(r.statusCode).toBe(401);
  });
});

describe('GET /me/time: the total a correction replaces', () => {
  const DAY = '2026-10-06';
  const entryOn = async (ref: string, id: string) => {
    const r = await f.call(ref, 'GET', `/me/time?period=${DAY}`);
    expect(r.status).toBe(200);
    return (r.body.lines as any[]).flatMap((l) => l.entries).find((e) => e.id === id);
  };
  const approve = (id: string) => f.owner.query(`update time_entry set approval_state = 'Approved' where id = $1`, [id]);

  it('a Submitted entry has no total and cannot be corrected; an Approved one shows its hours', async () => {
    await create('TB-10');
    const cd = await phaseOf('TB-10', 'CD');
    const id = (await f.call('P04', 'POST', '/time-entries', { service_date: DAY, duration_hours: 6, phase_id: cd })).body.id;
    expect((await f.call('P04', 'POST', `/timesheets/${DAY}/submit`)).status).toBe(200);
    expect((await entryOn('P04', id))).toMatchObject({ approval_state: 'Submitted', total_hours: null });
    const early = await f.call('P04', 'POST', `/time-entries/${id}/correct`, { duration_hours: 4, reason: 'Overstated' });
    expect(early.status).toBe(409);

    await approve(id);
    expect(await entryOn('P04', id)).toMatchObject({ approval_state: 'Approved', duration_hours: '6.00', total_hours: '6.00' });
    // Unbilled: the corrected total replaces the original, so the new entry holds the total itself.
    const fix = await f.call('P04', 'POST', `/time-entries/${id}/correct`, { duration_hours: 4, reason: 'Overstated' });
    expect(fix.status, JSON.stringify(fix.body)).toBe(200);
    await approve(fix.body.id);
    expect(await entryOn('P04', fix.body.id)).toMatchObject({ duration_hours: '4.00', total_hours: '4.00' });
  });

  it('after a billed original the correction entry is a difference, but total_hours is the work total', async () => {
    await create('TB-11');
    const sd = await phaseOf('TB-11', 'SD');
    const id = (await f.call('P04', 'POST', '/time-entries', { service_date: DAY, duration_hours: 6, phase_id: sd })).body.id;
    await f.owner.query(`update time_entry set approval_state = 'Approved', billing_state = 'Billed' where id = $1`, [id]);
    const fix = await f.call('P04', 'POST', `/time-entries/${id}/correct`, { duration_hours: 4, reason: 'Overstated' });
    expect(fix.status, JSON.stringify(fix.body)).toBe(200);
    expect(fix.body.duration_hours).toBe('-2.00');
    await approve(fix.body.id);
    expect(await entryOn('P04', fix.body.id)).toMatchObject({ duration_hours: '-2.00', total_hours: '4.00' });
    // Correcting the correction is measured against that total: 3 h nets 3, never 6 - 2 + 3.
    const again = await f.call('P04', 'POST', `/time-entries/${fix.body.id}/correct`, { duration_hours: 3, reason: 'Still too much' });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    await approve(again.body.id);
    expect((await entryOn('P04', again.body.id)).total_hours).toBe('3.00');
    // The same total is refused as no change.
    const same = await f.call('P04', 'POST', `/time-entries/${again.body.id}/correct`, { duration_hours: 3, reason: 'Same' });
    expect(same.status).toBe(422);
  });
});

describe('billing cutoff follows the studio date', () => {
  it('GET /billing/ready without a cutoff uses today in the firm timezone, not the UTC date', async () => {
    await f.login('P10');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // 23:30 UTC on 15 Nov is 05:00 on 16 Nov in India.
      vi.setSystemTime(new Date('2026-11-15T23:30:00Z'));
      const r = await f.call('P10', 'GET', '/billing/ready');
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.cutoff).toBe('2026-11-16');
      const given = await f.call('P10', 'GET', '/billing/ready?cutoff=2026-11-01');
      expect(given.body.cutoff).toBe('2026-11-01');
    } finally {
      vi.useRealTimers();
    }
  });

  it('follows a studio in another timezone too', async () => {
    await f.login('P10');
    await f.owner.query(`update firm set timezone = 'America/New_York'`);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // 02:00 UTC on 16 Nov is still 15 Nov in New York.
      vi.setSystemTime(new Date('2026-11-16T02:00:00Z'));
      expect((await f.call('P10', 'GET', '/billing/ready')).body.cutoff).toBe('2026-11-15');
      expect((await f.call('P10', 'GET', '/billing/wip')).status).toBe(200);
    } finally {
      vi.useRealTimers();
      await f.owner.query(`update firm set timezone = 'Asia/Kolkata'`);
    }
  });
});
