import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { SessionProvider } from '../../../app/session';
import { ToastProvider } from '../../../ui/Toast';
import { ProjectPhasesScreen } from './phases';

// Live mode, moving in: opening hours and billed per phase and the project's as-of date, in the Phases edit sheet.
vi.mock('../../../api/live', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../../api/live')>()), isLive: true }));

type Reply = { status: number; body: unknown } | undefined;
const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const r = api(String(input), init) ?? { status: 404, body: { error: { code: 'NOT_FOUND', message: 'Not found' } } };
  return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } });
});
const m = (amount: string) => ({ amount, currency: 'INR' });
const list = (data: unknown[]) => ({ status: 200, body: { data, page: 1, page_size: 50, total: data.length, complete: true, missing_count: 0 } });
const ME = {
  person: { id: 'u-pm', ref_code: 'Q02', name: 'Nila Varma', work_email: 'nila@firm.test', job_title: 'Project lead', manager_id: null },
  firm: { id: 'f', trading_name: 'Test Studio', legal_name: 'x', currency: 'INR', timezone: 'Asia/Kolkata', accounting_adapter: 'mock' },
  permission_sets: ['pm'], capabilities: { 'projects.plan': 'scoped' }, led_projects: ['prj-uuid'], member_projects: ['prj-uuid'],
};
const PHASE = (over: Record<string, unknown>) => ({
  id: 'ph-a', code: 'BR', name: 'Brief and survey', start_date: '2026-08-03', end_date: '2026-10-30', owner: null,
  budget_hours: '110.00', actual_hours: '52.00', etc_hours: '30.00', forecast_hours: '82.00', delivery_progress_pct: 60, fee: m('200000.00'), status: 'In progress',
  opening_hours: '40.00', opening_billed: m('30000.00'), ...over,
});
const PROJECT = (perms: Record<string, boolean>, opening: unknown) => ({
  id: 'prj-uuid', code: 'LV-77', name: 'Harbour Pavilion', client: 'Port Trust', client_id: 'c1', status: 'Active', hold_reason: null, contract: 'Fixed fee',
  pm: { id: 'u-pm', ref_code: 'Q02', name: 'Nila Varma' },
  hours: { budget: '110.00', actual: '52.00', forecast: '82.00' }, delivery_progress_pct: 30,
  entitlement: { restricted: true }, contribution: { restricted: true },
  phases: [PHASE({}), PHASE({ id: 'ph-b', code: 'MS', name: 'Massing studies', opening_hours: '0.00', opening_billed: m('0.00'), actual_hours: '0.00' })],
  permissions: { edit_phases: true, change_status: true, archive: false, ...perms },
  opening,
});

let project = PROJECT({}, { as_of: '2026-10-31', editable: true });
let writes: { url: string; body: unknown }[] = [];
let refuse: { status: number; body: unknown } | null = null;
function api(url: string, init: RequestInit): Reply {
  if (url.endsWith('/me')) return { status: 200, body: ME };
  if (url.endsWith('/projects/LV-77/members')) return list([]);
  if (url.endsWith('/projects/LV-77') && (init.method ?? 'GET') === 'GET') return { status: 200, body: project };
  if (init.method === 'PUT') {
    writes.push({ url, body: JSON.parse(String(init.body)) });
    if (url.endsWith('/opening') && refuse) return refuse;
    return { status: 200, body: { ok: true, audit_event_id: 'a' } };
  }
  return undefined;
}

beforeEach(() => { vi.stubGlobal('fetch', fetchMock); fetchMock.mockClear(); project = PROJECT({}, { as_of: '2026-10-31', editable: true }); writes = []; refuse = null; });
afterEach(() => vi.unstubAllGlobals());

function open() {
  render(
    <SessionProvider>
      <ToastProvider>
        <MemoryRouter initialEntries={['/firm/projects/LV-77/phases']}>
          <Routes><Route path="/firm/projects/:id/phases" element={<ProjectPhasesScreen />} /></Routes>
        </MemoryRouter>
      </ToastProvider>
    </SessionProvider>,
  );
}
async function action(phase: string, item: string, dialog: string) {
  await userEvent.click(await screen.findByRole('button', { name: `Actions for ${phase}` }));
  await userEvent.click(await screen.findByRole('menuitem', { name: item }));
  return screen.findByRole('dialog', { name: dialog });
}

describe('opening balances on the Phases tab, live', () => {
  it('says what the actuals and billing already include from before Practice', async () => {
    open();
    expect(await screen.findByText('Includes 40 h of actual hours and ₹30,000 billed from before Practice, as of 31 October 2026.')).toBeInTheDocument();
  });

  it('shows the opening fields with the stored values and sends only what changed to PUT /phases/:id/opening', async () => {
    open();
    const sheet = await action('Brief and survey', 'Edit', 'Edit phase');
    const hours = within(sheet).getByLabelText('Opening hours (h)');
    expect(hours).toHaveValue('40');
    expect(within(sheet).getByLabelText('Opening billed')).toHaveValue('30,000');
    await userEvent.clear(hours); await userEvent.type(hours, '64.5');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save phase' }));
    await waitFor(() => expect(writes).toEqual([{ url: '/api/v1/phases/ph-a/opening', body: { opening_hours: 64.5 } }]));
    expect(await screen.findByText('Brief and survey opening balances saved.')).toBeInTheDocument();
  });

  it('sends billed and a cleared as-of date, after the phase fields', async () => {
    open();
    const sheet = await action('Brief and survey', 'Edit', 'Edit phase');
    const billed = within(sheet).getByLabelText('Opening billed');
    await userEvent.clear(billed); await userEvent.type(billed, '45000');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Clear date' }));
    const name = within(sheet).getByLabelText('Name');
    await userEvent.clear(name); await userEvent.type(name, 'Brief');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save phase' }));
    await waitFor(() => expect(writes).toEqual([
      { url: '/api/v1/phases/ph-a', body: { name: 'Brief' } },
      { url: '/api/v1/phases/ph-a/opening', body: { opening_billed: 45000, as_of: null } },
    ]));
  });

  it('refuses bad opening hours before sending, and shows the server’s refusal', async () => {
    open();
    const sheet = await action('Brief and survey', 'Edit', 'Edit phase');
    const hours = within(sheet).getByLabelText('Opening hours (h)');
    await userEvent.clear(hours); await userEvent.type(hours, '-3');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save phase' }));
    expect(await within(sheet).findByText('Enter hours from 0 to 99999.99')).toBeInTheDocument();
    expect(writes).toEqual([]);
    await userEvent.clear(hours); await userEvent.type(hours, '10');
    refuse = { status: 400, body: { error: { code: 'VALIDATION', message: 'Opening billed is more than the Brief and survey fee of 200000.00.', details: [{ field: 'opening_billed', code: 'over_fee' }] } } };
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save phase' }));
    expect(await within(sheet).findByText('Opening billed is more than the Brief and survey fee of 200000.00.')).toBeInTheDocument();
  });

  it('a viewer who may set opening balances but not edit phases gets just those', async () => {
    project = PROJECT({ edit_phases: false }, { as_of: null, editable: true });
    open();
    const sheet = await action('Massing studies', 'Opening balances', 'Opening balances');
    expect(within(sheet).queryByLabelText('Name')).toBeNull();
    expect(within(sheet).queryByLabelText('ETC (h)')).toBeNull();
    await userEvent.type(within(sheet).getByLabelText('Opening hours (h)'), '12');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save balances' }));
    await waitFor(() => expect(writes).toEqual([{ url: '/api/v1/phases/ph-b/opening', body: { opening_hours: 12 } }]));
  });

  it('offers nothing to a viewer who may not set them, and no fields when the server does not say', async () => {
    project = PROJECT({ edit_phases: false }, { as_of: null, editable: false });
    open();
    await screen.findByRole('rowheader', { name: 'Brief and survey' });
    expect(screen.queryByRole('button', { name: 'Actions for Brief and survey' })).toBeNull();
  });

  it('an older server without opening data: the Edit sheet has no opening fields', async () => {
    project = PROJECT({}, undefined);
    open();
    const sheet = await action('Brief and survey', 'Edit', 'Edit phase');
    expect(within(sheet).queryByLabelText('Opening hours (h)')).toBeNull();
  });
});
