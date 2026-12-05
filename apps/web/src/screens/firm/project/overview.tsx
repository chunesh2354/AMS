import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { getProject, getProjectAttention, personName, type Phase } from '../../../api';
import { isLive } from '../../../api/live';
import { getProjectTab, isForbidden, nameOf, type ProjectTabView } from '../../../api/live/project-tabs';
import { useResource } from '../../../api/useResource';
import { useSession } from '../../../app/session';
import { todayIn } from '../../../api/live/time';
import { WorkspaceColumns } from '../../../layouts/WorkspaceColumns';
import { AttentionList } from '../../../ui/AttentionList';
import { Avatar } from '../../../ui/Avatar';
import { BudgetBar } from '../../../ui/BudgetBar';
import { DataTable, type Column } from '../../../ui/DataTable';
import { EntitlementBar } from '../../../ui/EntitlementBar';
import { GanttStrip } from '../../../ui/GanttStrip';
import { KpiTile } from '../../../ui/KpiTile';
import { ListStateBlock } from '../../../ui/ListState';
import { Skeleton } from '../../../ui/Skeleton';
import { formatGrouped, formatINR, formatPercent } from '../../../ui/format';
import { TODAY } from '../../../mock/studio-meridian';
import { GoTo } from '../../shared/go-to';
import { ProjectDetailsPanel } from './project-details';
import { OpenSubmissionsPanel } from './statutory';

export function ProjectOverviewScreen() {
  return isLive ? <LiveProjectOverview /> : <MockProjectOverview />;
}

function MockProjectOverview() {
  const { id = '' } = useParams();
  const { viewer } = useSession();
  const { state, data: p, retry } = useResource(() => getProject(id, viewer), [id, viewer.id]);
  const attention = useResource(() => getProjectAttention(id, viewer), [id, viewer.id]);
  if (state === 'error' || state === 'denied' || state === 'empty') {
    return <ListStateBlock state={state} label="This project" onRetry={retry} capability="view this project" empty={{ message: 'This project has no data yet.', action: <GoTo to="/firm/projects">See all projects</GoTo> }} />;
  }
  if (!p || state === 'loading') {
    return <div className="grid-12">{Array.from({ length: 4 }, (_, i) => <div key={i} className="span-3"><Skeleton kind="card" /></div>)}</div>;
  }
  const columns: Column<Phase>[] = [
    { key: 'name', header: 'Phase', value: (x) => x.name },
    { key: 'owner', header: 'Owner', type: 'person', value: (x) => personName(x.ownerId), hiddenByDefault: true },
    { key: 'budget', header: 'Budget (h)', type: 'number', value: (x) => x.budget, total: (r) => r.reduce((s, x) => s + x.budget, 0) },
    { key: 'actual', header: 'Actual (h)', type: 'number', value: (x) => x.actual, total: (r) => r.reduce((s, x) => s + x.actual, 0) },
    { key: 'forecast', header: 'Forecast (h)', type: 'number', value: (x) => x.actual + x.etc, total: (r) => r.reduce((s, x) => s + x.actual + x.etc, 0) },
    {
      key: 'variance', header: 'Over / under (h)', type: 'number', value: (x) => x.actual + x.etc - x.budget,
      render: (x) => { const v = x.actual + x.etc - x.budget; return <span className={v > 0 ? 'err-cell' : v < 0 ? 'ink-2' : undefined} title="Forecast minus budget. Positive is over budget.">{v > 0 ? `+${v}` : v < 0 ? `−${-v}` : v}</span>; },
    },
    { key: 'status', header: 'Status', type: 'status', value: (x) => x.status },
  ];
  return (
    <>
      <div className="grid-12">
        <div className="span-3">
          <KpiTile label="Hours" value={formatGrouped(p.hours.actual)} unit={`/ ${formatGrouped(p.hours.budget)} h`}>
            <BudgetBar mini baseline={p.hours.budget} actual={p.hours.actual} forecast={p.hours.forecast} />
          </KpiTile>
        </div>
        <div className="span-2"><KpiTile label="Delivery" value={formatPercent(p.delivery)} /></div>
        <div className="span-2"><KpiTile label="Open tasks" value={p.openTasks} delta={p.blockedTasks ? { text: `${p.blockedTasks} blocked` } : undefined} /></div>
        <div className="span-2"><KpiTile label="Conflicts" value={p.conflicts} /></div>
        <div className="span-3">
          <KpiTile
            label="Contribution"
            restricted={p.contribution.restricted}
            value={p.contribution.restricted ? undefined : formatINR(p.contribution.value)}
            delta={{ text: 'Management estimate' }}
          />
        </div>
        <div className="span-12">
          <section className="card glass" aria-labelledby="entitlement">
            <h2 id="entitlement" className="t-label ink-2">Entitlement</h2>
            {!p.entitlement.restricted && <EntitlementBar {...p.entitlement.value} />}
          </section>
        </div>
      </div>
      <GanttStrip today={TODAY} phases={p.phases} />
      <WorkspaceColumns
        main={<DataTable label="Phases" columns={columns} rows={p.phases} rowKey={(x) => x.id} density="dense" columnPicker />}
        side={<AttentionList items={attention.data ?? []} state={attention.state} onRetry={attention.retry} emptyMessage="Nothing needs attention on this project." capability="view this project" />}
      />
    </>
  );
}

/** The studio's date, not the browser's UTC date (they differ from 00:00 to 05:30 in India). */
const todayIso = (timeZone?: string) => todayIn(timeZone);

/**
 * Live mode: GET /projects/:code. Tasks, conflicts and the attention list have no endpoint yet,
 * so those tiles and that column are left out rather than filled with sample numbers.
 */
function LiveProjectOverview() {
  const { id = '' } = useParams();
  const zone = useSession().viewer.firm?.timezone;
  const [denied, setDenied] = useState(false);
  const { state, data: p, retry } = useResource<ProjectTabView | null>(
    () => getProjectTab(id).catch((e: unknown) => { if (isForbidden(e)) setDenied(true); throw e; }),
    [id],
  );
  const shown = denied ? 'denied' : state === 'ready' && !p ? 'empty' : state;
  if (shown === 'error' || shown === 'denied' || shown === 'empty') {
    return <ListStateBlock state={shown} label="This project" onRetry={retry} capability="view this project" empty={{ message: 'No project has that code.', action: <GoTo to="/firm/projects">See all projects</GoTo> }} />;
  }
  if (!p || shown === 'loading') {
    return <div className="grid-12">{Array.from({ length: 3 }, (_, i) => <div key={i} className="span-4"><Skeleton kind="card" /></div>)}</div>;
  }
  const n = (v: number) => (Number.isFinite(v) ? v : 0);
  /** A live phase with no hours budget (the server sends null). */
  const noBudget = (x: Phase) => p.phases.find((y) => y.id === x.id)?.budgetHours === null;
  const columns: Column<Phase>[] = [
    { key: 'name', header: 'Phase', value: (x) => x.name },
    {
      // No owner reads as text, never an avatar of the word (as on the Phases tab).
      key: 'owner', header: 'Owner', type: 'person', value: (x) => (x.ownerId ? nameOf(p.people, x.ownerId) : 'No owner'), hiddenByDefault: true,
      render: (x) => (x.ownerId
        ? <span className="dt__person"><Avatar name={nameOf(p.people, x.ownerId)} size={20} />{nameOf(p.people, x.ownerId)}</span>
        : <span className="ink-2">No owner</span>),
    },
    {
      key: 'budget', header: 'Budget (h)', type: 'number', value: (x) => x.budget, total: (r) => r.reduce((s, x) => s + n(x.budget), 0),
      render: (x) => (noBudget(x) ? <span className="ink-2">Not set</span> : formatGrouped(x.budget)),
    },
    { key: 'actual', header: 'Actual (h)', type: 'number', value: (x) => x.actual, total: (r) => r.reduce((s, x) => s + n(x.actual), 0) },
    { key: 'forecast', header: 'Forecast (h)', type: 'number', value: (x) => x.actual + x.etc, total: (r) => r.reduce((s, x) => s + n(x.actual) + n(x.etc), 0) },
    {
      key: 'variance', header: 'Over / under (h)', type: 'number', value: (x) => x.actual + x.etc - x.budget,
      render: (x) => {
        // A phase with no hours budget is not over it.
        if (noBudget(x)) return <span className="ink-2">No budget</span>;
        const v = x.actual + x.etc - x.budget;
        return <span className={v > 0 ? 'err-cell' : v < 0 ? 'ink-2' : undefined} title="Forecast minus budget. Positive is over budget.">{v > 0 ? `+${v}` : v < 0 ? `−${-v}` : v}</span>;
      },
    },
    { key: 'status', header: 'Status', type: 'status', value: (x) => x.status },
  ];
  const dated = p.phases.filter((x) => x.start && x.end);
  const missing = p.live.contributionMissing;
  return (
    <>
      <div className="grid-12">
        <div className="span-4">
          <KpiTile label="Hours" value={formatGrouped(p.hours.actual)} unit={`/ ${formatGrouped(p.hours.budget)} h`}>
            <BudgetBar mini baseline={p.hours.budget} actual={p.hours.actual} forecast={p.hours.forecast} />
          </KpiTile>
        </div>
        <div className="span-4"><KpiTile label="Delivery" value={formatPercent(p.delivery)} /></div>
        <div className="span-4">
          <KpiTile
            label="Contribution"
            restricted={p.contribution.restricted}
            value={p.contribution.restricted ? undefined : formatINR(p.contribution.value)}
            complete={missing.length === 0}
            missing={missing}
            delta={{ text: 'Management estimate' }}
          />
        </div>
        <div className="span-12">
          <section className="card glass" aria-labelledby="entitlement">
            <h2 id="entitlement" className="t-label ink-2">Entitlement</h2>
            {!p.entitlement.restricted && <EntitlementBar {...p.entitlement.value} />}
          </section>
        </div>
      </div>
      {dated.length > 0 && <GanttStrip today={todayIso(zone)} phases={dated} />}
      <DataTable label="Phases" columns={columns} rows={p.phases} rowKey={(x) => x.id} density="dense" columnPicker />
      <ProjectDetailsPanel code={p.code} />
      <OpenSubmissionsPanel code={p.code} />
    </>
  );
}
