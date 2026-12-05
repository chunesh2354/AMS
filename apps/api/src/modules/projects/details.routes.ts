import { ApiError, conflict, notFound } from '../../http/errors';
import { audit } from '../../audit/audit';
import { assertProjectVisible, authorize, can } from '../../auth/authorize';
import { hasTwoDecimals } from '../../http/validation';
import type { Actor } from '../../auth/actor';
import type { Tx } from '../../db/pool';
import type { Api } from '../../http/api';

/**
 * GST state codes (the first two characters of a GSTIN) and the state or union territory each one belongs to.
 * 25 (Daman and Diu) and 28 (Andhra Pradesh before 2014) are still found on older registrations.
 * The web keeps the same list in apps/web/src/api/live/details.ts.
 */
export const GST_STATES: { code: string; name: string }[] = [
  { code: '01', name: 'Jammu and Kashmir' }, { code: '02', name: 'Himachal Pradesh' }, { code: '03', name: 'Punjab' },
  { code: '04', name: 'Chandigarh' }, { code: '05', name: 'Uttarakhand' }, { code: '06', name: 'Haryana' },
  { code: '07', name: 'Delhi' }, { code: '08', name: 'Rajasthan' }, { code: '09', name: 'Uttar Pradesh' },
  { code: '10', name: 'Bihar' }, { code: '11', name: 'Sikkim' }, { code: '12', name: 'Arunachal Pradesh' },
  { code: '13', name: 'Nagaland' }, { code: '14', name: 'Manipur' }, { code: '15', name: 'Mizoram' },
  { code: '16', name: 'Tripura' }, { code: '17', name: 'Meghalaya' }, { code: '18', name: 'Assam' },
  { code: '19', name: 'West Bengal' }, { code: '20', name: 'Jharkhand' }, { code: '21', name: 'Odisha' },
  { code: '22', name: 'Chhattisgarh' }, { code: '23', name: 'Madhya Pradesh' }, { code: '24', name: 'Gujarat' },
  { code: '25', name: 'Dadra and Nagar Haveli and Daman and Diu' }, { code: '26', name: 'Dadra and Nagar Haveli and Daman and Diu' },
  { code: '27', name: 'Maharashtra' }, { code: '28', name: 'Andhra Pradesh' }, { code: '29', name: 'Karnataka' },
  { code: '30', name: 'Goa' }, { code: '31', name: 'Lakshadweep' }, { code: '32', name: 'Kerala' },
  { code: '33', name: 'Tamil Nadu' }, { code: '34', name: 'Puducherry' }, { code: '35', name: 'Andaman and Nicobar Islands' },
  { code: '36', name: 'Telangana' }, { code: '37', name: 'Andhra Pradesh' }, { code: '38', name: 'Ladakh' },
  { code: '97', name: 'Other Territory' },
];
export const STATE_NAMES = [...new Set(GST_STATES.map((s) => s.name))];
export const AREA_UNITS = ['sq ft', 'sq m'] as const;

/** 2-digit state code, PAN (5 letters, 4 digits, 1 letter), entity number (1-9 or A-Z), 'Z', check character. */
const GSTIN_SHAPE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const PIN_SHAPE = /^[1-9][0-9]{5}$/;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const AREA_MAX = 9_999_999_999.99;

const bad = (field: string, code: string, message: string) => new ApiError(400, 'VALIDATION', message, [{ field, code }]);
const cleared = (v: unknown) => v === null || (typeof v === 'string' && v.trim() === '');

/** A GSTIN in capitals, or a 400 saying what is wrong with it. */
export function gstinOf(v: unknown, field = 'client_gstin'): string {
  if (typeof v !== 'string') throw bad(field, 'format', 'A GSTIN is 15 letters and digits.');
  const g = v.replace(/\s+/g, '').toUpperCase();
  if (g.length !== 15) throw bad(field, 'length', 'A GSTIN is 15 characters.');
  if (!GST_STATES.some((s) => s.code === g.slice(0, 2))) throw bad(field, 'state_code', `A GSTIN starts with a state code; ${g.slice(0, 2)} is not one.`);
  if (!GSTIN_SHAPE.test(g)) throw bad(field, 'format', 'This is not a GSTIN: two digits for the state, the 10-character PAN, the entity number, Z and a check character.');
  return g;
}
/** The state a GSTIN belongs to, from its first two digits. */
export const stateOfGstin = (g: string) => GST_STATES.find((s) => s.code === g.slice(0, 2))?.name ?? null;

/** A trimmed text of 1 to max characters, null to clear, undefined to leave as it is. */
function text(body: any, key: string, max: number, what: string): string | null | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (cleared(v)) return null;
  if (typeof v !== 'string') throw bad(key, 'string', `${what} must be text.`);
  const t = v.trim();
  if (t.length > max) throw bad(key, 'length', `${what} is at most ${max} characters.`);
  return t;
}

type ProjectFields = {
  site_address?: string | null; city?: string | null; pin_code?: string | null;
  built_up_area?: number | null; built_up_area_unit?: string | null;
  client_contact_name?: string | null; client_contact_phone?: string | null; client_contact_email?: string | null;
};
type ClientFields = { gstin?: string | null; state?: string | null };
const PROJECT_KEYS = ['site_address', 'city', 'pin_code', 'built_up_area', 'built_up_area_unit', 'client_contact_name', 'client_contact_phone', 'client_contact_email'] as const;

/**
 * Reads the details a body sets. Every key is optional: absent leaves the stored value, null or '' clears it.
 * The area and its unit go together; the GSTIN and the state must agree (a GSTIN with no state fills the state in).
 */
export function parseDetails(body: any, stored: { built_up_area: string | number | null; built_up_area_unit: string | null; client_state: string | null; client_gstin: string | null }) {
  if (body == null || typeof body !== 'object' || Array.isArray(body)) throw bad('details', 'object', 'Project details must be an object.');
  const p: ProjectFields = {};
  const site = text(body, 'site_address', 500, 'The site address');
  if (site !== undefined) p.site_address = site;
  const city = text(body, 'city', 120, 'The city');
  if (city !== undefined) p.city = city;
  if (body.pin_code !== undefined) {
    if (cleared(body.pin_code)) p.pin_code = null;
    else {
      const pin = String(body.pin_code).replace(/\s+/g, '');
      if (!PIN_SHAPE.test(pin)) throw bad('pin_code', 'format', 'A PIN code is 6 digits and does not start with 0.');
      p.pin_code = pin;
    }
  }
  if (body.built_up_area !== undefined) {
    if (cleared(body.built_up_area)) { p.built_up_area = null; p.built_up_area_unit = null; }
    else {
      const raw = body.built_up_area;
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN;
      if (!Number.isFinite(n)) throw bad('built_up_area', 'number', 'The built-up area must be a number.');
      if (n <= 0) throw bad('built_up_area', 'range', 'The built-up area must be above zero.');
      if (n > AREA_MAX) throw bad('built_up_area', 'range', 'The built-up area is at most 9,999,999,999.99.');
      if (!hasTwoDecimals(n)) throw bad('built_up_area', 'precision', 'The built-up area can have at most two decimals.');
      p.built_up_area = n;
    }
  }
  if (body.built_up_area_unit !== undefined && p.built_up_area !== null) {
    if (cleared(body.built_up_area_unit)) p.built_up_area_unit = null;
    else if (!(AREA_UNITS as readonly string[]).includes(body.built_up_area_unit)) throw bad('built_up_area_unit', 'enum', 'The unit is sq ft or sq m.');
    else p.built_up_area_unit = body.built_up_area_unit;
  }
  // An area needs its unit: the one given now, else the stored one.
  if (typeof p.built_up_area === 'number' && (p.built_up_area_unit === undefined ? stored.built_up_area_unit : p.built_up_area_unit) == null) {
    throw bad('built_up_area_unit', 'required', 'Choose sq ft or sq m for the built-up area.');
  }
  if (p.built_up_area === undefined && p.built_up_area_unit !== undefined && (stored.built_up_area == null) !== (p.built_up_area_unit == null)) {
    throw bad('built_up_area_unit', 'required', p.built_up_area_unit == null ? 'Clear the area to clear its unit.' : 'Enter the built-up area for this unit.');
  }
  const contact = text(body, 'client_contact_name', 120, 'The contact name');
  if (contact !== undefined) p.client_contact_name = contact;
  if (body.client_contact_phone !== undefined) {
    if (cleared(body.client_contact_phone)) p.client_contact_phone = null;
    else {
      if (typeof body.client_contact_phone !== 'string') throw bad('client_contact_phone', 'string', 'The phone number must be text.');
      const phone = body.client_contact_phone.trim().replace(/\s+/g, ' ');
      const digits = phone.replace(/\D/g, '').length;
      if (!/^\+?[0-9 ()-]+$/.test(phone) || digits < 6 || digits > 15 || phone.length > 20) {
        throw bad('client_contact_phone', 'format', 'Enter a phone number: digits, spaces and an optional + country code.');
      }
      p.client_contact_phone = phone;
    }
  }
  if (body.client_contact_email !== undefined) {
    if (cleared(body.client_contact_email)) p.client_contact_email = null;
    else {
      if (typeof body.client_contact_email !== 'string') throw bad('client_contact_email', 'string', 'The email address must be text.');
      const email = body.client_contact_email.trim();
      if (email.length > 254 || !EMAIL_SHAPE.test(email)) throw bad('client_contact_email', 'format', 'Enter an email address like name@example.com.');
      p.client_contact_email = email;
    }
  }

  const c: ClientFields = {};
  if (body.client_gstin !== undefined) c.gstin = cleared(body.client_gstin) ? null : gstinOf(body.client_gstin);
  if (body.client_state !== undefined) {
    if (cleared(body.client_state)) c.state = null;
    else if (typeof body.client_state !== 'string' || !STATE_NAMES.includes(body.client_state.trim())) throw bad('client_state', 'enum', 'Choose a state or union territory of India.');
    else c.state = body.client_state.trim();
  }
  const gstin = c.gstin === undefined ? stored.client_gstin : c.gstin;
  const state = c.state === undefined ? stored.client_state : c.state;
  // Clearing the state while the stored GSTIN stays would be filled straight back from it: say so instead.
  if (c.state === null && c.gstin === undefined && stored.client_gstin && stored.client_state != null) {
    throw bad('client_state', 'gstin_set', 'The state comes from the GSTIN. Clear the GSTIN to clear the state.');
  }
  if (gstin) {
    const fromCode = stateOfGstin(gstin)!;
    // A GSTIN entered without a state fills the state in; one that disagrees with the state is refused.
    if (state == null) c.state = fromCode;
    else if (state !== fromCode && (c.gstin !== undefined || c.state !== undefined)) {
      throw bad(c.gstin !== undefined ? 'client_gstin' : 'client_state', 'state_mismatch', `This GSTIN is registered in ${fromCode}, not ${state}.`);
    }
  }
  return { project: p, client: c };
}

/** The details row: the project's columns and its client's. */
async function detailsRow(tx: Tx, projectId: string, lock = false) {
  return (await tx.query(
    `select p.id, p.code, p.status, p.site_address, p.city, p.pin_code, p.built_up_area, p.built_up_area_unit,
       p.client_contact_name, p.client_contact_phone, p.client_contact_email,
       c.id as client_id, c.name as client_name, c.gstin as client_gstin, c.state as client_state
     from project p join client c on c.id = p.client_id where p.id = $1${lock ? ' for update of p, c' : ''}`, [projectId],
  )).rows[0];
}

/** Who may change a project's details: whoever plans it (its PM, a principal, operations by grant). Not on an archived project. */
const canEditDetails = (actor: Actor, projectId: string) => can(actor, 'projects.plan', { projectId });
/**
 * The client's GSTIN and state are on the client record, shared by every project of that client: changing them needs
 * what PUT /clients/:id needs (projects.create), not only projects.plan on this one project.
 */
const canEditClient = (actor: Actor) => can(actor, 'projects.create');

export function detailsView(r: any, actor: Actor) {
  return {
    code: r.code,
    site_address: r.site_address ?? null, city: r.city ?? null, pin_code: r.pin_code ?? null,
    built_up_area: r.built_up_area == null ? null : Number(r.built_up_area).toFixed(2), built_up_area_unit: r.built_up_area_unit ?? null,
    client_contact_name: r.client_contact_name ?? null, client_contact_phone: r.client_contact_phone ?? null, client_contact_email: r.client_contact_email ?? null,
    client: { id: r.client_id, name: r.client_name, gstin: r.client_gstin ?? null, state: r.client_state ?? null },
    permissions: { edit: r.status !== 'Archived' && canEditDetails(actor, r.id), edit_client: r.status !== 'Archived' && canEditDetails(actor, r.id) && canEditClient(actor) },
  };
}

/**
 * Writes the details a body sets, auditing the project and (when its GSTIN or state change) the client, each once,
 * with only what changed. Used by PUT /projects/:id/details and by POST /projects for the wizard's optional details.
 */
export async function applyProjectDetails(tx: Tx, actor: Actor, firmId: string, projectId: string, body: any) {
  const row = await detailsRow(tx, projectId, true);
  const { project, client } = parseDetails(body, row);
  const cPrev: Record<string, unknown> = {};
  const cNext: Record<string, unknown> = {};
  if (client.gstin !== undefined && client.gstin !== (row.client_gstin ?? null)) { cPrev.gstin = row.client_gstin ?? null; cNext.gstin = client.gstin; }
  if (client.state !== undefined && client.state !== (row.client_state ?? null)) { cPrev.state = row.client_state ?? null; cNext.state = client.state; }
  // A change the body asks for to the shared client record needs projects.create. (A state filled in from a GSTIN
  // already stored, with no client key in the body, is not a change anyone chose.)
  if (Object.keys(cNext).length && (body.client_gstin !== undefined || body.client_state !== undefined)) {
    if (!canEditClient(actor)) {
      throw new ApiError(403, 'FORBIDDEN_CAPABILITY', 'The client’s GSTIN and state are shared by all its projects. Changing them needs projects.create.', [{ field: body.client_gstin !== undefined ? 'client_gstin' : 'client_state', code: 'forbidden' }], { capability: 'projects.create' });
    }
  }
  const pPrev: Record<string, unknown> = {};
  const pNext: Record<string, unknown> = {};
  for (const k of PROJECT_KEYS) {
    const v = project[k];
    if (v === undefined) continue;
    const before = k === 'built_up_area' ? (row[k] == null ? null : Number(row[k])) : row[k] ?? null;
    if (before === v) continue;
    pPrev[k] = before; pNext[k] = v;
  }
  if (Object.keys(pNext).length) {
    const keys = Object.keys(pNext);
    await tx.query(
      `update project set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_by = $${keys.length + 2}, updated_at = now() where id = $1`,
      [projectId, ...keys.map((k) => pNext[k]), actor.id],
    );
    await audit(tx, actor, firmId, { recordType: 'project', recordId: projectId, action: 'update_details', previous: pPrev, next: pNext });
  }
  if (Object.keys(cNext).length) {
    const keys = Object.keys(cNext);
    await tx.query(
      `update client set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_by = $${keys.length + 2}, updated_at = now() where id = $1`,
      [row.client_id, ...keys.map((k) => cNext[k]), actor.id],
    );
    await audit(tx, actor, firmId, { recordType: 'client', recordId: row.client_id, action: 'update_details', previous: cPrev, next: cNext, reason: `From project ${row.code}` });
  }
  return { changed: Object.keys(pNext).length + Object.keys(cNext).length > 0 };
}

/**
 * Project details: the site (address, city, PIN code), the built-up area and its unit, the client's contact for the
 * project, and the client's GSTIN and state (kept on the client record, so every project of that client shares them).
 * Read: anyone who can see the project. Change: projects.plan for the project, while it is not archived; the client's
 * GSTIN and state also need projects.create (permissions.edit_client).
 */
/** The project by code (or id), or 404. RLS keeps it within the studio. */
async function projectOf(tx: Tx, code: unknown) {
  const p = (await tx.query('select id, code, status from project where code = $1 or id::text = $1', [String(code ?? '')])).rows[0];
  if (!p) throw notFound('Project');
  return p as { id: string; code: string; status: string };
}

export function detailsRoutes({ get, put }: Api) {
  get('/projects/:code/details', async ({ tx, actor, params }) => {
    const p = await projectOf(tx, params.code);
    assertProjectVisible(actor, p.id);
    return detailsView(await detailsRow(tx, p.id), actor);
  });

  put('/projects/:code/details', async ({ tx, actor, firmId, params, body }) => {
    const p = await projectOf(tx, params.code);
    assertProjectVisible(actor, p.id);
    authorize(actor, 'projects.plan', { projectId: p.id });
    if (p.status === 'Archived') throw conflict('PROJECT_CLOSED', 'Restore the project before changing it.');
    await applyProjectDetails(tx, actor, firmId, p.id, body);
    return detailsView(await detailsRow(tx, p.id), actor);
  });
}
