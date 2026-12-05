import { useEffect, useMemo, useRef, useState } from 'react';
import { getProjectPhaseOptions, getTimesheet, type TimesheetLineData } from '../../api';
import { useResource } from '../../api/useResource';
import { apiFetch, failureMessage, hoursOf, isLive } from '../../api/live';
import { TIME_CHANGED, announceTimeChanged, cellDate, classification, correctEntry, getPhaseOptions, stopTimer, submitWeek, type LiveLineMeta } from '../../api/live/time';
import { getMyTimeWithTasks, putTaskCell, startTaskTimer, type LiveTimesheetWithTasks } from '../../api/live/tasks';
import type { ProjectPhaseOption } from '../../ui/ProjectPhasePicker';
import { useOverlays } from '../../app/overlays';
import { useSession, useTimer } from '../../app/session';
import { Button } from '../../ui/Button';
import { DurationField } from '../../ui/DurationField';
import { EmptyState } from '../../ui/EmptyState';
import { Form, FormSection } from '../../ui/Form';
import { InlineAlert } from '../../ui/InlineAlert';
import { ListStateBlock } from '../../ui/ListState';
import { PageHeader } from '../../ui/PageHeader';
import { PeriodNav } from '../../ui/PeriodNav';
import { ProjectPhasePicker } from '../../ui/ProjectPhasePicker';
import { Select } from '../../ui/Select';
import { Sheet } from '../../ui/Sheet';
import { StatusChip } from '../../ui/StatusChip';
import { TextArea } from '../../ui/TextArea';
import { TimerPill } from '../../ui/TimerPill';
import { TimesheetGrid } from '../../ui/TimesheetGrid';
import { useToast } from '../../ui/Toast';
import { formatDate, formatHours } from '../../ui/format';
import type { Status } from '../../ui/status-colors';
import { StopTimerSheet, timerNeedsHours, type TimerNeedsHours } from '../shared/stop-timer-sheet';

const LONG: Record<string, string> = { Mon: 'Monday', Tue: 'Tuesday', Wed: 'Wednesday', Thu: 'Thursday', Fri: 'Friday', Sat: 'Saturday', Sun: 'Sunday' };
const mockProjects = getProjectPhaseOptions();
const phaseInfoIn = (projects: ProjectPhaseOption[], id: string | null) => projects.flatMap((p) => p.phases.map((ph) => ({ id: ph.id, name: ph.name, project: `${p.code} ${p.name}` }))).find((x) => x.id === id);

/** Local `new:<phase>` lines the server does not have yet (its key is the phase id, or the category id without `cat:`). */
function keptNewLines(local: TimesheetLineData[], server: TimesheetLineData[]) {
  const keys = new Set(server.map((l) => l.id));
  return local.filter((l) => l.id.startsWith('new:') && !keys.has(l.id.slice(4).replace(/^cat:/, '')));
}

export function MyTimeScreen() {
  const { viewer } = useSession();
  const timer = useTimer();
  const toast = useToast();
  const { openLogTime } = useOverlays();
  const [offset, setOffset] = useState(0);
  const { state, data, retry } = useResource(() => (isLive ? getMyTimeWithTasks(offset) : getTimesheet(viewer.id, offset)), [viewer.id, offset]);
  const live = isLive ? (data as LiveTimesheetWithTasks | null) : null;
  const [projects, setProjects] = useState<ProjectPhaseOption[]>(isLive ? [] : mockProjects);
  const [extraMeta, setExtraMeta] = useState<Record<string, LiveLineMeta>>({});
  const [serverError, setServerError] = useState<string | null>(null);
  useEffect(() => { if (isLive) getPhaseOptions().then(setProjects, (e) => toast({ variant: 'danger', message: failureMessage(e) })); }, [toast]);
  const metaOf = (id: string) => live?.meta[id] ?? extraMeta[id];
  const phaseInfo = (id: string | null) => phaseInfoIn(projects, id);
  const clsOf = (m: LiveLineMeta | undefined) => (m?.phaseId ? { phase_id: m.phaseId } : m?.internalCategoryId ? { internal_category_id: m.internalCategoryId } : null);
  /** A task line (API key phase:task) writes to its task; a phase line holds only the time that is on no task. */
  const lineCls = (id: string) => {
    const cls = clsOf(metaOf(id));
    const t = live?.tasks[id];
    return cls && t && cls.phase_id ? { ...cls, task_id: t.taskId } : cls;
  };
  const [lines, setLines] = useState<TimesheetLineData[]>([]);
  const [status, setStatus] = useState<Status>('Not submitted');
  const [picking, setPicking] = useState<{ lineId: string | null } | null>(null);
  const [phase, setPhase] = useState<string | null>(null);
  const [correcting, setCorrecting] = useState(false);
  const [stopAsk, setStopAsk] = useState<TimerNeedsHours | null>(null);
  const [corrLine, setCorrLine] = useState<string | null>(null);
  const [corrMinutes, setCorrMinutes] = useState<number | null>(null);
  const [corrReason, setCorrReason] = useState('');
  const [tried, setTried] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  // A line added here with no hours yet exists only on this page (`new:<phase>`). A reload of the same week (a timer
  // started, time logged elsewhere) keeps it until the server has a line for it; another week starts afresh.
  const shownPeriod = useRef<string | null>(null);
  useEffect(() => {
    if (!data) return;
    const period = isLive ? (data as LiveTimesheetWithTasks).period : null;
    const sameWeek = period != null && shownPeriod.current === period;
    shownPeriod.current = period;
    // A week the server now holds as submitted or approved (every line locked) takes no new lines: an empty one kept
    // here would leave the week editable and hide Request correction.
    const serverLocked = data.lines.length > 0 && data.lines.every((l) => l.state === 'locked');
    setLines((ls) => (sameWeek && !serverLocked ? [...data.lines, ...keptNewLines(ls, data.lines)] : data.lines));
    setStatus(data.status); setShowErrors(false); setServerError(null);
  }, [data]);
  // Every time write (here, the Log time sheet, the top-bar timer, a task's Log time) announces itself: read again.
  useEffect(() => {
    if (!isLive) return undefined;
    window.addEventListener(TIME_CHANGED, retry);
    return () => window.removeEventListener(TIME_CHANGED, retry);
  }, [retry]);

  const days = useMemo(() => data?.days ?? [], [data]);
  const locked = lines.length > 0 && lines.every((l) => l.state === 'locked');
  const total = lines.reduce((s, l) => s + l.hours.reduce((a, h) => a + h, 0), 0);
  const scheduled = days.reduce((s, d) => s + d.scheduled, 0);
  const longDays = live
    ? live.overDays.map((f) => ({ d: days.find((d) => d.date === f.date.slice(8, 10)) ?? days[0], h: f.hours ?? 0 }))
    : days.map((d, c) => ({ d, h: lines.reduce((s, l) => s + (l.hours[c] ?? 0), 0) })).filter((x) => x.h > 12);
  const returned = lines.filter((l) => l.state === 'returned');
  const unclassified = lines.filter((l) => l.state === 'unclassified');
  const blockers = returned.length + unclassified.length;

  const change = (id: string, c: number, h: number) => {
    if (live) {
      const m = metaOf(id);
      const cls = lineCls(id);
      const body = cls ?? { entry_id: m?.entries.find((e) => e.service_date.slice(0, 10) === cellDate(live.period, c))?.id };
      putTaskCell({ service_date: cellDate(live.period, c), duration_hours: h, ...body }).catch((e) => toast({ variant: 'danger', message: failureMessage(e) }));
      return;
    }
    mockChange(id, c, h);
  };
  const mockChange = (id: string, c: number, h: number) => setLines((ls) => ls.map((l) => (l.id === id ? { ...l, hours: l.hours.map((v, i) => (i === c ? h : v)), state: l.state === 'returned' ? 'open' : l.state, reason: l.state === 'returned' ? undefined : l.reason } : l)));
  const submit = () => {
    if (blockers) { setShowErrors(true); return; }
    if (live) {
      setServerError(null);
      submitWeek(live.period).then(
        (r) => { toast({ variant: 'success', message: `Week submitted with ${formatHours(total)}. ${r.approval_request_ids.length} approval ${r.approval_request_ids.length === 1 ? 'request' : 'requests'} sent.` }); },
        (e) => { const d = (e as { details?: unknown[] }).details ?? []; setServerError(`${failureMessage(e)}${d.length ? ` (${d.length} ${d.length === 1 ? 'entry' : 'entries'})` : ''}`); },
      );
      return;
    }
    setLines((ls) => ls.map((l) => ({ ...l, state: 'locked' })));
    setStatus('Submitted');
    toast({ variant: 'success', message: `Week submitted with ${formatHours(total)}.${longDays.length ? ` ${longDays.length} exception goes to your approver.` : ''} Nothing is saved in this demo.` });
  };
  const savePick = () => {
    const info = phaseInfo(phase);
    if (!info) { setTried(true); return; }
    if (live && phase) {
      const cls = classification(phase);
      if (picking?.lineId) {
        const m = metaOf(picking.lineId);
        Promise.all((m?.entries ?? []).map((e) => apiFetch(`/time-entries/${e.id}`, { method: 'PUT', body: cls }))).then(announceTimeChanged, (e) => toast({ variant: 'danger', message: failureMessage(e) }));
      } else {
        const id = `new:${phase}`;
        setExtraMeta((x) => ({ ...x, [id]: { phaseId: cls.phase_id ?? null, internalCategoryId: cls.internal_category_id ?? null, entries: [] } }));
        setLines((ls) => [...ls, { id, title: info.name, subtitle: info.project, hours: [0, 0, 0, 0, 0, 0, 0] }]);
      }
      setPicking(null);
      return;
    }
    if (picking?.lineId) setLines((ls) => ls.map((l) => (l.id === picking.lineId ? { ...l, title: info.name, subtitle: info.project, state: 'open', reason: undefined } : l)));
    else setLines((ls) => [...ls, { id: `new-${ls.length}`, title: info.name, subtitle: info.project, hours: [0, 0, 0, 0, 0, 0, 0] }]);
    setPicking(null);
  };
  const saveCorrection = () => {
    if (!corrLine || corrMinutes == null || !corrReason.trim()) { setTried(true); return; }
    if (live) {
      correctEntry(corrLine, { duration_hours: Number((corrMinutes / 60).toFixed(2)), reason: corrReason.trim() }).then(
        () => { toast({ variant: 'success', message: 'Correction sent to your approver.' }); setCorrecting(false); },
        (e) => toast({ variant: 'danger', message: failureMessage(e) }),
      );
      return;
    }
    toast({ variant: 'info', message: 'Correction sent to your approver. Nothing is saved in this demo.' });
    setCorrecting(false);
  };
  const openPicker = (lineId: string | null) => { setPhase(null); setTried(false); setPicking({ lineId }); };
  const readOnlyWeek = locked;
  // Only approved time can be corrected (submitted time is still with the approver, who can return it instead).
  // Each option carries the total its work stands at now, which the correction replaces.
  const corrEntries = live
    ? lines.flatMap((l) => (metaOf(l.id)?.entries ?? []).filter((e) => e.approval_state === 'Approved').map((e) => ({
      value: e.id, total: hoursOf(e.total_hours ?? e.duration_hours), title: l.title, date: e.service_date.slice(0, 10),
    }))).map(({ value, total, title, date }) => ({
      // Two entries on one phase and day would read alike; the hours each one stands at tell them apart.
      value, total, label: `${title}, ${formatDate(date)}${total != null ? `, ${formatHours(total)}` : ''}`,
    }))
    : lines.map((l) => ({ value: l.id, label: l.title, total: l.hours.reduce((a, h) => a + h, 0) }));
  const corrOptions = corrEntries.map(({ value, label }) => ({ value, label }));
  const corrTotal = corrEntries.find((o) => o.value === corrLine)?.total ?? null;
  const nothingToCorrect = corrEntries.length === 0;
  const timerStart = () => {
    if (!live) { timer.start(); return; }
    const l = lines.find((x) => clsOf(metaOf(x.id)) && x.state !== 'locked');
    const cls = l ? lineCls(l.id) : null;
    if (!l || !cls) { toast({ variant: 'warn', message: 'Add a project line before starting a timer.' }); return; }
    startTaskTimer(cls).then(() => timer.start(`${l.subtitle ?? ''} · ${l.title}`), (e) => toast({ variant: 'danger', message: failureMessage(e) }));
  };
  const timerStop = () => {
    if (!live) { timer.stop(); return; }
    stopTimer().then(() => { timer.stop(); }, (e) => {
      // A timer that ran past a day, or whose day is full, asks for the hours instead of failing (as the top bar does).
      const ask = timerNeedsHours(e);
      if (ask) setStopAsk(ask); else toast({ variant: 'danger', message: failureMessage(e) });
    });
  };
  const primary = readOnlyWeek
    ? <Button variant="primary" onClick={() => { setCorrLine(corrOptions[0]?.value ?? null); setCorrMinutes(null); setCorrReason(''); setTried(false); setCorrecting(true); }}>Request correction</Button>
    : <Button variant="primary" disabled={!lines.length} onClick={submit}>Submit week</Button>;
  const effective = state !== 'ready' ? state : 'ready';
  return (
    <div className="scr-mytime">
      <div className="mytime-timer">
        <TimerPill state={timer.running ? 'running' : 'idle'} elapsedSeconds={timer.elapsed} context={timer.context} onStart={timerStart} onStop={timerStop} />
        {timer.running && !isLive && <span className="t-body-sm ink-2">Concept option B, courtyard</span>}
      </div>
      <PageHeader
        title="My time"
        subtitle={data && state === 'ready'
          ? <>{offset === 0 ? 'This week, ' : 'This timesheet, '}<span className="t-numeric">{formatHours(total)}</span> of <span className="t-numeric">{formatHours(scheduled)}</span> scheduled</>
          : undefined}
        secondaryActions={<Button onClick={() => openLogTime()}>Log time</Button>}
        primaryAction={primary}
      />
      <section className="mytime-week" aria-label="Week">
      <div className="mytime-week__head">
        <PeriodNav range={data?.range ?? ''} onPrev={() => setOffset((o) => (isLive ? o - 1 : Math.max(-1, o - 1)))} onNext={() => setOffset((o) => (isLive ? o + 1 : Math.min(1, o + 1)))} onToday={() => setOffset(0)} />
        <StatusChip size="sm" status={status} />
      </div>
      {effective !== 'ready'
        ? <ListStateBlock state={effective} label="This timesheet" rows={6} onRetry={retry} capability="view this timesheet" empty={{ message: 'No time has been logged this week.', action: <Button variant="primary" onClick={() => openPicker(null)}>Add line</Button> }} />
        : lines.length === 0
          ? <div className="solid-panel"><EmptyState message="No time has been logged this week." action={<Button variant="primary" onClick={() => openPicker(null)}>Add line</Button>} /></div>
          : (
            <>
              <TimesheetGrid label={`Timesheet, ${data?.range}`} days={days} lines={lines} onChange={change} onAddLine={readOnlyWeek ? undefined : () => openPicker(null)} />
              <div className="stack-rows">
                {longDays.map(({ d, h }) => (
                  <p key={d.key} className="mytime-notice">
                    <span className="marker marker--alert" aria-hidden />
                    <span><span>{`${LONG[d.label]} has ${formatHours(h)}`}</span>. Days over 12 h go to your approver as an exception.</span>
                  </p>
                ))}
                {returned.map((l) => <InlineAlert key={l.id} variant={showErrors ? 'danger' : 'warn'} title={`${l.title} was returned`}>{l.reason}. Change its hours or move them to fix it.</InlineAlert>)}
                {unclassified.map((l) => (
                  <div key={l.id} className="stack-rows">
                    <InlineAlert variant="danger" title={`${l.title} is unclassified`}>{l.reason}.</InlineAlert>
                    <span><Button size="dense" onClick={() => openPicker(l.id)}>Choose project and phase</Button></span>
                  </div>
                ))}
                {serverError && <p className="form__summary" role="alert">{serverError}</p>}
                {showErrors && blockers > 0 && <p className="form__summary" role="status">Fix {blockers} {blockers === 1 ? 'line' : 'lines'} before you submit.</p>}
              </div>
            </>
          )}
      </section>
      <Sheet
        open={!!picking} onClose={() => setPicking(null)} title={picking?.lineId ? 'Choose project and phase' : 'Add line'}
        footer={<><Button variant="ghost" onClick={() => setPicking(null)}>Cancel</Button><Button variant="primary" onClick={savePick}>{picking?.lineId ? 'Save' : 'Add line'}</Button></>}
      >
        <Form onSubmit={(e) => { e.preventDefault(); savePick(); }}>
          <FormSection><ProjectPhasePicker label="Project and phase" projects={projects} recent={isLive ? [] : ['p1-concept', 'p1-wd']} value={phase} onChange={setPhase} error={tried && !phase ? 'Choose a project and phase' : undefined} /></FormSection>
        </Form>
      </Sheet>
      <Sheet
        open={correcting} onClose={() => setCorrecting(false)} title="Request correction" description={data?.range} dirty={corrReason !== ''}
        footer={nothingToCorrect
          ? <Button variant="primary" onClick={() => setCorrecting(false)}>Close</Button>
          : <><Button variant="ghost" onClick={() => setCorrecting(false)}>Cancel</Button><Button variant="primary" onClick={saveCorrection}>Send request</Button></>}
      >
        {nothingToCorrect ? (
          <InlineAlert variant="info" title="Nothing here is approved yet">
            A correction changes time that is already approved. This week is still with your approver. If something is wrong, ask them to return it; then change the hours and submit again.
          </InlineAlert>
        ) : (
          <Form onSubmit={(e) => { e.preventDefault(); saveCorrection(); }}>
            <FormSection>
              <Select label={isLive ? 'Approved entry' : 'Line'} options={corrOptions} value={corrLine} onChange={setCorrLine} />
              <DurationField
                label="Corrected total (h:mm)" minutes={corrMinutes} onChange={setCorrMinutes}
                helper={corrTotal != null ? `Now ${formatHours(corrTotal)} for this work. Enter what the total should be, not the difference.` : 'Enter what the total should be, not the difference.'}
                error={tried && corrMinutes == null ? 'Enter the corrected total' : undefined}
              />
              <TextArea label="Reason" rows={3} value={corrReason} onChange={(e) => setCorrReason(e.target.value)} error={tried && !corrReason.trim() ? 'Say what changed' : undefined} />
            </FormSection>
          </Form>
        )}
      </Sheet>
      {stopAsk && (
        <StopTimerSheet
          ask={stopAsk}
          onClose={() => setStopAsk(null)}
          onStopped={(message) => { setStopAsk(null); timer.stop(); toast({ variant: 'success', message }); }}
        />
      )}
    </div>
  );
}
