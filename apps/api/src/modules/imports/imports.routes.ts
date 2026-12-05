import { ApiError } from '../../http/errors';
import { authorize } from '../../auth/authorize';
import type { Api } from '../../http/api';
import { firmClock } from '../schedule/plan';
import { commitImport, IMPORT_COLUMNS, IMPORT_MAX_BYTES, IMPORT_MAX_ROWS, ImportTooLarge, planImport, summaryOf } from './projects-import';

/**
 * POST /imports/projects?dry_run=true   checks the file and shows per-row errors and what would be created; writes nothing.
 * POST /imports/projects                 the same checks, then creates every project (and missing client) in one
 *                                        transaction. Any error: 422 IMPORT_INVALID with the row errors, nothing written.
 * The body is the CSV itself (Content-Type: text/csv), or JSON { csv: "..." }. At most 1 MB and 2,000 rows.
 * dry_run is true/1 or false/0 (any case); any other value is a 400, never a commit.
 * Needs projects.create.
 */
/**
 * dry_run is strict: absent (or empty) commits, true/1 checks only, false/0 commits (any case), anything else is a 400.
 * A misspelt "check only" must never become a commit.
 */
export function dryRunFlag(v: unknown): boolean {
  if (v == null || v === '') return false;
  const s = Array.isArray(v) ? null : String(v).trim().toLowerCase();
  if (s === 'true' || s === '1') return true;
  if (s === 'false' || s === '0') return false;
  throw new ApiError(400, 'VALIDATION', 'dry_run is true or false.', [{ field: 'dry_run', code: 'enum' }]);
}

export function importRoutes(api: Api) {
  // The CSV arrives as text. Its own limit sits just above 1 MB so the size check below can answer in plain words.
  api.app.addContentTypeParser(['text/csv', 'application/csv'], { parseAs: 'string', bodyLimit: IMPORT_MAX_BYTES + 64 * 1024 }, (_req, body, done) => { done(null, body); });

  api.get('/imports/projects/template', async ({ actor, reply }) => {
    authorize(actor, 'projects.create');
    reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="practice-projects-template.csv"');
    return `${IMPORT_COLUMNS.join(',')}\r\n`;
  });

  api.post('/imports/projects', async ({ tx, actor, firmId, body, query }) => {
    authorize(actor, 'projects.create');
    const csv = typeof body === 'string' ? body : typeof body?.csv === 'string' ? body.csv : null;
    if (csv == null) throw new ApiError(400, 'VALIDATION', 'Send the CSV file.', [{ field: 'csv', code: 'required' }]);
    const dryRun = dryRunFlag(query.dry_run);
    const { today } = await firmClock(tx, null);
    let plan;
    try { plan = await planImport(tx, csv, today); } catch (e) {
      if (e instanceof ImportTooLarge) throw new ApiError(413, 'IMPORT_TOO_LARGE', e.message, [], { max_bytes: IMPORT_MAX_BYTES, max_rows: IMPORT_MAX_ROWS });
      throw e;
    }
    const summary = summaryOf(plan.projects);
    const base = { rows: plan.rows, ignored_columns: plan.ignored, ...summary };
    if (dryRun) return { dry_run: true, valid: plan.errors.length === 0, errors: plan.errors, ...base };
    if (plan.errors.length) {
      throw new ApiError(422, 'IMPORT_INVALID', `The file has ${plan.errors.length} ${plan.errors.length === 1 ? 'problem' : 'problems'}. Nothing was imported.`, plan.errors);
    }
    const { created, clientsCreated } = await commitImport(tx, actor, firmId, plan.projects, today);
    return { dry_run: false, valid: true, errors: [], ...base, created, clients_created: clientsCreated };
  });
}
