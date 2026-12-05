/**
 * Settings, Templates (live): the studio's phase templates, which the create wizard offers. Create, edit (name, fee
 * basis, phases with codes and default fee percents, in order), reorder, archive and restore. Changes need
 * firm.settings.manage firm-wide; the server checks every one again.
 */
import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react';
import { ApiFailure, failureMessage } from '../../api/live';
import { createTemplate, listTemplates, reorderTemplates, updateTemplate, type PhaseTemplate, type TemplateInput } from '../../api/live/templates';
import type { FeeBasis } from '../../api/live/setup';
import { Button } from '../../ui/Button';
import { DataTable, type Column } from '../../ui/DataTable';
import { Form, FormSection } from '../../ui/Form';
import { IconButton } from '../../ui/IconButton';
import { InlineAlert } from '../../ui/InlineAlert';
import { ListStateBlock } from '../../ui/ListState';
import { NumberField } from '../../ui/NumberField';
import { Select } from '../../ui/Select';
import { Sheet } from '../../ui/Sheet';
import { StatusChip } from '../../ui/StatusChip';
import { TextField } from '../../ui/TextField';
import { useToast } from '../../ui/Toast';

const NO_BASIS = '__none__';
export const BASIS_LABELS: Record<FeeBasis, string> = {
  fixed_percent: 'Fixed fee', percent_construction: 'Percent of construction cost', hourly: 'Hourly', hourly_nte: 'Hourly up to a cap',
};
const MAX_PHASES = 30;

type Row = { key: number; code: string; name: string; pct: string };
type Draft = { name: string; basis: FeeBasis | null; rows: Row[] };

let nextKey = 1;
const rowOf = (code = '', name = '', pct = ''): Row => ({ key: nextKey++, code, name, pct });
const draftOf = (t: PhaseTemplate | null): Draft => (t
  ? { name: t.name, basis: t.billing_method, rows: t.phases.map((p) => rowOf(p.code, p.name, p.default_fee_pct == null ? '' : String(Number(p.default_fee_pct)))) }
  : { name: '', basis: 'fixed_percent', rows: [rowOf()] });

/** The same rules as the server: a name, 1 to 30 phases with unique codes, and percents all blank or all set adding up to 100. */
export function draftErrors(d: Draft) {
  const rows: Record<number, { code?: string; name?: string; pct?: string }> = {};
  const seen = new Set<string>();
  for (const r of d.rows) {
    const e: { code?: string; name?: string; pct?: string } = {};
    const code = r.code.trim();
    if (!code) e.code = 'Enter a code';
    else if (code.length > 10) e.code = 'At most 10 characters';
    else if (seen.has(code.toLowerCase())) e.code = 'Codes must differ';
    seen.add(code.toLowerCase());
    if (!r.name.trim()) e.name = 'Name the phase';
    else if (r.name.trim().length > 120) e.name = 'At most 120 characters';
    if (r.pct.trim() !== '') {
      const n = Number(r.pct);
      if (!Number.isFinite(n) || n < 0 || n > 100) e.pct = '0 to 100';
      else if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) e.pct = 'Two decimals at most';
    }
    if (Object.keys(e).length) rows[r.key] = e;
  }
  const given = d.rows.filter((r) => r.pct.trim() !== '');
  const sum = given.reduce((s, r) => s + Math.round(Number(r.pct) * 100), 0) / 100;
  let percents: string | undefined;
  if (given.length && given.length !== d.rows.length) percents = 'Give every phase a fee percent, or leave them all blank';
  else if (given.length && Math.round(sum * 100) !== 10_000) percents = `The fee percents add up to ${sum}%, not 100%`;
  return {
    name: !d.name.trim() ? 'Name the template' : d.name.trim().length > 120 ? 'At most 120 characters' : undefined,
    phases: !d.rows.length ? 'Add at least one phase' : undefined,
    percents, rows, sum,
  };
}
const hasErrors = (e: ReturnType<typeof draftErrors>) => !!(e.name || e.phases || e.percents || Object.keys(e.rows).length);
const inputOf = (d: Draft): TemplateInput => ({
  name: d.name.trim(), billing_method: d.basis,
  phases: d.rows.map((r) => ({ code: r.code.trim(), name: r.name.trim(), default_fee_pct: r.pct.trim() === '' ? null : Number(r.pct) })),
});
const move = <T,>(xs: T[], i: number, by: number) => {
  const out = [...xs];
  const [x] = out.splice(i, 1);
  out.splice(i + by, 0, x!);
  return out;
};

/** Create or edit a template. `template` null with `open` creates one. */
export function TemplateSheet({ open, template, onClose, onSaved }: { open: boolean; template: PhaseTemplate | null; onClose: () => void; onSaved: (t: PhaseTemplate) => void }) {
  const [shown, setShown] = useState<{ open: boolean; id: string | null }>({ open: false, id: null });
  const [draft, setDraft] = useState<Draft>(() => draftOf(template));
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [nameTaken, setNameTaken] = useState<string | null>(null);
  if (open && (!shown.open || shown.id !== (template?.id ?? null))) {
    setShown({ open: true, id: template?.id ?? null }); setDraft(draftOf(template)); setTried(false); setFailure(null); setNameTaken(null);
  }
  if (!open && shown.open) setShown({ open: false, id: null });

  const errors = draftErrors(draft);
  const invalid = hasErrors(errors);
  const err = (v: string | undefined) => (tried ? v : undefined);
  const setRow = (key: number, patch: Partial<Row>) => setDraft((d) => ({ ...d, rows: d.rows.map((r) => (r.key === key ? { ...r, ...patch } : r)) }));
  const save = async () => {
    if (invalid) { setTried(true); return; }
    setBusy(true); setFailure(null);
    try {
      const saved = template ? await updateTemplate(template.id, inputOf(draft)) : await createTemplate(inputOf(draft));
      onSaved(saved);
    } catch (e) {
      if (e instanceof ApiFailure && e.code === 'DUPLICATE_NAME') setNameTaken(e.message);
      else setFailure(failureMessage(e));
    } finally { setBusy(false); }
  };
  const percentsSet = draft.rows.some((r) => r.pct.trim() !== '');
  return (
    <Sheet
      open={open} onClose={onClose} size={640} title={template ? 'Edit template' : 'New template'} description={template ? template.name : 'Phases a new project starts with.'}
      dirty={!busy && (tried || JSON.stringify(inputOf(draft)) !== JSON.stringify(inputOf(draftOf(template))))}
      footer={(
        <>
          {tried && invalid && <span className="form__summary" role="status">Fix the highlighted field to save</span>}
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} onClick={() => void save()}>{template ? 'Save template' : 'Create template'}</Button>
        </>
      )}
    >
      {failure && <InlineAlert variant="danger" title={failure} />}
      <Form onSubmit={(e) => { e.preventDefault(); void save(); }} aria-label={template ? 'Edit template' : 'New template'}>
        <FormSection>
          <TextField label="Template name" value={draft.name} maxLength={120} onChange={(e) => { setNameTaken(null); setDraft((d) => ({ ...d, name: e.target.value })); }} error={nameTaken ?? err(errors.name)} helper="For example Residential, 6 phases" />
          <Select
            label="Fee basis" helper="The wizard starts with this basis. It can still be changed there."
            options={[...(Object.keys(BASIS_LABELS) as FeeBasis[]).map((b) => ({ value: b, label: BASIS_LABELS[b] })), { value: NO_BASIS, label: 'No default' }]}
            value={draft.basis ?? NO_BASIS} onChange={(v) => setDraft((d) => ({ ...d, basis: v === NO_BASIS ? null : v as FeeBasis }))}
          />
        </FormSection>
        <FormSection title="Phases">
          <p className="t-caption ink-2">In order. Fee percents are optional: set them on every phase, adding up to 100, and the wizard splits a fixed fee by them; leave them blank and it splits the fee evenly.</p>
          {draft.rows.map((r, i) => {
            const re = tried ? errors.rows[r.key] ?? {} : {};
            return (
              <div key={r.key} role="group" aria-label={`Phase ${i + 1}`} style={{ display: 'grid', gridTemplateColumns: '88px 1fr 96px auto', gap: 'var(--s-2)', alignItems: 'end' }}>
                <TextField dense label="Code" value={r.code} maxLength={10} onChange={(e) => setRow(r.key, { code: e.target.value })} error={re.code} autoComplete="off" />
                <TextField dense label="Phase name" value={r.name} maxLength={120} onChange={(e) => setRow(r.key, { name: e.target.value })} error={re.name} />
                <NumberField dense label="Fee %" value={r.pct} placeholder="None" onChange={(e) => setRow(r.key, { pct: e.target.value })} error={re.pct} />
                <span className="chip-row">
                  <IconButton dense label={`Move ${r.name || `phase ${i + 1}`} up`} icon={<ArrowUp size={16} />} disabled={i === 0} onClick={() => setDraft((d) => ({ ...d, rows: move(d.rows, i, -1) }))} />
                  <IconButton dense label={`Move ${r.name || `phase ${i + 1}`} down`} icon={<ArrowDown size={16} />} disabled={i === draft.rows.length - 1} onClick={() => setDraft((d) => ({ ...d, rows: move(d.rows, i, 1) }))} />
                  <IconButton dense label={`Remove ${r.name || `phase ${i + 1}`}`} icon={<Trash2 size={16} />} disabled={draft.rows.length === 1} onClick={() => setDraft((d) => ({ ...d, rows: d.rows.filter((x) => x.key !== r.key) }))} />
                </span>
              </div>
            );
          })}
          {err(errors.phases) && <p className="field__error" role="alert">{errors.phases}</p>}
          {err(errors.percents)
            ? <p className="field__error" role="alert">{errors.percents}</p>
            : percentsSet && <p className="t-caption ink-2">Fee percents add up to <span className="t-numeric">{errors.sum}%</span>.</p>}
          <div><Button size="dense" variant="ghost" disabled={draft.rows.length >= MAX_PHASES} onClick={() => setDraft((d) => ({ ...d, rows: [...d.rows, rowOf()] }))}>Add phase</Button></div>
        </FormSection>
      </Form>
    </Sheet>
  );
}

export function TemplatesSettings() {
  const toast = useToast();
  const [state, setState] = useState<'loading' | 'ready' | 'error' | 'denied'>('loading');
  const [loadError, setLoadError] = useState<string | undefined>();
  const [attempt, setAttempt] = useState(0);
  const [rows, setRows] = useState<PhaseTemplate[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [editing, setEditing] = useState<PhaseTemplate | null>(null);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setState('loading');
    listTemplates({ includeArchived: true }).then((r) => {
      if (!live) return;
      setRows(r.data); setCanManage(r.can_manage); setState('ready');
    }, (e: unknown) => {
      if (!live) return;
      setLoadError(failureMessage(e));
      setState(e instanceof ApiFailure && e.status === 403 ? 'denied' : 'error');
    });
    return () => { live = false; };
  }, [attempt]);
  const reload = () => setAttempt((n) => n + 1);

  if (state !== 'ready') {
    return (
      <div className="solid-panel settings__panel">
        <h2 className="t-h2">Templates</h2>
        <ListStateBlock state={state} label="Templates" errorMessage={loadError} onRetry={reload} capability="change firm settings" rows={3} />
      </div>
    );
  }
  const live = rows.filter((t) => !t.archived);
  const archived = rows.filter((t) => t.archived);

  const run = async (key: string, fn: () => Promise<unknown>, message: string) => {
    setBusy(key); setFailure(null);
    try {
      await fn();
      toast({ variant: 'success', message });
      reload();
    } catch (e) {
      setFailure(failureMessage(e));
    } finally { setBusy(null); }
  };
  const reorder = (i: number, by: number) => {
    const ids = move(live, i, by).map((t) => t.id);
    void run(`move-${live[i]!.id}`, () => reorderTemplates(ids), `${live[i]!.name} moved ${by < 0 ? 'up' : 'down'}.`);
  };
  const phasesText = (t: PhaseTemplate) => t.phases.map((p) => (p.default_fee_pct == null ? p.code : `${p.code} ${Number(p.default_fee_pct)}%`)).join(', ');

  const columns: Column<PhaseTemplate>[] = [
    { key: 'name', header: 'Template', value: (t) => t.name },
    { key: 'phases', header: 'Phases', value: (t) => phasesText(t), render: (t) => <span><span className="t-numeric">{t.phases.length}</span> <span className="ink-2">{phasesText(t)}</span></span> },
    { key: 'basis', header: 'Fee basis', value: (t) => (t.billing_method ? BASIS_LABELS[t.billing_method] : 'No default') },
    ...(canManage ? [{
      key: 'actions', header: 'Actions', value: () => '',
      render: (t: PhaseTemplate) => {
        const i = live.findIndex((x) => x.id === t.id);
        return (
          <span className="chip-row">
            <IconButton dense label={`Move ${t.name} up`} icon={<ArrowUp size={16} />} disabled={i <= 0 || !!busy} onClick={() => reorder(i, -1)} />
            <IconButton dense label={`Move ${t.name} down`} icon={<ArrowDown size={16} />} disabled={i === live.length - 1 || !!busy} onClick={() => reorder(i, 1)} />
            <Button size="dense" variant="ghost" aria-label={`Edit ${t.name}`} onClick={() => setEditing(t)}>Edit</Button>
            <Button size="dense" variant="ghost" aria-label={`Archive ${t.name}`} loading={busy === `archive-${t.id}`} disabled={!!busy}
              onClick={() => void run(`archive-${t.id}`, () => updateTemplate(t.id, { archived: true }), `${t.name} archived. New projects no longer offer it.`)}>Archive</Button>
          </span>
        );
      },
    }] : []),
  ];
  const archivedColumns: Column<PhaseTemplate>[] = [
    { key: 'name', header: 'Template', value: (t) => t.name },
    { key: 'phases', header: 'Phases', type: 'number', value: (t) => t.phases.length },
    { key: 'status', header: 'Status', type: 'status', value: () => 'Archived', render: () => <StatusChip size="sm" status="Archived" /> },
    ...(canManage ? [{
      key: 'actions', header: 'Actions', value: () => '',
      render: (t: PhaseTemplate) => (
        <Button size="dense" variant="ghost" aria-label={`Restore ${t.name}`} loading={busy === `restore-${t.id}`} disabled={!!busy}
          onClick={() => void run(`restore-${t.id}`, () => updateTemplate(t.id, { archived: false }), `${t.name} restored.`)}>Restore</Button>
      ),
    }] : []),
  ];
  const onSaved = (t: PhaseTemplate, created: boolean) => {
    setEditing(null); setCreating(false);
    toast({ variant: 'success', message: created ? `${t.name} created.` : `${t.name} saved.` });
    reload();
  };
  return (
    <div className="solid-panel settings__panel">
      <div className="panel__head">
        <div>
          <h2 className="t-h2">Templates</h2>
          <p className="t-body-sm ink-2">The phases a new project starts with. The create wizard offers these, in this order.</p>
        </div>
        {canManage && <Button variant="primary" onClick={() => setCreating(true)}>New template</Button>}
      </div>
      {failure && <InlineAlert variant="danger" title={failure} dismissible onDismiss={() => setFailure(null)} />}
      <DataTable
        label="Phase templates" columns={columns} rows={live} rowKey={(t) => t.id}
        state={live.length ? 'ready' : 'empty'} capability="change firm settings"
        empty={{ message: canManage ? 'No templates in use. Create one, or restore an archived one.' : 'No templates are set up.' }}
      />
      {archived.length > 0 && (
        <>
          <h3 className="t-h3">Archived</h3>
          <DataTable label="Archived templates" columns={archivedColumns} rows={archived} rowKey={(t) => t.id} density="dense" />
        </>
      )}
      <TemplateSheet open={creating} template={null} onClose={() => setCreating(false)} onSaved={(t) => onSaved(t, true)} />
      <TemplateSheet open={!!editing} template={editing} onClose={() => setEditing(null)} onSaved={(t) => onSaved(t, false)} />
    </div>
  );
}
