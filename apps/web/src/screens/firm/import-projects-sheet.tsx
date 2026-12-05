/**
 * Import projects (live): bring in projects that are already running from a CSV file, one row per phase.
 * Upload, then the server checks the whole file (a dry run that writes nothing) and lists every problem by row; once the
 * file is clean, Import creates every project, phase and missing client in one go, or nothing.
 */
import { useState } from 'react';
import { failureMessage } from '../../api/live';
import {
  BILLING_METHOD_LABEL, checkProjectImport, commitProjectImport, IMPORT_MAX_BYTES, IMPORT_MAX_ROWS, IMPORT_TEMPLATE, importErrorsOf,
  type ImportError, type ImportProject, type ImportResult,
} from '../../api/live/moving-in';
import { Button } from '../../ui/Button';
import { DataTable, type Column } from '../../ui/DataTable';
import { FileDrop } from '../../ui/FileDrop';
import { InlineAlert } from '../../ui/InlineAlert';
import { Sheet } from '../../ui/Sheet';
import { useToast } from '../../ui/Toast';
import { formatDate, formatGrouped, formatINR } from '../../ui/format';

const TEMPLATE_HREF = `data:text/csv;charset=utf-8,${encodeURIComponent(IMPORT_TEMPLATE)}`;

/** What each template column takes, in plain words. */
const GUIDE: [string, string][] = [
  ['project_code, project_name, client', 'Required. A project’s rows share its code. A client that does not exist yet is created.'],
  ['pm_email', 'Required. The work email of a PM or principal in this studio.'],
  ['billing_method', 'fixed_percent, fixed_milestone, hourly, hourly_nte, percent_construction or consultant_recharge.'],
  ['contracted_fee', 'Rupees. Needed for a fixed fee; for hourly_nte it is the cap.'],
  ['phase_code, phase_name', 'Required, one phase per row.'],
  ['phase_fee', 'Fixed fees only; the phase fees add up to the contracted fee.'],
  ['start, end', 'Both or neither, as YYYY-MM-DD or DD/MM/YYYY.'],
  ['hours_budget, opening_hours', 'Hours. Opening hours were spent before Practice and count as actual hours.'],
  ['opening_billed', 'Rupees invoiced before Practice. They count as already billed.'],
  ['status', 'Not started, In progress, Complete or Cancelled. Empty is Not started.'],
  ['opening_as_of', 'Optional. The date the opening figures were taken; today when left empty.'],
];

const errorColumns: Column<ImportError>[] = [
  { key: 'row', header: 'Row', type: 'number', value: (e) => e.row, width: 72 },
  { key: 'field', header: 'Column', value: (e) => e.field, width: 160 },
  { key: 'message', header: 'Problem', value: (e) => e.message },
];
const money = (m: { amount: string } | null) => (m ? formatINR(Number(m.amount)) : 'Not set');
const projectColumns: Column<ImportProject>[] = [
  { key: 'code', header: 'Code', value: (p) => p.code, render: (p) => <span className="t-numeric">{p.code}</span> },
  { key: 'name', header: 'Name', value: (p) => p.name },
  { key: 'client', header: 'Client', value: (p) => p.client, render: (p) => (p.client_new ? <span className="stacked"><span>{p.client}</span><span className="t-caption ink-2">New client</span></span> : p.client) },
  { key: 'pm', header: 'PM', value: (p) => p.pm?.name ?? '' },
  { key: 'billing', header: 'Billing', value: (p) => (p.billing_method ? BILLING_METHOD_LABEL[p.billing_method] ?? p.billing_method : '') },
  { key: 'fee', header: 'Contracted', type: 'money', value: (p) => (p.contracted_fee ? Number(p.contracted_fee.amount) : 0), render: (p) => money(p.contracted_fee) },
  { key: 'phases', header: 'Phases', type: 'number', value: (p) => p.phases },
  { key: 'openingHours', header: 'Opening h', type: 'number', value: (p) => Number(p.opening_hours), render: (p) => formatGrouped(Number(p.opening_hours)) },
  { key: 'openingBilled', header: 'Opening billed', type: 'money', value: (p) => Number(p.opening_billed.amount), render: (p) => money(p.opening_billed) },
  { key: 'asOf', header: 'As of', value: (p) => p.opening_as_of ?? '', render: (p) => (p.opening_as_of ? formatDate(p.opening_as_of) : Number(p.opening_hours) > 0 || Number(p.opening_billed.amount) > 0 ? <span className="ink-2">Today</span> : <span className="ink-2">Not set</span>) },
];

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function ImportProjectsSheet({ open, onClose, onImported }: { open: boolean; onClose: () => void; onImported: () => void }) {
  const toast = useToast();
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [errors, setErrors] = useState<ImportError[]>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [importing, setImporting] = useState(false);
  const [wasOpen, setWasOpen] = useState(false);
  // Bumped after every pick, so the file input remounts and the same (corrected) file can be picked again.
  const [pickKey, setPickKey] = useState(0);
  if (open && !wasOpen) { setWasOpen(true); setFile(null); setResult(null); setErrors([]); setFileError(null); setFailure(null); }
  if (!open && wasOpen) setWasOpen(false);

  const check = async (picked: File | undefined) => {
    setResult(null); setErrors([]); setFailure(null); setFileError(null);
    setPickKey((k) => k + 1);
    if (!picked) return;
    if (!/\.csv$/i.test(picked.name) && picked.type !== 'text/csv') { setFileError('Choose a CSV file. In a spreadsheet, use Save as or Download as CSV.'); return; }
    if (picked.size > IMPORT_MAX_BYTES) { setFileError('That file is over 1 MB. Split it into smaller files.'); return; }
    const text = await picked.text();
    setFile({ name: picked.name, text });
    setChecking(true);
    try {
      const r = await checkProjectImport(text);
      setResult(r); setErrors(r.errors);
    } catch (e) {
      setFailure(failureMessage(e));
    } finally { setChecking(false); }
  };

  const commit = async () => {
    if (!file || !result?.valid) return;
    setImporting(true); setFailure(null);
    try {
      const r = await commitProjectImport(file.text);
      const n = r.created?.length ?? 0;
      toast({ variant: 'success', message: `Imported ${plural(n, 'project')}${r.clients_created ? ` and ${plural(r.clients_created, 'new client')}` : ''}.` });
      onImported();
      onClose();
    } catch (e) {
      const rowErrors = importErrorsOf(e);
      if (rowErrors.length) { setErrors(rowErrors); setResult((r) => (r ? { ...r, valid: false } : r)); }
      setFailure(failureMessage(e));
    } finally { setImporting(false); }
  };

  const ready = !!result?.valid && !errors.length;
  const count = result?.projects.length ?? 0;
  return (
    <Sheet
      open={open} onClose={onClose} size={640} title="Import projects" dirty={!!file && !importing}
      description="Bring in projects that are already running, with what was spent and billed before Practice."
      footer={<>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="primary" loading={importing} disabled={!ready || checking} onClick={() => { void commit(); }}>
          {ready ? `Import ${plural(count, 'project')}` : 'Import'}
        </Button>
      </>}
    >
      <div className="stack-4" style={{ gap: 'var(--s-6)' }}>
        <section className="stack-4">
          <p className="t-body-sm">
            Fill in the template, one row per phase, and upload it. Nothing is created until the whole file checks out.
            At most {formatGrouped(IMPORT_MAX_ROWS)} rows and 1 MB.
          </p>
          <div><a className="btn btn--secondary" href={TEMPLATE_HREF} download="practice-projects-template.csv">Download template</a></div>
          <dl className="t-body-sm">
            {GUIDE.map(([k, v]) => (
              <div key={k} style={{ display: 'grid', gridTemplateColumns: '220px 1fr', gap: 'var(--s-3)', padding: 'var(--s-1) 0' }}>
                <dt className="t-numeric">{k}</dt><dd className="ink-2" style={{ margin: 0 }}>{v}</dd>
              </div>
            ))}
          </dl>
        </section>
        <FileDrop key={pickKey} label="CSV file" accept=".csv,text/csv" files={file ? [{ name: file.name }] : []} onFiles={(fs) => { void check(fs[0]); }} error={fileError ?? undefined} progress={checking ? 50 : undefined} />
        {checking && <p className="t-body-sm ink-2" role="status">Checking the file…</p>}
        {failure && <InlineAlert variant="danger" title={failure} />}
        {result && result.ignored_columns.length > 0 && (
          <InlineAlert variant="info" title={`Ignored ${plural(result.ignored_columns.length, 'column')} the template does not have`}>{result.ignored_columns.join(', ')}</InlineAlert>
        )}
        {errors.length > 0 && (
          <section className="stack-4">
            {!failure && <InlineAlert variant="danger" title={`${plural(errors.length, 'problem')} to fix`}>Fix them in the file and upload it again. Nothing has been imported.</InlineAlert>}
            <DataTable label="Problems in the file" columns={errorColumns} rows={errors} rowKey={(e) => `${e.row}:${e.field}:${e.message}`} density="dense" />
          </section>
        )}
        {ready && result && (
          <section className="stack-4">
            <InlineAlert variant="success" title={`Ready to import ${plural(count, 'project')} from ${plural(result.rows, 'row')}`}>
              {result.new_clients.length ? `${plural(result.new_clients.length, 'new client')} will be created: ${result.new_clients.join(', ')}.` : 'Every client already exists.'}
            </InlineAlert>
            <DataTable label="Projects to import" columns={projectColumns} rows={result.projects} rowKey={(p) => p.code} density="dense" tight />
          </section>
        )}
      </div>
    </Sheet>
  );
}
