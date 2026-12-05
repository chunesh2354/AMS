import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { failureMessage, isLive } from '../../../api/live';
import { isActiveMember, isForbidden, listProjectMembers, type ProjectMember } from '../../../api/live/project-tabs';
import { getTaskPhases } from '../../../api/live/tasks';
import {
  COMMON_AUTHORITIES, SUBMISSION_KINDS, SUBMISSION_STATUSES, createSubmission, getSubmission, listSubmissions, moveDateLabel, moveSubmission,
  overdueText, studioDateOf, submissionChip, updateSubmission,
  type LiveSubmission, type LiveSubmissionDetail, type SubmissionInput, type SubmissionKind, type SubmissionStatus,
} from '../../../api/live/statutory';
import { Button } from '../../../ui/Button';
import { Combobox } from '../../../ui/Combobox';
import { DataTable, type Column } from '../../../ui/DataTable';
import { DateField } from '../../../ui/DateField';
import { Form, FormSection } from '../../../ui/Form';
import { InlineAlert } from '../../../ui/InlineAlert';
import { ListStateBlock } from '../../../ui/ListState';
import { NotAvailable } from '../../../ui/NotAvailable';
import { PersonPicker } from '../../../ui/PersonPicker';
import { Select } from '../../../ui/Select';
import { Sheet } from '../../../ui/Sheet';
import { StatusChip } from '../../../ui/StatusChip';
import { TextArea } from '../../../ui/TextArea';
import { TextField } from '../../../ui/TextField';
import { useToast } from '../../../ui/Toast';
import { formatDate } from '../../../ui/format';
import { useFirmTimeZone } from '../../../app/session';

export function SubmissionStatusChip({ status }: { status: SubmissionStatus }) {
  const c = submissionChip(status);
  return <StatusChip size="sm" status={c.status} label={c.label} />;
}

/** The expected date, in the redline with how late it is when the submission is overdue. */
function ExpectedBy({ s }: { s: LiveSubmission }) {
  if (!s.expected_by) return <span className="ink-3">Not set</span>;
  if (!s.overdue) return <span className="t-numeric">{formatDate(s.expected_by)}</span>;
  return <span className="err-cell t-numeric">{formatDate(s.expected_by)} · {overdueText(s.days_overdue)}</span>;
}
const dateOrNone = (d: string | null) => (d ? formatDate(d) : <span className="ink-3">None</span>);
const phaseText = (s: LiveSubmission) => (s.phase ? `${s.phase.code} ${s.phase.name}` : 'Whole project');

/**
 * The project's Statutory tab: submissions to the authorities with their status, dates and how late the open ones
 * are. Live only; the sample studio has no submissions, so mock mode says so instead of inventing them.
 */
export function ProjectStatutoryScreen() {
  if (!isLive) {
    return (
      <>
        <h2 className="t-h2">Statutory approvals</h2>
        <div className="solid-panel"><NotAvailable detail="Statutory submissions (building plan sanction, NOCs, occupancy certificate) show here when connected." /></div>
      </>
    );
  }
  return <LiveStatutory />;
}

function LiveStatutory() {
  const { id: code = '' } = useParams();
  const toast = useToast();
  const [rows, setRows] = useState<LiveSubmission[]>([]);
  const [canEdit, setCanEdit] = useState(false);
  const [state, setState] = useState<'loading' | 'ready' | 'error' | 'denied'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState<LiveSubmission | 'new' | null>(null);

  useEffect(() => {
    let live = true;
    setState('loading');
    listSubmissions(code).then(
      (r) => { if (live) { setRows(r.submissions); setCanEdit(r.canEdit); setState('ready'); } },
      (e: unknown) => { if (live) setState(isForbidden(e) ? 'denied' : 'error'); },
    );
    return () => { live = false; };
  }, [code, attempt]);

  const open = rows.filter((s) => s.open).length;
  const overdue = rows.filter((s) => s.overdue).length;
  const addButton = canEdit ? <Button variant="primary" onClick={() => setEditing('new')}>New submission</Button> : undefined;
  const columns: Column<LiveSubmission>[] = [
    {
      key: 'label', header: 'Submission', value: (s) => s.label, sortable: true,
      render: (s) => (
        <span style={{ display: 'flex', flexDirection: 'column' }}>
          <span>{s.label}</span>
          {s.reference_no && <span className="t-caption ink-2">{s.reference_no}</span>}
        </span>
      ),
    },
    { key: 'phase', header: 'Phase', value: phaseText, sortable: true },
    { key: 'owner', header: 'Owner', type: 'person', value: (s) => s.owner?.name ?? 'No owner', render: (s) => (s.owner ? s.owner.name : <span className="ink-3">No owner</span>) },
    { key: 'submitted', header: 'Submitted', type: 'date', value: (s) => s.submitted_on ?? '', render: (s) => dateOrNone(s.submitted_on), sortable: true },
    { key: 'expected', header: 'Expected by', type: 'date', value: (s) => s.expected_by ?? '', render: (s) => <ExpectedBy s={s} />, sortable: true, cellError: (s) => s.overdue },
    { key: 'decided', header: 'Decided', type: 'date', value: (s) => s.decided_on ?? '', render: (s) => dateOrNone(s.decided_on), sortable: true },
    { key: 'status', header: 'Status', value: (s) => s.status, render: (s) => <SubmissionStatusChip status={s.status} /> },
  ];
  const effective = state === 'ready' && !rows.length ? 'empty' : state;
  const replace = (s: LiveSubmission) => setRows((all) => (all.some((x) => x.id === s.id) ? all.map((x) => (x.id === s.id ? s : x)) : [...all, s]));

  return (
    <>
      <div className="toolbar toolbar--between">
        <div className="toolbar">
          <h2 className="t-h2">Statutory approvals</h2>
          {state === 'ready' && rows.length > 0 && (
            <span className="t-numeric ink-2">
              {open} open{overdue > 0 && <>, <span className="err-cell">{overdue} overdue</span></>}
            </span>
          )}
        </div>
        <div className="toolbar">{addButton}</div>
      </div>
      {effective !== 'ready'
        ? (
          <ListStateBlock
            state={effective} label="Statutory submissions" rows={5} onRetry={() => setAttempt((a) => a + 1)} capability="view this project"
            empty={{ message: canEdit ? 'No submissions yet. Record the building plan sanction, NOCs and other approvals this project needs.' : 'No statutory submissions on this project yet.', action: addButton }}
          />
        )
        : <DataTable label="Statutory submissions" columns={columns} rows={rows} rowKey={(s) => s.id} onRowClick={setEditing} density="dense" />}
      <SubmissionSheet
        code={code} submission={editing} canEdit={canEdit}
        onClose={() => setEditing(null)}
        onSaved={(s, message) => { replace(s); toast({ variant: 'success', message }); }}
      />
    </>
  );
}

type FormState = {
  authority: string; kind: SubmissionKind | ''; phase: string | null; reference: string; status: SubmissionStatus;
  submitted: string | null; expected: string | null; decided: string | null; owner: string | null; notes: string;
};
const BLANK: FormState = { authority: '', kind: '', phase: null, reference: '', status: 'Preparing', submitted: null, expected: null, decided: null, owner: null, notes: '' };
const formOf = (s: LiveSubmission): FormState => ({
  authority: s.authority, kind: s.kind, phase: s.phase?.id ?? null, reference: s.reference_no ?? '', status: s.status,
  submitted: s.submitted_on, expected: s.expected_by, decided: s.decided_on, owner: s.owner?.id ?? null, notes: s.notes ?? '',
});
const decided = (s: SubmissionStatus) => s === 'Approved' || s === 'Rejected';

/** A date that can be left empty: DateField itself only picks one, so a Clear button sits under it. */
function OptionalDate({ label, value, onChange, helper, error }: { label: string; value: string | null; onChange: (v: string | null) => void; helper?: string; error?: string }) {
  return (
    <div>
      <DateField label={label} value={value} onChange={onChange} placeholder="Not set" helper={helper} error={error} />
      {value && <Button variant="ghost" size="dense" onClick={() => onChange(null)}>{`Clear ${label.toLowerCase()}`}</Button>}
    </div>
  );
}

export type SubmissionSheetProps = {
  code: string; submission: LiveSubmission | 'new' | null; canEdit: boolean;
  onClose: () => void; onSaved: (s: LiveSubmissionDetail, message: string) => void;
};

/** New submission, edit and move it (planners), or read it with its trail (everyone else). */
export function SubmissionSheet({ code, submission, canEdit, onClose, onSaved }: SubmissionSheetProps) {
  const isNew = submission === 'new';
  const existing = submission && submission !== 'new' ? submission : null;
  const editable = isNew ? canEdit : !!existing?.can_edit;
  const [form, setForm] = useState<FormState>(BLANK);
  const [detail, setDetail] = useState<LiveSubmissionDetail | null>(null);
  const [phases, setPhases] = useState<{ id: string; code: string; name: string }[]>([]);
  const [team, setTeam] = useState<ProjectMember[]>([]);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState<'save' | 'move' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [moveTo, setMoveTo] = useState<SubmissionStatus | ''>('');
  const [moveOn, setMoveOn] = useState<string | null>(null);
  const [moveNote, setMoveNote] = useState('');
  // A new expected date with a (re)submission; undefined until the user picks one (then the server keeps or clears it).
  const [moveExpected, setMoveExpected] = useState<string | null | undefined>(undefined);
  const timeZone = useFirmTimeZone();

  useEffect(() => {
    if (!submission) return;
    let live = true;
    setTried(false); setError(null); setDetail(null); setMoveTo(''); setMoveOn(null); setMoveNote(''); setMoveExpected(undefined);
    setForm(existing ? formOf(existing) : BLANK);
    if (existing) getSubmission(code, existing.id).then((d) => { if (live) setDetail(d); }, () => {});
    if (editable) {
      getTaskPhases(code).then((p) => { if (live) setPhases(p); }, () => {});
      listProjectMembers(code).then((m) => { if (live) setTeam(m); }, () => {});
    }
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [submission, code, editable]);

  const people = useMemo(() => {
    const list = team.filter(isActiveMember).map((m) => ({ id: m.person.id, name: m.person.name, title: m.is_pm ? 'Project manager' : m.person.job_title ?? undefined }));
    if (existing?.owner && !list.some((p) => p.id === existing.owner!.id)) list.push({ id: existing.owner.id, name: existing.owner.name, title: undefined });
    return list;
  }, [team, existing]);
  const authorities = useMemo(() => {
    const all: string[] = [...COMMON_AUTHORITIES];
    if (form.authority && !all.includes(form.authority)) all.push(form.authority);
    return all.map((a) => ({ value: a, label: a }));
  }, [form.authority]);

  if (!submission) return <Sheet open={false} onClose={onClose} title="Submission">{null}</Sheet>;
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }));
  // After a status move the sheet stays open on the saved row (detail), not the row it was opened with.
  const current = detail ?? existing;
  const status = isNew ? form.status : current!.status;

  const orderError = form.submitted && form.expected && form.expected < form.submitted ? 'The expected date is before the submission date' : undefined;
  const decidedError = decided(status) && form.decided && form.submitted && form.decided < form.submitted ? 'The decision is before the submission' : undefined;
  const missing = !form.authority.trim() ? 'authority' : !form.kind ? 'kind' : null;

  const save = async () => {
    if (missing || orderError || decidedError) { setTried(true); return; }
    setBusy('save'); setError(null);
    try {
      if (isNew) {
        const body: SubmissionInput = {
          authority: form.authority.trim(), kind: form.kind as SubmissionKind, status: form.status,
          ...(form.phase ? { phase_id: form.phase } : {}), ...(form.reference.trim() ? { reference_no: form.reference.trim() } : {}),
          ...(form.submitted ? { submitted_on: form.submitted } : {}), ...(form.expected ? { expected_by: form.expected } : {}),
          ...(decided(form.status) && form.decided ? { decided_on: form.decided } : {}),
          ...(form.owner ? { owner_id: form.owner } : {}), ...(form.notes.trim() ? { notes: form.notes.trim() } : {}),
        };
        const saved = await createSubmission(code, body);
        onSaved(saved, `${saved.label} added.`);
        onClose();
      } else {
        const was = formOf(current!);
        const body: SubmissionInput = {};
        if (form.authority.trim() !== was.authority) body.authority = form.authority.trim();
        if (form.kind !== was.kind) body.kind = form.kind as SubmissionKind;
        if (form.phase !== was.phase) body.phase_id = form.phase;
        if (form.reference.trim() !== was.reference) body.reference_no = form.reference.trim() || null;
        if (form.submitted !== was.submitted) body.submitted_on = form.submitted;
        if (form.expected !== was.expected) body.expected_by = form.expected;
        if (form.decided !== was.decided) body.decided_on = form.decided;
        if (form.owner !== was.owner) body.owner_id = form.owner;
        if (form.notes.trim() !== was.notes) body.notes = form.notes.trim() || null;
        if (!Object.keys(body).length) { onClose(); return; }
        const saved = await updateSubmission(code, existing!.id, body);
        onSaved(saved, `${saved.label} saved.`);
        onClose();
      }
    } catch (e) {
      setError(failureMessage(e));
    } finally { setBusy(null); }
  };

  const move = async () => {
    if (!existing || !moveTo) return;
    setBusy('move'); setError(null);
    try {
      const before = formOf(current!);
      const saved = await moveSubmission(code, existing.id, {
        status: moveTo, ...(moveOn ? { on: moveOn } : {}), ...(moveNote.trim() ? { note: moveNote.trim() } : {}),
        ...(moveDateLabel(moveTo, current!.status) === 'Submitted on' && moveExpected !== undefined ? { expected_by: moveExpected } : {}),
      });
      setDetail(saved);
      // The saved row, with whatever was typed and not saved yet laid over it: those fields still read as unsaved.
      const after = formOf(saved);
      setForm((f) => {
        const merged = { ...after };
        for (const k of Object.keys(f) as (keyof FormState)[]) {
          if (JSON.stringify(f[k]) !== JSON.stringify(before[k])) (merged as Record<string, unknown>)[k] = f[k];
        }
        return merged;
      });
      setMoveTo(''); setMoveOn(null); setMoveNote(''); setMoveExpected(undefined);
      onSaved(saved, `${saved.label} is now ${saved.status.toLowerCase()}.`);
    } catch (e) {
      setError(failureMessage(e));
    } finally { setBusy(null); }
  };

  const title = isNew ? 'New statutory submission' : current!.label;
  const footer = (
    <>
      <Button variant="ghost" onClick={onClose}>{editable ? 'Cancel' : 'Close'}</Button>
      {editable && <Button variant="primary" loading={busy === 'save'} onClick={() => void save()}>{isNew ? 'Add submission' : 'Save'}</Button>}
    </>
  );
  const moves = current?.next_statuses ?? [];
  const dateLabel = moveTo && current ? moveDateLabel(moveTo, current.status) : null;
  const history = detail?.history ?? [];
  const tasks = detail?.tasks ?? [];
  const dirty = isNew ? form.authority !== '' || form.kind !== '' : !!current && JSON.stringify(formOf(current)) !== JSON.stringify(form);

  return (
    <Sheet
      open onClose={onClose} size={640} title={title} footer={footer} dirty={editable && dirty}
      description={current ? <span style={{ display: 'inline-flex', gap: 'var(--s-2)', alignItems: 'center' }}><SubmissionStatusChip status={current.status} />{current.overdue && <span className="err-cell">{overdueText(current.days_overdue)}</span>}</span> : undefined}
    >
      <Form onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {error && <InlineAlert variant="danger" title={error} />}
        {editable
          ? (
            <FormSection>
              <Combobox
                label="Authority" options={authorities} value={form.authority || null} onChange={(v) => set('authority', v ?? '')} onCreate={(t) => set('authority', t.trim())}
                placeholder="BBMP, Fire, Heritage committee..." helper="Pick one or type another name."
                error={tried && missing === 'authority' ? 'Name the authority' : undefined}
              />
              <Select
                label="Kind" options={SUBMISSION_KINDS.map((k) => ({ value: k, label: k }))} value={form.kind || null} onChange={(v) => set('kind', v as SubmissionKind)}
                error={tried && missing === 'kind' ? 'Choose what is being submitted' : undefined}
              />
              <Select label="Phase" options={[{ value: '', label: 'Whole project' }, ...phases.map((p) => ({ value: p.id, label: `${p.code} ${p.name}` }))]} value={form.phase ?? ''} onChange={(v) => set('phase', v || null)} />
              <TextField label="Reference number" value={form.reference} onChange={(e) => set('reference', e.target.value)} maxLength={120} helper="The authority's file or application number, once you have it." />
              {isNew && (
                <Select
                  label="Where it stands" options={SUBMISSION_STATUSES.map((s) => ({ value: s, label: s }))} value={form.status} onChange={(v) => set('status', v as SubmissionStatus)}
                  helper="Bringing in a submission already under way? Choose where it stands now."
                />
              )}
              <OptionalDate label="Submitted on" value={form.submitted} onChange={(v) => set('submitted', v)} helper={status !== 'Preparing' && isNew ? 'Today if left empty, or left blank if the expected date has already passed.' : undefined} />
              <OptionalDate label="Expected by" value={form.expected} onChange={(v) => set('expected', v)} helper="When the decision is due. Past this date an open submission shows as overdue." error={tried ? orderError : undefined} />
              {decided(status) && <OptionalDate label="Decided on" value={form.decided} onChange={(v) => set('decided', v)} helper={isNew ? 'Today if left empty.' : undefined} error={tried ? decidedError : undefined} />}
              <PersonPicker label="Owner" people={people} value={form.owner} onChange={(v) => set('owner', v)} helper="Who follows it up with the authority." empty="Nobody on the team matches." />
              <TextArea label="Notes" rows={3} value={form.notes} onChange={(e) => set('notes', e.target.value)} maxLength={4000} />
            </FormSection>
          )
          : current && (
            <FormSection>
              <dl className="def-list">
                <dt>Authority</dt><dd>{current.authority}</dd>
                <dt>Kind</dt><dd>{current.kind}</dd>
                <dt>Phase</dt><dd>{phaseText(current)}</dd>
                <dt>Reference</dt><dd>{current.reference_no ?? 'None'}</dd>
                <dt>Submitted</dt><dd>{dateOrNone(current.submitted_on)}</dd>
                <dt>Expected by</dt><dd><ExpectedBy s={current} /></dd>
                <dt>Decided</dt><dd>{dateOrNone(current.decided_on)}</dd>
                <dt>Owner</dt><dd>{current.owner?.name ?? 'No owner'}</dd>
              </dl>
              {current.notes && <p className="t-body-sm">{current.notes}</p>}
            </FormSection>
          )}
      </Form>
      {/* Outside the form: the move saves through its own endpoint, and Enter in it never submits the sheet's Save. */}
      {existing && editable && moves.length > 0 && (
        <FormSection title="Change status">
          <Select label="Move to" options={moves.map((s) => ({ value: s, label: s }))} value={moveTo || null} onChange={(v) => { setMoveTo(v as SubmissionStatus); setMoveOn(null); setMoveExpected(undefined); }} placeholder="Choose a status" />
          {dateLabel && <DateField label={dateLabel} value={moveOn} onChange={setMoveOn} placeholder="Today" helper="Leave empty for today." />}
          {dateLabel === 'Submitted on' && (
            <OptionalDate
              label="New expected by" value={moveExpected ?? null} onChange={(v) => setMoveExpected(v ?? undefined)}
              helper={`When the decision is now due${current?.expected_by ? ` (now ${formatDate(current.expected_by)})` : ''}. Left empty, an expected date before the submission date is cleared.`}
            />
          )}
          {moveTo && <TextArea label="Note for the trail" rows={2} value={moveNote} onChange={(e) => setMoveNote(e.target.value)} maxLength={500} helper={moveTo === 'Query raised' ? 'What the authority asked for.' : 'Optional'} />}
          <div><Button variant="secondary" disabled={!moveTo} loading={busy === 'move'} onClick={() => void move()}>{moveTo ? `Move to ${moveTo}` : 'Move'}</Button></div>
        </FormSection>
      )}
      {existing && (
        <FormSection title="Trail">
          {history.length
            ? (
              <ul className="link-list" aria-label="Status trail">
                {history.map((h) => (
                  <li key={h.id} style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                    <span className="t-body-sm">{h.from ? `${h.from} to ${h.to}` : `Recorded as ${h.to}`}{h.on ? ` · ${formatDate(h.on)}` : ''}</span>
                    {h.note && <span className="t-body-sm">{h.note}</span>}
                    <span className="t-caption ink-2">{h.by ?? 'Someone'} · {formatDate(studioDateOf(h.at, timeZone))}</span>
                  </li>
                ))}
              </ul>
            )
            : <p className="t-body-sm ink-2">{detail ? 'No changes yet.' : 'Loading the trail.'}</p>}
        </FormSection>
      )}
      {existing && tasks.length > 0 && (
        <FormSection title="Tasks waiting on this">
          <ul className="link-list" aria-label="Tasks waiting on this submission">
            {tasks.map((t) => <li key={t.id}><span>{t.title}</span><span className="t-caption ink-2">{t.assignee?.name ?? 'Unassigned'} · {t.status}</span></li>)}
          </ul>
        </FormSection>
      )}
    </Sheet>
  );
}

/**
 * The project Overview's list of open submissions (Preparing, Submitted, Query raised), overdue ones in the redline.
 * Renders nothing in mock mode, while loading, or when the read fails: the Overview never shows an error for it.
 */
export function OpenSubmissionsPanel({ code }: { code: string }) {
  const [rows, setRows] = useState<LiveSubmission[] | null>(null);
  useEffect(() => {
    if (!isLive) return;
    let live = true;
    setRows(null);
    listSubmissions(code, { open: true }).then((r) => { if (live) setRows(r.submissions); }, () => { if (live) setRows(null); });
    return () => { live = false; };
  }, [code]);
  if (!isLive || !rows) return null;
  const to = `/firm/projects/${encodeURIComponent(code)}/statutory`;
  return (
    <section className="card glass" aria-labelledby="open-submissions">
      <div className="toolbar toolbar--between">
        <h2 id="open-submissions" className="t-label ink-2">Statutory approvals</h2>
        <Link to={to} className="t-body-sm">{rows.length ? 'See all' : 'Open the Statutory tab'}</Link>
      </div>
      {rows.length
        ? (
          <ul className="link-list" aria-label="Open statutory submissions">
            {rows.map((s) => (
              <li key={s.id}>
                <span>{s.label}{s.reference_no ? <span className="t-caption ink-2"> · {s.reference_no}</span> : null}</span>
                <span style={{ display: 'inline-flex', gap: 'var(--s-2)', alignItems: 'center' }}>
                  <ExpectedBy s={s} />
                  <SubmissionStatusChip status={s.status} />
                </span>
              </li>
            ))}
          </ul>
        )
        : <p className="t-body-sm ink-2">No open submissions.</p>}
    </section>
  );
}

/**
 * For the task sheet: which statutory submission a task waits on. Planners pick from the project's submissions; the
 * choice is sent with the task's own save. Renders nothing when the submissions cannot be read.
 */
export function TaskSubmissionPicker({ code, value, onChange }: { code: string; value: string | null; onChange: (id: string | null) => void }) {
  const [rows, setRows] = useState<LiveSubmission[] | null>(null);
  useEffect(() => {
    let live = true;
    listSubmissions(code).then((r) => { if (live) setRows(r.submissions); }, () => { if (live) setRows(null); });
    return () => { live = false; };
  }, [code]);
  if (!rows || (!rows.length && !value)) return null;
  const options = [
    { value: '', label: 'Nothing' },
    ...rows.filter((s) => s.status !== 'Withdrawn' || s.id === value).map((s) => ({ value: s.id, label: `${s.label}${s.status === 'Approved' ? ' (approved)' : ''}` })),
  ];
  return (
    <Select
      label="Waiting on an approval" options={options} value={value ?? ''} onChange={(v) => onChange(v || null)}
      helper="The task shows what it waits for until that submission is approved."
    />
  );
}
