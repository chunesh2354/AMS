import { useMemo, useState } from 'react';
import { Navigate, useParams, useSearchParams } from 'react-router-dom';
import { getImportPreview, getIntegrations, getSettingsLists, type ImportRow } from '../../api';
import { useResource } from '../../api/useResource';
import { ApiFailure, failureMessage, isLive } from '../../api/live';
import { addHoliday, getHolidays, removeHoliday, type LiveHoliday } from '../../api/live/calendar';
import { can, canSeeRates, canUseSettings, useSession, type Viewer } from '../../app/session';
import { FIRM_NAME, PEOPLE } from '../../mock/studio-meridian';
import { SettingsLayout } from '../../layouts/SettingsLayout';
import { WizardLayout } from '../../layouts/WizardLayout';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { DateField } from '../../ui/DateField';
import { DataTable, type Column } from '../../ui/DataTable';
import { FileDrop } from '../../ui/FileDrop';
import { Form, FormFooter, FormSection } from '../../ui/Form';
import { InlineAlert } from '../../ui/InlineAlert';
import { ListStateBlock } from '../../ui/ListState';
import { NumberField } from '../../ui/NumberField';
import { PageHeader } from '../../ui/PageHeader';
import { NotAvailable } from '../../ui/NotAvailable';
import { PermissionDenied } from '../../ui/PermissionDenied';
import { Select } from '../../ui/Select';
import { Skeleton } from '../../ui/Skeleton';
import { StatusChip } from '../../ui/StatusChip';
import { TextField } from '../../ui/TextField';
import { useToast } from '../../ui/Toast';
import { formatDate } from '../../ui/format';
import { GoTo } from '../shared/go-to';
import { AccountsSettings } from './accounts';
import { ApprovalsSettings } from './approvals-settings';
import { RatesSettings } from './rates';
import { TemplatesSettings } from './templates-settings';

const SECTIONS = [
  { key: 'profile', label: 'Profile' }, { key: 'permissions', label: 'Permissions' }, { key: 'accounts', label: 'Accounts' }, { key: 'rates', label: 'Rates' }, { key: 'calendars', label: 'Calendars' }, { key: 'work-categories', label: 'Work categories' },
  { key: 'templates', label: 'Templates' }, { key: 'approvals', label: 'Approvals' }, { key: 'approval-policies', label: 'Approval policies' }, { key: 'integrations', label: 'Integrations' }, { key: 'imports', label: 'Imports' },
];

/**
 * The settings sections this viewer may open. Rates goes to exactly those the server lets read the rate card
 * (rates.bill.manage or rates.cost.view): finance gets Rates alone, operations gets everything but Rates.
 */
export function settingsSectionsFor(viewer: Viewer) {
  const full = canUseSettings(viewer);
  const rates = canSeeRates(viewer);
  // Approvals saves through PUT /firm/approvals-settings, which needs firm.settings.manage firm-wide (operations only by grant).
  const approvals = isLive ? viewer.capabilities?.['firm.settings.manage'] === 'firm' : full;
  // Templates reads through GET /phase-templates, which needs firm.settings.manage firm-wide or projects.create; the
  // screen is read-only without firm.settings.manage (the server's can_manage). Anyone else would only get a 403.
  const templates = isLive ? full && (approvals || can(viewer, 'projects.create')) : full;
  return SECTIONS.filter((s) => (s.key === 'rates' ? rates : s.key === 'approvals' ? approvals : s.key === 'templates' ? templates : full));
}

function Profile() {
  const toast = useToast();
  const { viewer } = useSession();
  const [name, setName] = useState(() => (isLive ? viewer.firm?.name ?? '' : FIRM_NAME));
  const [office, setOffice] = useState('Bengaluru');
  const [prefix, setPrefix] = useState('INV-DEMO-');
  const [terms, setTerms] = useState('30');
  const [tried, setTried] = useState(false);
  const badTerms = !(Number(terms) > 0);
  const save = () => {
    if (!name.trim() || badTerms) { setTried(true); return; }
    toast({ variant: 'success', message: 'Firm profile checked. Nothing is saved in this demo.' });
  };
  return (
    <div className="solid-panel settings__panel">
      <Form onSubmit={(e) => { e.preventDefault(); save(); }}>
        <FormSection title="Firm profile" columns={2}>
          <TextField label="Firm name" value={name} onChange={(e) => setName(e.target.value)} error={tried && !name.trim() ? 'Enter the firm name' : undefined} />
          <TextField label="Office" value={office} onChange={(e) => setOffice(e.target.value)} />
        </FormSection>
        <FormSection title="Invoicing" columns={2}>
          <TextField label="Invoice prefix" value={prefix} onChange={(e) => setPrefix(e.target.value)} />
          <NumberField label="Payment terms (days)" value={terms} onChange={(e) => setTerms(e.target.value)} error={tried && badTerms ? 'Enter days above zero' : undefined} />
        </FormSection>
        <FormFooter summary={undefined}><span className="t-caption ink-2" style={{ marginRight: 'auto' }}>Changes apply to new records.</span><Button variant="primary" onClick={save}>Save</Button></FormFooter>
      </Form>
    </div>
  );
}

function ListSection({ section, title }: { section: string; title: string }) {
  const { state, data, retry } = useResource(getSettingsLists, []);
  const rows = data?.[section] ?? [];
  const columns: Column<{ name: string; detail: string }>[] = [
    { key: 'name', header: 'Name', value: (r) => r.name },
    { key: 'detail', header: 'Detail', value: (r) => r.detail },
    { key: 'status', header: 'Status', type: 'status', value: () => 'Enabled' },
  ];
  return (
    <>
      <h2 className="t-h2">{title}</h2>
      <DataTable label={title} columns={columns} rows={rows} rowKey={(r) => r.name} state={state === 'ready' && !rows.length ? 'empty' : state} onRetry={retry} capability="change firm settings" empty={{ message: `No ${title.toLowerCase()} are set up yet.`, action: <GoTo to="/firm/settings/imports">Start an import</GoTo> }} />
    </>
  );
}

function Integrations() {
  const toast = useToast();
  const { state, data, retry } = useResource(getIntegrations, []);
  if (state === 'loading') return <Skeleton kind="card" />;
  if (state !== 'ready') return <ListStateBlock state={state} label="Integrations" onRetry={retry} capability="change firm settings" empty={{ message: 'No integrations are available.', action: <GoTo to="/firm/settings/profile">Back to Profile</GoTo> }} />;
  return (
    <>
      <h2 className="t-h2">Integrations</h2>
      <div className="card-grid">
        {(data ?? []).map((i) => (
          <section key={i.name} className="card glass" aria-label={i.name}>
            <div className="panel__head"><h3 className="t-h3">{i.name}</h3><StatusChip size="sm" status={i.mode} /></div>
            <p className="t-body-sm ink-2" style={{ flex: 1 }}>{i.body}</p>
            <span><Button size="dense" onClick={() => toast({ variant: 'info', message: `${i.name} is not connected in this demo.` })}>{i.action}</Button></span>
          </section>
        ))}
      </div>
    </>
  );
}

const STEPS = ['Upload', 'Map columns', 'Preview', 'Review'];
const COLUMNS = ['Person', 'Title', 'Manager', 'Hours per week'];
const isManager = (m: string) => PEOPLE.some((p) => p.name === m);
const isHours = (h: string) => Number(h) > 0 && Number(h) <= 60;

function Imports() {
  const toast = useToast();
  const [params] = useSearchParams();
  const initial = useResource(getImportPreview, []);
  const [step, setStep] = useState(Math.min(3, Math.max(0, Number(params.get('step') ?? 1) - 1)));
  const [file, setFile] = useState<string | null>(params.get('step') ? 'people-import.csv' : null);
  const [fixes, setFixes] = useState<Record<number, Partial<ImportRow>>>({});
  const [tried, setTried] = useState(false);
  const rows = useMemo(() => (initial.data ?? []).map((r) => ({ ...r, ...fixes[r.row] })), [initial.data, fixes]);
  const errors = rows.filter((r) => !isManager(r.manager)).length + rows.filter((r) => !isHours(r.hours)).length;
  const blocked = (step === 0 && !file) || (step === 2 && errors > 0);
  const next = () => {
    if (blocked) { setTried(true); return; }
    setTried(false);
    if (step < STEPS.length - 1) { setStep(step + 1); return; }
    toast({ variant: 'success', message: `${rows.length} people are ready to import. Nothing is saved in this demo.` });
    setStep(0); setFile(null); setFixes({});
  };
  const edit = (row: number, patch: Partial<ImportRow>) => setFixes((f) => ({ ...f, [row]: { ...f[row], ...patch } }));
  const columns: Column<ImportRow>[] = [
    { key: 'row', header: 'Row', type: 'number', value: (r) => r.row },
    { key: 'person', header: 'Person', value: (r) => r.person },
    { key: 'title', header: 'Title', value: (r) => r.title },
    { key: 'manager', header: 'Manager', value: (r) => r.manager, cellError: (r) => !isManager(r.manager), onEdit: (r, v) => edit(r.row, { manager: v }) },
    { key: 'hours', header: 'Hours per week', value: (r) => r.hours, cellError: (r) => !isHours(r.hours), onEdit: (r, v) => edit(r.row, { hours: v }) },
  ];
  return (
    <WizardLayout
      steps={STEPS} current={step}
      footer={(
        <>
          {tried && blocked && <span className="form__summary" role="status">{step === 0 ? 'Choose a file first' : `Fix ${errors} ${errors === 1 ? 'cell' : 'cells'} to continue`}</span>}
          {step > 0 && <Button variant="ghost" onClick={() => { setTried(false); setStep(step - 1); }}>Back</Button>}
          <Button variant="primary" onClick={next}>{step === STEPS.length - 1 ? 'Run import' : 'Save and continue'}</Button>
        </>
      )}
    >
      {step === 0 && (
        <>
          <h2 className="t-h2">Upload</h2>
          <FileDrop label="People file" accept=".csv" files={file ? [{ name: file }] : []} onFiles={(f) => setFile(f[0]?.name ?? null)} error={tried && !file ? 'Choose a CSV file' : undefined} />
          {!file && <span><Button size="dense" variant="ghost" onClick={() => setFile('people-import.csv')}>Use the sample file</Button></span>}
        </>
      )}
      {step === 1 && (
        <>
          <h2 className="t-h2">Map columns</h2>
          <Form onSubmit={(e) => e.preventDefault()}>
            <FormSection columns={2}>
              {COLUMNS.map((c) => <Select key={c} label={c} options={COLUMNS.map((x) => ({ value: x, label: x }))} value={c} />)}
            </FormSection>
          </Form>
        </>
      )}
      {step === 2 && (
        <>
          <h2 className="t-h2">Preview</h2>
          {errors > 0
            ? <InlineAlert variant="danger" title={`${errors} ${errors === 1 ? 'cell needs' : 'cells need'} fixing before this import can run.`}>Select a red cell to correct it.</InlineAlert>
            : <InlineAlert variant="success" title="Every cell is valid." />}
          <DataTable label="Import preview" columns={columns} rows={rows} rowKey={(r) => String(r.row)} density="dense" state={initial.state === 'ready' ? 'ready' : initial.state} />
        </>
      )}
      {step === 3 && (
        <>
          <h2 className="t-h2">Review</h2>
          <dl className="def-list"><dt>File</dt><dd>{file}</dd><dt>People</dt><dd className="t-numeric">{rows.length}</dd><dt>Errors</dt><dd className="t-numeric">{errors}</dd></dl>
        </>
      )}
    </WizardLayout>
  );
}

// ---------- Calendars (live): studio holidays from /holidays ----------

const HOLIDAY_MANAGE = 'Only people who manage studio settings can add or remove holidays.';

function CalendarsSettings() {
  const toast = useToast();
  const { state, data, retry } = useResource(getHolidays, []);
  const [date, setDate] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [halfDay, setHalfDay] = useState(false);
  const [tried, setTried] = useState(false);
  const [dateError, setDateError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState<LiveHoliday | null>(null);
  const [busy, setBusy] = useState(false);
  const rows = data?.data ?? [];
  const canManage = !!data?.can_manage;

  const add = async () => {
    setTried(true); setDateError(null); setFormError(null);
    if (!date || !name.trim()) return;
    setSaving(true);
    try {
      const h = await addHoliday({ date, name: name.trim(), half_day: halfDay });
      toast({ variant: 'success', message: `${h.name} on ${formatDate(h.date)} is a studio holiday.` });
      setDate(null); setName(''); setHalfDay(false); setTried(false);
      retry();
    } catch (e) {
      if (e instanceof ApiFailure && e.code === 'HOLIDAY_EXISTS') setDateError('There is already a holiday on this date');
      else setFormError(failureMessage(e));
    } finally { setSaving(false); }
  };
  const remove = async (h: LiveHoliday) => {
    setBusy(true);
    try {
      await removeHoliday(h.id);
      toast({ variant: 'success', message: `${h.name} on ${formatDate(h.date)} is no longer a studio holiday.` });
      setRemoving(null);
      retry();
    } catch (e) {
      toast({ variant: 'danger', message: failureMessage(e) });
    } finally { setBusy(false); }
  };

  const columns: Column<LiveHoliday>[] = [
    { key: 'date', header: 'Date', type: 'date', value: (h) => h.date },
    { key: 'name', header: 'Name', value: (h) => h.name },
    { key: 'half', header: 'Length', value: (h) => (h.half_day ? 'Half day' : 'Whole day') },
    ...(canManage ? [{
      key: 'remove', header: 'Actions', value: () => '',
      render: (h: LiveHoliday) => <Button size="dense" variant="ghost" aria-label={`Remove ${h.name}, ${formatDate(h.date)}`} onClick={() => setRemoving(h)}>Remove</Button>,
    }] : []),
  ];
  return (
    <div className="solid-panel settings__panel">
      <div>
        <h2 className="t-h2">Calendars</h2>
        <p className="t-body-sm ink-2">Studio holidays take the day (or half of it) off everyone&apos;s available hours on the workload, the planner and the calendar. Weekly hours are spread over Monday to Friday.</p>
      </div>
      {removing && (
        <InlineAlert variant="warn" title={`Remove ${removing.name} on ${formatDate(removing.date)}?`}>
          <span className="chip-row">
            Everyone&apos;s available hours that day go back up.
            <Button size="dense" variant="danger" loading={busy} onClick={() => remove(removing)}>Remove holiday</Button>
            <Button size="dense" variant="ghost" onClick={() => setRemoving(null)}>Keep it</Button>
          </span>
        </InlineAlert>
      )}
      <DataTable
        label="Studio holidays" columns={columns} rows={rows} rowKey={(h) => h.id}
        state={state === 'ready' && !rows.length ? 'empty' : state} onRetry={retry} capability="view studio holidays"
        empty={{ message: canManage ? 'No studio holidays yet. Add the first one below.' : 'No studio holidays are set.' }}
      />
      {state === 'ready' && (canManage
        ? (
          <Form onSubmit={(e) => { e.preventDefault(); void add(); }} aria-label="Add a holiday">
            <FormSection title="Add a holiday" columns={2}>
              <DateField label="Date" value={date} onChange={(d) => { setDate(d); setDateError(null); }} error={dateError ?? (tried && !date ? 'Choose a date' : undefined)} />
              <TextField label="Name" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} error={tried && !name.trim() ? 'Enter a name' : undefined} />
              <Checkbox label="Half day" description="Takes half the day off available hours." checked={halfDay} onChange={(e) => setHalfDay(e.target.checked)} />
            </FormSection>
            {formError && <InlineAlert variant="danger" title={formError} />}
            <FormFooter><Button type="submit" variant="primary" loading={saving}>Add holiday</Button></FormFooter>
          </Form>
        )
        : <p className="t-body-sm ink-2">{HOLIDAY_MANAGE}</p>)}
    </div>
  );
}

/** Settings sections that read and save through the API. Every other section is not available yet in live mode. */
const LIVE_SECTIONS = ['accounts', 'rates', 'approvals', 'calendars', 'templates'];
const NOT_YET: Record<string, string> = {
  profile: 'Your studio name, office, invoice numbering and payment terms.',
  permissions: 'The permission sets and what each one may do.',
  calendars: 'Working weeks and public holidays for each office.',
  'work-categories': 'The categories people log time against.',
  templates: 'Project and phase templates for new projects.',
  'approval-policies': 'Who approves time, expenses and leave, and when.',
  integrations: 'Accounting, calendar and storage connections.',
  imports: 'Bringing people, projects and clients in from a file.',
};

export function SettingsScreen() {
  const { viewer } = useSession();
  const section = useParams()['*'] ?? 'profile';
  const sections = settingsSectionsFor(viewer);
  if (!sections.length) return (<><PageHeader title="Settings" /><div className="solid-panel"><PermissionDenied capability="change firm settings" /></div></>);
  const known = sections.find((s) => s.key === section);
  if (!known) return <Navigate to={`/firm/settings/${sections[0].key}`} replace />;
  return (
    <>
      <PageHeader title="Settings" />
      <SettingsLayout label="Settings" items={sections.map((s) => ({ label: s.label, to: `/firm/settings/${s.key}` }))}>
        {section === 'accounts' && <AccountsSettings />}
        {section === 'rates' && <RatesSettings />}
        {section === 'approvals' && <ApprovalsSettings />}
        {isLive && section === 'calendars' && <CalendarsSettings />}
        {isLive && section === 'templates' && <TemplatesSettings />}
        {isLive && !LIVE_SECTIONS.includes(section) && (
          <div className="solid-panel settings__panel"><h2 className="t-h2">{known.label}</h2><NotAvailable detail={NOT_YET[section] ?? 'This section of your studio settings.'} /></div>
        )}
        {!isLive && <>
          {section === 'profile' && <Profile />}
          {section === 'integrations' && <Integrations />}
          {section === 'imports' && <Imports />}
          {!['profile', 'integrations', 'imports', 'accounts', 'rates', 'approvals'].includes(section) && <ListSection section={section} title={known.label} />}
        </>}
      </SettingsLayout>
    </>
  );
}
