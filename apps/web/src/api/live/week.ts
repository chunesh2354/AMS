import { apiFetch } from '../live';
import type { Status } from '../../ui/status-colors';

/** Shape of GET /overview/week (apps/api/src/modules/overview/week.ts). No money is ever in it. */
export type ApiWeekKey = 'phases_overdue' | 'phases_ending' | 'tasks_overdue' | 'approvals_waiting' | 'missing_timesheets' | 'over_capacity' | 'projects_on_hold';
export type ApiWeekItem = {
  id: string; title: string; detail: string; link: string | null; date: string | null; days: number | null;
  project?: { id: string; code: string; name: string } | null;
  person?: { id: string; ref_code: string; name: string } | null;
};
export type ApiWeek = {
  as_of: string; timezone: string; scope: 'firm' | 'projects';
  week: { from: string; to: string }; last_week: { from: string; to: string }; next_week: { from: string; to: string };
  sections: { key: ApiWeekKey | string; title: string; items: ApiWeekItem[] }[];
  total: number;
};

export type LiveWeekItem = { id: string; title: string; detail: string; to?: string };
export type LiveWeekGroup = { key: string; title: string; status: Status; label: string; items: LiveWeekItem[] };
export type LiveWeek = { asOf: string; weekFrom: string; scope: 'firm' | 'projects'; total: number; groups: LiveWeekGroup[] };

/**
 * Each list's square marker and its word. Only real problems (late work, over capacity) take the redline; things that
 * are simply coming up or waiting keep the outlined marker.
 */
export const WEEK_KIND: Record<ApiWeekKey, { status: Status; label: string }> = {
  phases_overdue: { status: 'Overdue', label: 'Late' },
  phases_ending: { status: 'Planned', label: 'Ending soon' },
  tasks_overdue: { status: 'Overdue', label: 'Overdue' },
  approvals_waiting: { status: 'Pending (approval)', label: 'Waiting for you' },
  missing_timesheets: { status: 'Not submitted', label: 'Not submitted' },
  over_capacity: { status: 'Overallocated', label: 'Over capacity' },
  projects_on_hold: { status: 'On hold', label: 'On hold' },
};

/** Only the app's own screens are followed; anything else shows as text without a link. */
const internal = (link: string | null | undefined) => (link && /^\/(firm|me)\/[^\s]*$/.test(link) && !link.startsWith('//') ? link : undefined);

export function toWeek(r: ApiWeek): LiveWeek {
  return {
    asOf: r.as_of,
    weekFrom: r.week.from,
    scope: r.scope,
    total: r.total,
    groups: r.sections.map((s) => {
      const kind = WEEK_KIND[s.key as ApiWeekKey] ?? { status: 'Planned' as Status, label: s.title };
      return {
        key: s.key, title: s.title, status: kind.status, label: kind.label,
        items: s.items.map((i) => ({ id: i.id, title: i.title, detail: i.detail, to: internal(i.link) })),
      };
    }),
  };
}

export async function getLiveWeek(): Promise<LiveWeek> {
  return toWeek(await apiFetch<ApiWeek>('/overview/week'));
}
