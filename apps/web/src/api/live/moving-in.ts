/**
 * Moving in: opening balances per phase (PUT /phases/:id/opening) and the CSV import of running projects
 * (POST /imports/projects, with ?dry_run=true for the check).
 */
import { ApiFailure, apiFetch, parseFailure, type LiveMoney } from '../live';
import type { ApiPhase } from './projects';

export type OpeningInput = { opening_hours?: number; opening_billed?: number; as_of?: string | null };
/** Sets a phase's opening hours and billed, and the project's as-of date. Only the fields given change. */
export const saveOpeningBalance = (phaseId: string, input: OpeningInput) =>
  apiFetch<ApiPhase & { opening_as_of: string | null; audit_event_id: string | null }>(`/phases/${encodeURIComponent(phaseId)}/opening`, { method: 'PUT', body: input });

/** The template's columns, as the server reads them. */
export const IMPORT_COLUMNS = [
  'project_code', 'project_name', 'client', 'pm_email', 'billing_method', 'contracted_fee',
  'phase_code', 'phase_name', 'phase_fee', 'start', 'end', 'hours_budget', 'opening_hours', 'opening_billed', 'status', 'opening_as_of',
] as const;
export const IMPORT_MAX_BYTES = 1024 * 1024;
export const IMPORT_MAX_ROWS = 2000;
/** The template file: the header row only, so nothing in it can be imported by mistake. */
export const IMPORT_TEMPLATE = `${IMPORT_COLUMNS.join(',')}\r\n`;

export type ImportError = { row: number; field: string; message: string };
export type ImportProject = {
  row: number; code: string; name: string; client: string; client_new: boolean; pm: { id: string; name: string } | null;
  billing_method: string | null; contracted_fee: LiveMoney | null; phases: number; opening_hours: string; opening_billed: LiveMoney; opening_as_of: string | null;
};
export type ImportResult = {
  dry_run: boolean; valid: boolean; errors: ImportError[]; rows: number; ignored_columns: string[];
  projects: ImportProject[]; new_clients: string[];
  created?: { id: string; code: string }[]; clients_created?: number;
};

/** Sends the CSV as it is (text/csv): a 1 MB file fits the server's limit, JSON escaping would not. */
async function postCsv(csv: string, dryRun: boolean): Promise<ImportResult> {
  let res: Response;
  try {
    res = await fetch(`/api/v1/imports/projects${dryRun ? '?dry_run=true' : ''}`, {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'text/csv' }, body: csv,
    });
  } catch (cause) {
    throw new ApiFailure(0, 'NETWORK', 'Cannot reach the server. Check your connection and try again.', [], cause);
  }
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 401) window.location.assign('/login');
    throw parseFailure(res.status, text);
  }
  return JSON.parse(text) as ImportResult;
}
export const checkProjectImport = (csv: string) => postCsv(csv, true);
export const commitProjectImport = (csv: string) => postCsv(csv, false);

/** The row errors of a refused commit (422 IMPORT_INVALID), or none. */
export const importErrorsOf = (e: unknown): ImportError[] =>
  e instanceof ApiFailure && e.code === 'IMPORT_INVALID' ? (e.details as ImportError[]) : [];

export const BILLING_METHOD_LABEL: Record<string, string> = {
  fixed_percent: 'Fixed fee', fixed_milestone: 'Fixed fee by milestones', hourly: 'Hourly', hourly_nte: 'Hourly up to a cap',
  percent_construction: 'Percent of construction cost', consultant_recharge: 'Consultant recharge',
};
