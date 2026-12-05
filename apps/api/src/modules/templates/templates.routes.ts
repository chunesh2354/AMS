import { ApiError, conflict, notFound } from '../../http/errors';
import { audit } from '../../audit/audit';
import { authorize, can } from '../../auth/authorize';
import { list } from '../../http/responses';
import { hasTwoDecimals, isUuid, uuidParam } from '../../http/validation';
import type { Actor } from '../../auth/actor';
import type { Tx } from '../../db/pool';
import type { Api } from '../../http/api';

/** The fee bases the create wizard offers (and so a template may preselect). */
export const TEMPLATE_BILLING_METHODS = ['fixed_percent', 'percent_construction', 'hourly', 'hourly_nte'] as const;
const MAX_PHASES = 30;
const NAME_MAX = 120;
const CODE_MAX = 10;

/** What every studio starts with: the three templates the wizard used to have built in. */
export const BUILT_IN_TEMPLATES: { name: string; billing_method: string; phases: [string, string][] }[] = [
  { name: 'Residential, 6 phases', billing_method: 'fixed_percent', phases: [['CD', 'Concept design'], ['SD', 'Schematic design'], ['DD', 'Design development'], ['WD', 'Working drawings'], ['TN', 'Tender'], ['SS', 'Site supervision']] },
  { name: 'Commercial, 5 phases', billing_method: 'percent_construction', phases: [['CD', 'Concept design'], ['SD', 'Schematic design'], ['DD', 'Design development'], ['WD', 'Working drawings'], ['SS', 'Site supervision']] },
  { name: 'Refit, 4 phases', billing_method: 'fixed_percent', phases: [['CD', 'Concept design'], ['DD', 'Design development'], ['WD', 'Working drawings'], ['SS', 'Site supervision']] },
];

const bad = (field: string, code: string, message: string) => new ApiError(400, 'VALIDATION', message, [{ field, code }]);

/** Settings, Templates: firm.settings.manage firm-wide (a principal; operations only by grant), as Approvals. */
const canManage = (actor: Actor) => actor.caps['firm.settings.manage'] === 'firm';
/** Reading: whoever manages templates, and whoever creates projects (the wizard offers them). */
function authorizeRead(actor: Actor) {
  if (!canManage(actor) && !can(actor, 'projects.create')) authorize(actor, 'firm.settings.manage');
}
function authorizeManage(actor: Actor) {
  if (!canManage(actor)) throw new ApiError(403, 'FORBIDDEN_CAPABILITY', 'You need firm.settings.manage for this.', [], { capability: 'firm.settings.manage' });
}

/**
 * The first read in a studio with no templates at all (archived ones count) adds the built-in three, each audited
 * (action 'seed', by whoever's read added them). A transaction advisory lock keyed on the firm makes two first reads at
 * once add them only once.
 */
async function seedIfNone(tx: Tx, firmId: string, actor: Actor) {
  const actorId = actor.id;
  if ((await tx.query('select 1 from phase_template limit 1')).rowCount) return;
  await tx.query(`select pg_advisory_xact_lock(hashtext('phase_template:' || $1))`, [firmId]);
  if ((await tx.query('select 1 from phase_template limit 1')).rowCount) return;
  for (const [i, t] of BUILT_IN_TEMPLATES.entries()) {
    const row = (await tx.query(
      `insert into phase_template (firm_id, name, billing_method, position, created_by) values ($1,$2,$3,$4,$5) returning id`,
      [firmId, t.name, t.billing_method, i, actorId],
    )).rows[0];
    for (const [j, [code, name]] of t.phases.entries()) {
      await tx.query(
        `insert into phase_template_phase (firm_id, template_id, position, code, name, created_by) values ($1,$2,$3,$4,$5,$6)`,
        [firmId, row.id, j, code, name, actorId],
      );
    }
    await audit(tx, actor, firmId, {
      recordType: 'phase_template', recordId: row.id, action: 'seed',
      next: { name: t.name, billing_method: t.billing_method, phases: t.phases.map(([code, name]) => ({ code, name })) },
    });
  }
}

type TemplatePhase = { code: string; name: string; default_fee_pct: number | null };

/** Templates with their phases in order. Archived ones only when asked. */
async function templates(tx: Tx, opts: { archived: boolean; id?: string }) {
  const rows = (await tx.query(
    `select t.id, t.name, t.billing_method, t.position, t.archived, t.updated_at,
       coalesce(json_agg(json_build_object('id', p.id, 'position', p.position, 'code', p.code, 'name', p.name, 'default_fee_pct', p.default_fee_pct) order by p.position)
         filter (where p.id is not null), '[]') as phases
     from phase_template t left join phase_template_phase p on p.template_id = t.id
     where ($1 or not t.archived) and ($2::uuid is null or t.id = $2)
     group by t.id order by t.archived, t.position, lower(t.name)`, [opts.archived, opts.id ?? null],
  )).rows;
  return rows.map((r) => ({
    id: r.id as string, name: r.name as string, billing_method: (r.billing_method ?? null) as string | null, position: r.position as number, archived: r.archived as boolean,
    phases: (r.phases as any[]).map((p) => ({
      id: p.id as string, position: p.position as number, code: p.code as string, name: p.name as string,
      default_fee_pct: p.default_fee_pct == null ? null : Number(p.default_fee_pct).toFixed(2),
    })),
  }));
}
type TemplateView = Awaited<ReturnType<typeof templates>>[number];

async function one(tx: Tx, id: string) {
  const t = (await templates(tx, { archived: true, id }))[0];
  if (!t) throw notFound('Template');
  return t;
}

function templateName(v: unknown): string {
  if (typeof v !== 'string' || !v.trim()) throw bad('name', 'required', 'Name the template.');
  const n = v.trim();
  if (n.length > NAME_MAX) throw bad('name', 'length', `A template name is at most ${NAME_MAX} characters.`);
  return n;
}
function billingMethod(v: unknown): string | null {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' || !(TEMPLATE_BILLING_METHODS as readonly string[]).includes(v)) {
    throw bad('billing_method', 'enum', `A fee basis is one of ${TEMPLATE_BILLING_METHODS.join(', ')}.`);
  }
  return v;
}
/**
 * The phases in order: 1 to 30, each with a code (1 to 10 characters, unique in the template, case-insensitive) and
 * a name. Default fee percents are all blank or all given (0 to 100, two decimals) adding up to 100.
 */
function phasesOf(v: unknown): TemplatePhase[] {
  if (!Array.isArray(v) || !v.length) throw bad('phases', 'required', 'A template needs at least one phase.');
  if (v.length > MAX_PHASES) throw bad('phases', 'length', `A template has at most ${MAX_PHASES} phases.`);
  const seen = new Set<string>();
  const out = v.map((ph: any, i: number): TemplatePhase => {
    if (!ph || typeof ph !== 'object') throw bad(`phases[${i}]`, 'object', 'Each phase needs a code and a name.');
    if (typeof ph.code !== 'string' || !ph.code.trim()) throw bad(`phases[${i}].code`, 'required', 'Each phase needs a code.');
    const code = ph.code.trim();
    if (code.length > CODE_MAX) throw bad(`phases[${i}].code`, 'length', `A phase code is at most ${CODE_MAX} characters.`);
    if (seen.has(code.toLowerCase())) throw bad(`phases[${i}].code`, 'duplicate', `Two phases use the code ${code}.`);
    seen.add(code.toLowerCase());
    if (typeof ph.name !== 'string' || !ph.name.trim()) throw bad(`phases[${i}].name`, 'required', 'Each phase needs a name.');
    const name = ph.name.trim();
    if (name.length > NAME_MAX) throw bad(`phases[${i}].name`, 'length', `A phase name is at most ${NAME_MAX} characters.`);
    let pct: number | null = null;
    const raw = ph.default_fee_pct;
    if (!(raw == null || raw === '')) {
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
      if (!Number.isFinite(n) || n < 0 || n > 100) throw bad(`phases[${i}].default_fee_pct`, 'range', 'A fee percent is from 0 to 100.');
      if (!hasTwoDecimals(n)) throw bad(`phases[${i}].default_fee_pct`, 'precision', 'A fee percent can have at most two decimals.');
      pct = n;
    }
    return { code, name, default_fee_pct: pct };
  });
  const given = out.filter((p) => p.default_fee_pct != null);
  if (given.length && given.length !== out.length) throw bad('phases', 'fee_pct_partial', 'Give every phase a fee percent, or none.');
  if (given.length) {
    const sum = given.reduce((s, p) => s + Math.round(p.default_fee_pct! * 100), 0);
    if (sum !== 10_000) throw bad('phases', 'fee_pct_sum', `The fee percents add up to ${(sum / 100).toFixed(2)}%, not 100%.`);
  }
  return out;
}

/** A live template's name is unique in the studio (case-insensitive); the partial unique index closes the race. */
async function assertNameFree(tx: Tx, name: string, exceptId: string | null) {
  const dup = await tx.query(`select id from phase_template where not archived and lower(btrim(name)) = lower($1) and ($2::uuid is null or id <> $2)`, [name, exceptId]);
  if (dup.rowCount) throw conflict('DUPLICATE_NAME', `A template called ${name} already exists.`, { conflicting_id: dup.rows[0].id });
}

async function writePhases(tx: Tx, firmId: string, actorId: string, templateId: string, phases: TemplatePhase[]) {
  await tx.query('delete from phase_template_phase where template_id = $1', [templateId]);
  for (const [i, p] of phases.entries()) {
    await tx.query(
      `insert into phase_template_phase (firm_id, template_id, position, code, name, default_fee_pct, created_by) values ($1,$2,$3,$4,$5,$6,$7)`,
      [firmId, templateId, i, p.code, p.name, p.default_fee_pct, actorId],
    );
  }
}
const summary = (t: TemplateView) => ({
  name: t.name, billing_method: t.billing_method, archived: t.archived,
  phases: t.phases.map((p) => ({ code: p.code, name: p.name, default_fee_pct: p.default_fee_pct })),
});

/**
 * Phase templates per studio (Settings, Templates), offered by the create wizard.
 *   GET  /phase-templates                     live templates in order (?include_archived=true adds archived ones, for managers)
 *   POST /phase-templates                     { name, billing_method?, phases: [{ code, name, default_fee_pct? }] }
 *   PUT  /phase-templates/order               { ids: [...] } every live template, in the new order
 *   PUT  /phase-templates/:id                 any of name, billing_method, phases (replaces them, in order), archived
 * Reading needs firm.settings.manage or projects.create; every change needs firm.settings.manage firm-wide. Audited.
 */
export function templateRoutes({ get, post, put }: Api) {
  get('/phase-templates', async ({ tx, actor, firmId, req, query }) => {
    authorizeRead(actor);
    await seedIfNone(tx, firmId, actor);
    const archived = (query.include_archived === 'true' || query.include_archived === '1') && canManage(actor);
    return { ...list(req, await templates(tx, { archived })), can_manage: canManage(actor) };
  });

  post('/phase-templates', async ({ tx, actor, firmId, body }) => {
    authorizeManage(actor);
    await seedIfNone(tx, firmId, actor);
    const name = templateName(body?.name);
    const method = billingMethod(body?.billing_method);
    const phases = phasesOf(body?.phases);
    await assertNameFree(tx, name, null);
    const position = Number((await tx.query('select coalesce(max(position) + 1, 0) as n from phase_template where not archived')).rows[0].n);
    const row = (await tx.query(
      `insert into phase_template (firm_id, name, billing_method, position, created_by) values ($1,$2,$3,$4,$5) returning id`,
      [firmId, name, method, position, actor.id],
    )).rows[0];
    await writePhases(tx, firmId, actor.id, row.id, phases);
    const t = await one(tx, row.id);
    const audit_event_id = await audit(tx, actor, firmId, { recordType: 'phase_template', recordId: t.id, action: 'create', next: summary(t) });
    return { ...t, audit_event_id };
  });

  put('/phase-templates/order', async ({ tx, actor, firmId, body }) => {
    authorizeManage(actor);
    const ids = body?.ids;
    if (!Array.isArray(ids) || !ids.length || ids.some((x: unknown) => !isUuid(x))) throw bad('ids', 'array', 'Give the templates in their new order.');
    if (new Set(ids).size !== ids.length) throw bad('ids', 'duplicate', 'Each template appears once.');
    const current = (await tx.query('select id, name, position from phase_template where not archived order by position, lower(name) for update')).rows;
    if (current.length !== ids.length || current.some((r) => !ids.includes(r.id))) {
      throw bad('ids', 'mismatch', 'Give every template that is in use, and only those, in the new order.');
    }
    for (const [i, id] of (ids as string[]).entries()) await tx.query('update phase_template set position = $2, updated_by = $3, updated_at = now() where id = $1 and position <> $2', [id, i, actor.id]);
    const audit_event_id = await audit(tx, actor, firmId, {
      recordType: 'phase_template', action: 'reorder', previous: current.map((r) => r.name), next: (ids as string[]).map((id) => current.find((r) => r.id === id)!.name),
    });
    return { ids, audit_event_id };
  });

  put('/phase-templates/:id', async ({ tx, actor, firmId, params, body }) => {
    authorizeManage(actor);
    const id = uuidParam(params.id, 'Template');
    if (!(await tx.query('select 1 from phase_template where id = $1 for update', [id])).rowCount) throw notFound('Template');
    const before = await one(tx, id);
    const b = body ?? {};
    if (b.archived !== undefined && typeof b.archived !== 'boolean') throw bad('archived', 'boolean', 'archived is true or false.');
    const name = b.name === undefined ? before.name : templateName(b.name);
    const method = b.billing_method === undefined ? before.billing_method : billingMethod(b.billing_method);
    const phases = b.phases === undefined ? null : phasesOf(b.phases);
    const archived = b.archived === undefined ? before.archived : b.archived as boolean;
    // A template coming back from the archive, or renamed, must not take a live template's name.
    if (!archived && (name.toLowerCase() !== before.name.toLowerCase() || before.archived)) await assertNameFree(tx, name, id);
    if (!archived && before.archived) {
      // Restored templates go to the end of the list.
      const position = Number((await tx.query('select coalesce(max(position) + 1, 0) as n from phase_template where not archived')).rows[0].n);
      await tx.query('update phase_template set position = $2 where id = $1', [id, position]);
    }
    await tx.query(
      'update phase_template set name = $2, billing_method = $3, archived = $4, updated_by = $5, updated_at = now() where id = $1',
      [id, name, method, archived, actor.id],
    );
    if (phases) await writePhases(tx, firmId, actor.id, id, phases);
    const after = await one(tx, id);
    const prev = summary(before);
    const next = summary(after);
    const previous: Record<string, unknown> = {};
    const changed: Record<string, unknown> = {};
    for (const k of Object.keys(next) as (keyof typeof next)[]) {
      if (JSON.stringify(prev[k]) !== JSON.stringify(next[k])) { previous[k] = prev[k]; changed[k] = next[k]; }
    }
    const action = before.archived !== after.archived ? (after.archived ? 'archive' : 'restore') : 'update';
    const audit_event_id = Object.keys(changed).length
      ? await audit(tx, actor, firmId, { recordType: 'phase_template', recordId: id, action, previous, next: changed })
      : null;
    return { ...after, audit_event_id };
  });
}
