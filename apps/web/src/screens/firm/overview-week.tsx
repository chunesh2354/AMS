import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiFailure } from '../../api/live';
import { getLiveWeek, type LiveWeekGroup } from '../../api/live/week';
import { useResource } from '../../api/useResource';
import { ErrorState } from '../../ui/ErrorState';
import { Skeleton } from '../../ui/Skeleton';
import { StatusChip } from '../../ui/StatusChip';
import './overview-week.css';

/** Rows a list shows before "Show all". */
export const WEEK_ROWS = 5;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayMonth = (iso: string) => { const [, m, d] = iso.split('-').map(Number); return `${d} ${MONTHS[m - 1]}`; };

function WeekGroup({ group }: { group: LiveWeekGroup }) {
  const [all, setAll] = useState(false);
  const headId = `ov-week-${group.key}`;
  const shown = all ? group.items : group.items.slice(0, WEEK_ROWS);
  return (
    <section className="ov-week__group" aria-labelledby={headId}>
      <h3 id={headId} className="ov-week__title">
        <span>{group.title}</span>
        <span className="ov-week__count t-numeric">{group.items.length}</span>
      </h3>
      <ul className="ov-week__list">
        {shown.map((i) => {
          const titleId = `ov-week-item-${i.id}`;
          return (
            <li key={i.id} className="ov-week__item">
              <StatusChip dot status={group.status} label={group.label} />
              <span className="ov-week__text">
                {i.to
                  ? <Link id={titleId} to={i.to} className="ov-week__name">{i.title}</Link>
                  : <span id={titleId} className="ov-week__name">{i.title}</span>}
                <span className="t-body-sm ink-2">{i.detail}</span>
              </span>
            </li>
          );
        })}
      </ul>
      {group.items.length > WEEK_ROWS && (
        <button type="button" className="ov-link ov-week__more" aria-expanded={all} onClick={() => setAll((v) => !v)}>
          {all ? 'Show fewer' : `Show all ${group.items.length}`}
        </button>
      )}
    </section>
  );
}

/**
 * "This week" at the top of the live studio Overview (GET /overview/week): late and ending phases, overdue tasks,
 * approvals waiting for the viewer, last week's missing timesheets, people booked over capacity and long holds, each
 * row linking to the screen that deals with it. Hidden when the viewer may not read it (the Overview says why).
 */
export function ThisWeekPanel({ viewerId }: { viewerId: string }) {
  const [denied, setDenied] = useState(false);
  const { state, data, retry } = useResource(
    () => getLiveWeek().catch((e: unknown) => { if (e instanceof ApiFailure && e.status === 403) setDenied(true); throw e; }),
    [viewerId],
  );
  if (denied) return null;
  const ready = state === 'ready' && data ? data : null;
  const groups = ready ? ready.groups.filter((g) => g.items.length > 0) : [];
  return (
    <section className="ov-section ov-week" aria-labelledby="ov-week-h">
      <header className="ov-section__head">
        <h2 id="ov-week-h" className="t-h2">This week</h2>
        {ready && (
          <span className="t-body-sm ink-2 t-numeric">
            Week of {dayMonth(ready.weekFrom)} · {ready.total === 0 ? 'nothing open' : `${ready.total} open`}{ready.scope === 'projects' ? ' on your projects' : ''}
          </span>
        )}
      </header>
      {state === 'error' || state === 'denied'
        ? <ErrorState message="This week could not be loaded." onRetry={retry} />
        : !ready && state !== 'empty'
          ? <Skeleton kind="table" rows={3} />
          : groups.length === 0
            ? <p className="ov-week__clear t-body ink-2">Nothing is late, waiting or overbooked this week.</p>
            : <div className="ov-week__groups">{groups.map((g) => <WeekGroup key={g.key} group={g} />)}</div>}
    </section>
  );
}
