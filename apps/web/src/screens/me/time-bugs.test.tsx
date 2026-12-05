import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, RouterProvider, Routes, createMemoryRouter } from 'react-router-dom';
import { SessionProvider } from '../../app/session';
import { OverlaysProvider, useOverlays } from '../../app/overlays';
import { ToastProvider } from '../../ui/Toast';
import { routes } from '../../router';
import { LogTimeSheet } from '../shared/log-time-sheet';
import { ProjectTimeScreen } from '../firm/project/time';
import { MyTimeScreen } from './time';
import { TIME_CHANGED, getPhaseOptions, stopTimer } from '../../api/live/time';
import { createDraft } from '../../api/live/billing';

/**
 * The five time bugs from the UX sweep (docs/ux-button-sweep.md), live mode:
 * a. a time write anywhere refreshes My time and the project Time tab (time-changed event);
 * b. Request correction offers only Approved entries, explains when there are none, and asks for the corrected total;
 * c. the Log time picker lists only what the person can log on (GET /me/time/options);
 * d. Start timer needs no duration and logs nothing; Log time has no "Save and start timer";
 * e. the billing draft cutoff is the studio's date, not the UTC date.
 */
vi.mock('../../api/live', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../api/live')>()), isLive: true }));

type Reply = { status: number; body: unknown } | undefined;
let handler: (url: string, init: RequestInit) => Reply;
const calls: { method: string; url: string; body: unknown }[] = [];
const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input);
  if (init.method && init.method !== 'GET') calls.push({ method: init.method, url, body: init.body ? JSON.parse(String(init.body)) : null });
  const r = handler(url, init) ?? { status: 404, body: { error: { code: 'NOT_FOUND', message: 'Not found' } } };
  return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } });
});
const gets = (part: string) => fetchMock.mock.calls.filter(([u, i]) => String(u).includes(part) && (!(i as RequestInit | undefined)?.method || (i as RequestInit).method === 'GET')).length;
const list = (data: unknown[]) => ({ status: 200, body: { data, page: 1, page_size: 200, total: data.length, complete: true, missing_count: 0 } });

const ME = { person: { id: 'u-ines', ref_code: 'Q07', name: 'Ines Kuruvilla', work_email: 'x@firm.test', job_title: 'Architect', manager_id: null },
  firm: { id: 'f', trading_name: 'Test Studio', legal_name: 'x', currency: 'INR', timezone: 'Asia/Kolkata', accounting_adapter: 'mock' },
  permission_sets: ['staff'], capabilities: { 'time.enter': 'own' }, led_projects: [], member_projects: ['prj'] };
const OPTIONS = [{ id: 'prj', code: 'LV-77', name: 'Harbour Pavilion', phases: [{ id: 'ph-b', code: 'MS', name: 'Massing studies' }] }];
type Entry = { id: string; service_date: string; duration_hours: string; approval_state: string; billing_state: string; total_hours?: string | null };
const week = (hours: number, entries: Entry[] = [], state = 'open', status = 'Open') => ({
  period_start: '2026-11-23', period_end: '2026-11-29', timesheet_id: null, status, day_totals: [hours, 0, 0, 0, 0, 0, 0], flags: [],
  lines: [{ key: 'ph-b', phase_id: 'ph-b', internal_category_id: null, task_id: null, task: null, title: 'Massing studies', subtitle: 'LV-77 Harbour Pavilion',
    hours: [hours, 0, 0, 0, 0, 0, 0], entries, reason: null, state }],
});
let myTime: unknown;

function api(url: string, init: RequestInit): Reply {
  if (url.endsWith('/me')) return { status: 200, body: ME };
  if (url.includes('/me/time?period=')) return { status: 200, body: myTime };
  if (url.endsWith('/me/time/options')) return list(OPTIONS);
  if (url.endsWith('/projects')) throw new Error('the Log time picker must not list every visible project');
  if (url.endsWith('/internal-categories')) return list([]);
  if (url.endsWith('/projects/LV-77/tasks')) return { ...list([]), body: { ...list([]).body, can_plan: false } };
  if (url.endsWith('/projects/LV-77/time')) return list([]);
  if (url.endsWith('/time-entries') && init.method === 'POST') { myTime = week(5); return { status: 200, body: { id: 'te-new', approval_state: 'Draft', task_id: null } }; }
  if (url.endsWith('/timers/start')) return { status: 200, body: { id: 'tm1', started_at: '2026-11-23T04:00:00Z' } };
  if (url.endsWith('/timers/stop')) return { status: 200, body: { time_entry_id: 'te-t', duration_hours: '1.00' } };
  if (url.endsWith('/timers/active')) return { status: 200, body: { active: null } };
  if (url.includes('/correct')) return { status: 200, body: { id: 'te-c' } };
  if (url.endsWith('/notifications')) return list([]);
  return undefined;
}

beforeEach(() => { vi.stubGlobal('fetch', fetchMock); fetchMock.mockClear(); calls.length = 0; handler = api; myTime = week(3); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const providers = (ui: React.ReactNode) => <SessionProvider><ToastProvider><OverlaysProvider><MemoryRouter>{ui}</MemoryRouter></OverlaysProvider></ToastProvider></SessionProvider>;

describe('a. a time write refreshes My time and the project Time tab', () => {
  it('saving in the Log time sheet updates My time without a reload', async () => {
    const user = userEvent.setup();
    render(providers(<><MyTimeScreen /><LogTimeSheet open onClose={() => {}} prefill={{ phaseId: 'ph-b' }} /></>));
    expect(await screen.findByText('3.00 h', { selector: '.t-numeric' })).toBeInTheDocument();
    const before = gets('/me/time?period=');
    const dialog = await screen.findByRole('dialog', { name: 'Log time' });
    await user.type(within(dialog).getByLabelText('Duration (h:mm)'), '2:00');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(gets('/me/time?period=')).toBeGreaterThan(before));
    expect(await screen.findByText('5.00 h', { selector: '.t-numeric' })).toBeInTheDocument();
  });

  it('a line just added (no hours yet) survives the reload a timer start causes', async () => {
    const user = userEvent.setup();
    myTime = { ...week(0), lines: [], day_totals: [0, 0, 0, 0, 0, 0, 0] };
    render(providers(<MyTimeScreen />));
    await user.click(await screen.findByRole('button', { name: 'Add line' }));
    const sheet = await screen.findByRole('dialog', { name: 'Add line' });
    await waitFor(() => expect(gets('/me/time/options')).toBe(1));
    await user.click(within(sheet).getByRole('combobox', { name: 'Project and phase' }));
    await user.click(await screen.findByRole('option', { name: /Massing studies/ }));
    await user.click(within(sheet).getByRole('button', { name: 'Add line' }));
    const grid = await screen.findByRole('grid');
    expect(within(grid).getByText('Massing studies')).toBeInTheDocument();
    const before = gets('/me/time?period=');
    await user.click(screen.getByRole('button', { name: 'Start timer' }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/timers/start'))).toBe(true));
    await waitFor(() => expect(gets('/me/time?period=')).toBeGreaterThan(before));
    expect(within(await screen.findByRole('grid')).getByText('Massing studies')).toBeInTheDocument();
  });

  it('stopping the timer (as the top bar does) reloads the project Time tab', async () => {
    render(
      <SessionProvider><ToastProvider><OverlaysProvider><MemoryRouter initialEntries={['/firm/projects/LV-77/time']}>
        <Routes><Route path="/firm/projects/:id/time" element={<ProjectTimeScreen />} /></Routes>
      </MemoryRouter></OverlaysProvider></ToastProvider></SessionProvider>,
    );
    await waitFor(() => expect(gets('/projects/LV-77/time')).toBe(1));
    await stopTimer();
    await waitFor(() => expect(gets('/projects/LV-77/time')).toBe(2));
  });

  it('a failed write announces nothing', async () => {
    handler = (url, init) => (url.endsWith('/timers/stop') ? { status: 409, body: { error: { code: 'NO_TIMER', message: 'No timer is running.' } } } : api(url, init));
    const heard = vi.fn();
    window.addEventListener(TIME_CHANGED, heard);
    await expect(stopTimer()).rejects.toBeTruthy();
    window.removeEventListener(TIME_CHANGED, heard);
    expect(heard).not.toHaveBeenCalled();
  });
});

describe('a. a week submitted with an empty added line', () => {
  it('locks after Submit week: the empty line goes and Request correction appears', async () => {
    const user = userEvent.setup();
    const two = [{ ...OPTIONS[0], phases: [...OPTIONS[0].phases, { id: 'ph-c', code: 'DD', name: 'Detail design' }] }];
    handler = (url, init) => {
      if (url.endsWith('/me/time/options')) return list(two);
      if (url.includes('/timesheets/') && url.endsWith('/submit')) {
        myTime = week(3, [{ id: 'e1', service_date: '2026-11-23', duration_hours: '3.00', approval_state: 'Submitted', billing_state: 'Unbilled' }], 'locked', 'Submitted');
        return { status: 200, body: { status: 'Submitted', approval_request_ids: ['ar1'] } };
      }
      return api(url, init);
    };
    render(providers(<MyTimeScreen />));
    const grid = await screen.findByRole('grid');
    await user.click(within(grid).getByRole('button', { name: /Add line/ }));
    const sheet = await screen.findByRole('dialog', { name: 'Add line' });
    await waitFor(() => expect(gets('/me/time/options')).toBe(1));
    await user.click(within(sheet).getByRole('combobox', { name: 'Project and phase' }));
    await user.click(await screen.findByRole('option', { name: /Detail design/ }));
    await user.click(within(sheet).getByRole('button', { name: 'Add line' }));
    expect(within(await screen.findByRole('grid')).getByText('Detail design')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Submit week' }));
    expect(await screen.findByRole('button', { name: 'Request correction' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Submit week' })).toBeNull();
    expect(within(screen.getByRole('grid')).queryByText('Detail design')).toBeNull();
  });
});

describe('b. Request correction', () => {
  it('explains in plain words when nothing in the week is approved yet, and sends nothing', async () => {
    const user = userEvent.setup();
    myTime = week(6, [{ id: 'e1', service_date: '2026-11-23', duration_hours: '6.00', approval_state: 'Submitted', billing_state: 'Unbilled', total_hours: null }], 'locked', 'Submitted');
    render(providers(<MyTimeScreen />));
    await user.click(await screen.findByRole('button', { name: 'Request correction' }));
    const dialog = await screen.findByRole('dialog', { name: 'Request correction' });
    expect(within(dialog).getByText('Nothing here is approved yet')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Send request' })).toBeNull();
    expect(within(dialog).queryByText(/cannot amend/)).toBeNull();
    expect(calls.some((c) => c.url.includes('/correct'))).toBe(false);
  });

  it('offers only approved entries, shows the current total and sends the corrected total', async () => {
    const user = userEvent.setup();
    myTime = week(4, [
      { id: 'e1', service_date: '2026-11-23', duration_hours: '-2.00', approval_state: 'Approved', billing_state: 'Unbilled', total_hours: '4.00' },
      { id: 'e2', service_date: '2026-11-23', duration_hours: '1.00', approval_state: 'Submitted', billing_state: 'Unbilled', total_hours: null },
    ], 'locked', 'Partially approved');
    render(providers(<MyTimeScreen />));
    await user.click(await screen.findByRole('button', { name: 'Request correction' }));
    const dialog = await screen.findByRole('dialog', { name: 'Request correction' });
    // The billed original makes this entry a difference (-2 h); the work stands at 4 h, and that is what is shown.
    expect(within(dialog).getByText(/Now 4\.00 h for this work/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('combobox', { name: 'Approved entry' }));
    expect(screen.getAllByRole('option')).toHaveLength(1);
    await user.keyboard('{Escape}');
    await user.type(within(dialog).getByLabelText('Corrected total (h:mm)'), '3:00');
    await user.type(within(dialog).getByLabelText('Reason'), 'Overstated');
    const before = gets('/me/time?period=');
    await user.click(within(dialog).getByRole('button', { name: 'Send request' }));
    await waitFor(() => expect(calls.find((c) => c.url.includes('/correct'))).toMatchObject({ url: expect.stringContaining('/time-entries/e1/correct'), body: { duration_hours: 3, reason: 'Overstated' } }));
    await waitFor(() => expect(gets('/me/time?period=')).toBeGreaterThan(before));
  });
});

describe('b. two approved entries on one phase and day', () => {
  it('tell them apart by the hours each stands at', async () => {
    const user = userEvent.setup();
    myTime = week(5, [
      { id: 'e1', service_date: '2026-11-23', duration_hours: '2.00', approval_state: 'Approved', billing_state: 'Unbilled', total_hours: '2.00' },
      { id: 'e2', service_date: '2026-11-23', duration_hours: '3.00', approval_state: 'Approved', billing_state: 'Unbilled', total_hours: '3.00' },
    ], 'locked', 'Approved');
    render(providers(<MyTimeScreen />));
    await user.click(await screen.findByRole('button', { name: 'Request correction' }));
    const dialog = await screen.findByRole('dialog', { name: 'Request correction' });
    await user.click(within(dialog).getByRole('combobox', { name: 'Approved entry' }));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Massing studies, 23 Nov 2026, 2.00 h', 'Massing studies, 23 Nov 2026, 3.00 h']);
  });
});

describe('c. the Log time picker', () => {
  it('reads only the projects the person can log on', async () => {
    const opts = await getPhaseOptions();
    expect(opts.map((o) => o.code)).toEqual(['LV-77']);
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/me/time/options'))).toBe(true);
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/projects'))).toBe(false);
  });

  it('a prefilled phase the person cannot log on is not saved', async () => {
    const user = userEvent.setup();
    render(<SessionProvider><ToastProvider><LogTimeSheet open onClose={() => {}} prefill={{ phaseId: 'ph-not-mine' }} /></ToastProvider></SessionProvider>);
    const dialog = await screen.findByRole('dialog', { name: 'Log time' });
    await waitFor(() => expect(gets('/me/time/options')).toBe(1));
    await user.type(within(dialog).getByLabelText('Duration (h:mm)'), '1:00');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByText('You cannot log time on this phase. Choose another.')).toBeInTheDocument();
    expect(calls.some((c) => c.url.endsWith('/time-entries'))).toBe(false);
  });
});

describe('d. starting a timer', () => {
  it('Start timer asks only what the time is for, starts the timer and logs nothing', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const heard = vi.fn();
    window.addEventListener(TIME_CHANGED, heard);
    render(<SessionProvider><ToastProvider><LogTimeSheet open onClose={onClose} prefill={{ phaseId: 'ph-b', mode: 'timer' }} /></ToastProvider></SessionProvider>);
    const dialog = await screen.findByRole('dialog', { name: 'Start timer' });
    expect(within(dialog).queryByLabelText('Duration (h:mm)')).toBeNull();
    expect(within(dialog).queryByLabelText('Date')).toBeNull();
    await waitFor(() => expect(gets('/me/time/options')).toBe(1));
    await user.click(within(dialog).getByRole('button', { name: 'Start timer' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    window.removeEventListener(TIME_CHANGED, heard);
    expect(calls.map((c) => c.url.replace(/^.*\/api\/v1/, ''))).toEqual(['/timers/start']);
    expect(calls[0].body).toEqual({ phase_id: 'ph-b' });
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('Start timer on an internal category sends only the category', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    handler = (url, init) => (url.endsWith('/internal-categories') ? list([{ id: 'cat1', key: 'admin', name: 'Admin' }]) : api(url, init));
    render(<SessionProvider><ToastProvider><LogTimeSheet open onClose={onClose} prefill={{ phaseId: 'cat:cat1', mode: 'timer' }} /></ToastProvider></SessionProvider>);
    const dialog = await screen.findByRole('dialog', { name: 'Start timer' });
    await waitFor(() => expect(gets('/me/time/options')).toBe(1));
    await user.click(within(dialog).getByRole('button', { name: 'Start timer' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls.map((c) => c.url.replace(/^.*\/api\/v1/, ''))).toEqual(['/timers/start']);
    expect(calls[0].body).toEqual({ internal_category_id: 'cat1' });
  });

  it('Start timer with nothing chosen says what is missing and starts nothing', async () => {
    const user = userEvent.setup();
    render(<SessionProvider><ToastProvider><LogTimeSheet open onClose={() => {}} prefill={{ mode: 'timer' }} /></ToastProvider></SessionProvider>);
    const dialog = await screen.findByRole('dialog', { name: 'Start timer' });
    await user.click(within(dialog).getByRole('button', { name: 'Start timer' }));
    expect(await within(dialog).findByText('Choose what the timer is for')).toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });

  it('Log time saves a duration only: there is no "Save and start timer"', async () => {
    render(<SessionProvider><ToastProvider><LogTimeSheet open onClose={() => {}} /></ToastProvider></SessionProvider>);
    const dialog = await screen.findByRole('dialog', { name: 'Log time' });
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Save and start timer' })).toBeNull();
  });

  it('the Start timer sheet stays one while it closes (it never turns into Log time)', async () => {
    const user = userEvent.setup();
    function Opener() { const { openLogTime } = useOverlays(); return <button type="button" onClick={() => openLogTime({ mode: 'timer' })}>Open timer</button>; }
    render(providers(<Opener />));
    await user.click(await screen.findByRole('button', { name: 'Open timer' }));
    const dialog = await screen.findByRole('dialog', { name: 'Start timer' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Log time' })).toBeNull();
    expect(screen.queryByLabelText('Duration (h:mm)')).toBeNull();
  });

  it('the top-bar Start timer opens the Start timer sheet, not Log time', async () => {
    const user = userEvent.setup();
    handler = (url, init) => (url.includes('/me/leave') ? { status: 200, body: { today: '2026-11-23', balances: [], requests: [] } } : api(url, init));
    window.history.replaceState(null, '', '/me/leave');
    const router = createMemoryRouter(routes, { initialEntries: ['/me/leave'] });
    render(<SessionProvider><ToastProvider><RouterProvider router={router} /></ToastProvider></SessionProvider>);
    await user.click(await screen.findByRole('button', { name: 'Start timer' }));
    const dialog = await screen.findByRole('dialog', { name: 'Start timer' });
    expect(within(dialog).queryByLabelText('Duration (h:mm)')).toBeNull();
    expect(screen.queryByRole('dialog', { name: 'Log time' })).toBeNull();
    window.history.replaceState(null, '', '/');
  });
});

describe('e. billing draft cutoff', () => {
  it('is today in the studio timezone, not the UTC date', async () => {
    handler = (url) => (url.endsWith('/billing/drafts') ? { status: 200, body: { id: 'd', draft_no: 'DRAFT-0001' } } : undefined);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-26T20:00:00Z')); // 01:30 on 27 Nov in Bengaluru
    await createDraft('LV-77', 'k1', { timeZone: 'Asia/Kolkata' });
    await createDraft('LV-77', 'k2');
    vi.setSystemTime(new Date('2026-11-27T02:00:00Z')); // still 26 Nov in New York
    await createDraft('LV-77', 'k3', { timeZone: 'America/New_York' });
    await createDraft('LV-77', 'k4', { cutoffDate: '2026-11-01' });
    expect(calls.map((c) => (c.body as { cutoff_date: string }).cutoff_date)).toEqual(['2026-11-27', '2026-11-27', '2026-11-26', '2026-11-01']);
  });
});
