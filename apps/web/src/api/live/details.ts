/**
 * Project details in live mode: the site, the built-up area, the client's contact for the project, and the client's
 * GSTIN and state (on the client record, so every project of that client shares them).
 *   GET /projects/:code/details    anyone who can see the project
 *   PUT /projects/:code/details    projects.plan for the project; any subset of keys, null or '' clears one
 */
import { apiFetch } from '../live';

export type AreaUnit = 'sq ft' | 'sq m';
export const AREA_UNITS: AreaUnit[] = ['sq ft', 'sq m'];

export type ProjectDetails = {
  code: string;
  site_address: string | null; city: string | null; pin_code: string | null;
  built_up_area: string | null; built_up_area_unit: AreaUnit | null;
  client_contact_name: string | null; client_contact_phone: string | null; client_contact_email: string | null;
  client: { id: string; name: string; gstin: string | null; state: string | null };
  /** edit_client: may change the client's GSTIN and state, shared by every project of the client (projects.create). */
  permissions: { edit: boolean; edit_client?: boolean };
};

/** What the Edit sheet and the wizard send. Absent keys are left as they are. */
export type DetailsPatch = Partial<{
  site_address: string | null; city: string | null; pin_code: string | null;
  built_up_area: number | null; built_up_area_unit: AreaUnit | null;
  client_contact_name: string | null; client_contact_phone: string | null; client_contact_email: string | null;
  client_gstin: string | null; client_state: string | null;
}>;

export const getProjectDetails = (code: string) => apiFetch<ProjectDetails>(`/projects/${encodeURIComponent(code)}/details`);
export const saveProjectDetails = (code: string, patch: DetailsPatch) =>
  apiFetch<ProjectDetails>(`/projects/${encodeURIComponent(code)}/details`, { method: 'PUT', body: patch });

/** GST state codes and their state or union territory. The API keeps the same list (modules/projects/details.routes.ts). */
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
/** Each state once, alphabetically, for the State picker. */
export const STATE_NAMES = [...new Set(GST_STATES.map((s) => s.name))].sort((a, b) => a.localeCompare(b));

const GSTIN_SHAPE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const normalGstin = (v: string) => v.replace(/\s+/g, '').toUpperCase();
/** The state a GSTIN belongs to (its first two digits), or null. */
export const stateOfGstin = (v: string) => GST_STATES.find((s) => s.code === normalGstin(v).slice(0, 2))?.name ?? null;

/** The same checks as the server, so the sheet can say what is wrong before saving. Empty is fine (the field is optional). */
export function gstinError(v: string): string | undefined {
  const g = normalGstin(v);
  if (!g) return undefined;
  if (g.length !== 15) return 'A GSTIN is 15 characters';
  if (!stateOfGstin(g)) return `A GSTIN starts with a state code; ${g.slice(0, 2)} is not one`;
  if (!GSTIN_SHAPE.test(g)) return 'Two digits for the state, the 10-character PAN, the entity number, Z and a check character';
  return undefined;
}
export function pinError(v: string): string | undefined {
  const p = v.replace(/\s+/g, '');
  if (!p) return undefined;
  return /^[1-9][0-9]{5}$/.test(p) ? undefined : 'A PIN code is 6 digits and does not start with 0';
}
export function phoneError(v: string): string | undefined {
  const t = v.trim();
  if (!t) return undefined;
  const digits = t.replace(/\D/g, '').length;
  return /^\+?[0-9 ()-]+$/.test(t) && digits >= 6 && digits <= 15 && t.length <= 20 ? undefined : 'Digits, spaces and an optional + country code';
}
export function emailError(v: string): string | undefined {
  const t = v.trim();
  if (!t) return undefined;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t) && t.length <= 254 ? undefined : 'Enter an email address like name@example.com';
}
/** The largest built-up area the server stores (numeric(12,2)). */
export const AREA_MAX = 9_999_999_999.99;
export function areaError(v: string): string | undefined {
  const t = v.trim();
  if (!t) return undefined;
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0) return 'Enter an area above zero';
  if (n > AREA_MAX) return 'At most 9,999,999,999.99';
  return Math.abs(n * 100 - Math.round(n * 100)) < 1e-6 ? undefined : 'At most two decimals';
}

/** The form's text values, as the Edit sheet and the wizard hold them. */
export type DetailsForm = {
  site: string; city: string; pin: string; area: string; unit: AreaUnit | null;
  contactName: string; contactPhone: string; contactEmail: string; gstin: string; state: string | null;
};
export const emptyDetailsForm = (): DetailsForm => ({ site: '', city: '', pin: '', area: '', unit: 'sq ft', contactName: '', contactPhone: '', contactEmail: '', gstin: '', state: null });
export const detailsFormOf = (d: ProjectDetails): DetailsForm => ({
  site: d.site_address ?? '', city: d.city ?? '', pin: d.pin_code ?? '', area: d.built_up_area == null ? '' : String(Number(d.built_up_area)),
  unit: d.built_up_area_unit ?? 'sq ft', contactName: d.client_contact_name ?? '', contactPhone: d.client_contact_phone ?? '', contactEmail: d.client_contact_email ?? '',
  gstin: d.client.gstin ?? '', state: d.client.state,
});

/** Field errors for the form; the GSTIN and the state must agree. */
export function detailsErrors(f: DetailsForm): Partial<Record<'site' | 'city' | 'pin' | 'area' | 'contactName' | 'contactPhone' | 'contactEmail' | 'gstin' | 'state', string>> {
  const fromGstin = f.gstin.trim() && !gstinError(f.gstin) ? stateOfGstin(f.gstin) : null;
  return {
    site: f.site.trim().length > 500 ? 'Keep the address to 500 characters' : undefined,
    city: f.city.trim().length > 120 ? 'Keep the city to 120 characters' : undefined,
    pin: pinError(f.pin),
    area: areaError(f.area),
    contactName: f.contactName.trim().length > 120 ? 'Keep the name to 120 characters' : undefined,
    contactPhone: phoneError(f.contactPhone),
    contactEmail: emailError(f.contactEmail),
    gstin: gstinError(f.gstin),
    state: fromGstin && f.state && f.state !== fromGstin ? `This GSTIN is registered in ${fromGstin}` : undefined,
  };
}

const textOrNull = (v: string) => (v.trim() === '' ? null : v.trim());
/** Every field of the form as a patch (the wizard sends this, leaving out what is empty). */
export function patchOf(f: DetailsForm): DetailsPatch {
  const area = f.area.trim() === '' ? null : Number(f.area);
  return {
    site_address: textOrNull(f.site), city: textOrNull(f.city), pin_code: textOrNull(f.pin.replace(/\s+/g, '')),
    built_up_area: area, built_up_area_unit: area == null ? null : f.unit ?? 'sq ft',
    client_contact_name: textOrNull(f.contactName), client_contact_phone: textOrNull(f.contactPhone), client_contact_email: textOrNull(f.contactEmail),
    client_gstin: f.gstin.trim() === '' ? null : normalGstin(f.gstin), client_state: f.state,
  };
}
/** Only what differs from the stored details, so a save touches nothing else (and no audit row for unchanged fields). */
export function changedPatch(before: ProjectDetails, f: DetailsForm): DetailsPatch {
  const next = patchOf(f);
  const was = patchOf(detailsFormOf(before));
  const out: DetailsPatch = {};
  for (const k of Object.keys(next) as (keyof DetailsPatch)[]) {
    if (next[k] !== was[k]) (out as Record<string, unknown>)[k] = next[k];
  }
  return out;
}
/** The wizard's optional details: only the fields filled in. Undefined when nothing is. */
export function wizardDetails(f: DetailsForm): DetailsPatch | undefined {
  const all = patchOf(f);
  const out: DetailsPatch = {};
  for (const k of Object.keys(all) as (keyof DetailsPatch)[]) if (all[k] != null) (out as Record<string, unknown>)[k] = all[k];
  return Object.keys(out).length ? out : undefined;
}
