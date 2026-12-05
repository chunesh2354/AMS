import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { SessionProvider } from '../../app/session';
import { OverlaysProvider } from '../../app/overlays';
import { ToastProvider } from '../../ui/Toast';
import type { ProjectPermissions } from '../../api/live/projects';
import { ProjectLayout } from './project-layout';

// Live mode: the reason sheet reads GET /projects/:code/future-bookings and sends release_bookings with the status.
vi.mock('../../api/live', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../api/live')>()), isLive: true }));

type Reply = { status: number; body: unknown } | undefined;
let handler: (url: string, init: RequestInit) => Reply;
const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const r = handler(String(input), init) ?? { status: 404, body: { error: { code: 'NOT_FOUND', message: 'Not found' } } };
  return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } });
});

const ME = {
  person: { id: 'u-p', ref_code: 'Q01', name: 'Asha Rao', work_email: 'asha@firm.test', job_title: 'Principal', manager_id: null },
  firm: { id: 'f', trading_name: 'Test Studio', legal_name: 'x', currency: 'INR', timezone: 'Asia/Kolkata', accounting_adapter: 'mock' },
  permission_sets: ['principal'], capabilities: { 'projects.plan': 'firm', 'projects.create': 'firm' }, led_projects: [], member_projects: [],
};
const ALL: ProjectPermissions = { edit_phases: true, change_status: true, archive: true };
const PROJECT = (status: string, hold: string | null = null) => ({
  id: 'prj-uuid', code: 'LV-77', name: 'Harbour Pavilion', client: 'Port Trust', client_id: 'c1', status, hold_reason: hold, contract: 'Fixed fee',
  pm: { id: 'u-pm', ref_code: 'Q02', name: 'Nila Varma' },
  hours: { budget: '0.00', actual: '0.00', forecast: '0.00' }, delivery_progress_pct: 0,
  entitlement: { restricted: true }, contribution: { restricted: true }, phases: [], permissions: ALL,
});
const FUTURE = {
  project: { id: 'prj-uuid', code: 'LV-77', status: 'Active' }, from_week: '2026-12-07', hours: '184.00', allocations: 10,
  people: [
    { id: 'a', ref_code: 'Q02', name: 'Nila Varma', hours: '24.00' }, { id: 'b', ref_code: 'Q04', name: 'Rohan Shetty', hours: '32.00' },
    { id: 'c', ref_code: 'Q05', name: 'Divya Menon', hours: '64.00' }, { id: 'd', ref_code: 'Q08', name: 'Kiran Das', hours: '64.00' },
  ],
};

let project = PROJECT('Active');
let future: Reply = { status: 200, body: FUTURE };
let puts: unknown[] = [];
function api(url: string, init: RequestInit): Reply {
  if (url.endsWith('/me')) return { status: 200, body: ME };
  if (url.endsWith('/projects/LV-77/future-bookings')) return future;
  if (url.endsWith('/projects/LV-77/status') && init.method === 'PUT') {
    const body = JSON.parse(String(init.body)) as { status: string; reason?: string; release_bookings?: boolean };
    puts.push(body);
    project = PROJECT(body.status, body.status === 'On hold' ? body.reason ?? null : null);
    return {
      status: 200,
      body: {
        status: body.status, hold_reason: project.hold_reason, audit_event_id: 'a1',
        ...(body.release_bookings ? { released: { from_week: '2026-12-07', hours: '184.00', allocations: 10, people: 4, plan_revision_no: 2 } } : {}),
      },
    };
  }
  if (url.endsWith('/projects/LV-77')) return { status: 200, body: project };
  return undefined;
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock); fetchMock.mockClear(); handler = api; puts = [];
  project = PROJECT('Active'); future = { status: 200, body: FUTURE };
});
afterEach(() => vi.unstubAllGlobals());

function open() {
  render(
    <SessionProvider>
      <ToastProvider>
        <OverlaysProvider>
          <MemoryRouter initialEntries={['/firm/projects/LV-77']}>
            <Routes>
              <Route path="/firm/projects/:id" element={<ProjectLayout />}>
                <Route index element={<p>Tab body</p>} />
              </Route>
            </Routes>
          </MemoryRouter>
        </OverlaysProvider>
      </ToastProvider>
    </SessionProvider>,
  );
}
async function choose(item: string, dialog: string) {
  // The first render (session, then the project) can be slow on a loaded machine.
  await userEvent.click(await screen.findByRole('button', { name: 'Project status' }, { timeout: 10000 }));
  await userEvent.click(await screen.findByRole('menuitem', { name: item }));
  return screen.findByRole('dialog', { name: dialog });
}
const releaseBox = (sheet: HTMLElement) => within(sheet).findByRole('checkbox', { name: /Release future bookings \(184 h\)/ });

describe('release future bookings in the reason sheet, live', () => {
  it('archiving offers the release with the hours, ticked, and sends release_bookings', async () => {
    open();
    const sheet = await choose('Archive…', 'Archive project');
    const box = await releaseBox(sheet);
    expect(box).toBeChecked();
    expect(within(sheet).getByText('Removes 10 bookings from the week of 07 Dec 2026 on, for 4 people, from the plan and from My schedule. Each person is told once. This week\'s bookings stay.')).toBeInTheDocument();
    await userEvent.type(within(sheet).getByLabelText('Reason'), 'Handed over');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Archive project' }));
    await waitFor(() => expect(puts).toEqual([{ status: 'Archived', reason: 'Handed over', release_bookings: true }]));
    expect(await screen.findByText('LV-77 is archived. 184 h of future bookings released.')).toBeInTheDocument();
  });

  it('archiving with the box cleared keeps the bookings', async () => {
    open();
    const sheet = await choose('Archive…', 'Archive project');
    await userEvent.click(await releaseBox(sheet));
    await userEvent.type(within(sheet).getByLabelText('Reason'), 'Handed over');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Archive project' }));
    await waitFor(() => expect(puts).toEqual([{ status: 'Archived', reason: 'Handed over' }]));
    expect(await screen.findByText('LV-77 is archived.')).toBeInTheDocument();
  });

  it('putting on hold offers it unticked; ticking it sends release_bookings and drops "Allocations are kept"', async () => {
    open();
    const sheet = await choose('Put on hold…', 'Put project on hold');
    const box = await releaseBox(sheet);
    expect(box).not.toBeChecked();
    expect(within(sheet).getByText('Shown on the project and told to the team. Allocations are kept.')).toBeInTheDocument();
    await userEvent.click(box);
    expect(within(sheet).getByText('Shown on the project and told to the team.')).toBeInTheDocument();
    await userEvent.type(within(sheet).getByLabelText('Reason'), 'Client funding review');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Put on hold' }));
    await waitFor(() => expect(puts).toEqual([{ status: 'On hold', reason: 'Client funding review', release_bookings: true }]));
    expect(await screen.findByText('LV-77 is on hold. 184 h of future bookings released.')).toBeInTheDocument();
  });

  it('putting on hold without ticking it sends no release', async () => {
    open();
    const sheet = await choose('Put on hold…', 'Put project on hold');
    await releaseBox(sheet);
    await userEvent.type(within(sheet).getByLabelText('Reason'), 'Paused');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Put on hold' }));
    await waitFor(() => expect(puts).toEqual([{ status: 'On hold', reason: 'Paused' }]));
  });

  it('offers no checkbox when nothing is booked ahead, or when the viewer may not plan the project', async () => {
    future = { status: 200, body: { ...FUTURE, hours: '0.00', allocations: 0, people: [] } };
    open();
    let sheet = await choose('Archive…', 'Archive project');
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/future-bookings'))).toBe(true));
    expect(within(sheet).queryByRole('checkbox')).toBeNull();
    await userEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }));

    future = { status: 403, body: { error: { code: 'FORBIDDEN_CAPABILITY', message: 'You need projects.plan for this.' } } };
    fetchMock.mockClear();
    sheet = await choose('Put on hold…', 'Put project on hold');
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/future-bookings'))).toBe(true));
    expect(within(sheet).queryByRole('checkbox')).toBeNull();
    await userEvent.type(within(sheet).getByLabelText('Reason'), 'Paused');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Put on hold' }));
    await waitFor(() => expect(puts).toEqual([{ status: 'On hold', reason: 'Paused' }]));
  });
});
