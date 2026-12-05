import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshApp, type Fresh } from './helpers';

/** Project details (site, area, client contact, client GSTIN and state) and the studio's phase templates. */
let f: Fresh;
beforeAll(async () => { f = await freshApp(); });
afterAll(async () => { await f?.close(); });

const GSTIN_KA = '29ABCDE1234F1Z5';
const GSTIN_MH = '27ABCDE1234F1Z5';
const auditRows = async (type: string, id: string) =>
  (await f.owner.query('select action, previous, new from audit_event where record_type = $1 and record_id = $2 order by created_at', [type, id])).rows;

describe('project details', () => {
  it('starts empty and is read by anyone who can see the project', async () => {
    const r = await f.call('P04', 'GET', '/projects/PRJ-01/details');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      code: 'PRJ-01', site_address: null, city: null, pin_code: null, built_up_area: null, built_up_area_unit: null,
      client_contact_name: null, client_contact_phone: null, client_contact_email: null,
      client: { name: 'Lakeview Trust', gstin: null, state: null },
      permissions: { edit: false },
    });
    // P06 is not on PRJ-01.
    expect((await f.call('P06', 'GET', '/projects/PRJ-01/details')).status).toBe(403);
    expect((await f.call('P01', 'GET', '/projects/NOPE/details')).status).toBe(404);
  });

  it('the PM saves the site, area and contact; the principal the client GSTIN; the state follows the GSTIN; both records are audited', async () => {
    const pm = await f.call('P02', 'PUT', '/projects/PRJ-01/details', {
      site_address: '  14 Lake Road, Ulsoor ', city: 'Bengaluru', pin_code: '560 008', built_up_area: 4200.5, built_up_area_unit: 'sq ft',
      client_contact_name: 'Ravi Menon', client_contact_phone: '+91 98450 12345', client_contact_email: 'ravi@lakeview.example',
    });
    expect(pm.status).toBe(200);
    expect(pm.body.permissions).toEqual({ edit: true, edit_client: false });
    const r = await f.call('P01', 'PUT', '/projects/PRJ-01/details', { client_gstin: '29abcde1234f1z5' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      site_address: '14 Lake Road, Ulsoor', city: 'Bengaluru', pin_code: '560008', built_up_area: '4200.50', built_up_area_unit: 'sq ft',
      client_contact_name: 'Ravi Menon', client_contact_phone: '+91 98450 12345', client_contact_email: 'ravi@lakeview.example',
      client: { gstin: GSTIN_KA, state: 'Karnataka' }, permissions: { edit: true, edit_client: true },
    });
    const pid = (await f.owner.query(`select id from project where code = 'PRJ-01'`)).rows[0].id;
    const pa = await auditRows('project', pid);
    expect(pa.at(-1)).toMatchObject({ action: 'update_details', previous: { city: null }, new: { city: 'Bengaluru', pin_code: '560008', built_up_area: 4200.5 } });
    const ca = await auditRows('client', r.body.client.id);
    expect(ca.at(-1)).toMatchObject({ action: 'update_details', previous: { gstin: null, state: null }, new: { gstin: GSTIN_KA, state: 'Karnataka' } });
    // The wizard's client list carries the stored GSTIN and state.
    expect((await f.call('P01', 'GET', '/clients')).body.data.find((c: any) => c.id === r.body.client.id)).toMatchObject({ gstin: GSTIN_KA, state: 'Karnataka' });
    // Saving the same value again writes no audit row.
    const again = await f.call('P02', 'PUT', '/projects/PRJ-01/details', { city: 'Bengaluru' });
    expect(again.status).toBe(200);
    expect((await auditRows('project', pid)).length).toBe(pa.length);
  });

  it('a PM without projects.create cannot change the client GSTIN or state, which every project of the client shares', async () => {
    const before = (await f.call('P01', 'GET', '/projects/PRJ-01/details')).body.client;
    for (const body of [{ client_gstin: GSTIN_MH, client_state: 'Maharashtra' }, { client_gstin: null }, { client_gstin: '29AAACH1234K1Z2', city: 'Kochi' }]) {
      const r = await f.call('P02', 'PUT', '/projects/PRJ-01/details', body);
      expect(r.status, JSON.stringify(body)).toBe(403);
      expect(r.body.error).toMatchObject({ code: 'FORBIDDEN_CAPABILITY', capability: 'projects.create' });
    }
    const after = (await f.call('P01', 'GET', '/projects/PRJ-01/details')).body;
    expect(after.client).toEqual(before);
    expect(after.city).toBe('Bengaluru');
    // Sending the stored values back is no change, so the PM's save of other fields goes through.
    expect((await f.call('P02', 'PUT', '/projects/PRJ-01/details', { client_gstin: before.gstin, client_state: before.state, city: 'Bengaluru' })).status).toBe(200);
  });

  it('refuses clearing the state while the GSTIN stays (it would only be filled back in)', async () => {
    const r = await f.call('P01', 'PUT', '/projects/PRJ-01/details', { client_state: null });
    expect(r.status).toBe(400);
    expect(r.body.error.details[0]).toMatchObject({ field: 'client_state', code: 'gstin_set' });
    expect((await f.call('P01', 'GET', '/projects/PRJ-01/details')).body.client).toMatchObject({ gstin: GSTIN_KA, state: 'Karnataka' });
  });

  it('validates PIN, GSTIN (length, state code, shape, state agreement), area and unit, phone and email', async () => {
    const put = (body: object) => f.call('P01', 'PUT', '/projects/PRJ-01/details', body);
    const field = async (body: object) => { const r = await put(body); expect(r.status).toBe(400); return [r.body.error.details[0].field, r.body.error.details[0].code]; };
    expect(await field({ pin_code: '56000' })).toEqual(['pin_code', 'format']);
    expect(await field({ pin_code: '060008' })).toEqual(['pin_code', 'format']);
    expect(await field({ client_gstin: '29ABCDE1234F1Z' })).toEqual(['client_gstin', 'length']);
    expect(await field({ client_gstin: '40ABCDE1234F1Z5' })).toEqual(['client_gstin', 'state_code']);
    expect(await field({ client_gstin: '29ABCD11234F1Z5' })).toEqual(['client_gstin', 'format']);
    expect(await field({ client_gstin: '29ABCDE1234F1X5' })).toEqual(['client_gstin', 'format']);
    // The client is in Karnataka now; a Maharashtra GSTIN disagrees until the state changes with it.
    expect(await field({ client_gstin: GSTIN_MH })).toEqual(['client_gstin', 'state_mismatch']);
    expect(await field({ client_state: 'Kerala' })).toEqual(['client_state', 'state_mismatch']);
    expect(await field({ client_state: 'Atlantis' })).toEqual(['client_state', 'enum']);
    expect(await field({ built_up_area: -4 })).toEqual(['built_up_area', 'range']);
    const big = await put({ built_up_area: 99999999999 });
    expect(big.body.error).toMatchObject({ message: 'The built-up area is at most 9,999,999,999.99.', details: [{ field: 'built_up_area', code: 'range' }] });
    expect(await field({ built_up_area: 'big' })).toEqual(['built_up_area', 'number']);
    expect(await field({ built_up_area: 10.123 })).toEqual(['built_up_area', 'precision']);
    expect(await field({ built_up_area_unit: 'acres' })).toEqual(['built_up_area_unit', 'enum']);
    expect(await field({ built_up_area_unit: '' })).toEqual(['built_up_area_unit', 'required']);
    expect(await field({ client_contact_phone: 'call me' })).toEqual(['client_contact_phone', 'format']);
    expect(await field({ client_contact_email: 'ravi.example' })).toEqual(['client_contact_email', 'format']);
    expect(await field({ site_address: 'x'.repeat(501) })).toEqual(['site_address', 'length']);
    // Nothing above was stored.
    const now = (await f.call('P01', 'GET', '/projects/PRJ-01/details')).body;
    expect(now).toMatchObject({ pin_code: '560008', built_up_area: '4200.50', client: { gstin: GSTIN_KA, state: 'Karnataka' } });
  });

  it('changes the GSTIN and state together, switches units, and clears fields with null', async () => {
    const r = await f.call('P01', 'PUT', '/projects/PRJ-01/details', { client_gstin: GSTIN_MH, client_state: 'Maharashtra', built_up_area_unit: 'sq m', city: null, client_contact_phone: '' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ city: null, client_contact_phone: null, built_up_area: '4200.50', built_up_area_unit: 'sq m', client: { gstin: GSTIN_MH, state: 'Maharashtra' } });
    const cleared = await f.call('P01', 'PUT', '/projects/PRJ-01/details', { built_up_area: null, client_gstin: null });
    expect(cleared.body).toMatchObject({ built_up_area: null, built_up_area_unit: null, client: { gstin: null, state: 'Maharashtra' } });
  });

  it('only people who plan the project change it; staff, finance and other PMs get 403; an archived project is 409', async () => {
    expect((await f.call('P04', 'PUT', '/projects/PRJ-01/details', { city: 'Mysuru' })).status).toBe(403);
    // P03 leads PRJ-02, not PRJ-01, and cannot see PRJ-01.
    expect((await f.call('P03', 'PUT', '/projects/PRJ-01/details', { city: 'Mysuru' })).status).toBe(403);
    // P10 (operations and finance) sees every project but plans none by default.
    expect((await f.call('P10', 'PUT', '/projects/PRJ-01/details', { city: 'Mysuru' })).status).toBe(403);
    const pid = (await f.owner.query(`select id from project where code = 'PRJ-01'`)).rows[0].id;
    await f.owner.query(`update project set status = 'Archived' where id = $1`, [pid]);
    const closed = await f.call('P01', 'PUT', '/projects/PRJ-01/details', { city: 'Mysuru' });
    expect(closed.status).toBe(409);
    expect((await f.call('P01', 'GET', '/projects/PRJ-01/details')).body.permissions.edit).toBe(false);
    await f.owner.query(`update project set status = 'Active' where id = $1`, [pid]);
  });

  it('the wizard may send details with POST /projects; bad details roll the whole project back', async () => {
    const clientId = (await f.call('P01', 'GET', '/clients')).body.data.find((c: any) => c.name === 'Heritage Hospitality').id;
    const base = {
      name: 'Heritage Wing', client_id: clientId, pm_id: f.id('P02'), billing_method: 'hourly',
      phases: [{ code: 'CD', name: 'Concept design' }],
    };
    const badOne = await f.call('P01', 'POST', '/projects', { ...base, code: 'PRJ-60', details: { pin_code: '12' } });
    expect(badOne.status).toBe(400);
    expect((await f.owner.query(`select 1 from project where code = 'PRJ-60'`)).rowCount).toBe(0);
    const ok = await f.call('P01', 'POST', '/projects', {
      ...base, code: 'PRJ-60',
      details: { site_address: 'Fort Road', city: 'Mysuru', pin_code: '570001', built_up_area: 1800, built_up_area_unit: 'sq m', client_contact_name: 'Leela Rao', client_gstin: '29AAACH1234K1Z2' },
    });
    expect(ok.status).toBe(200);
    const d = (await f.call('P01', 'GET', '/projects/PRJ-60/details')).body;
    expect(d).toMatchObject({ city: 'Mysuru', pin_code: '570001', built_up_area: '1800.00', built_up_area_unit: 'sq m', client_contact_name: 'Leela Rao', client: { gstin: '29AAACH1234K1Z2', state: 'Karnataka' } });
    // Without details, nothing changes on the client.
    const plain = await f.call('P01', 'POST', '/projects', { ...base, code: 'PRJ-61' });
    expect(plain.status).toBe(200);
    expect((await f.call('P01', 'GET', '/projects/PRJ-61/details')).body.client.gstin).toBe('29AAACH1234K1Z2');
  });

  it('RLS keeps details to the firm: the app role reads no other firm\'s project columns', async () => {
    const c = await f.appClient();
    try {
      const rows = (await c.query('select site_address from project')).rows;
      expect(rows).toHaveLength(0);
    } finally { await c.end(); }
  });
});

describe('phase templates', () => {
  it('seeds the three built-in templates on the first read, once, in order', async () => {
    expect((await f.owner.query('select count(*)::int as n from phase_template')).rows[0].n).toBe(0);
    const r = await f.call('P01', 'GET', '/phase-templates');
    expect(r.status).toBe(200);
    expect(r.body.can_manage).toBe(true);
    expect(r.body.data.map((t: any) => [t.name, t.billing_method, t.phases.length])).toEqual([
      ['Residential, 6 phases', 'fixed_percent', 6], ['Commercial, 5 phases', 'percent_construction', 5], ['Refit, 4 phases', 'fixed_percent', 4],
    ]);
    expect(r.body.data[2].phases.map((p: any) => [p.code, p.name, p.default_fee_pct])).toEqual([
      ['CD', 'Concept design', null], ['DD', 'Design development', null], ['WD', 'Working drawings', null], ['SS', 'Site supervision', null],
    ]);
    // Each seeded template is audited, by whoever's read added them.
    const seeded = async () => (await f.owner.query(`select record_id, actor_id, new from audit_event where record_type = 'phase_template' and action = 'seed' order by created_at`)).rows;
    expect((await seeded()).map((a) => `${a.new.name} by ${a.actor_id}`).sort()).toEqual(r.body.data.map((t: any) => `${t.name} by ${f.id('P01')}`).sort());
    const refit = (await seeded()).find((a) => a.new.name === 'Refit, 4 phases');
    expect(refit.record_id).toBe(r.body.data[2].id);
    expect(refit.new.phases).toEqual([{ code: 'CD', name: 'Concept design' }, { code: 'DD', name: 'Design development' }, { code: 'WD', name: 'Working drawings' }, { code: 'SS', name: 'Site supervision' }]);
    // Two reads at once still leave exactly three.
    await Promise.all([f.call('P01', 'GET', '/phase-templates'), f.call('P01', 'GET', '/phase-templates')]);
    expect((await f.owner.query('select count(*)::int as n from phase_template')).rows[0].n).toBe(3);
    expect(await seeded()).toHaveLength(3);
  });

  it('is read by those who create projects or manage settings, and changed only with firm.settings.manage', async () => {
    expect((await f.call('P04', 'GET', '/phase-templates')).status).toBe(403);
    expect((await f.call('P02', 'GET', '/phase-templates')).status).toBe(403);
    expect((await f.call('P10', 'GET', '/phase-templates')).status).toBe(403);
    expect((await f.call('P02', 'POST', '/phase-templates', { name: 'X', phases: [{ code: 'A', name: 'A' }] })).status).toBe(403);
    // A PM granted projects.create reads them for the wizard, but may not change them.
    await f.owner.query(
      `insert into permission_grant (firm_id, person_id, capability, scope_type, reason, sensitive, granted_by)
       values ($1, $2, 'projects.create', 'firm', 'test', false, $3)`, [f.firmId, f.id('P03'), f.id('P01')],
    );
    const r = await f.call('P03', 'GET', '/phase-templates');
    expect(r.status).toBe(200);
    expect(r.body.can_manage).toBe(false);
    expect((await f.call('P03', 'GET', '/phase-templates?include_archived=true')).body.data.every((t: any) => !t.archived)).toBe(true);
    expect((await f.call('P03', 'PUT', `/phase-templates/${r.body.data[0].id}`, { name: 'Mine' })).status).toBe(403);
    expect((await f.call('P03', 'PUT', '/phase-templates/order', { ids: [r.body.data[0].id] })).status).toBe(403);
  });

  it('creates a template with default fee percents, validating codes, names and the 100% total', async () => {
    const post = (body: object) => f.call('P01', 'POST', '/phase-templates', body);
    const field = async (body: object) => { const r = await post(body); expect(r.status).toBe(400); return [r.body.error.details[0].field, r.body.error.details[0].code]; };
    expect(await field({ name: ' ', phases: [{ code: 'A', name: 'A' }] })).toEqual(['name', 'required']);
    expect(await field({ name: 'Interior', phases: [] })).toEqual(['phases', 'required']);
    expect(await field({ name: 'Interior', phases: [{ code: 'A', name: 'A' }, { code: 'a', name: 'B' }] })).toEqual(['phases[1].code', 'duplicate']);
    expect(await field({ name: 'Interior', phases: [{ code: 'TOOLONGCODE1', name: 'A' }] })).toEqual(['phases[0].code', 'length']);
    expect(await field({ name: 'Interior', phases: [{ code: 'A', name: '' }] })).toEqual(['phases[0].name', 'required']);
    expect(await field({ name: 'Interior', phases: [{ code: 'A', name: 'A', default_fee_pct: 50 }, { code: 'B', name: 'B' }] })).toEqual(['phases', 'fee_pct_partial']);
    expect(await field({ name: 'Interior', phases: [{ code: 'A', name: 'A', default_fee_pct: 50 }, { code: 'B', name: 'B', default_fee_pct: 40 }] })).toEqual(['phases', 'fee_pct_sum']);
    expect(await field({ name: 'Interior', phases: [{ code: 'A', name: 'A', default_fee_pct: 101 }] })).toEqual(['phases[0].default_fee_pct', 'range']);
    expect(await field({ name: 'Interior', billing_method: 'barter', phases: [{ code: 'A', name: 'A' }] })).toEqual(['billing_method', 'enum']);
    const dup = await post({ name: 'refit, 4 PHASES', phases: [{ code: 'A', name: 'A' }] });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('DUPLICATE_NAME');

    const r = await post({
      name: 'Interior fit-out', billing_method: 'fixed_percent',
      phases: [{ code: 'BR', name: 'Brief', default_fee_pct: 10 }, { code: 'DS', name: 'Design', default_fee_pct: 45.5 }, { code: 'EX', name: 'Execution', default_fee_pct: '44.5' }],
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ name: 'Interior fit-out', billing_method: 'fixed_percent', position: 3, archived: false });
    expect(r.body.phases.map((p: any) => [p.position, p.code, p.default_fee_pct])).toEqual([[0, 'BR', '10.00'], [1, 'DS', '45.50'], [2, 'EX', '44.50']]);
    expect((await auditRows('phase_template', r.body.id))[0]).toMatchObject({ action: 'create' });
  });

  it('edits and reorders phases, reorders templates, archives and restores, auditing each change', async () => {
    const list = async (q = '') => (await f.call('P01', 'GET', `/phase-templates${q}`)).body.data as any[];
    const interior = (await list()).find((t) => t.name === 'Interior fit-out');
    const moved = await f.call('P01', 'PUT', `/phase-templates/${interior.id}`, {
      name: 'Interior fit-out, 3 phases',
      phases: [{ code: 'DS', name: 'Design', default_fee_pct: 45.5 }, { code: 'BR', name: 'Brief', default_fee_pct: 10 }, { code: 'EX', name: 'Execution', default_fee_pct: 44.5 }],
    });
    expect(moved.status).toBe(200);
    expect(moved.body.phases.map((p: any) => p.code)).toEqual(['DS', 'BR', 'EX']);
    const upd = (await auditRows('phase_template', interior.id)).at(-1);
    expect(upd).toMatchObject({ action: 'update', previous: { name: 'Interior fit-out' }, new: { name: 'Interior fit-out, 3 phases' } });
    expect(Object.keys(upd.new).sort()).toEqual(['name', 'phases']);

    const ids = (await list()).map((t) => t.id);
    const order = [ids[3], ids[0], ids[1], ids[2]];
    expect((await f.call('P01', 'PUT', '/phase-templates/order', { ids: ids.slice(1) })).status).toBe(400);
    expect((await f.call('P01', 'PUT', '/phase-templates/order', { ids: [ids[0], ids[0], ids[1], ids[2]] })).status).toBe(400);
    const re = await f.call('P01', 'PUT', '/phase-templates/order', { ids: order });
    expect(re.status).toBe(200);
    expect((await list()).map((t) => t.id)).toEqual(order);

    const commercial = (await list()).find((t) => t.name === 'Commercial, 5 phases');
    const arch = await f.call('P01', 'PUT', `/phase-templates/${commercial.id}`, { archived: true });
    expect(arch.status).toBe(200);
    expect((await list()).map((t) => t.name)).not.toContain('Commercial, 5 phases');
    expect((await list('?include_archived=true')).find((t) => t.id === commercial.id).archived).toBe(true);
    expect((await auditRows('phase_template', commercial.id)).at(-1)).toMatchObject({ action: 'archive' });
    // Archived templates are out of the order list; their name is free again.
    const reuse = await f.call('P01', 'POST', '/phase-templates', { name: 'Commercial, 5 phases', phases: [{ code: 'CD', name: 'Concept design' }] });
    expect(reuse.status).toBe(200);
    // Restoring it would clash with the new one.
    const clash = await f.call('P01', 'PUT', `/phase-templates/${commercial.id}`, { archived: false });
    expect(clash.status).toBe(409);
    const restored = await f.call('P01', 'PUT', `/phase-templates/${commercial.id}`, { archived: false, name: 'Commercial, classic' });
    expect(restored.status).toBe(200);
    expect((await list()).at(-1).id).toBe(commercial.id);
    expect((await auditRows('phase_template', commercial.id)).at(-1)).toMatchObject({ action: 'restore' });
    // Archiving every template does not bring the built-ins back.
    expect((await f.call('P01', 'PUT', `/phase-templates/${commercial.id}`, { archived: 'yes' })).status).toBe(400);
    expect((await f.call('P01', 'PUT', '/phase-templates/00000000-0000-4000-8000-000000000000', { name: 'Z' })).status).toBe(404);
    expect((await f.call('P01', 'PUT', '/phase-templates/not-a-uuid', { name: 'Z' })).status).toBe(404);
  });

  it('does not reseed a studio whose templates are all archived', async () => {
    for (const t of (await f.call('P01', 'GET', '/phase-templates')).body.data) {
      expect((await f.call('P01', 'PUT', `/phase-templates/${t.id}`, { archived: true })).status).toBe(200);
    }
    expect((await f.call('P01', 'GET', '/phase-templates')).body.data).toEqual([]);
    expect((await f.owner.query('select count(*)::int as n from phase_template')).rows[0].n).toBeGreaterThan(3);
  });

  it('RLS and forced RLS isolate templates per firm', async () => {
    const forced = (await f.owner.query(`select relname, relrowsecurity, relforcerowsecurity from pg_class where relname in ('phase_template', 'phase_template_phase') order by relname`)).rows;
    expect(forced).toEqual([
      { relname: 'phase_template', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'phase_template_phase', relrowsecurity: true, relforcerowsecurity: true },
    ]);
    const c = await f.appClient();
    try {
      // No firm set: the app role sees nothing and cannot write.
      expect((await c.query('select * from phase_template')).rows).toHaveLength(0);
      await expect(c.query(`insert into phase_template (firm_id, name) values ($1, 'Sneaky')`, [f.firmId])).rejects.toThrow();
      // Another firm id: still nothing of this firm.
      await c.query('begin');
      await c.query(`select set_config('app.firm_id', '00000000-0000-4000-8000-000000000001', true)`);
      expect((await c.query('select * from phase_template')).rows).toHaveLength(0);
      await c.query('rollback');
    } finally { await c.end(); }
  });
});
