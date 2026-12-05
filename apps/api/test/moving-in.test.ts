import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshApp, type Fresh } from './helpers';
import { csvField, parseCsv } from '../src/modules/imports/csv';
import { IMPORT_COLUMNS, normalizeMethod, parseDateCell, parseMoneyCell } from '../src/modules/imports/projects-import';

/**
 * Moving in (migration 016): opening balances per phase (hours spent and fees invoiced before Practice, plus an as-of
 * date per project) and the CSV import of running projects. Demo studio: Asha (P01) principal with projects.create;
 * Vikram (P02) and Meera (P03) PMs without a projects.create grant; Rohan (P04) staff; Farah (P10) operations + finance.
 * The seed's today is 2026-11-06.
 */
const AS_OF = '2026-11-06';
let f: Fresh;
let clientId: string;
beforeAll(async () => {
  f = await freshApp();
  clientId = (await f.call('P01', 'GET', '/clients')).body.data[0].id;
});
afterAll(async () => { await f?.close(); });

const view = async (code: string, ref = 'P01') => (await f.call(ref, 'GET', `/projects/${code}`)).body;
const phaseOf = async (code: string, phase: string) => (await view(code)).phases.find((p: any) => p.code === phase);
const opening = (ref: string, phaseId: string, body: Record<string, unknown>) => f.call(ref, 'PUT', `/phases/${phaseId}/opening`, body);
const health = async (code: string) => (await f.call('P01', 'GET', `/projects/health?as_of=${AS_OF}`)).body.data.find((x: any) => x.code === code);
async function fixedProject(code: string, fees = [100000, 200000]) {
  const r = await f.call('P01', 'POST', '/projects', {
    code, name: `Moving in ${code}`, client_id: clientId, pm_id: f.id('P02'), billing_method: 'fixed_percent', contracted_amount: fees.reduce((s, x) => s + x, 0),
    phases: fees.map((fee, i) => ({ code: `P${i + 1}`, name: `Phase ${i + 1}`, fee, budget_hours: 100, start_date: '2026-09-01', end_date: '2027-03-31' })),
  });
  if (r.status !== 200) throw new Error(`create ${code}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
async function callCsv(ref: string, csv: string, dryRun: boolean) {
  const token = await f.login(ref);
  const res = await f.app.inject({ method: 'POST', url: `/api/v1/imports/projects${dryRun ? '?dry_run=true' : ''}`, payload: csv, headers: { 'content-type': 'text/csv' }, cookies: { ams_session: token } });
  return { status: res.statusCode, body: JSON.parse(res.body) };
}
const HEADER = IMPORT_COLUMNS.join(',');
const csvOf = (rows: Record<string, string>[]) => [HEADER, ...rows.map((r) => IMPORT_COLUMNS.map((c) => csvField(r[c] ?? '')).join(','))].join('\r\n');
const projectCount = async () => Number((await f.owner.query('select count(*) n from project')).rows[0].n);

describe('CSV reading', () => {
  it('reads quoted fields with commas, quotes and line breaks, CRLF and a byte order mark, and skips blank lines', () => {
    const rows = parseCsv('﻿a,b,c\r\n"x, y","say ""hi""","two\nlines"\r\n\r\n,,\n1,2,3');
    expect(rows).toEqual([
      { line: 1, fields: ['a', 'b', 'c'] },
      { line: 2, fields: ['x, y', 'say "hi"', 'two\nlines'] },
      { line: 6, fields: ['1', '2', '3'] },
    ]);
    expect(() => parseCsv('a,b\n"open,1')).toThrow(/not closed/);
  });
  it('reads Indian money, day-first dates and plain-words fee bases', () => {
    expect(parseMoneyCell('24,00,000')).toBe(2400000);
    expect(parseMoneyCell('₹ 4,00,000.50')).toBe(400000.5);
    expect(parseMoneyCell('Rs. 1200')).toBe(1200);
    expect(parseMoneyCell('')).toBeNull();
    expect(parseMoneyCell('twelve')).toBeNaN();
    expect(parseMoneyCell('-5')).toBeNaN();
    expect(parseDateCell('2026-03-01')).toBe('2026-03-01');
    expect(parseDateCell('01/03/2026')).toBe('2026-03-01');
    expect(parseDateCell('1-3-2026')).toBe('2026-03-01');
    expect(parseDateCell('31/02/2026')).toBe('');
    expect(parseDateCell('March 1')).toBe('');
    expect(normalizeMethod('Fixed percent')).toBe('fixed_percent');
    expect(normalizeMethod('hourly-nte')).toBe('hourly_nte');
    expect(normalizeMethod('Percent of construction')).toBe('percent_construction');
    expect(normalizeMethod('barter')).toBeNull();
  });
});

describe('PUT /phases/:id/opening: opening balances', () => {
  it('stores hours, billed and the as-of date; actual hours, invoiced and entitled include them; one audit row', async () => {
    await fixedProject('MI-01');
    const p1 = await phaseOf('MI-01', 'P1');
    expect(p1).toMatchObject({ opening_hours: '0.00', opening_billed: { amount: '0.00', currency: 'INR' }, actual_hours: '0.00' });
    expect((await view('MI-01')).opening).toEqual({ as_of: null, editable: true });
    const r = await opening('P01', p1.id, { opening_hours: 40, opening_billed: '30000', as_of: '2026-10-31' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id: p1.id, opening_hours: '40.00', opening_billed: { amount: '30000.00' }, actual_hours: '40.00', forecast_hours: '40.00', opening_as_of: '2026-10-31' });
    const v = await view('MI-01');
    expect(v.opening).toEqual({ as_of: '2026-10-31', editable: true });
    expect(v.hours.actual).toBe('40.00');
    expect(v.entitlement).toMatchObject({ invoiced: { amount: '30000.00' }, entitled: { amount: '30000.00' }, opening_billed: { amount: '30000.00' } });
    // The figures stay cumulative (the Entitlement bar draws each as the step above the next): opening billed is
    // drafted too, so drafted >= invoiced and no phantom "entitled, not drafted" appears.
    expect(v.entitlement.drafted).toEqual({ amount: '30000.00', currency: 'INR' });
    expect(v.contribution.missing).toContain('Imported opening hours have no stored cost');
    const a = (await f.owner.query(`select previous, new from audit_event where id = $1`, [r.body.audit_event_id])).rows[0];
    expect(a.previous).toEqual({ opening_hours: '0.00', opening_billed: '0.00', as_of: null });
    expect(a.new).toMatchObject({ opening_hours: '40.00', opening_billed: '30000.00', as_of: '2026-10-31' });
    // Saving the same values again changes nothing and writes no audit row.
    expect((await opening('P01', p1.id, { opening_hours: '40.00', opening_billed: 30000, as_of: '2026-10-31' })).body.audit_event_id).toBeNull();
  });

  it('opening billed is prior billing: the fixed-fee claim, the fee floor and the fee-authorization view all count it', async () => {
    const p1 = await phaseOf('MI-01', 'P1');
    const p2 = await phaseOf('MI-01', 'P2');
    // The fee of a phase cannot go below what was billed on it before Practice.
    const low = await f.call('P01', 'PUT', '/projects/MI-01/fees', { contracted_amount: 300000, phases: [{ phase_id: p1.id, fee: 20000 }, { phase_id: p2.id, fee: 280000 }] });
    expect(low.status).toBe(422);
    expect(low.body.error.details[0]).toMatchObject({ code: 'below_authorized', phase_id: p1.id, minimum: '30000.00' });
    const auth = await f.call('P01', 'POST', '/projects/MI-01/fee-authorizations', { phase_id: p1.id, cumulative_percent: 50 });
    expect(auth.status).toBe(200);
    const ready = (await f.call('P01', 'GET', '/billing/ready?project=MI-01&cutoff=2026-11-06')).body;
    const line = ready.data.find((x: any) => x.line_type === 'fixed_progress');
    // 50% of 1,00,000 is 50,000; 30,000 was billed before Practice, so 20,000 is ready.
    expect(line).toMatchObject({ current_claim: { amount: '20000.00' }, previous_net_billing: { amount: '30000.00' }, remaining_entitlement: { amount: '50000.00' } });
    expect(line.basis).toMatchObject({ opening_billed: '30000.00', prior_net_billing: '30000.00', cumulative_entitlement: '50000.00' });
    expect((await view('MI-01')).entitlement).toMatchObject({ entitled: { amount: '50000.00' }, invoiced: { amount: '30000.00' } });
    const plan = (await f.call('P01', 'GET', '/projects/MI-01/fee-authorizations')).body;
    expect(plan.phases.find((x: any) => x.phase_id === p1.id).opening_billed).toEqual({ amount: '30000.00', currency: 'INR' });
    // Wholly billed before Practice: authorizing up to that level releases nothing.
    await opening('P01', p1.id, { opening_billed: 60000 });
    expect((await f.call('P01', 'GET', '/billing/ready?project=MI-01&cutoff=2026-11-06')).body.data.filter((x: any) => x.line_type === 'fixed_progress')).toEqual([]);
    expect((await f.call('P01', 'GET', '/billing/wip?project=MI-01')).body.data[0].invoiced).toEqual({ amount: '60000.00', currency: 'INR' });
  });

  it('opening billed uses up an NTE cap', async () => {
    const as = (await phaseOf('PRJ-02', 'AS')).id;
    const before = (await f.call('P10', 'GET', '/billing/ready')).body.exceptions.find((e: any) => e.project.code === 'PRJ-02');
    expect(before).toMatchObject({ eligible: { amount: '4000.00' }, consumed: { amount: '96000.00' } });
    expect((await opening('P01', as, { opening_billed: 1500 })).status).toBe(200);
    const after = (await f.call('P10', 'GET', '/billing/ready')).body.exceptions.find((e: any) => e.project.code === 'PRJ-02');
    expect(after).toMatchObject({ eligible: { amount: '2500.00' }, consumed: { amount: '97500.00' }, excess: { amount: '3500.00' } });
    await opening('P01', as, { opening_billed: 0 });
  });

  it('opening billed leaves less of a milestone fee to schedule', async () => {
    const r = await f.call('P01', 'POST', '/projects', {
      code: 'MI-02', name: 'Milestones', client_id: clientId, pm_id: f.id('P02'), billing_method: 'fixed_milestone', contracted_amount: 100000,
      phases: [{ code: 'CD', name: 'Concept', fee: 100000 }],
    });
    expect(r.status).toBe(200);
    await opening('P01', (await phaseOf('MI-02', 'CD')).id, { opening_billed: 60000 });
    const over = await f.call('P01', 'POST', '/projects/MI-02/milestones', { label: 'Drawings', amount: 50000 });
    expect(over.status).toBe(422);
    expect(over.body.error.details[0]).toMatchObject({ code: 'over_fee', remaining: '40000.00' });
    expect((await f.call('P01', 'POST', '/projects/MI-02/milestones', { label: 'Drawings', amount: 40000 })).status).toBe(200);
    const ent = (await view('MI-02')).entitlement;
    expect(ent).toMatchObject({ entitled: { amount: '60000.00' }, drafted: { amount: '60000.00' }, invoiced: { amount: '60000.00' } });
    expect(Number(ent.collected.amount)).toBeLessThanOrEqual(Number(ent.invoiced.amount));
    // Billed before Practice with no opening hours: margin and contribution are never complete.
    expect((await view('MI-02')).contribution.missing).toContain('Fees billed before Practice have no stored labour cost');
    expect((await health('MI-02')).margin.missing).toContain('Fees billed before Practice have no stored labour cost');
  });

  it('raising opening billed must leave room for Practice claims, scheduled milestones and an NTE cap', async () => {
    // (a) fixed percent: 50% of a 1,00,000 phase is claimed in a Practice draft; at most 50,000 more can be opening billed.
    await fixedProject('MI-04', [100000]);
    const ph = (await phaseOf('MI-04', 'P1')).id;
    expect((await f.call('P01', 'POST', '/projects/MI-04/fee-authorizations', { phase_id: ph, cumulative_percent: 50 })).status).toBe(200);
    const draft = await f.call('P10', 'POST', '/billing/drafts', { project: 'MI-04', cutoff_date: AS_OF });
    expect(draft.status, JSON.stringify(draft.body)).toBe(200);
    const over = await opening('P01', ph, { opening_billed: 60000 });
    expect(over.status).toBe(400);
    expect(over.body.error.details[0]).toMatchObject({ field: 'opening_billed', code: 'over_fee' });
    expect(over.body.error.message).toMatch(/already claimed in Practice/);
    expect((await opening('P01', ph, { opening_billed: 50000 })).status).toBe(200);
    // (b) milestones: MI-02's 1,00,000 fee has 60,000 opening billed and 40,000 scheduled; nothing more fits.
    const cd = (await phaseOf('MI-02', 'CD')).id;
    const full = await opening('P01', cd, { opening_billed: 70000 });
    expect(full.status).toBe(400);
    expect(full.body.error.details[0]).toMatchObject({ field: 'opening_billed', code: 'over_fee' });
    // Lowering it is always allowed, and raising it back within the room too.
    expect((await opening('P01', cd, { opening_billed: 50000 })).status).toBe(200);
    expect((await opening('P01', cd, { opening_billed: 60000 })).status).toBe(200);
    // (c) NTE: the same cap the CSV import checks (PRJ-02's additional services, cap 1,00,000).
    const as = (await phaseOf('PRJ-02', 'AS')).id;
    const cap = await opening('P01', as, { opening_billed: 100001 });
    expect(cap.status).toBe(400);
    expect(cap.body.error.details[0]).toMatchObject({ field: 'opening_billed', code: 'over_fee' });
    expect((await phaseOf('PRJ-02', 'AS')).opening_billed).toEqual({ amount: '0.00', currency: 'INR' });
  });

  it('opening hours count in health, the schedule and the overview', async () => {
    const h = await health('MI-01');
    expect(h.hours.actual).toBe('40.00');
    expect(h.fee).toMatchObject({ billed: { amount: '60000.00' } });
    // Health says which part of billed came from before Practice, so the web never reads it as unpaid.
    expect(h.fee.opening_billed).toEqual((await view('MI-01')).entitlement.opening_billed);
    expect(Number(h.fee.opening_billed.amount)).toBeGreaterThan(0);
    const sched = (await f.call('P01', 'GET', `/projects/MI-01/schedule?as_of=${AS_OF}`)).body;
    expect(sched.hours.actual).toBe('40.00');
    const row = (await f.call('P01', 'GET', `/overview?as_of=${AS_OF}`)).body.projects.find((p: any) => p.code === 'MI-01');
    expect(row.hours.actual).toBe('40.00');
  });

  it('who: projects.create or the project PM; others are refused', async () => {
    const p2 = (await phaseOf('MI-01', 'P2')).id;
    expect((await opening('P02', p2, { opening_hours: 5 })).status).toBe(200); // Vikram is MI-01's PM.
    expect((await view('MI-01', 'P02')).opening.editable).toBe(true);
    const staff = await opening('P04', p2, { opening_hours: 6 });
    expect(staff.status).toBe(403);
    const otherPm = await opening('P03', p2, { opening_hours: 6 });
    expect(otherPm.status).toBe(403);
    const ops = await opening('P10', p2, { opening_hours: 6 });
    expect(ops.status).toBe(403);
    expect(ops.body.error.capability).toBe('projects.create');
    expect((await view('MI-01', 'P10')).opening.editable).toBe(false);
    expect((await phaseOf('MI-01', 'P2')).opening_hours).toBe('5.00');
  });

  it('opening billed has the same visibility as the phase fee', async () => {
    // Rohan (staff) is on PRJ-01's team: he sees its phases with their fee, so he sees opening billed beside it.
    const cd = (await view('PRJ-01')).phases.find((p: any) => p.code === 'CD');
    expect((await opening('P01', cd.id, { opening_billed: 1000 })).status).toBe(200);
    const asStaff = (await f.call('P04', 'GET', '/projects/PRJ-01')).body.phases.find((p: any) => p.code === 'CD');
    expect(asStaff.fee).toEqual(cd.fee);
    expect(asStaff.opening_billed).toEqual({ amount: '1000.00', currency: 'INR' });
    // A project he is not on shows him neither.
    expect((await f.call('P04', 'GET', '/projects/MI-01')).status).not.toBe(200);
    expect((await opening('P01', cd.id, { opening_billed: 0 })).status).toBe(200);
  });

  it('validates every field, naming it', async () => {
    const p2 = (await phaseOf('MI-01', 'P2')).id;
    for (const [payload, field] of [
      [{ opening_hours: -1 }, 'opening_hours'], [{ opening_hours: 'lots' }, 'opening_hours'], [{ opening_hours: 100000 }, 'opening_hours'], [{ opening_hours: 1.234 }, 'opening_hours'],
      [{ opening_billed: -5 }, 'opening_billed'], [{ opening_billed: 1.234 }, 'opening_billed'], [{ opening_billed: 200001 }, 'opening_billed'],
      [{ as_of: '31-10-2026' }, 'as_of'], [{ as_of: '2099-01-01' }, 'as_of'],
    ] as const) {
      const r = await opening('P01', p2, payload);
      expect(r.status, JSON.stringify(payload)).toBe(400);
      expect(r.body.error.details[0].field).toBe(field);
    }
    expect((await f.call('P01', 'PUT', '/phases/not-a-uuid/opening', { opening_hours: 1 })).status).toBe(404);
    // Clearing the as-of date.
    expect((await opening('P01', p2, { as_of: null })).body.opening_as_of).toBeNull();
  });

  it('an archived project must be restored first', async () => {
    await fixedProject('MI-03', [50000]);
    const ph = (await phaseOf('MI-03', 'P1')).id;
    expect((await f.call('P01', 'PUT', '/projects/MI-03/status', { status: 'Archived', reason: 'Test' })).status).toBe(200);
    expect((await opening('P01', ph, { opening_hours: 1 })).status).toBe(409);
    expect((await view('MI-03')).opening.editable).toBe(false);
  });
});

describe('POST /imports/projects: CSV import', () => {
  const good = () => csvOf([
    { project_code: 'IMP-01', project_name: 'Koramangala Villa', client: 'Mehta Family Trust', pm_email: 'p02@meridian.demo', billing_method: 'Fixed percent', contracted_fee: '6,00,000',
      phase_code: 'CD', phase_name: 'Concept design', phase_fee: '2,00,000', start: '01/04/2026', end: '30/06/2026', hours_budget: '120', opening_hours: '110', opening_billed: '₹2,00,000', status: 'Complete', opening_as_of: '31/10/2026' },
    { project_code: 'IMP-01', phase_code: 'WD', phase_name: 'Working drawings', phase_fee: '400000', start: '2026-07-01', end: '2027-01-31', hours_budget: '300', opening_hours: '80.5', opening_billed: '50000', status: 'In progress' },
    { project_code: 'IMP-02', project_name: 'Indiranagar Cafe', client: 'lakeview trust', pm_email: 'P03@MERIDIAN.DEMO', billing_method: 'hourly',
      phase_code: 'DD', phase_name: 'Design development', opening_hours: '12', opening_billed: '18000' },
    { project_code: 'IMP-03', project_name: 'Second Mehta job', client: 'Mehta Family Trust', pm_email: 'p01@meridian.demo', billing_method: 'hourly_nte', contracted_fee: '50000',
      phase_code: 'AS', phase_name: 'Advisory' },
  ]);

  it('a dry run checks the file, shows what it would create and writes nothing', async () => {
    const before = await projectCount();
    const r = await callCsv('P01', good(), true);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ dry_run: true, valid: true, errors: [], rows: 4, new_clients: ['Mehta Family Trust'] });
    expect(r.body.projects).toHaveLength(3);
    expect(r.body.projects[0]).toMatchObject({
      row: 2, code: 'IMP-01', client: 'Mehta Family Trust', client_new: true, pm: { id: f.id('P02') }, billing_method: 'fixed_percent', contracted_fee: { amount: '600000.00' },
      phases: 2, opening_hours: '190.50', opening_billed: { amount: '250000.00' }, opening_as_of: '2026-10-31',
    });
    expect(r.body.projects[1]).toMatchObject({ code: 'IMP-02', client: 'lakeview trust', client_new: false, pm: { id: f.id('P03') } });
    expect(await projectCount()).toBe(before);
    expect((await f.owner.query(`select 1 from client where name = 'Mehta Family Trust'`)).rowCount).toBe(0);
  });

  it('lists every problem by row and field', async () => {
    const csv = csvOf([
      { project_code: 'PRJ-01', project_name: 'Taken', client: 'X', pm_email: 'p02@meridian.demo', billing_method: 'hourly', phase_code: 'A', phase_name: 'A' },
      { project_code: 'BAD-01', project_name: 'Bad one', client: 'X', pm_email: 'nobody@nowhere.in', billing_method: 'barter', phase_code: 'A', phase_name: 'A', start: '2026-13-01', end: '2026-12-01' },
      { project_code: 'BAD-02', project_name: 'Fees', client: 'X', pm_email: 'p04@meridian.demo', billing_method: 'fixed_percent', contracted_fee: '100000', phase_code: 'A', phase_name: 'A', phase_fee: '30000', opening_billed: '40000' },
      { project_code: 'BAD-02', project_name: 'Fees renamed', phase_code: 'a', phase_name: 'Again', phase_fee: '50000', status: 'Done' },
      { project_code: 'BAD-03', project_name: 'Hourly', client: 'X', pm_email: 'p02@meridian.demo', billing_method: 'hourly', phase_code: 'A', phase_name: 'A', phase_fee: '1000', start: '2026-01-01', hours_budget: '-3' },
      { project_code: '', project_name: 'No code' },
    ]);
    const r = await callCsv('P01', csv, true);
    expect(r.status).toBe(200);
    expect(r.body.valid).toBe(false);
    const has = (row: number, field: string) => r.body.errors.some((e: any) => e.row === row && e.field === field);
    expect(has(2, 'project_code')).toBe(true); // PRJ-01 exists
    expect(has(3, 'pm_email')).toBe(true);
    expect(has(3, 'billing_method')).toBe(true);
    expect(has(3, 'start')).toBe(true);
    expect(has(4, 'pm_email')).toBe(true); // Rohan is staff
    expect(has(4, 'phase_fee')).toBe(true); // 30,000 + 50,000 is not 1,00,000
    expect(has(4, 'opening_billed')).toBe(true); // more than the phase fee
    expect(has(5, 'project_name')).toBe(true); // differs from row 4
    expect(has(5, 'phase_code')).toBe(true); // A twice (case ignored)
    expect(has(5, 'status')).toBe(true);
    expect(has(6, 'phase_fee')).toBe(true); // fee on an hourly project
    expect(has(6, 'end')).toBe(true); // start without end
    expect(has(6, 'hours_budget')).toBe(true);
    expect(has(7, 'project_code')).toBe(true);
    for (const e of r.body.errors) expect(typeof e.message).toBe('string');
  });

  it('a missing column or an empty file is reported on row 1', async () => {
    const r = await callCsv('P01', 'project_code,project_name\r\nA,B', true);
    expect(r.body.valid).toBe(false);
    expect(r.body.errors.map((e: any) => e.field)).toEqual(expect.arrayContaining(['client', 'pm_email', 'billing_method', 'phase_code', 'phase_name']));
    expect((await callCsv('P01', '', true)).body.errors[0]).toMatchObject({ row: 1, field: 'file' });
    expect((await callCsv('P01', HEADER, true)).body.errors[0]).toMatchObject({ field: 'file' });
    const extra = await callCsv('P01', good().replace(HEADER, `${HEADER},notes`), true);
    expect(extra.body.ignored_columns).toEqual(['notes']);
  });

  it('a commit with problems is 422 and writes nothing', async () => {
    const before = await projectCount();
    const csv = good().replace('p01@meridian.demo', 'nobody@nowhere.in');
    const r = await callCsv('P01', csv, false);
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('IMPORT_INVALID');
    expect(r.body.error.details[0]).toMatchObject({ row: 5, field: 'pm_email' });
    expect(await projectCount()).toBe(before);
  });

  it('commits in one go: projects, phases, fees, budgets, opening balances and one new client', async () => {
    const r = await callCsv('P01', good(), false);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ dry_run: false, valid: true, clients_created: 1 });
    expect(r.body.created.map((x: any) => x.code)).toEqual(['IMP-01', 'IMP-02', 'IMP-03']);
    expect((await f.owner.query(`select count(*) n from client where name = 'Mehta Family Trust'`)).rows[0].n).toBe('1');

    const p = await view('IMP-01');
    expect(p).toMatchObject({ client: 'Mehta Family Trust', status: 'Active', pm: { ref_code: 'P02' }, opening: { as_of: '2026-10-31' } });
    expect(p.hours).toEqual({ budget: '420.00', actual: '190.50', forecast: '190.50' });
    expect(p.phases.map((x: any) => [x.code, x.status, x.start_date, x.end_date, x.budget_hours, x.opening_hours, x.opening_billed.amount, x.fee.amount, x.delivery_progress_pct])).toEqual([
      ['CD', 'Complete', '2026-04-01', '2026-06-30', '120.00', '110.00', '200000.00', '200000.00', 100],
      ['WD', 'In progress', '2026-07-01', '2027-01-31', '300.00', '80.50', '50000.00', '400000.00', 0],
    ]);
    expect(p.entitlement).toMatchObject({ contracted: { amount: '600000.00' }, invoiced: { amount: '250000.00' }, entitled: { amount: '250000.00' } });
    const h = await health('IMP-01');
    expect(h.hours.actual).toBe('190.50');
    expect(h.fee.billed.amount).toBe('250000.00');
    expect(h.margin.missing).toContain('Imported opening hours have no stored cost');

    const p2 = await view('IMP-02');
    expect(p2).toMatchObject({ client: 'Lakeview Trust', pm: { ref_code: 'P03' } });
    // No opening_as_of given but opening balances present: the studio's today.
    expect(p2.opening.as_of).toBe((await f.call('P01', 'GET', '/projects/health')).body.today);
    expect(p2.entitlement).toMatchObject({ invoiced: { amount: '18000.00' }, entitled: { amount: '18000.00' } });
    const nte = (await f.owner.query(`select c.cap_amount, c.contracted_amount, c.billing_method from fee_component c join project p on p.id = c.project_id where p.code = 'IMP-03'`)).rows[0];
    expect(nte).toEqual({ cap_amount: '50000.00', contracted_amount: null, billing_method: 'hourly_nte' });
    expect((await view('IMP-03')).opening.as_of).toBeNull();
    // The PM sees their imported project; the import is audited per project.
    expect((await f.call('P02', 'GET', '/projects/IMP-01')).status).toBe(200);
    const audits = (await f.owner.query(`select new from audit_event where record_type = 'project' and action = 'import' order by created_at`)).rows;
    expect(audits.map((a) => a.new.code)).toEqual(['IMP-01', 'IMP-02', 'IMP-03']);
    expect(audits[0].new).toMatchObject({ opening_hours: '190.50', opening_billed: '250000.00', opening_as_of: '2026-10-31' });

    // The same file again: every project already exists.
    const again = await callCsv('P01', good(), true);
    expect(again.body.valid).toBe(false);
    expect(again.body.errors.filter((e: any) => e.field === 'project_code').map((e: any) => e.row)).toEqual([2, 4, 5]);
  });

  it('takes JSON { csv } too, and refuses a request with no file', async () => {
    const r = await f.call('P01', 'POST', '/imports/projects?dry_run=true', { csv: good().replace(/IMP-0/g, 'JSN-0') });
    expect(r.status).toBe(200);
    expect(r.body.valid).toBe(true);
    const none = await f.call('P01', 'POST', '/imports/projects?dry_run=true', {});
    expect(none.status).toBe(400);
    expect(none.body.error.details[0].field).toBe('csv');
  });

  it('reads dry_run strictly: TRUE is a dry run, a value it does not know is a 400, never a commit', async () => {
    const before = await projectCount();
    const csv = good().replace(/IMP-0/g, 'DRY-0');
    const upper = await f.call('P01', 'POST', '/imports/projects?dry_run=TRUE', { csv });
    expect(upper.status).toBe(200);
    expect(upper.body.dry_run).toBe(true);
    for (const v of ['yes', 'on', 'maybe']) {
      const r = await f.call('P01', 'POST', `/imports/projects?dry_run=${v}`, { csv });
      expect(r.status, v).toBe(400);
      expect(r.body.error.details[0]).toMatchObject({ field: 'dry_run', code: 'enum' });
    }
    expect(await projectCount()).toBe(before);
  });

  it('needs projects.create', async () => {
    for (const ref of ['P02', 'P04', 'P10']) {
      const r = await callCsv(ref, good(), true);
      expect(r.status, ref).toBe(403);
      expect(r.body.error.capability).toBe('projects.create');
    }
    expect((await f.call('P04', 'GET', '/imports/projects/template')).status).toBe(403);
  });

  it('the template lists the columns', async () => {
    const token = await f.login('P01');
    const res = await f.app.inject({ method: 'GET', url: '/api/v1/imports/projects/template', cookies: { ams_session: token } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.body.trim()).toBe(HEADER);
  });

  it('refuses over 2,000 rows or over 1 MB', async () => {
    const many = [HEADER, ...Array.from({ length: 2001 }, (_, i) => `BIG-${i},Big,X,p02@meridian.demo,hourly,,A,A`)].join('\n');
    const r = await callCsv('P01', many, true);
    expect(r.status).toBe(413);
    expect(r.body.error.code).toBe('IMPORT_TOO_LARGE');
    const big = `${HEADER}\n${'x'.repeat(1024 * 1024 + 10)}`;
    const r2 = await callCsv('P01', big, true);
    expect(r2.status).toBe(413);
  });
});
