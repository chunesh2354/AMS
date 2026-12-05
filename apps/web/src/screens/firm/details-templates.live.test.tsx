import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ToastProvider } from '../../ui/Toast';
import { areaError, changedPatch, detailsFormOf, gstinError, pinError, stateOfGstin, wizardDetails, emptyDetailsForm, type ProjectDetails } from '../../api/live/details';
import { splitFeeByPercent } from '../../api/live/templates';
import { ProjectDetailsPanel } from './project/project-details';
import { TemplatesSettings } from './templates-settings';
import { CreateProjectSheet } from './create-project-sheet';

// Project details on the Overview, Settings > Templates and the wizard's use of both, against a mocked API.
vi.mock('../../api/live', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../api/live')>()), isLive: true }));

type Handler = (url: string, init: RequestInit) => { status: number; body: unknown } | undefined;
let handler: Handler;
const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const r = handler(String(input), init) ?? { status: 404, body: { error: { code: 'NOT_FOUND', message: 'Not found' } } };
  return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } });
});
const list = (data: unknown[], extra: object = {}) => ({ status: 200, body: { data, page: 1, page_size: 200, total: data.length, complete: true, missing_count: 0, ...extra } });
const bodyOf = (init: RequestInit) => JSON.parse(String(init.body ?? '{}'));
const calls = (method: string, path: string) => fetchMock.mock.calls.filter(([u, i]) => String(u).endsWith(path) && ((i as RequestInit | undefined)?.method ?? 'GET') === method);

beforeEach(() => { vi.stubGlobal('fetch', fetchMock); fetchMock.mockClear(); });
afterEach(() => vi.unstubAllGlobals());

const DETAILS: ProjectDetails = {
  code: 'PRJ-01', site_address: null, city: null, pin_code: null, built_up_area: null, built_up_area_unit: null,
  client_contact_name: null, client_contact_phone: null, client_contact_email: null,
  client: { id: 'c-lake', name: 'Lakeview Trust', gstin: null, state: null }, permissions: { edit: true },
};

describe('details helpers', () => {
  it('checks GSTIN length, state code and shape, and PIN codes', () => {
    expect(gstinError('')).toBeUndefined();
    expect(gstinError('29abcde1234f1z5')).toBeUndefined();
    expect(gstinError('29ABCDE1234F1Z')).toMatch(/15 characters/);
    expect(gstinError('40ABCDE1234F1Z5')).toMatch(/40 is not one/);
    expect(gstinError('29ABCDE1234F1X5')).toMatch(/PAN/);
    expect(stateOfGstin('27ABCDE1234F1Z5')).toBe('Maharashtra');
    expect(pinError('560 008')).toBeUndefined();
    expect(pinError('060008')).toMatch(/6 digits/);
    expect(areaError('9999999999.99')).toBeUndefined();
    expect(areaError('99999999999')).toBe('At most 9,999,999,999.99');
  });
  it('sends only changed fields, and the wizard only what is filled in', () => {
    const f = { ...detailsFormOf(DETAILS), city: 'Bengaluru', area: '1200', unit: 'sq m' as const };
    expect(changedPatch(DETAILS, f)).toEqual({ city: 'Bengaluru', built_up_area: 1200, built_up_area_unit: 'sq m' });
    expect(wizardDetails(emptyDetailsForm())).toBeUndefined();
    expect(wizardDetails({ ...emptyDetailsForm(), gstin: '29abcde1234f1z5' })).toEqual({ client_gstin: '29ABCDE1234F1Z5' });
  });
  it('splits a fee by template percents in whole rupees, the remainder on the last phase', () => {
    expect(splitFeeByPercent(1000000, ['10', '45.5', '44.5'])).toEqual([100000, 455000, 445000]);
    expect(splitFeeByPercent(1000, ['33.33', '33.33', '33.34'])).toEqual([333, 333, 334]);
    expect(splitFeeByPercent(1000, ['50', null])).toBeNull();
  });
});

function renderPanel() {
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={['/firm/projects/PRJ-01']}>
        <Routes><Route path="/firm/projects/:id" element={<ProjectDetailsPanel code="PRJ-01" />} /></Routes>
      </MemoryRouter>
    </ToastProvider>,
  );
}

describe('Project details panel (live)', () => {
  it('shows what is not set, and no Edit button without permission', async () => {
    handler = (url) => (url.endsWith('/projects/PRJ-01/details') ? { status: 200, body: { ...DETAILS, permissions: { edit: false } } } : undefined);
    renderPanel();
    const panel = await screen.findByRole('region', { name: 'Project details' });
    await within(panel).findByText('Lakeview Trust');
    expect(within(panel).getAllByText('Not set').length).toBeGreaterThanOrEqual(5);
    expect(within(panel).queryByRole('button', { name: 'Edit details' })).toBeNull();
  });

  it('edits the details: a GSTIN fills in the state, a bad PIN blocks the save, and only changed fields are sent', async () => {
    let stored = { ...DETAILS };
    handler = (url, init) => {
      if (!url.endsWith('/projects/PRJ-01/details')) return undefined;
      if (init.method === 'PUT') {
        const b = bodyOf(init);
        stored = {
          ...stored, city: b.city ?? stored.city, pin_code: b.pin_code ?? stored.pin_code,
          built_up_area: b.built_up_area != null ? Number(b.built_up_area).toFixed(2) : stored.built_up_area, built_up_area_unit: b.built_up_area_unit ?? stored.built_up_area_unit,
          client: { ...stored.client, gstin: b.client_gstin ?? stored.client.gstin, state: b.client_state ?? stored.client.state },
        };
        return { status: 200, body: stored };
      }
      return { status: 200, body: stored };
    };
    renderPanel();
    const panel = await screen.findByRole('region', { name: 'Project details' });
    await userEvent.click(await within(panel).findByRole('button', { name: 'Edit details' }));
    const sheet = await screen.findByRole('dialog', { name: 'Edit project details' });
    await userEvent.type(within(sheet).getByLabelText('City'), 'Bengaluru');
    await userEvent.type(within(sheet).getByLabelText('PIN code'), '06000');
    await userEvent.type(within(sheet).getByLabelText('Built-up area'), '4200.5');
    await userEvent.type(within(sheet).getByLabelText('GSTIN'), '29abcde1234f1z5');
    expect(within(sheet).getByRole('combobox', { name: 'State' })).toHaveTextContent('Karnataka');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save details' }));
    expect(within(sheet).getByText('A PIN code is 6 digits and does not start with 0')).toBeInTheDocument();
    expect(calls('PUT', '/projects/PRJ-01/details')).toHaveLength(0);

    await userEvent.clear(within(sheet).getByLabelText('PIN code'));
    await userEvent.type(within(sheet).getByLabelText('PIN code'), '560008');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save details' }));
    expect(await screen.findByText('Project details saved.')).toBeInTheDocument();
    expect(bodyOf(calls('PUT', '/projects/PRJ-01/details')[0]![1] as RequestInit)).toEqual({
      city: 'Bengaluru', pin_code: '560008', built_up_area: 4200.5, built_up_area_unit: 'sq ft', client_gstin: '29ABCDE1234F1Z5', client_state: 'Karnataka',
    });
    const after = await screen.findByRole('region', { name: 'Project details' });
    expect(await within(after).findByText('29ABCDE1234F1Z5')).toBeInTheDocument();
    expect(within(after).getByText('Bengaluru 560008')).toBeInTheDocument();
    expect(within(after).getByText('4,200.5 sq ft')).toBeInTheDocument();
  });

  it('a GSTIN pasted with spaces fits: the spaces are dropped as it goes in', async () => {
    handler = (url) => (url.endsWith('/projects/PRJ-01/details') ? { status: 200, body: DETAILS } : undefined);
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
    const sheet = await screen.findByRole('dialog', { name: 'Edit project details' });
    await userEvent.click(within(sheet).getByLabelText('GSTIN'));
    await userEvent.paste('29 ABCDE 1234F1Z5');
    expect(within(sheet).getByLabelText('GSTIN')).toHaveValue('29ABCDE1234F1Z5');
    expect(within(sheet).getByRole('combobox', { name: 'State' })).toHaveTextContent('Karnataka');
  });

  it('without permission to change the client, its GSTIN and state are shown, not edited', async () => {
    const d = { ...DETAILS, client: { ...DETAILS.client, gstin: '29ABCDE1234F1Z5', state: 'Karnataka' }, permissions: { edit: true, edit_client: false } };
    handler = (url) => (url.endsWith('/projects/PRJ-01/details') ? { status: 200, body: d } : undefined);
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
    const sheet = await screen.findByRole('dialog', { name: 'Edit project details' });
    expect(within(sheet).queryByLabelText('GSTIN')).toBeNull();
    expect(within(sheet).queryByRole('combobox', { name: 'State' })).toBeNull();
    expect(within(sheet).getByText('29ABCDE1234F1Z5')).toBeInTheDocument();
    expect(within(sheet).getByText(/needs permission to create projects/)).toBeInTheDocument();
  });

  it('flags a GSTIN from another state than the one chosen', async () => {
    handler = (url) => (url.endsWith('/projects/PRJ-01/details') ? { status: 200, body: { ...DETAILS, client: { ...DETAILS.client, state: 'Kerala' } } } : undefined);
    renderPanel();
    await userEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
    const sheet = await screen.findByRole('dialog', { name: 'Edit project details' });
    await userEvent.type(within(sheet).getByLabelText('GSTIN'), '29ABCDE1234F1Z5');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save details' }));
    expect(within(sheet).getByText('This GSTIN is registered in Karnataka')).toBeInTheDocument();
    expect(calls('PUT', '/projects/PRJ-01/details')).toHaveLength(0);
  });
});

const tpl = (id: string, name: string, phases: [string, string, string | null][], extra: object = {}) => ({
  id, name, billing_method: 'fixed_percent', position: 0, archived: false,
  phases: phases.map(([code, n, pct], i) => ({ id: `${id}-${i}`, position: i, code, name: n, default_fee_pct: pct })), ...extra,
});
const TEMPLATES = [
  tpl('t-res', 'Residential, 6 phases', [['CD', 'Concept design', null], ['SD', 'Schematic design', null]]),
  tpl('t-ref', 'Refit, 4 phases', [['CD', 'Concept design', null], ['SS', 'Site supervision', null]]),
  tpl('t-old', 'Old commercial', [['CD', 'Concept design', null]], { archived: true }),
];

function renderTemplates() {
  render(<ToastProvider><TemplatesSettings /></ToastProvider>);
}

describe('Settings, Templates (live)', () => {
  it('lists templates in order with the archived ones apart', async () => {
    handler = (url) => (url.includes('/phase-templates') ? list(TEMPLATES, { can_manage: true }) : undefined);
    renderTemplates();
    const table = await screen.findByRole('region', { name: 'Phase templates' });
    expect(within(table).getByText('Residential, 6 phases')).toBeInTheDocument();
    expect(within(table).queryByText('Old commercial')).toBeNull();
    const archived = screen.getByRole('region', { name: 'Archived templates' });
    expect(within(archived).getByText('Old commercial')).toBeInTheDocument();
    expect(fetchMock.mock.calls[0]![0]).toContain('include_archived=true');
  });

  it('refuses a viewer without firm.settings.manage', async () => {
    handler = () => ({ status: 403, body: { error: { code: 'FORBIDDEN_CAPABILITY', message: 'You need firm.settings.manage for this.' } } });
    renderTemplates();
    expect(await screen.findByText(/change firm settings/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New template' })).toBeNull();
  });

  it('reorders, archives and restores through the API', async () => {
    handler = (url, init) => {
      if (url.endsWith('/phase-templates/order')) return { status: 200, body: { ids: bodyOf(init).ids } };
      if (url.includes('/phase-templates/') && init.method === 'PUT') return { status: 200, body: { ...TEMPLATES[0], audit_event_id: 'e' } };
      if (url.includes('/phase-templates')) return list(TEMPLATES, { can_manage: true });
      return undefined;
    };
    renderTemplates();
    await screen.findByRole('region', { name: 'Phase templates' });
    expect(screen.getByRole('button', { name: 'Move Residential, 6 phases up' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Move Residential, 6 phases down' }));
    expect(await screen.findByText('Residential, 6 phases moved down.')).toBeInTheDocument();
    expect(bodyOf(calls('PUT', '/phase-templates/order')[0]![1] as RequestInit)).toEqual({ ids: ['t-ref', 't-res'] });

    await userEvent.click(await screen.findByRole('button', { name: 'Archive Refit, 4 phases' }));
    expect(await screen.findByText('Refit, 4 phases archived. New projects no longer offer it.')).toBeInTheDocument();
    expect(bodyOf(calls('PUT', '/phase-templates/t-ref')[0]![1] as RequestInit)).toEqual({ archived: true });
    await userEvent.click(await screen.findByRole('button', { name: 'Restore Old commercial' }));
    expect(bodyOf(calls('PUT', '/phase-templates/t-old')[0]![1] as RequestInit)).toEqual({ archived: false });
  });

  it('creates a template with phases in order and fee percents that must add up to 100', async () => {
    handler = (url, init) => {
      if (url.endsWith('/phase-templates') && init.method === 'POST') return { status: 200, body: { ...tpl('t-new', bodyOf(init).name, []), audit_event_id: 'e' } };
      if (url.includes('/phase-templates')) return list(TEMPLATES, { can_manage: true });
      return undefined;
    };
    renderTemplates();
    await userEvent.click(await screen.findByRole('button', { name: 'New template' }));
    const sheet = await screen.findByRole('dialog', { name: 'New template' });
    await userEvent.type(within(sheet).getByLabelText('Template name'), 'Interior fit-out');
    const first = within(sheet).getByRole('group', { name: 'Phase 1' });
    await userEvent.type(within(first).getByLabelText('Code'), 'EX');
    await userEvent.type(within(first).getByLabelText('Phase name'), 'Execution');
    await userEvent.type(within(first).getByLabelText('Fee %'), '60');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Add phase' }));
    const second = within(sheet).getByRole('group', { name: 'Phase 2' });
    await userEvent.type(within(second).getByLabelText('Code'), 'BR');
    await userEvent.type(within(second).getByLabelText('Phase name'), 'Brief');
    await userEvent.type(within(second).getByLabelText('Fee %'), '30');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Create template' }));
    expect(within(sheet).getByText('The fee percents add up to 90%, not 100%')).toBeInTheDocument();
    expect(calls('POST', '/phase-templates')).toHaveLength(0);

    await userEvent.clear(within(second).getByLabelText('Fee %'));
    await userEvent.type(within(second).getByLabelText('Fee %'), '40');
    // Brief comes first.
    await userEvent.click(within(sheet).getByRole('button', { name: 'Move Brief up' }));
    await userEvent.click(within(sheet).getByRole('button', { name: 'Create template' }));
    expect(await screen.findByText('Interior fit-out created.')).toBeInTheDocument();
    expect(bodyOf(calls('POST', '/phase-templates')[0]![1] as RequestInit)).toEqual({
      name: 'Interior fit-out', billing_method: 'fixed_percent',
      phases: [{ code: 'BR', name: 'Brief', default_fee_pct: 40 }, { code: 'EX', name: 'Execution', default_fee_pct: 60 }],
    });
  });

  it('shows a duplicate name from the server on the name field', async () => {
    handler = (url, init) => {
      if (url.endsWith('/phase-templates') && init.method === 'POST') return { status: 409, body: { error: { code: 'DUPLICATE_NAME', message: 'A template called Refit, 4 phases already exists.' } } };
      if (url.includes('/phase-templates')) return list(TEMPLATES, { can_manage: true });
      return undefined;
    };
    renderTemplates();
    await userEvent.click(await screen.findByRole('button', { name: 'New template' }));
    const sheet = await screen.findByRole('dialog', { name: 'New template' });
    await userEvent.type(within(sheet).getByLabelText('Template name'), 'Refit, 4 phases');
    const first = within(sheet).getByRole('group', { name: 'Phase 1' });
    await userEvent.type(within(first).getByLabelText('Code'), 'CD');
    await userEvent.type(within(first).getByLabelText('Phase name'), 'Concept');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Create template' }));
    expect(await within(sheet).findByText('A template called Refit, 4 phases already exists.')).toBeInTheDocument();
  });
});

describe('Create project wizard with studio templates and details (live)', () => {
  const PEOPLE = [
    { id: 'u-asha', ref_code: 'P01', name: 'Asha Rao', job_title: 'Principal', manager_id: null, employment_state: 'Active', login_state: 'Enabled', sets: ['principal'], can_be_pm: true, can_be_principal: true },
    { id: 'u-vikram', ref_code: 'P02', name: 'Vikram Nair', job_title: 'Project architect', manager_id: 'u-asha', employment_state: 'Active', login_state: 'Enabled', sets: ['pm'], can_be_pm: true, can_be_principal: false },
  ];
  const STUDIO = [tpl('t-int', 'Interior fit-out', [['BR', 'Brief', '40.00'], ['EX', 'Execution', '60.00']])];
  const pick = async (sheet: HTMLElement, label: string, option: string, type?: string) => {
    const box = within(sheet).getByRole('combobox', { name: label });
    await userEvent.click(box);
    if (type) await userEvent.type(box, type);
    await userEvent.click(await screen.findByRole('option', { name: new RegExp(option) }));
  };

  it('offers the studio templates, splits the fee by their percents, and sends the optional details', async () => {
    handler = (url, init) => {
      if (url.endsWith('/phase-templates')) return list(STUDIO, { can_manage: false });
      if (url.endsWith('/clients') && (init.method ?? 'GET') === 'GET') return list([{ id: 'c-lake', name: 'Lakeview Trust' }]);
      if (url.endsWith('/project-candidates')) return list(PEOPLE);
      if (url.endsWith('/projects') && init.method === 'POST') return { status: 200, body: { id: 'p', code: 'PRJ-09', principal_id: null, audit_event_id: 'e' } };
      return undefined;
    };
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/firm/projects']}>
          <Routes>
            <Route path="/firm/projects" element={<CreateProjectSheet open onClose={() => {}} people={[]} />} />
            <Route path="/firm/projects/:code" element={<h1>Opened</h1>} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );
    const sheet = await screen.findByRole('dialog', { name: 'Create project' });
    await userEvent.type(within(sheet).getByLabelText('Project code'), 'PRJ-09');
    await userEvent.type(within(sheet).getByLabelText('Name'), 'Indiranagar Office');
    await pick(sheet, 'Client', 'Lakeview Trust');
    await pick(sheet, 'Project manager', 'Vikram Nair', 'Vik');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Add site and client details' }));
    await userEvent.type(within(sheet).getByLabelText('City'), 'Bengaluru');
    await userEvent.type(within(sheet).getByLabelText('GSTIN'), '29ABCDE1234F1Z');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save and continue' }));
    // A GSTIN one character short keeps the wizard on the first step.
    expect(within(sheet).getByText('A GSTIN is 15 characters')).toBeInTheDocument();
    await userEvent.type(within(sheet).getByLabelText('GSTIN'), '5');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save and continue' }));

    await pick(sheet, 'Phase template', 'Interior fit-out');
    await userEvent.type(within(sheet).getByLabelText('Contracted fee'), '1000000');
    expect(within(sheet).getByLabelText('Brief fee')).toHaveValue('4,00,000');
    expect(within(sheet).getByLabelText('Execution fee')).toHaveValue('6,00,000');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save and continue' }));
    await userEvent.click(within(sheet).getByRole('button', { name: 'Create project' }));
    expect(await screen.findByRole('heading', { name: 'Opened' })).toBeInTheDocument();
    const body = bodyOf(calls('POST', '/projects')[0]![1] as RequestInit);
    expect(body.phases).toEqual([{ code: 'BR', name: 'Brief', fee: 400000 }, { code: 'EX', name: 'Execution', fee: 600000 }]);
    expect(body.details).toEqual({ city: 'Bengaluru', client_gstin: '29ABCDE1234F1Z5', client_state: 'Karnataka' });
  });

  const renderWizard = () => render(
    <ToastProvider>
      <MemoryRouter initialEntries={['/firm/projects']}>
        <Routes>
          <Route path="/firm/projects" element={<CreateProjectSheet open onClose={() => {}} people={[]} />} />
          <Route path="/firm/projects/:code" element={<h1>Opened</h1>} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
  );

  it('shows an existing client’s stored GSTIN and state, and sends them only when changed', async () => {
    handler = (url, init) => {
      if (url.endsWith('/phase-templates')) return list(STUDIO, { can_manage: false });
      if (url.endsWith('/clients') && (init.method ?? 'GET') === 'GET') return list([{ id: 'c-lake', name: 'Lakeview Trust', gstin: '29ABCDE1234F1Z5', state: 'Karnataka' }]);
      if (url.endsWith('/project-candidates')) return list(PEOPLE);
      if (url.endsWith('/projects') && init.method === 'POST') return { status: 200, body: { id: 'p', code: 'PRJ-09', principal_id: null, audit_event_id: 'e' } };
      return undefined;
    };
    renderWizard();
    const sheet = await screen.findByRole('dialog', { name: 'Create project' });
    await userEvent.type(within(sheet).getByLabelText('Project code'), 'PRJ-09');
    await userEvent.type(within(sheet).getByLabelText('Name'), 'Indiranagar Office');
    await pick(sheet, 'Client', 'Lakeview Trust');
    await pick(sheet, 'Project manager', 'Vikram Nair', 'Vik');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Add site and client details' }));
    expect(within(sheet).getByLabelText('GSTIN')).toHaveValue('29ABCDE1234F1Z5');
    expect(within(sheet).getByRole('combobox', { name: 'State' })).toHaveTextContent('Karnataka');
    expect(within(sheet).getByText(/stored GSTIN and state are shown/)).toBeInTheDocument();
    await userEvent.type(within(sheet).getByLabelText('City'), 'Bengaluru');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save and continue' }));
    await pick(sheet, 'Phase template', 'Interior fit-out');
    await userEvent.type(within(sheet).getByLabelText('Contracted fee'), '1000000');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save and continue' }));
    await userEvent.click(within(sheet).getByRole('button', { name: 'Create project' }));
    expect(await screen.findByRole('heading', { name: 'Opened' })).toBeInTheDocument();
    expect(bodyOf(calls('POST', '/projects')[0]![1] as RequestInit).details).toEqual({ city: 'Bengaluru' });
  });

  it('a studio with no templates in use still creates a project, with one phase named in the wizard', async () => {
    handler = (url, init) => {
      if (url.endsWith('/phase-templates')) return list([], { can_manage: false });
      if (url.endsWith('/clients') && (init.method ?? 'GET') === 'GET') return list([{ id: 'c-lake', name: 'Lakeview Trust' }]);
      if (url.endsWith('/project-candidates')) return list(PEOPLE);
      if (url.endsWith('/projects') && init.method === 'POST') return { status: 200, body: { id: 'p', code: 'PRJ-10', principal_id: null, audit_event_id: 'e' } };
      return undefined;
    };
    renderWizard();
    const sheet = await screen.findByRole('dialog', { name: 'Create project' });
    await userEvent.type(within(sheet).getByLabelText('Project code'), 'PRJ-10');
    await userEvent.type(within(sheet).getByLabelText('Name'), 'Koramangala Flat');
    await pick(sheet, 'Client', 'Lakeview Trust');
    await pick(sheet, 'Project manager', 'Vikram Nair', 'Vik');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save and continue' }));
    expect(within(sheet).queryByRole('combobox', { name: 'Phase template' })).toBeNull();
    await userEvent.type(within(sheet).getByLabelText('Contracted fee'), '500000');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save and continue' }));
    expect(within(sheet).getByText('Name the first phase')).toBeInTheDocument();
    await userEvent.type(within(sheet).getByLabelText('First phase'), 'Interior design');
    await userEvent.click(within(sheet).getByRole('button', { name: 'Save and continue' }));
    await userEvent.click(within(sheet).getByRole('button', { name: 'Create project' }));
    expect(await screen.findByRole('heading', { name: 'Opened' })).toBeInTheDocument();
    expect(bodyOf(calls('POST', '/projects')[0]![1] as RequestInit).phases).toEqual([{ code: 'ID', name: 'Interior design', fee: 500000 }]);
  });
});
