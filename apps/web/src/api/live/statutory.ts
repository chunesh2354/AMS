/**
 * Live client for statutory approvals (API migration 018): a project's submissions to the authorities (BBMP building
 * plan sanction, fire NOC, heritage committee...). Anyone who can see the project reads them; planners of the project
 * (projects.plan) create, edit and move them. Status moves go through their own endpoint and are kept as a trail.
 */
import { apiFetch, type ListResponse } from '../live';
import type { Status } from '../../ui/status-colors';
import { todayIn } from './time';

export const SUBMISSION_STATUSES = ['Preparing', 'Submitted', 'Query raised', 'Approved', 'Rejected', 'Withdrawn'] as const;
export type SubmissionStatus = (typeof SUBMISSION_STATUSES)[number];
export const SUBMISSION_KINDS = ['Building plan sanction', 'NOC', 'Occupancy certificate', 'Other'] as const;
export type SubmissionKind = (typeof SUBMISSION_KINDS)[number];
/** Suggested authorities. Any other name can be typed. */
export const COMMON_AUTHORITIES = ['BBMP', 'BDA', 'Fire', 'Heritage committee', 'Pollution board', 'Airport authority'] as const;

type Ref = { id: string; ref_code?: string; name: string };
export type LiveSubmission = {
  id: string;
  project: { id: string; code: string; name: string };
  phase: { id: string; code: string; name: string } | null;
  authority: string;
  kind: SubmissionKind;
  /** "BBMP building plan sanction". */
  label: string;
  reference_no: string | null;
  submitted_on: string | null;
  expected_by: string | null;
  decided_on: string | null;
  status: SubmissionStatus;
  notes: string | null;
  owner: Ref | null;
  open: boolean;
  /** Still open and past its expected date, in the studio's time zone. */
  overdue: boolean;
  days_overdue: number;
  waiting_tasks: number;
  /** Where a planner can move it next; empty for everyone else. */
  next_statuses: SubmissionStatus[];
  can_edit: boolean;
};
export type SubmissionHistoryItem = { id: string; from: SubmissionStatus | null; to: SubmissionStatus | null; on: string | null; note: string | null; by: string | null; at: string };
export type LiveSubmissionDetail = LiveSubmission & {
  history: SubmissionHistoryItem[];
  tasks: { id: string; title: string; status: string; assignee: { id: string; name: string } | null }[];
};
export type SubmissionList = { submissions: LiveSubmission[]; canEdit: boolean; today: string; openCount: number; overdueCount: number };

export type SubmissionInput = {
  authority?: string;
  kind?: SubmissionKind;
  phase_id?: string | null;
  reference_no?: string | null;
  submitted_on?: string | null;
  expected_by?: string | null;
  decided_on?: string | null;
  notes?: string | null;
  owner_id?: string | null;
  /** On create only: a submission already under way can start further along. */
  status?: SubmissionStatus;
};

const base = (code: string) => `/projects/${encodeURIComponent(code)}/submissions`;
const one = (code: string, id: string) => `${base(code)}/${encodeURIComponent(id)}`;

/** GET /projects/:code/submissions (open first). `open` lists only Preparing, Submitted and Query raised. */
export async function listSubmissions(code: string, opts: { open?: boolean } = {}): Promise<SubmissionList> {
  const r = await apiFetch<ListResponse<LiveSubmission> & { can_edit: boolean; today: string; open_count: number; overdue_count: number }>(
    `${base(code)}${opts.open ? '?status=open' : ''}`,
  );
  return { submissions: r.data, canEdit: !!r.can_edit, today: r.today, openCount: r.open_count, overdueCount: r.overdue_count };
}
export const getSubmission = (code: string, id: string) => apiFetch<LiveSubmissionDetail>(one(code, id));
export const createSubmission = (code: string, body: SubmissionInput) => apiFetch<LiveSubmissionDetail>(base(code), { method: 'POST', body });
export const updateSubmission = (code: string, id: string, body: SubmissionInput) => apiFetch<LiveSubmissionDetail>(one(code, id), { method: 'PUT', body });
/**
 * PUT .../status: `on` is the date it happened (default today); a note goes on the trail. expected_by, when sent, is the
 * new expected date with the move (without it, an expected date before a new submission date is cleared).
 */
export const moveSubmission = (code: string, id: string, body: { status: SubmissionStatus; on?: string | null; note?: string; expected_by?: string | null }) =>
  apiFetch<LiveSubmissionDetail>(`${one(code, id)}/status`, { method: 'PUT', body });

// ---------- Pure helpers the screens share (and the tests check) ----------

/**
 * The design system's status words, labelled with the submission's own: Preparing reads as Draft's outlined marker,
 * Query raised and Rejected as problems (the redline), Withdrawn as closed (grey).
 */
export function submissionChip(s: SubmissionStatus): { status: Status; label: string } {
  switch (s) {
    case 'Preparing': return { status: 'Draft', label: s };
    case 'Submitted': return { status: 'Submitted', label: s };
    case 'Query raised': return { status: 'Returned', label: s };
    case 'Approved': return { status: 'Approved', label: s };
    case 'Rejected': return { status: 'Rejected', label: s };
    default: return { status: 'Cancelled', label: s };
  }
}

/** What the date a status move asks for means, or null when it asks for none. */
export function moveDateLabel(to: SubmissionStatus, from: SubmissionStatus): string | null {
  if (to === 'Approved' || to === 'Rejected') return 'Decision date';
  if (to === 'Submitted' && (from === 'Preparing' || from === 'Rejected' || from === 'Withdrawn')) return 'Submitted on';
  return null;
}

/** The studio's calendar date of a timestamp (the trail's "on" line), never the UTC date of the ISO string. */
export const studioDateOf = (at: string, timeZone?: string) => todayIn(timeZone, new Date(at));

/** "Overdue by 3 days", "Overdue by 1 day". */
export const overdueText = (days: number) => `Overdue by ${days} ${days === 1 ? 'day' : 'days'}`;
