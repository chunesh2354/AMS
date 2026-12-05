/**
 * The project Overview's "Project details" panel (live): site, built-up area, the client's contact for the project,
 * and the client's GSTIN and state. Whoever plans the project edits them in a sheet.
 */
import { useState } from 'react';
import { failureMessage } from '../../../api/live';
import {
  AREA_UNITS, STATE_NAMES, changedPatch, detailsErrors, detailsFormOf, getProjectDetails, normalGstin, saveProjectDetails, stateOfGstin, gstinError,
  type AreaUnit, type DetailsForm, type ProjectDetails,
} from '../../../api/live/details';
import { useResource } from '../../../api/useResource';
import { Button } from '../../../ui/Button';
import { Form, FormSection } from '../../../ui/Form';
import { InlineAlert } from '../../../ui/InlineAlert';
import { ListStateBlock } from '../../../ui/ListState';
import { NumberField } from '../../../ui/NumberField';
import { Select } from '../../../ui/Select';
import { Sheet } from '../../../ui/Sheet';
import { TextArea } from '../../../ui/TextArea';
import { TextField } from '../../../ui/TextField';
import { useToast } from '../../../ui/Toast';
import { formatGrouped } from '../../../ui/format';

const NO_STATE = '__no_state__';

/** "4,200.5 sq ft", or null when no area is set. */
export function areaText(d: Pick<ProjectDetails, 'built_up_area' | 'built_up_area_unit'>): string | null {
  if (d.built_up_area == null) return null;
  return `${formatGrouped(Number(d.built_up_area))} ${d.built_up_area_unit ?? ''}`.trim();
}

/** The site lines joined: address, city and PIN code. */
const siteText = (d: ProjectDetails) => [d.site_address, [d.city, d.pin_code].filter(Boolean).join(' ')].filter(Boolean).join(', ');

export function ProjectDetailsPanel({ code }: { code: string }) {
  const { state, data, retry } = useResource(() => getProjectDetails(code), [code]);
  const [editing, setEditing] = useState(false);
  if (state !== 'ready' || !data) {
    return (
      <section className="card glass" aria-labelledby="project-details">
        <h2 id="project-details" className="t-label ink-2">Project details</h2>
        <ListStateBlock state={state === 'ready' ? 'loading' : state} label="Project details" onRetry={retry} capability="view this project" rows={2} />
      </section>
    );
  }
  const d = data;
  const contact = [d.client_contact_name, d.client_contact_phone, d.client_contact_email].filter(Boolean);
  const site = siteText(d);
  const area = areaText(d);
  const notSet = <span className="ink-2">Not set</span>;
  return (
    <section className="card glass" aria-labelledby="project-details">
      <div className="panel__head">
        <h2 id="project-details" className="t-label ink-2">Project details</h2>
        {d.permissions.edit && <Button size="dense" variant="ghost" onClick={() => setEditing(true)}>Edit details</Button>}
      </div>
      <dl className="def-list">
        <dt>Site</dt><dd>{site || notSet}</dd>
        <dt>Built-up area</dt><dd className={area ? 't-numeric' : undefined}>{area ?? notSet}</dd>
        <dt>Client contact</dt><dd>{contact.length ? contact.join(', ') : notSet}</dd>
        <dt>Client</dt><dd>{d.client.name}</dd>
        <dt>GSTIN</dt><dd className={d.client.gstin ? 't-numeric' : undefined}>{d.client.gstin ?? notSet}</dd>
        <dt>State</dt><dd>{d.client.state ?? notSet}</dd>
      </dl>
      <EditProjectDetailsSheet details={editing ? d : null} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); retry(); }} />
    </section>
  );
}

/** The details fields, shared by the Edit sheet and the create wizard. */
export function DetailsFields({ form, set, errors, clientLocked, clientNote }: {
  form: DetailsForm;
  set: (patch: Partial<DetailsForm>) => void;
  errors: Partial<Record<string, string>>;
  /** When set, the client's GSTIN and state are shown, not edited, and this says why. */
  clientLocked?: string;
  /** A line above the client tax fields (the wizard: an existing client's stored values are shown). */
  clientNote?: string;
}) {
  // Typing a valid GSTIN fills in an empty state from its state code. Spaces are dropped as it is typed or pasted,
  // so a spaced GSTIN fits the 15 characters.
  const onGstin = (raw: string) => {
    const v = normalGstin(raw);
    const s = !gstinError(v) && v ? stateOfGstin(v) : null;
    set({ gstin: v, ...(s && !form.state ? { state: s } : {}) });
  };
  return (
    <>
      <FormSection title="Site">
        <TextArea label="Site address" rows={2} value={form.site} maxLength={500} onChange={(e) => set({ site: e.target.value })} error={errors.site} />
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--s-2)' }}>
          <TextField label="City" value={form.city} maxLength={120} onChange={(e) => set({ city: e.target.value })} error={errors.city} />
          <TextField label="PIN code" value={form.pin} inputMode="numeric" maxLength={7} onChange={(e) => set({ pin: e.target.value })} error={errors.pin} helper="6 digits" />
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 120px', gap: 'var(--s-2)', alignItems: 'start' }}>
          <NumberField label="Built-up area" value={form.area} onChange={(e) => set({ area: e.target.value })} error={errors.area} placeholder="Not set" />
          <Select label="Unit" options={AREA_UNITS.map((u) => ({ value: u, label: u }))} value={form.unit} onChange={(v) => set({ unit: v as AreaUnit })} />
        </div>
      </FormSection>
      <FormSection title="Client contact for this project">
        <TextField label="Contact name" value={form.contactName} maxLength={120} onChange={(e) => set({ contactName: e.target.value })} error={errors.contactName} />
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--s-2)' }}>
          <TextField label="Phone" type="tel" value={form.contactPhone} onChange={(e) => set({ contactPhone: e.target.value })} error={errors.contactPhone} />
          <TextField label="Email" type="email" value={form.contactEmail} onChange={(e) => set({ contactEmail: e.target.value })} error={errors.contactEmail} />
        </div>
      </FormSection>
      <FormSection title="Client tax details">
        <p className="t-caption ink-2">{clientNote ?? 'Kept on the client, so every project of this client shares them.'}</p>
        {clientLocked ? (
          <>
            <dl className="def-list">
              <dt>GSTIN</dt><dd className={form.gstin ? 't-numeric' : undefined}>{form.gstin || <span className="ink-2">Not set</span>}</dd>
              <dt>State</dt><dd>{form.state ?? <span className="ink-2">Not set</span>}</dd>
            </dl>
            <p className="t-caption ink-2">{clientLocked}</p>
          </>
        ) : (
          <>
            <TextField label="GSTIN" mono value={form.gstin} maxLength={20} onChange={(e) => onGstin(e.target.value)} error={errors.gstin} helper="15 characters, for example 29ABCDE1234F1Z5" autoComplete="off" />
            <Select
              label="State" searchable placeholder="Not set"
              options={[{ value: NO_STATE, label: 'Not set' }, ...STATE_NAMES.map((s) => ({ value: s, label: s }))]}
              value={form.state ?? NO_STATE} onChange={(v) => set({ state: v === NO_STATE ? null : v })} error={errors.state}
            />
          </>
        )}
      </FormSection>
    </>
  );
}

/** Edit project details. Sends only what changed; the server checks it all again. */
export function EditProjectDetailsSheet({ details, onClose, onSaved }: { details: ProjectDetails | null; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [shown, setShown] = useState<ProjectDetails | null>(null);
  const [form, setForm] = useState<DetailsForm | null>(null);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  if (details && details !== shown) { setShown(details); setForm(detailsFormOf(details)); setTried(false); setFailure(null); }
  if (!details && shown) setShown(null);

  const errors = form ? detailsErrors(form) : {};
  const invalid = Object.values(errors).some(Boolean);
  const patch = details && form ? changedPatch(details, form) : {};
  const dirty = Object.keys(patch).length > 0;
  const save = async () => {
    if (!details || !form) return;
    if (invalid) { setTried(true); return; }
    if (!dirty) { onClose(); return; }
    setBusy(true); setFailure(null);
    try {
      await saveProjectDetails(details.code, patch);
      toast({ variant: 'success', message: 'Project details saved.' });
      onSaved();
    } catch (e) {
      setFailure(failureMessage(e));
    } finally { setBusy(false); }
  };
  return (
    <Sheet
      open={!!details} onClose={onClose} title="Edit project details" description={details ? `${details.code}, client ${details.client.name}` : undefined} dirty={dirty && !busy}
      footer={(
        <>
          {tried && invalid && <span className="form__summary" role="status">Fix the highlighted field to save</span>}
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} onClick={() => void save()}>Save details</Button>
        </>
      )}
    >
      {failure && <InlineAlert variant="danger" title={failure} />}
      {form && (
        <Form onSubmit={(e) => { e.preventDefault(); void save(); }} aria-label="Edit project details">
          <DetailsFields
            form={form} set={(p) => setForm((f) => (f ? { ...f, ...p } : f))} errors={tried ? errors : { gstin: errors.gstin && form.gstin.trim().length >= 15 ? errors.gstin : undefined }}
            clientLocked={details?.permissions.edit_client === false ? 'Changing the client’s GSTIN or state needs permission to create projects, as they are shared by all its projects.' : undefined}
          />
        </Form>
      )}
    </Sheet>
  );
}
