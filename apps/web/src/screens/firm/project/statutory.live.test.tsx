import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { SessionProvider } from '../../../app/session';
import { OverlaysProvider } from '../../../app/overlays';
import { ToastProvider } from '../../../ui/Toast';
import { ProjectStatutoryScreen, OpenSubmissionsPanel } from './statutory';
import { ProjectTasksScreen } from './tasks';
import { moveDateLabel, overdueText, submissionChip } from '../../../api/live/statutory';

// Live mode, as a VITE_LIVE=1 build: the Statutory tab reads the API, never the sample studio.
vi.mock('../../../api/live', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../../api/live')>()), isLive: true }));

type Reply = { status: number; body: unknown } | undefined;
let handler: (url: string, init: RequestInit) => Reply;
const calls: { url: string; method: string; body: unknown }[] = [];
const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input);
  calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : undefined });
  const r = handler(url, init) ?? { status: 404, body: { error: { code: 'NOT_FOUND', message: 'Not found' } } };
  return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } });
});
const list = (data: unknown[], extra: Record<string, unknown> = {}) => ({ status: 200, body: { data, page: 1, page_size: 200, total: data.length, complete: true, missing_count: 0, ...extra } });
const isGet = (init: RequestInit) => (init.method ?? 'GET') === 'GET';

const ME = (caps: Record<string, string>) => ({
  person: { id: 'u-pm', ref_code: 'Q02', name: 'Nila Varma', work_email: 'x@firm.test', job_title: 'Project lead', manager_id: null },
  firm: { id: 'f', trading_name: 'Test Studio', legal_name: 'x', currency: 'INR', timezone: 'Asia/Kolkata', accounting_adapter: 'mock' },
  permission_sets: ['pm'], capabilities: caps, led_projects: ['prj-uuid'], member_projects: ['prj-uuid'],
});
const PROJECT = {
  id: 'prj-uuid', code: 'LV-77', name: 'Harbour Pavilion', client: 'Port Trust', client_id: 'c1', status: 'Active', hold_reason: null, contract: null,
  pm: { id: 'u-pm', ref_code: 'Q02', name: 'Nila Varma' }, hours: { budget: '0', actual: '0', forecast: '0' }, delivery_progress_pct: 0,
  entitlement: { restricted: true }, contribution: { restricted: true },
  phases: [{ id: 'ph-b', code: 'WD', name: 'Working drawings', start_date: null, end_date: null, owner: null, budget_hours: '0', actual_hours: '0', etc_hours: '0', forecast_hours: '0', delivery_progress_pct: 0, fee: { restricted: true }, status: 'Not started' }],
};
const MEMBERS = [
  { person: { id: 'u-pm', ref_code: 'Q02', name: 'Nila Varma', job_title: 'Project lead' }, role: 'pm', is_pm: true },
  { person: { id: 'u-ines', ref_code: 'Q07', name: 'Ines Kuruvilla', job_title: 'Architect' }, role: 'contributor', is_pm: false },
];
const SUB = (over: Record<string, unknown> = {}) => ({
  id: 's1', project: { id: 'prj-uuid', code: 'LV-77', name: 'Harbour Pavilion' }, phase: { id: 'ph-b', code: 'WD', name: 'Working drawings' },
  authority: 'BBMP', kind: 'Building plan sanction', label: 'BBMP building plan sanction', reference_no: 'BBMP/BP/0142',
  submitted_on: '2026-09-01', expected_by: '2026-11-01', decided_on: null, status: 'Submitted', notes: null,
  owner: { id: 'u-ines', ref_code: 'Q07', name: 'Ines Kuruvilla' }, open: true, overdue: true, days_overdue: 33, waiting_tasks: 1,
  next_statuses: ['Query raised', 'Approved', 'Rejected', 'Withdrawn'], can_edit: true, ...over,
});
const FIRE = SUB({
  id: 's2', authority: 'Fire', kind: 'NOC', label: 'Fire NOC', reference_no: null, phase: null, submitted_on: '2026-03-01', expected_by: '2026-05-01',
  decided_on: '2026-04-20', status: 'Approved', open: false, overdue: false, days_overdue: 0, waiting_tasks: 0, next_statuses: ['Submitted'], owner: null,
});
const DETAIL = (s: Record<string, unknown>) => ({
  ...s,
  history: [{ id: 'a1', from: null, to: 'Preparing', on: '2026-08-20', note: null, by: 'Nila Varma', at: '2026-08-20T10:00:00Z' },
    { id: 'a2', from: 'Preparing', to: 'Submitted', on: '2026-09-01', note: null, by: 'Nila Varma', at: '2026-09-01T10:00:00Z' }],
  tasks: [{ id: 't1', title: 'Issue sanction set', status: 'To do', assignee: { id: 'u-ines', name: 'Ines Kuruvilla' } }],
});

let me = ME({ 'projects.plan': 'scoped' });
let subs: { open: boolean }[] = [SUB(), FIRE];
let canEdit = true;
function api(url: string, init: RequestInit): Reply {
  const path = url.replace(/^\/api\/v1/, '');
  if (path === '/me') return { status: 200, body: me };
  if (path.startsWith('/projects/LV-77/submissions?status=open')) return list(subs.filter((s) => s.open), { can_edit: canEdit, today: '2026-12-04', open_count: 1, overdue_count: 1 });
  if (path === '/projects/LV-77/submissions' && isGet(init)) return list(subs, { can_edit: canEdit, today: '2026-12-04', open_count: 1, overdue_count: 1 });
  if (path === '/projects/LV-77/submissions' && init.method === 'POST') {
    const b = JSON.parse(String(init.body));
    return { status: 200, body: DETAIL(SUB({ id: 's9', authority: b.authority, kind: b.kind, label: 'Heritage committee approval', status: b.status, overdue: false, days_overdue: 0, reference_no: null })) };
  }
  if (path === '/projects/LV-77/submissions/s1' && isGet(init)) return { status: 200, body: DETAIL(SUB()) };
  if (path === '/projects/LV-77/submissions/s1/status' && init.method === 'PUT') {
    const b = JSON.parse(String(init.body));
    return { status: 200, body: DETAIL(SUB({ status: b.status, open: false, overdue: false, decided_on: '2026-12-04', next_statuses: ['Submitted'] })) };
  }
  if (path === '/projects/LV-77/members') return list(MEMBERS);
  if (path === '/projects/LV-77') return { status: 200, body: PROJECT };
  return undefined;
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock); fetchMock.mockClear(); calls.length = 0;
  me = ME({ 'projects.plan': 'scoped' }); subs = [SUB(), FIRE]; canEdit = true; handler = api;
});
afterEach(() => vi.unstubAllGlobals());

function open(path: string, element = <ProjectStatutoryScreen />, route = '/firm/projects/:id/statutory') {
  render(
    <SessionProvider>
      <ToastProvider>
        <OverlaysProvider>
          <MemoryRouter initialEntries={[path]}>
            <Routes><Route path={route} element={element} /></Routes>
          </MemoryRouter>
        </OverlaysProvider>
      </ToastProvider>
    </SessionProvider>,
  );
}

describe('helpers', () => {
  it('maps statuses to the design system chips with their own words', () => {
    expect(submissionChip('Preparing')).toEqual({ status: 'Draft', label: 'Preparing' });
    expect(submissionChip('Query raised')).toEqual({ status: 'Returned', label: 'Query raised' });
    expect(submissionChip('Withdrawn')).toEqual({ status: 'Cancelled', label: 'Withdrawn' });
    expect(moveDateLabel('Approved', 'Submitted')).toBe('Decision date');
    expect(moveDateLabel('Submitted', 'Preparing')).toBe('Submitted on');
    expect(moveDateLabel('Submitted', 'Query raised')).toBeNull();
    expect(overdueText(1)).toBe('Overdue by 1 day');
    expect(overdueText(33)).toBe('Overdue by 33 days');
  });
});

describe('the Statutory tab in live mode', () => {
  it('lists the submissions with status chips, dates and the overdue one in the redline', async () => {
    open('/firm/projects/LV-77/statutory');
    const table = await screen.findByRole('region', { name: 'Statutory submissions' });
    expect(within(table).getByText('BBMP building plan sanction')).toBeInTheDocument();
    expect(within(table).getByText('BBMP/BP/0142')).toBeInTheDocument();
    expect(within(table).getByText('Fire NOC')).toBeInTheDocument();
    expect(within(table).getByRole('status', { name: 'Submitted' })).toBeInTheDocument();
    expect(within(table).getByRole('status', { name: 'Approved' })).toBeInTheDocument();
    const late = within(table).getByText(/Overdue by 33 days/);
    expect(late).toHaveClass('err-cell');
    expect(screen.getByText('1 overdue')).toHaveClass('err-cell');
    expect(screen.getByRole('button', { name: 'New submission' })).toBeInTheDocument();
  });

  it('records a new submission already under way, with an authority typed in', async () => {
    const user = userEvent.setup();
    open('/firm/projects/LV-77/statutory');
    await user.click(await screen.findByRole('button', { name: 'New submission' }));
    const sheet = await screen.findByRole('dialog', { name: 'New statutory submission' });
    await user.click(within(sheet).getByRole('button', { name: 'Add submission' }));
    expect(within(sheet).getByText('Name the authority')).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'POST')).toBe(false);

    await user.type(within(sheet).getByRole('combobox', { name: 'Authority' }), 'Heritage committee');
    await user.click(await screen.findByRole('option', { name: 'Heritage committee' }));
    await user.click(within(sheet).getByRole('combobox', { name: 'Kind' }));
    await user.click(await screen.findByRole('option', { name: 'Other' }));
    await user.click(within(sheet).getByRole('combobox', { name: 'Where it stands' }));
    await user.click(await screen.findByRole('option', { name: 'Query raised' }));
    await user.click(within(sheet).getByRole('button', { name: 'Add submission' }));
    await waitFor(() => expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ authority: 'Heritage committee', kind: 'Other', status: 'Query raised' }));
    expect(await screen.findByText('Heritage committee approval added.')).toBeInTheDocument();
  });

  it('moves a submission to Approved from its sheet, and shows the trail and the waiting tasks', async () => {
    const user = userEvent.setup();
    open('/firm/projects/LV-77/statutory');
    await user.click(await screen.findByText('BBMP building plan sanction'));
    const sheet = await screen.findByRole('dialog', { name: 'BBMP building plan sanction' });
    expect(await within(sheet).findByText(/^Preparing to Submitted · /)).toBeInTheDocument();
    expect(within(sheet).getByRole('list', { name: 'Tasks waiting on this submission' })).toHaveTextContent('Issue sanction set');
    await user.click(within(sheet).getByRole('combobox', { name: 'Move to' }));
    await user.click(await screen.findByRole('option', { name: 'Approved' }));
    expect(within(sheet).getByText('Decision date')).toBeInTheDocument();
    await user.click(within(sheet).getByRole('button', { name: 'Move to Approved' }));
    await waitFor(() => expect(calls.find((c) => c.url.endsWith('/submissions/s1/status'))).toMatchObject({ method: 'PUT', body: { status: 'Approved' } }));
    expect(await screen.findByText('BBMP building plan sanction is now approved.')).toBeInTheDocument();
    // The sheet now shows the approved row: its decision date, and nothing unsaved to discard.
    expect(within(sheet).getByText('Decided on')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'BBMP building plan sanction' })).toBeNull());
    expect(calls.some((c) => c.url.endsWith('/submissions/s1') && c.method === 'PUT')).toBe(false);
  });

  it('a status move keeps what was typed and not saved yet', async () => {
    const user = userEvent.setup();
    open('/firm/projects/LV-77/statutory');
    await user.click(await screen.findByText('BBMP building plan sanction'));
    const sheet = await screen.findByRole('dialog', { name: 'BBMP building plan sanction' });
    const ref = within(sheet).getByLabelText('Reference number');
    await user.clear(ref);
    await user.type(ref, 'BBMP/BP/0142-R1');
    await user.click(within(sheet).getByRole('combobox', { name: 'Move to' }));
    await user.click(await screen.findByRole('option', { name: 'Approved' }));
    await user.click(within(sheet).getByRole('button', { name: 'Move to Approved' }));
    expect(await screen.findByText('BBMP building plan sanction is now approved.')).toBeInTheDocument();
    expect(within(sheet).getByLabelText('Reference number')).toHaveValue('BBMP/BP/0142-R1');
    await user.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.find((c) => c.url.endsWith('/submissions/s1') && c.method === 'PUT')?.body).toEqual({ reference_no: 'BBMP/BP/0142-R1' }));
  });

  it('a (re)submission offers a new expected date and sends none unless one is chosen; the trail shows the studio date', async () => {
    const user = userEvent.setup();
    const preparing = SUB({ status: 'Preparing', submitted_on: null, next_statuses: ['Submitted', 'Withdrawn'] });
    subs = [preparing];
    handler = (url, init) => {
      if (url.endsWith('/projects/LV-77/submissions/s1') && isGet(init)) {
        // 20:00 UTC on 1 September is already 2 September in Bengaluru.
        return { status: 200, body: { ...DETAIL(preparing), history: [{ id: 'a1', from: null, to: 'Preparing', on: null, note: null, by: 'Nila Varma', at: '2026-09-01T20:00:00Z' }] } };
      }
      return api(url, init);
    };
    open('/firm/projects/LV-77/statutory');
    await user.click(await screen.findByText('BBMP building plan sanction'));
    const sheet = await screen.findByRole('dialog', { name: 'BBMP building plan sanction' });
    expect(await within(sheet).findByText('Nila Varma · 02 Sep 2026')).toBeInTheDocument();
    await user.click(within(sheet).getByRole('combobox', { name: 'Move to' }));
    await user.click(await screen.findByRole('option', { name: 'Submitted' }));
    expect(within(sheet).getByText('New expected by')).toBeInTheDocument();
    await user.click(within(sheet).getByRole('button', { name: 'Move to Submitted' }));
    await waitFor(() => expect(calls.find((c) => c.url.endsWith('/submissions/s1/status'))?.body).toEqual({ status: 'Submitted' }));
  });

  it('is read-only for someone who cannot plan the project', async () => {
    const user = userEvent.setup();
    canEdit = false;
    subs = [SUB({ can_edit: false, next_statuses: [] })];
    me = ME({ 'projects.plan': 'own' });
    open('/firm/projects/LV-77/statutory');
    await user.click(await screen.findByText('BBMP building plan sanction'));
    const sheet = await screen.findByRole('dialog', { name: 'BBMP building plan sanction' });
    expect(within(sheet).getByText('Ines Kuruvilla')).toBeInTheDocument();
    expect(within(sheet).queryByRole('combobox', { name: 'Move to' })).toBeNull();
    expect(within(sheet).queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New submission' })).toBeNull();
  });

  it('says so when there are none yet', async () => {
    subs = [];
    open('/firm/projects/LV-77/statutory');
    expect(await screen.findByText(/No submissions yet/)).toBeInTheDocument();
  });
});

describe('the Overview panel', () => {
  it('lists the open submissions, the overdue one in the redline', async () => {
    open('/firm/projects/LV-77', <OpenSubmissionsPanel code="LV-77" />, '/firm/projects/:id');
    const list = await screen.findByRole('list', { name: 'Open statutory submissions' });
    expect(list).toHaveTextContent('BBMP building plan sanction');
    expect(list).not.toHaveTextContent('Fire NOC');
    expect(within(list).getByText(/Overdue by 33 days/)).toHaveClass('err-cell');
    expect(screen.getByRole('link', { name: 'See all' })).toHaveAttribute('href', '/firm/projects/LV-77/statutory');
  });

  it('renders nothing when the submissions cannot be read', async () => {
    handler = (url, init) => (url.includes('/submissions') ? { status: 500, body: { error: { code: 'INTERNAL', message: 'x' } } } : api(url, init));
    open('/firm/projects/LV-77', <div data-testid="host"><OpenSubmissionsPanel code="LV-77" /></div>, '/firm/projects/:id');
    await waitFor(() => expect(calls.some((c) => c.url.includes('/submissions'))).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId('host')).toBeEmptyDOMElement();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('tasks waiting on a submission', () => {
  const TASK = (over: Record<string, unknown> = {}) => ({
    id: 't1', project: { id: 'prj-uuid', code: 'LV-77', name: 'Harbour Pavilion' }, phase: null, title: 'Issue sanction set', description: null,
    assignee: { id: 'u-ines', ref_code: 'Q07', name: 'Ines Kuruvilla' }, due_date: null, status: 'To do', priority: 'Normal', sort_order: 0, completed_at: null,
    note_count: 0, can_edit: true, can_change_status: true, blocked_by_submission: { id: 's1', authority: 'BBMP', kind: 'Building plan sanction', status: 'Submitted' },
    waiting_for: 'Waiting for BBMP building plan sanction', ...over,
  });
  const tasksApi = (url: string, init: RequestInit): Reply => {
    const path = url.replace(/^\/api\/v1/, '');
    if (path === '/projects/LV-77/tasks' && isGet(init)) return list([TASK()], { can_plan: true });
    if (path === '/tasks/t1' && isGet(init)) return { status: 200, body: { ...TASK(), notes: [] } };
    if (path === '/tasks/t1' && init.method === 'PUT') return { status: 200, body: { ...TASK({ blocked_by_submission: null, waiting_for: null }), notes: [] } };
    return api(url, init);
  };

  it('shows what the task waits for on the board, and a planner can clear it from the sheet', async () => {
    const user = userEvent.setup();
    handler = tasksApi;
    open('/firm/projects/LV-77/tasks', <ProjectTasksScreen />, '/firm/projects/:id/tasks');
    expect(await screen.findByText('Waiting for BBMP building plan sanction')).toBeInTheDocument();
    await user.click(screen.getByText('Issue sanction set'));
    const sheet = await screen.findByRole('dialog', { name: 'Issue sanction set' });
    const picker = await within(sheet).findByRole('combobox', { name: 'Waiting on an approval' });
    expect(picker).toHaveTextContent('BBMP building plan sanction');
    await user.click(picker);
    await user.click(await screen.findByRole('option', { name: 'Nothing' }));
    await user.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.find((c) => c.url.endsWith('/tasks/t1') && c.method === 'PUT')?.body).toMatchObject({ blocked_by_submission_id: null }));
  });

  it('a save that leaves the link alone does not send it', async () => {
    const user = userEvent.setup();
    handler = tasksApi;
    open('/firm/projects/LV-77/tasks', <ProjectTasksScreen />, '/firm/projects/:id/tasks');
    await user.click(await screen.findByText('Issue sanction set'));
    const sheet = await screen.findByRole('dialog', { name: 'Issue sanction set' });
    await within(sheet).findByRole('combobox', { name: 'Waiting on an approval' });
    await user.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/tasks/t1') && c.method === 'PUT')).toBe(true));
    expect(calls.find((c) => c.url.endsWith('/tasks/t1') && c.method === 'PUT')?.body).not.toHaveProperty('blocked_by_submission_id');
  });
});
