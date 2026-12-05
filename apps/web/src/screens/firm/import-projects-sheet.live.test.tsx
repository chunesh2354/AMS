import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { SessionProvider } from '../../app/session';
import { ToastProvider } from '../../ui/Toast';
import { IMPORT_COLUMNS } from '../../api/live/moving-in';
import { ImportProjectsSheet } from './import-projects-sheet';
import { ProjectsScreen } from './projects';

// Live mode, moving in: Import projects from a CSV file, dry run first, then one commit.
vi.mock('../../api/live', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../api/live')>()), isLive: true }));

type Reply = { status: number; body: unknown };
let replies: { dry: Reply; commit: Reply };
let sent: { url: string; type: string | null; body: string }[] = [];
let me: unknown;
const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input);
  let r: Reply = { status: 404, body: { error: { code: 'NOT_FOUND', message: 'Not found' } } };
  if (url.endsWith('/me')) r = { status: 200, body: me };
  else if (url.includes('/imports/projects')) {
    sent.push({ url, type: new Headers(init.headers).get('Content-Type'), body: String(init.body) });
    r = url.includes('dry_run=true') ? replies.dry : replies.commit;
  } else if (url.endsWith('/projects') || url.endsWith('/people')) r = { status: 200, body: { data: [], page: 1, page_size: 50, total: 0, complete: true, missing_count: 0 } };
  return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'Content-Type': 'application/json' } });
});
const principal = {
  person: { id: 'u-p', ref_code: 'Q01', name: 'Mira Shah', work_email: 'm@firm.test', job_title: 'Principal', manager_id: null },
  firm: { id: 'f', trading_name: 'Test Studio', legal_name: 'x', currency: 'INR', timezone: 'Asia/Kolkata', accounting_adapter: 'mock' },
  permission_sets: ['principal'], capabilities: { 'projects.plan': 'firm', 'projects.create': 'firm' }, led_projects: [], member_projects: [],
};
const staff = { ...principal, permission_sets: ['staff'], capabilities: { 'projects.plan': 'own' } };
const m = (amount: string) => ({ amount, currency: 'INR' });
const PROJECTS = [
  { row: 2, code: 'IMP-01', name: 'Koramangala Villa', client: 'Mehta Family Trust', client_new: true, pm: { id: 'u2', name: 'Vikram Nair' }, billing_method: 'fixed_percent', contracted_fee: m('600000.00'), phases: 2, opening_hours: '190.50', opening_billed: m('250000.00'), opening_as_of: '2026-10-31' },
  { row: 4, code: 'IMP-02', name: 'Indiranagar Cafe', client: 'Lakeview Trust', client_new: false, pm: { id: 'u3', name: 'Meera Iyer' }, billing_method: 'hourly', contracted_fee: null, phases: 1, opening_hours: '12.00', opening_billed: m('18000.00'), opening_as_of: null },
];
const CLEAN = { dry_run: true, valid: true, errors: [], rows: 3, ignored_columns: [], projects: PROJECTS, new_clients: ['Mehta Family Trust'] };
const BAD = {
  dry_run: true, valid: false, rows: 3, ignored_columns: ['notes'], projects: PROJECTS, new_clients: [],
  errors: [{ row: 3, field: 'pm_email', message: 'No active person in this studio has the email nobody@x.in.' }, { row: 4, field: 'phase_fee', message: 'Phase fees apply to a fixed fee only. Leave phase_fee blank.' }],
};
const csv = (name = 'running.csv') => new File([`${IMPORT_COLUMNS.join(',')}\nIMP-01,Koramangala Villa`], name, { type: 'text/csv' });

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock); fetchMock.mockClear(); sent = []; me = principal;
  replies = { dry: { status: 200, body: CLEAN }, commit: { status: 200, body: { ...CLEAN, dry_run: false, created: [{ id: 'a', code: 'IMP-01' }, { id: 'b', code: 'IMP-02' }], clients_created: 1 } } };
});
afterEach(() => vi.unstubAllGlobals());

function openSheet(onImported = vi.fn(), onClose = vi.fn()) {
  render(<SessionProvider><ToastProvider><ImportProjectsSheet open onClose={onClose} onImported={onImported} /></ToastProvider></SessionProvider>);
  return { onImported, onClose };
}

describe('Import projects sheet, live', () => {
  it('offers the template with every column, and Import stays off until a clean check', async () => {
    openSheet();
    const sheet = await screen.findByRole('dialog', { name: 'Import projects' });
    const link = within(sheet).getByRole('link', { name: 'Download template' });
    expect(link).toHaveAttribute('download', 'practice-projects-template.csv');
    expect(decodeURIComponent(link.getAttribute('href')!.split(',').slice(1).join(','))).toBe(`${IMPORT_COLUMNS.join(',')}\r\n`);
    expect(within(sheet).getByRole('button', { name: 'Import' })).toBeDisabled();
  });

  it('checks the uploaded file as text/csv with a dry run and lists the projects it would create', async () => {
    openSheet();
    const sheet = await screen.findByRole('dialog', { name: 'Import projects' });
    await userEvent.upload(within(sheet).getByLabelText(/CSV file/), csv());
    expect(await within(sheet).findByText('Ready to import 2 projects from 3 rows')).toBeInTheDocument();
    expect(within(sheet).getByText('1 new client will be created: Mehta Family Trust.')).toBeInTheDocument();
    expect(sent).toEqual([{ url: '/api/v1/imports/projects?dry_run=true', type: 'text/csv', body: `${IMPORT_COLUMNS.join(',')}\nIMP-01,Koramangala Villa` }]);
    const table = within(sheet).getByRole('region', { name: 'Projects to import' });
    expect(table).toHaveTextContent('Koramangala Villa');
    expect(table).toHaveTextContent('New client');
    expect(table).toHaveTextContent('₹2,50,000');
    expect(table).toHaveTextContent('31 Oct 2026');
    expect(within(sheet).getByRole('button', { name: 'Import 2 projects' })).toBeEnabled();
  });

  it('shows every problem by row and column, and nothing can be imported', async () => {
    replies.dry = { status: 200, body: BAD };
    openSheet();
    const sheet = await screen.findByRole('dialog', { name: 'Import projects' });
    await userEvent.upload(within(sheet).getByLabelText(/CSV file/), csv());
    expect(await within(sheet).findByText('2 problems to fix')).toBeInTheDocument();
    const table = within(sheet).getByRole('region', { name: 'Problems in the file' });
    expect(table).toHaveTextContent('pm_email');
    expect(table).toHaveTextContent('No active person in this studio has the email nobody@x.in.');
    expect(table).toHaveTextContent('Phase fees apply to a fixed fee only.');
    expect(within(sheet).getByText('notes')).toBeInTheDocument();
    expect(within(sheet).queryByRole('region', { name: 'Projects to import' })).toBeNull();
    expect(within(sheet).getByRole('button', { name: 'Import' })).toBeDisabled();
  });

  it('refuses a file that is not CSV or is over 1 MB without sending it', async () => {
    openSheet();
    const sheet = await screen.findByRole('dialog', { name: 'Import projects' });
    const input = within(sheet).getByLabelText(/CSV file/);
    const big = new File(['x'.repeat(1024 * 1024 + 1)], 'big.csv', { type: 'text/csv' });
    await userEvent.upload(input, big);
    expect(await within(sheet).findByText('That file is over 1 MB. Split it into smaller files.')).toBeInTheDocument();
    expect(sent).toEqual([]);
  });

  it('commits the same file, then tells the studio what was imported', async () => {
    const { onImported, onClose } = openSheet();
    const sheet = await screen.findByRole('dialog', { name: 'Import projects' });
    await userEvent.upload(within(sheet).getByLabelText(/CSV file/), csv());
    await userEvent.click(await within(sheet).findByRole('button', { name: 'Import 2 projects' }));
    await waitFor(() => expect(onImported).toHaveBeenCalled());
    expect(onClose).toHaveBeenCalled();
    expect(sent.map((s) => s.url)).toEqual(['/api/v1/imports/projects?dry_run=true', '/api/v1/imports/projects']);
    expect(sent[1]!.body).toBe(sent[0]!.body);
    expect(await screen.findByText('Imported 2 projects and 1 new client.')).toBeInTheDocument();
  });

  it('a commit refused with row problems shows them and keeps the sheet open', async () => {
    replies.commit = { status: 422, body: { error: { code: 'IMPORT_INVALID', message: 'The file has 1 problem. Nothing was imported.', details: [{ row: 2, field: 'project_code', message: 'Project IMP-01 already exists in this studio.' }] } } };
    const { onClose } = openSheet();
    const sheet = await screen.findByRole('dialog', { name: 'Import projects' });
    await userEvent.upload(within(sheet).getByLabelText(/CSV file/), csv());
    await userEvent.click(await within(sheet).findByRole('button', { name: 'Import 2 projects' }));
    expect(await within(sheet).findByText('The file has 1 problem. Nothing was imported.')).toBeInTheDocument();
    expect(within(sheet).getByRole('region', { name: 'Problems in the file' })).toHaveTextContent('Project IMP-01 already exists in this studio.');
    expect(onClose).not.toHaveBeenCalled();
    expect(within(sheet).getByRole('button', { name: 'Import' })).toBeDisabled();
  });
});

describe('Projects screen, live: Import projects', () => {
  const screenAt = () => render(
    <SessionProvider><ToastProvider><MemoryRouter initialEntries={['/firm/projects']}>
      <Routes><Route path="/firm/projects" element={<ProjectsScreen />} /></Routes>
    </MemoryRouter></ToastProvider></SessionProvider>,
  );
  it('is offered to someone who can create projects and opens the sheet', async () => {
    screenAt();
    await userEvent.click(await screen.findByRole('button', { name: 'Import projects' }));
    expect(await screen.findByRole('dialog', { name: 'Import projects' })).toBeInTheDocument();
  });
  it('is not offered to staff', async () => {
    me = staff;
    screenAt();
    await screen.findByRole('heading', { name: 'Projects' });
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/me'))).toBe(true));
    expect(screen.queryByRole('button', { name: 'Import projects' })).toBeNull();
  });
});
