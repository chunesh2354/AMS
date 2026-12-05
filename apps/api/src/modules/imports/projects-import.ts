import { fromPaise, PHASE_STATUSES, toPaise } from '@ams/domain';
import { audit } from '../../audit/audit';
import { hours, money } from '../../http/responses';
import { MONEY_MAX } from '../../http/validation';
import type { Actor } from '../../auth/actor';
import type { Tx } from '../../db/pool';
import { defaultPrincipal } from '../projects/projects.routes';
import { CsvError, headerKey, parseCsv } from './csv';

/**
 * CSV import of projects and phases (moving in). One row per phase; the rows of a project share its code, and the
 * project columns (name, client, PM email, billing method, contracted fee, opening as of) are given on its first row
 * and either repeated or left blank on the others. Everything is checked before anything is written; a commit writes
 * every project in the caller's one transaction, or nothing.
 */

/** The template's columns, in order. opening_as_of is optional (the date the opening balances were taken). */
export const IMPORT_COLUMNS = [
  'project_code', 'project_name', 'client', 'pm_email', 'billing_method', 'contracted_fee',
  'phase_code', 'phase_name', 'phase_fee', 'start', 'end', 'hours_budget', 'opening_hours', 'opening_billed', 'status', 'opening_as_of',
] as const;
type Column = (typeof IMPORT_COLUMNS)[number];
const REQUIRED_COLUMNS: Column[] = ['project_code', 'project_name', 'client', 'pm_email', 'billing_method', 'phase_code', 'phase_name'];
const PROJECT_COLUMNS: Column[] = ['project_name', 'client', 'pm_email', 'billing_method', 'contracted_fee', 'opening_as_of'];

export const IMPORT_MAX_BYTES = 1024 * 1024;
export const IMPORT_MAX_ROWS = 2000;
const HOURS_MAX = 99_999.99;
const BILLING_METHODS = ['fixed_milestone', 'fixed_percent', 'hourly', 'hourly_nte', 'percent_construction', 'consultant_recharge'];
const FIXED = ['fixed_percent', 'fixed_milestone'];
/** Plain-words names a studio may type for a fee basis. */
const METHOD_ALIASES: Record<string, string> = {
  fixed_fee: 'fixed_percent', fixed: 'fixed_percent', fixed_fee_by_stage: 'fixed_percent', fixed_percentage: 'fixed_percent',
  milestone: 'fixed_milestone', milestones: 'fixed_milestone', fixed_fee_by_milestone: 'fixed_milestone',
  hourly_with_cap: 'hourly_nte', hourly_not_to_exceed: 'hourly_nte', nte: 'hourly_nte',
  percent_of_construction: 'percent_construction', percentage_of_construction: 'percent_construction', percent_of_construction_cost: 'percent_construction',
  recharge: 'consultant_recharge',
};
const LIMITS = { project_code: 40, project_name: 200, client: 200, phase_code: 20, phase_name: 120 } as const;

export type ImportError = { row: number; field: string; message: string };

type PhasePlan = {
  row: number; code: string; name: string; fee: number | null; start: string | null; end: string | null;
  budget: number | null; openingHours: number; openingBilled: number; status: string;
};
type ProjectPlan = {
  row: number; code: string; name: string; client: string; clientId: string | null; pmId: string | null; pmName: string | null;
  method: string | null; contracted: number | null; asOf: string | null; phases: PhasePlan[];
};

export class ImportTooLarge extends Error {}

/** Rupees as typed in a spreadsheet: "24,00,000", "₹ 4,00,000.50", "Rs. 1200". Null when blank; NaN when not a number. */
export function parseMoneyCell(v: string): number | null {
  const s = v.trim().replace(/^(₹|rs\.?|inr)\s*/i, '').replace(/[,\s]/g, '');
  if (s === '') return null;
  if (!/^\d+(\.\d+)?$/.test(s)) return NaN;
  return Number(s);
}
/** Hours: a plain number, commas allowed. Null when blank; NaN when not a number. */
export function parseNumberCell(v: string): number | null {
  const s = v.trim().replace(/,/g, '');
  if (s === '') return null;
  if (!/^\d+(\.\d+)?$/.test(s)) return NaN;
  return Number(s);
}
/** A date as YYYY-MM-DD, or DD/MM/YYYY or DD-MM-YYYY (the Indian day-first order). Null when blank; '' when not a real date. */
export function parseDateCell(v: string): string | null {
  const s = v.trim();
  if (s === '') return null;
  let y: number; let m: number; let d: number;
  let hit = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (hit) { y = Number(hit[1]); m = Number(hit[2]); d = Number(hit[3]); } else {
    hit = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s);
    if (!hit) return '';
    d = Number(hit[1]); m = Number(hit[2]); y = Number(hit[3]);
  }
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d || y < 1900 || y > 2200) return '';
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
const twoDecimals = (n: number) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6;
export function normalizeMethod(v: string): string | null {
  const k = headerKey(v);
  if (BILLING_METHODS.includes(k)) return k;
  return METHOD_ALIASES[k] ?? null;
}

type Cells = Partial<Record<Column, string>>;

/**
 * Reads and checks the file. Returns the plan (projects with their phases), per-row errors and the columns it ignored.
 * Throws ImportTooLarge over 1 MB or 2,000 rows. Lookups (existing codes, clients, PMs) run in this transaction.
 */
export async function planImport(tx: Tx, csv: string, today: string) {
  if (Buffer.byteLength(csv, 'utf8') > IMPORT_MAX_BYTES) throw new ImportTooLarge('The file is over 1 MB. Split it into smaller files.');
  const errors: ImportError[] = [];
  const err = (row: number, field: string, message: string) => { errors.push({ row, field, message }); };
  let rows;
  try { rows = parseCsv(csv); } catch (e) {
    if (e instanceof CsvError) return { projects: [] as ProjectPlan[], errors: [{ row: e.line, field: 'file', message: e.message }], ignored: [] as string[], rows: 0 };
    throw e;
  }
  if (!rows.length) return { projects: [] as ProjectPlan[], errors: [{ row: 1, field: 'file', message: 'The file is empty. Start from the template.' }], ignored: [] as string[], rows: 0 };
  const header = rows[0]!.fields.map(headerKey);
  const data = rows.slice(1);
  if (data.length > IMPORT_MAX_ROWS) throw new ImportTooLarge(`The file has ${data.length} rows; at most ${IMPORT_MAX_ROWS} can be imported at once.`);
  const known = new Set<string>(IMPORT_COLUMNS);
  const ignored = header.filter((h) => h && !known.has(h));
  const missingCols = REQUIRED_COLUMNS.filter((c) => !header.includes(c));
  if (missingCols.length) {
    return { projects: [] as ProjectPlan[], errors: missingCols.map((c) => ({ row: 1, field: c, message: `The column ${c} is missing. Start from the template.` })), ignored, rows: data.length };
  }
  const dupCol = header.find((h, i) => h && known.has(h) && header.indexOf(h) !== i);
  if (dupCol) return { projects: [] as ProjectPlan[], errors: [{ row: 1, field: dupCol, message: `The column ${dupCol} appears twice.` }], ignored, rows: data.length };
  if (!data.length) return { projects: [] as ProjectPlan[], errors: [{ row: 2, field: 'file', message: 'The file has a header but no rows.' }], ignored, rows: 0 };

  const cellsOf = (r: { fields: string[] }): Cells => {
    const out: Cells = {};
    header.forEach((h, i) => { if (known.has(h)) out[h as Column] = (r.fields[i] ?? '').trim(); });
    return out;
  };

  // Group rows by project code, in file order.
  const groups = new Map<string, { row: number; cells: Cells }[]>();
  for (const r of data) {
    const cells = cellsOf(r);
    const code = cells.project_code ?? '';
    if (!code) { err(r.line, 'project_code', 'Give the project code.'); continue; }
    if (code.length > LIMITS.project_code) { err(r.line, 'project_code', `A project code is at most ${LIMITS.project_code} characters.`); continue; }
    const k = code.toLowerCase();
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push({ row: r.line, cells });
  }

  // Lookups, once each.
  const codes = [...groups.values()].map((g) => g[0]!.cells.project_code!);
  const taken = new Set((await tx.query('select lower(code) as code from project where lower(code) = any($1::text[])', [codes.map((c) => c.toLowerCase())])).rows.map((r) => r.code as string));
  const clients = new Map((await tx.query('select id, name from client')).rows.map((r) => [String(r.name).trim().toLowerCase(), r.id as string]));
  const pms = new Map((await tx.query(
    `select lower(p.work_email) as email, p.id, p.name,
       exists (select 1 from permission_grant g join permission_set s on s.id = g.permission_set_id where g.person_id = p.id and s.key in ('pm','principal')) as eligible
     from person p where p.employment_state = 'Active' and p.login_state <> 'Revoked'`,
  )).rows.map((r) => [r.email as string, r]));

  const projects: ProjectPlan[] = [];
  for (const group of groups.values()) {
    const first = group[0]!;
    const c0 = first.cells;
    // Project columns: from the first row that gives each; another row may repeat it or leave it blank, never differ.
    const pv: Partial<Record<Column, { value: string; row: number }>> = {};
    for (const g of group) {
      for (const col of PROJECT_COLUMNS) {
        const v = g.cells[col] ?? '';
        if (!v) continue;
        const had = pv[col];
        if (!had) pv[col] = { value: v, row: g.row };
        else if (had.value.toLowerCase() !== v.toLowerCase()) err(g.row, col, `${col} differs from row ${had.row} of ${c0.project_code}. Give a project's details once, or the same on every row.`);
      }
    }
    const val = (col: Column) => pv[col]?.value ?? '';
    const at = (col: Column) => pv[col]?.row ?? first.row;
    const plan: ProjectPlan = { row: first.row, code: c0.project_code!, name: val('project_name'), client: val('client'), clientId: null, pmId: null, pmName: null, method: null, contracted: null, asOf: null, phases: [] };

    if (taken.has(plan.code.toLowerCase())) err(first.row, 'project_code', `Project ${plan.code} already exists in this studio.`);
    if (!plan.name) err(first.row, 'project_name', 'Give the project name.');
    else if (plan.name.length > LIMITS.project_name) err(at('project_name'), 'project_name', `A project name is at most ${LIMITS.project_name} characters.`);
    if (!plan.client) err(first.row, 'client', 'Give the client.');
    else if (plan.client.length > LIMITS.client) err(at('client'), 'client', `A client name is at most ${LIMITS.client} characters.`);
    else plan.clientId = clients.get(plan.client.toLowerCase()) ?? null;

    const email = val('pm_email').toLowerCase();
    if (!email) err(first.row, 'pm_email', 'Give the project manager’s work email.');
    else {
      const pm = pms.get(email);
      if (!pm) err(at('pm_email'), 'pm_email', `No active person in this studio has the email ${val('pm_email')}.`);
      else if (!pm.eligible) err(at('pm_email'), 'pm_email', `${pm.name} cannot manage projects: the PM must be a PM or a principal.`);
      else { plan.pmId = pm.id; plan.pmName = pm.name; }
    }

    const methodRaw = val('billing_method');
    if (!methodRaw) err(first.row, 'billing_method', 'Give the billing method.');
    else {
      plan.method = normalizeMethod(methodRaw);
      if (!plan.method) err(at('billing_method'), 'billing_method', `Billing method is one of ${BILLING_METHODS.join(', ')}.`);
    }
    const fixed = !!plan.method && FIXED.includes(plan.method);

    const feeRaw = val('contracted_fee');
    const fee = parseMoneyCell(feeRaw);
    if (fee != null && (!Number.isFinite(fee) || fee > MONEY_MAX || !twoDecimals(fee))) err(at('contracted_fee'), 'contracted_fee', 'The contracted fee must be an amount in rupees with at most two decimals.');
    else plan.contracted = fee;
    if (fixed && !(plan.contracted != null && plan.contracted > 0)) err(at('contracted_fee'), 'contracted_fee', 'A fixed fee needs the contracted fee, above zero.');
    if (plan.method === 'hourly_nte' && !(plan.contracted != null && plan.contracted > 0)) err(at('contracted_fee'), 'contracted_fee', 'An hourly fee with a cap needs the cap in contracted_fee, above zero.');

    const asOfRaw = val('opening_as_of');
    if (asOfRaw) {
      const d = parseDateCell(asOfRaw);
      if (!d) err(at('opening_as_of'), 'opening_as_of', 'opening_as_of must be a date as YYYY-MM-DD or DD/MM/YYYY.');
      else if (d > today) err(at('opening_as_of'), 'opening_as_of', 'opening_as_of cannot be after today.');
      else plan.asOf = d;
    }

    // Phases, one per row.
    const seen = new Map<string, number>();
    for (const g of group) {
      const c = g.cells;
      const row = g.row;
      const code = c.phase_code ?? ''; const name = c.phase_name ?? '';
      if (!code) err(row, 'phase_code', 'Give the phase code.');
      else if (code.length > LIMITS.phase_code) err(row, 'phase_code', `A phase code is at most ${LIMITS.phase_code} characters.`);
      else if (seen.has(code.toLowerCase())) err(row, 'phase_code', `Phase ${code} is already on row ${seen.get(code.toLowerCase())} of ${plan.code}.`);
      else seen.set(code.toLowerCase(), row);
      if (!name) err(row, 'phase_name', 'Give the phase name.');
      else if (name.length > LIMITS.phase_name) err(row, 'phase_name', `A phase name is at most ${LIMITS.phase_name} characters.`);

      const ph: PhasePlan = { row, code, name, fee: null, start: null, end: null, budget: null, openingHours: 0, openingBilled: 0, status: 'Not started' };
      const pf = parseMoneyCell(c.phase_fee ?? '');
      if (pf != null && (!Number.isFinite(pf) || pf > MONEY_MAX || !twoDecimals(pf))) err(row, 'phase_fee', 'The phase fee must be an amount in rupees with at most two decimals.');
      else ph.fee = pf;
      if (fixed && ph.fee == null && group.length > 1) err(row, 'phase_fee', 'A fixed fee needs a fee for every phase.');
      if (plan.method && !fixed && ph.fee != null && ph.fee > 0) err(row, 'phase_fee', 'Phase fees apply to a fixed fee only. Leave phase_fee blank.');

      const s = c.start ? parseDateCell(c.start) : null;
      const e = c.end ? parseDateCell(c.end) : null;
      if (s === '') err(row, 'start', 'start must be a date as YYYY-MM-DD or DD/MM/YYYY.');
      if (e === '') err(row, 'end', 'end must be a date as YYYY-MM-DD or DD/MM/YYYY.');
      if (s !== '' && e !== '') {
        if ((s == null) !== (e == null)) err(row, s == null ? 'start' : 'end', 'Give a phase both a start and an end date, or neither.');
        else if (s && e && s > e) err(row, 'start', 'The start date must be on or before the end date.');
        else { ph.start = s; ph.end = e; }
      }
      const hb = parseNumberCell(c.hours_budget ?? '');
      if (hb != null && (!Number.isFinite(hb) || hb > HOURS_MAX || !twoDecimals(hb))) err(row, 'hours_budget', `The hours budget must be from 0 to ${HOURS_MAX} h.`);
      else ph.budget = hb;
      const oh = parseNumberCell(c.opening_hours ?? '');
      if (oh != null && (!Number.isFinite(oh) || oh > HOURS_MAX || !twoDecimals(oh))) err(row, 'opening_hours', `Opening hours must be from 0 to ${HOURS_MAX} h.`);
      else ph.openingHours = oh ?? 0;
      const ob = parseMoneyCell(c.opening_billed ?? '');
      if (ob != null && (!Number.isFinite(ob) || ob > MONEY_MAX || !twoDecimals(ob))) err(row, 'opening_billed', 'Opening billed must be an amount in rupees with at most two decimals.');
      else ph.openingBilled = ob ?? 0;
      const st = c.status ?? '';
      if (st) {
        const hit = PHASE_STATUSES.find((x) => x.toLowerCase() === st.toLowerCase());
        if (!hit) err(row, 'status', `A phase status is one of ${PHASE_STATUSES.join(', ')}.`);
        else ph.status = hit;
      }
      plan.phases.push(ph);
    }

    // A single phase on a fixed fee takes the whole fee when none is given (as POST /projects).
    if (fixed && plan.phases.length === 1 && plan.phases[0]!.fee == null && plan.contracted != null) plan.phases[0]!.fee = plan.contracted;
    if (fixed && plan.contracted != null && plan.contracted > 0 && plan.phases.every((p) => p.fee != null)) {
      const sum = plan.phases.reduce((t, p) => t + toPaise(p.fee!), 0);
      if (sum !== toPaise(plan.contracted)) err(first.row, 'phase_fee', `The phase fees of ${plan.code} add up to ${fromPaise(sum)}, not the contracted fee of ${fromPaise(toPaise(plan.contracted))}.`);
    }
    if (fixed) {
      for (const p of plan.phases) {
        if (p.fee != null && toPaise(p.openingBilled) > toPaise(p.fee)) err(p.row, 'opening_billed', `Opening billed is more than the ${p.name || p.code} fee of ${fromPaise(toPaise(p.fee))}.`);
      }
    }
    if (plan.method === 'hourly_nte' && plan.contracted != null) {
      const billed = plan.phases.reduce((t, p) => t + toPaise(p.openingBilled), 0);
      if (billed > toPaise(plan.contracted)) err(first.row, 'opening_billed', `Opening billed on ${plan.code} adds up to more than its cap of ${fromPaise(toPaise(plan.contracted))}.`);
    }
    projects.push(plan);
  }
  errors.sort((a, b) => a.row - b.row);
  return { projects, errors, ignored, rows: data.length };
}

/** What the dry run (and the commit) shows: one line per project, and the clients it would create. */
export function summaryOf(projects: ProjectPlan[]) {
  const newClients = [...new Map(projects.filter((p) => p.client && !p.clientId).map((p) => [p.client.toLowerCase(), p.client])).values()];
  return {
    projects: projects.map((p) => ({
      row: p.row, code: p.code, name: p.name, client: p.client, client_new: !!p.client && !p.clientId,
      pm: p.pmId ? { id: p.pmId, name: p.pmName } : null, billing_method: p.method, contracted_fee: p.contracted == null ? null : money(fromPaise(toPaise(p.contracted))),
      phases: p.phases.length,
      opening_hours: hours(p.phases.reduce((t, x) => t + x.openingHours, 0)),
      opening_billed: money(fromPaise(p.phases.reduce((t, x) => t + toPaise(x.openingBilled), 0))),
      opening_as_of: p.asOf,
    })),
    new_clients: newClients,
  };
}

/** Writes every project of a clean plan. Creates the clients that do not exist yet (one each, however many rows name it). */
export async function commitImport(tx: Tx, actor: Actor, firmId: string, projects: ProjectPlan[], today: string) {
  const clientIds = new Map<string, string>();
  let clientsCreated = 0;
  const created: { id: string; code: string; audit_event_id: string }[] = [];
  for (const p of projects) {
    const key = p.client.toLowerCase();
    let clientId = p.clientId ?? clientIds.get(key) ?? null;
    if (!clientId) {
      clientId = (await tx.query('insert into client (firm_id, name, created_by) values ($1,$2,$3) returning id', [firmId, p.client, actor.id])).rows[0].id as string;
      clientIds.set(key, clientId);
      clientsCreated += 1;
      await audit(tx, actor, firmId, { recordType: 'client', recordId: clientId, action: 'create', next: { name: p.client, via: 'import' } });
    }
    const method = p.method!;
    const fixed = FIXED.includes(method);
    const principalId = await defaultPrincipal(tx, actor, p.pmId!);
    const hasOpening = p.phases.some((x) => x.openingHours > 0 || x.openingBilled > 0);
    const asOf = p.asOf ?? (hasOpening ? today : null);
    const row = (await tx.query(
      `insert into project (firm_id, code, name, client_id, pm_id, principal_id, opening_as_of, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
      [firmId, p.code, p.name, clientId, p.pmId, principalId, asOf, actor.id],
    )).rows[0];
    await tx.query(`insert into project_membership (firm_id, project_id, person_id, project_role, created_by) values ($1,$2,$3,'pm',$4)`, [firmId, row.id, p.pmId, actor.id]);
    const cv = (await tx.query(`insert into contract_version (firm_id, project_id, version_no, effective_from, created_by) values ($1,$2,1,current_date,$3) returning id`, [firmId, row.id, actor.id])).rows[0];
    const contracted = method === 'hourly_nte' ? null : p.contracted;
    const cap = method === 'hourly_nte' ? p.contracted : null;
    const fc = (await tx.query(
      `insert into fee_component (firm_id, contract_version_id, project_id, key, name, billing_method, contracted_amount, cap_amount, created_by)
       values ($1,$2,$3,'main','Design services',$4,$5,$6,$7) returning id`,
      [firmId, cv.id, row.id, method, contracted, cap, actor.id],
    )).rows[0];
    const bv = (await tx.query(`insert into budget_version (firm_id, project_id, version_no, kind, created_by) values ($1,$2,1,'baseline',$3) returning id`, [firmId, row.id, actor.id])).rows[0];
    for (const [i, ph] of p.phases.entries()) {
      const phase = (await tx.query(
        `insert into phase (firm_id, project_id, code, name, start_date, end_date, status, delivery_progress_pct, opening_actual_hours, opening_billed, sort_order, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning id`,
        [firmId, row.id, ph.code, ph.name, ph.start, ph.end, ph.status, ph.status === 'Complete' ? 100 : 0, ph.openingHours, ph.openingBilled, i, actor.id],
      )).rows[0];
      await tx.query(`insert into phase_fee_allocation (firm_id, phase_id, fee_component_id, amount, created_by) values ($1,$2,$3,$4,$5)`, [firmId, phase.id, fc.id, fixed ? ph.fee ?? 0 : 0, actor.id]);
      if (ph.budget != null) await tx.query(`insert into budget_line (firm_id, budget_version_id, phase_id, hours, created_by) values ($1,$2,$3,$4,$5)`, [firmId, bv.id, phase.id, ph.budget, actor.id]);
    }
    const audit_event_id = await audit(tx, actor, firmId, {
      recordType: 'project', recordId: row.id, action: 'import',
      next: {
        code: p.code, name: p.name, principal_id: principalId, billing_method: method, phases: p.phases.length, opening_as_of: asOf,
        opening_hours: hours(p.phases.reduce((t, x) => t + x.openingHours, 0)), opening_billed: fromPaise(p.phases.reduce((t, x) => t + toPaise(x.openingBilled), 0)),
      },
    });
    created.push({ id: row.id, code: p.code, audit_event_id });
  }
  return { created, clientsCreated };
}
