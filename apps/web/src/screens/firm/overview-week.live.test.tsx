import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { SessionProvider } from '../../app/session';
import { ToastProvider } from '../../ui/Toast';
import { toWeek, type ApiWeek, type ApiWeekItem } from '../../api/live/week';
import { OverviewScreen } from './overview';

// A VITE_LIVE=1 build: "This week" on the studio overview reads GET /overview/week and nothing from the sample studio.
vi.mock('../../api/live', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../api/live')>()), isLive: true }));

type Reply = { status: number; body: unknown } | undefined;
let handler: (url: string) => Reply;
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const r = handler(String(input)) ?? { status: 404, body: { error: { code: 'NOT_FOUND', message: 'Not found' } } };
  return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } });
});
beforeEach(() => { vi.stubGlobal('fetch', fetchMock); fetchMock.mockClear(); });
afterEach(() => vi.unstubAllGlobals());

const ME = {
  person: { id: 'u-1', ref_code: 'P01', name: 'Mira Iyer', work_email: 'mira@harbour.test', job_title: 'Partner', manager_id: null },
  firm: { id: 'f', trading_name: 'Harbour Works', legal_name: 'Harbour Works LLP', currency: 'INR', timezone: 'Asia/Kolkata', accounting_adapter: 'mock' },
  permission_sets: ['principal'], capabilities: { 'budgets.hours.view': 'firm', 'billing.prepare': 'firm', 'receivables.manage': 'firm' }, led_projects: [], member_projects: [],
};
const OVERVIEW = {
  as_of: '2026-11-09', timezone: 'Asia/Kolkata', scope: 'firm', period: { from: '2026-11-01', to: '2026-11-09' }, week: { from: '2026-11-09', to: '2026-11-15' },
  figures: {
    ready_to_bill: { restricted: true }, overdue: { restricted: true },
    utilization: { value: null, billable_hours: '0.00', available_hours: '0.00', people: 0, complete: true, missing: [] },
    approvals_waiting: { count: 0, oldest_days: 0, stale_after_days: 3 },
  },
  attention: [], projects: [],
};
const item = (id: string, title: string, detail: string, link: string | null): ApiWeekItem => ({ id, title, detail, link, date: null, days: null });
const people = Array.from({ length: 7 }, (_, i) => item(`ts:${i}`, `Person ${i + 1}`, 'Week of 2 Nov not submitted · nothing logged of 40 h available', `/firm/people/HW-P${i + 1}`));

/** The shape GET /overview/week returns (apps/api/src/modules/overview/week.ts). */
const WEEK: ApiWeek = {
  as_of: '2026-11-09', timezone: 'Asia/Kolkata', scope: 'firm',
  week: { from: '2026-11-09', to: '2026-11-15' }, last_week: { from: '2026-11-02', to: '2026-11-08' }, next_week: { from: '2026-11-16', to: '2026-11-22' },
  sections: [
    { key: 'phases_overdue', title: 'Phases past their end date', items: [item('phase-late:1', 'HW-01 Concept design', 'Ended 5 Nov, 4 days late · In progress · 60% delivered · Kabir Sen', '/firm/projects/HW-01/phases')] },
    { key: 'phases_ending', title: 'Phases ending in the next 7 days', items: [item('phase-ending:2', 'HW-02 Schematic design', 'Ends Thursday 12 Nov · In progress · 45% delivered', '/firm/projects/HW-02/phases')] },
    { key: 'tasks_overdue', title: 'Overdue tasks', items: [item('task:3', 'Issue door schedule', 'HW-01 · due 2 Nov, 7 days late · Kabir Sen · In progress', '/firm/projects/HW-01/tasks')] },
    { key: 'approvals_waiting', title: 'Waiting for your approval', items: [] },
    { key: 'missing_timesheets', title: 'Timesheets not submitted for last week', items: people },
    { key: 'over_capacity', title: 'Booked over capacity', items: [item('capacity:4', 'Ila Das', 'Next week (from 16 Nov): 30 h booked, 28 h available, 2 h over', '/firm/workload')] },
    { key: 'projects_on_hold', title: 'On hold for more than 30 days', items: [item('hold:5', 'HW-03 Dock Offices', 'On hold since 1 Sep (69 days) · Client funding', null)] },
  ],
  total: 12,
};

const open = (week: Reply = { status: 200, body: WEEK }, me: unknown = ME) => {
  handler = (url) => {
    if (url.endsWith('/api/v1/me')) return { status: 200, body: me };
    if (url.endsWith('/api/v1/overview')) return { status: 200, body: OVERVIEW };
    if (url.endsWith('/api/v1/overview/week')) return week;
    return undefined;
  };
  const router = createMemoryRouter([
    { path: '/firm/overview', element: <OverviewScreen /> },
    { path: '*', element: <p>Elsewhere</p> },
  ], { initialEntries: ['/firm/overview'] });
  render(<SessionProvider><ToastProvider><RouterProvider router={router} /></ToastProvider></SessionProvider>);
  return router;
};

describe('This week on the live studio overview', () => {
  it('reads GET /overview/week and shows each non-empty list with its count, above the key figures', async () => {
    open();
    const panel = await screen.findByRole('region', { name: 'This week' });
    expect(await within(panel).findByText('Week of 9 Nov · 12 open')).toBeInTheDocument();
    for (const [name, count] of [['Phases past their end date', '1'], ['Phases ending in the next 7 days', '1'], ['Overdue tasks', '1'], ['Timesheets not submitted for last week', '7'], ['Booked over capacity', '1'], ['On hold for more than 30 days', '1']] as const) {
      const group = within(panel).getByRole('region', { name: new RegExp(`^${name}`) });
      expect(within(group).getByRole('heading', { level: 3 })).toHaveTextContent(`${name}${count}`);
    }
    // An empty list is left out.
    expect(within(panel).queryByRole('region', { name: /Waiting for your approval/ })).toBeNull();
    expect(within(panel).getByText('Ended 5 Nov, 4 days late · In progress · 60% delivered · Kabir Sen')).toBeInTheDocument();
    // The panel comes before the key figures.
    const figures = screen.getByRole('region', { name: 'Key figures' });
    expect(panel.compareDocumentPosition(figures) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(fetchMock.mock.calls.map(([u]) => String(u))).toContain('/api/v1/overview/week');
  });

  it('marks late work and over capacity with the redline marker, and the rest with plain markers', async () => {
    open();
    const panel = await screen.findByRole('region', { name: 'This week' });
    await within(panel).findByText('HW-01 Concept design');
    const marker = (group: RegExp) => within(within(panel).getByRole('region', { name: group })).getAllByRole('img')[0];
    expect(marker(/^Phases past/)).toHaveAccessibleName('Late');
    expect(marker(/^Phases past/).className).toContain('marker--alert');
    expect(marker(/^Booked over capacity/)).toHaveAccessibleName('Over capacity');
    expect(marker(/^Booked over capacity/).className).toContain('marker--alert');
    expect(marker(/^Phases ending/).className).not.toContain('marker--alert');
    expect(marker(/^On hold/)).toHaveAccessibleName('On hold');
    expect(marker(/^On hold/).className).not.toContain('marker--alert');
    expect(marker(/^Timesheets/)).toHaveAccessibleName('Not submitted');
  });

  it('links each row to the screen that deals with it; a row without a link is plain text', async () => {
    const router = open();
    const panel = await screen.findByRole('region', { name: 'This week' });
    expect(await within(panel).findByText('HW-03 Dock Offices')).toBeInTheDocument();
    expect(within(panel).queryByRole('link', { name: 'HW-03 Dock Offices' })).toBeNull();
    for (const [name, to] of [['HW-01 Concept design', '/firm/projects/HW-01/phases'], ['Issue door schedule', '/firm/projects/HW-01/tasks'], ['Ila Das', '/firm/workload'], ['Person 1', '/firm/people/HW-P1']] as const) {
      if (router.state.location.pathname !== '/firm/overview') await router.navigate('/firm/overview');
      const region = await screen.findByRole('region', { name: 'This week' });
      await userEvent.click(await within(region).findByRole('link', { name }));
      expect(router.state.location.pathname).toBe(to);
    }
  });

  it('shows five rows of a long list, then all of them on request', async () => {
    open();
    const panel = await screen.findByRole('region', { name: 'This week' });
    const group = await within(panel).findByRole('region', { name: /^Timesheets not submitted/ });
    expect(within(group).getAllByRole('listitem')).toHaveLength(5);
    await userEvent.click(within(group).getByRole('button', { name: 'Show all 7' }));
    expect(within(group).getAllByRole('listitem')).toHaveLength(7);
    expect(within(group).getByRole('button', { name: 'Show fewer' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('says so plainly when nothing is open, and names a project manager\'s scope', async () => {
    open({ status: 200, body: { ...WEEK, scope: 'projects', total: 0, sections: WEEK.sections.map((s) => ({ ...s, items: [] })) } });
    const panel = await screen.findByRole('region', { name: 'This week' });
    expect(await within(panel).findByText('Nothing is late, waiting or overbooked this week.')).toBeInTheDocument();
    expect(within(panel).getByText('Week of 9 Nov · nothing open on your projects')).toBeInTheDocument();
  });

  it('shows an error with Retry when the week cannot be loaded, without hiding the rest of the overview', async () => {
    open({ status: 500, body: { error: { code: 'INTERNAL', message: 'Something went wrong on our side.' } } });
    const panel = await screen.findByRole('region', { name: 'This week' });
    expect(await within(panel).findByText('This week could not be loaded.')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(await screen.findByRole('region', { name: 'Key figures' })).toBeInTheDocument();
  });

  it('is hidden when the server refuses it, and never shows money or sample data', async () => {
    open({ status: 403, body: { error: { code: 'FORBIDDEN_CAPABILITY', message: 'You need budgets.hours.view for this.', details: [], capability: 'budgets.hours.view' } } });
    await screen.findByRole('region', { name: 'Key figures' });
    await vi.waitFor(() => expect(fetchMock.mock.calls.map(([u]) => String(u))).toContain('/api/v1/overview/week'));
    await vi.waitFor(() => expect(screen.queryByRole('region', { name: 'This week' })).toBeNull());
    expect(screen.queryByText(/Asha|PRJ-01|INV-DEMO/)).toBeNull();
  });
});

describe('toWeek', () => {
  it('maps every list to its marker and word, and follows only the app\'s own screens', () => {
    const w = toWeek({ ...WEEK, sections: [
      ...WEEK.sections,
      { key: 'something_new', title: 'Something new', items: [item('x', 'Odd', 'Odd', 'https://evil.example/firm/x'), item('y', 'Proto', 'Proto', '//evil.example/firm'), item('z', 'Fine', 'Fine', '/me/time')] },
    ] });
    expect(w.groups.map((g) => [g.key, g.status, g.label])).toEqual([
      ['phases_overdue', 'Overdue', 'Late'], ['phases_ending', 'Planned', 'Ending soon'], ['tasks_overdue', 'Overdue', 'Overdue'],
      ['approvals_waiting', 'Pending (approval)', 'Waiting for you'], ['missing_timesheets', 'Not submitted', 'Not submitted'],
      ['over_capacity', 'Overallocated', 'Over capacity'], ['projects_on_hold', 'On hold', 'On hold'], ['something_new', 'Planned', 'Something new'],
    ]);
    expect(w.groups[7].items.map((i) => i.to)).toEqual([undefined, undefined, '/me/time']);
    expect(w.groups[6].items[0].to).toBeUndefined();
    expect(w).toMatchObject({ asOf: '2026-11-09', weekFrom: '2026-11-09', scope: 'firm', total: 12 });
  });
});
