import { useState } from 'react';
import { createDraft } from '../../api/live/billing';
import { failureMessage } from '../../api/live';
import { useFirmTimeZone } from '../../app/session';
import { Select } from '../../ui/Select';
import { InlineAlert } from '../../ui/InlineAlert';
import { type Person, type ReadyItem } from '../../api';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { Form, FormSection } from '../../ui/Form';
import { PersonPicker } from '../../ui/PersonPicker';
import { Sheet } from '../../ui/Sheet';
import { Stepper } from '../../ui/Stepper';
import { useToast } from '../../ui/Toast';
import { formatINR } from '../../ui/format';

const STEPS = ['Lines', 'Review', 'Approver'];

/** Three-step wizard. Excess never enters a draft. Nothing is persisted. */
export function GenerateDraftSheet({ open, onClose, items, excess, people }: { open: boolean; onClose: () => void; items: ReadyItem[]; excess?: number; people: Person[] }) {
  const toast = useToast();
  const [step, setStep] = useState(0);
  const [picked, setPicked] = useState<string[]>([]);
  const [approver, setApprover] = useState<string | null>('P01');
  const [tried, setTried] = useState(false);
  const [wasOpen, setWasOpen] = useState(false);
  if (open && !wasOpen) { setWasOpen(true); setStep(0); setPicked(items.map((i) => i.id)); setApprover('P01'); setTried(false); }
  if (!open && wasOpen) setWasOpen(false);
  const chosen = items.filter((i) => picked.includes(i.id));
  const total = chosen.reduce((s, i) => s + i.amount, 0);
  const invalid = (step === 0 && !chosen.length) || (step === 2 && !approver);
  const next = () => {
    if (invalid) { setTried(true); return; }
    setTried(false);
    if (step < STEPS.length - 1) { setStep(step + 1); return; }
    toast({ variant: 'success', message: `Draft of ${formatINR(total)} sent to ${people.find((p) => p.id === approver)?.name}. Nothing is saved in this demo.` });
    onClose();
  };
  return (
    <Sheet
      open={open} onClose={onClose} title="Generate billing draft"
      footer={(
        <>
          {tried && invalid && <span className="form__summary" role="status">{step === 0 ? 'Choose at least one line' : 'Choose an approver'}</span>}
          {step > 0 ? <Button variant="ghost" onClick={() => { setTried(false); setStep(step - 1); }}>Back</Button> : <Button variant="ghost" onClick={onClose}>Cancel</Button>}
          <Button variant="primary" onClick={next}>{step === STEPS.length - 1 ? 'Send for approval' : 'Save and continue'}</Button>
        </>
      )}
    >
      <Stepper steps={STEPS} current={step} />
      <Form onSubmit={(e) => { e.preventDefault(); next(); }}>
        {step === 0 && (
          <FormSection title="Ready to bill">
            <ul className="check-list">
              {items.map((i) => (
                <li key={i.id} className="toolbar toolbar--between">
                  <Checkbox label={`${i.project} ${i.component}`} description={i.basis} checked={picked.includes(i.id)} onChange={(e) => setPicked((l) => (e.target.checked ? [...l, i.id] : l.filter((x) => x !== i.id)))} />
                  <span className="t-numeric">{formatINR(i.amount)}</span>
                </li>
              ))}
            </ul>
          </FormSection>
        )}
        {step === 1 && (
          <FormSection title="Review">
            <dl className="calc">
              {chosen.map((i) => <div key={i.id} style={{ display: 'contents' }}><dt>{i.component}, {i.basis}</dt><dd>{formatINR(i.amount)}</dd></div>)}
              <dt className="calc__strong">Draft total</dt><dd className="calc__strong">{formatINR(total)}</dd>
            </dl>
            {excess ? <p className="t-body-sm ink-2">Excess of <span className="t-numeric">{formatINR(excess)}</span> stays out of this draft.</p> : null}
          </FormSection>
        )}
        {step === 2 && (
          <FormSection>
            <PersonPicker label="Approver" people={people.filter((p) => p.roles.includes('principal')).map((p) => ({ id: p.id, name: p.name, title: p.title }))} value={approver} onChange={setApprover} />
          </FormSection>
        )}
      </Form>
    </Sheet>
  );
}

/** Live mode: pick a project with ready lines, POST /billing/drafts. One Idempotency-Key per opening. */
export function LiveGenerateDraftSheet({ open, onClose, items, onCreated }: { open: boolean; onClose: () => void; items: ReadyItem[]; onCreated: (draftNo: string) => void }) {
  const toast = useToast();
  const timeZone = useFirmTimeZone();
  const [project, setProject] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [key, setKey] = useState('');
  const [wasOpen, setWasOpen] = useState(false);
  const projects = [...new Map(items.map((i) => [i.project, `${i.project} ${i.projectName}`])).entries()].map(([value, label]) => ({ value, label }));
  // Opened from a project's Billing tab (or with one project ready) there is nothing to choose: preselect it.
  if (open && !wasOpen) { setWasOpen(true); setProject(projects.length === 1 ? projects[0].value : null); setTried(false); setError(null); setKey(crypto.randomUUID()); }
  if (!open && wasOpen) setWasOpen(false);
  const submit = async () => {
    if (!project) { setTried(true); return; }
    setBusy(true); setError(null);
    try {
      // Cutoff: today in the studio's timezone (not the UTC date).
      const d = await createDraft(project, key, { timeZone });
      toast({ variant: 'success', message: `${d.draft_no} created for ${project}.` });
      onCreated(d.draft_no); onClose();
    } catch (e) { setError(failureMessage(e)); } finally { setBusy(false); }
  };
  return (
    <Sheet
      open={open} onClose={onClose} title="Generate billing draft"
      footer={(<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy} onClick={submit}>Create draft</Button></>)}
    >
      <Form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <FormSection title="Project">
          <Select label="Project" options={projects} value={project} onChange={setProject} placeholder={projects.length ? 'Choose a project' : 'No project has lines ready'} error={tried && !project ? 'Choose a project' : undefined} />
        </FormSection>
        {error && <InlineAlert variant="danger" title="The draft was not created">{error}</InlineAlert>}
      </Form>
    </Sheet>
  );
}
