import type pg from 'pg';
import { weekStart } from '@ams/domain';
import { audit } from '../../audit/audit';
import { loadActor } from '../../auth/actor';
import { withFirm } from '../../db/pool';
import type { MailMessage, MailTransport } from '../../mail';
import { localDate } from '../time/time.routes';
import { readsWeek, shortDate, weekDigest, type WeekDigest } from './week';

/**
 * The weekly digest email (npm run digest:send): the same "This week" lists as GET /overview/week, built for each
 * principal and each project manager of every active studio and sent through the mail transport. Recipients are
 * active people with an activated login who hold the principal set or manage a project that is not archived, and who
 * may read the week view (budgets.hours.view firm-wide or scoped); each gets exactly their own scope, as on screen.
 * An empty digest is not sent. A digest_delivery row per person, week and transport stops a re-run from mailing
 * anyone twice (pass force to send again). No money is ever in it.
 */

export type DigestOptions = {
  /** Treat this date as today in every studio (YYYY-MM-DD); default each studio's own today. */
  asOf?: string;
  /** Only these firms. */
  firmIds?: string[];
  /** Send even if this week's digest was already sent through this transport. */
  force?: boolean;
  /** Build every message but send and record nothing. */
  dryRun?: boolean;
  /** Absolute base for links, e.g. https://practice.example.in (AMS_APP_URL). Without it the email names screens without links. */
  appUrl?: string | null;
};
type Who = { firm_id: string; firm: string; person_id: string; name: string; to: string };
export type DigestRun = {
  transport: MailTransport['name'];
  dry_run: boolean;
  firms: number;
  sent: (Who & { items: number; message_id: string; week_start: string })[];
  previews: (Who & { message: MailMessage })[];
  skipped: (Who & { reason: string })[];
  failed: (Who & { error: string })[];
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const weekday = (iso: string) => { const [y, m, d] = iso.split('-').map(Number); return DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]; };

/** An absolute http(s) base without a trailing slash, or null. */
export function appBase(v: string | null | undefined): string | null {
  if (!v) return null;
  try {
    const u = new URL(v.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch { return null; }
}

/** The email for one viewer's week: a short subject, a plain-text body and the same in simple HTML. */
export function renderDigest(d: WeekDigest, opts: { firm: string; name: string; to: string; appUrl?: string | null }): MailMessage {
  const base = appBase(opts.appUrl);
  const url = (link: string | null) => (base && link ? `${base}${link}` : null);
  const first = opts.name.split(' ')[0] || opts.name;
  const sections = d.sections.filter((s) => s.items.length);
  const things = d.total === 1 ? 'one thing' : `${d.total} things`;
  const subject = `This week at ${opts.firm}: ${things} to look at`;
  const scope = d.scope === 'firm' ? 'across the studio' : 'on the projects you lead';
  const intro = `${things[0].toUpperCase()}${things.slice(1)} for the week of ${shortDate(d.week.from)} ${scope} (as of ${weekday(d.as_of)} ${shortDate(d.as_of)}).`;
  const overview = url('/firm/overview');
  const footer = 'You receive this because you are a principal or manage projects in Practice. Amounts are never included.';

  const text = [
    `Hello ${first},`, '', intro, '',
    ...sections.flatMap((s) => [
      `${s.title} (${s.items.length})`,
      ...s.items.flatMap((i) => [`- ${i.title}: ${i.detail}`, ...(url(i.link) ? [`  ${url(i.link)}`] : [])]),
      '',
    ]),
    ...(overview ? [`Open the Overview: ${overview}`, ''] : []),
    footer,
  ].join('\n');

  const font = "font-family: Jost, 'Helvetica Neue', Arial, sans-serif; color: #111111;";
  const html = [
    `<!doctype html><html><body style="margin:0; padding:24px; background:#ffffff; ${font}">`,
    `<p style="margin:0 0 8px;">Hello ${esc(first)},</p>`,
    `<p style="margin:0 0 24px;">${esc(intro)}</p>`,
    ...sections.map((s) => [
      `<h2 style="margin:24px 0 8px; font-size:16px; font-weight:500; border-top:1px solid #111111; padding-top:8px;">${esc(s.title)} (${s.items.length})</h2>`,
      '<ul style="margin:0; padding:0; list-style:none;">',
      ...s.items.map((i) => {
        const href = url(i.link);
        const title = href ? `<a href="${esc(href)}" style="color:#111111;">${esc(i.title)}</a>` : esc(i.title);
        return `<li style="padding:8px 0; border-bottom:1px solid #e5e5e5;"><div style="font-weight:500;">${title}</div><div style="color:#555555; font-size:14px;">${esc(i.detail)}</div></li>`;
      }),
      '</ul>',
    ].join('')),
    overview ? `<p style="margin:24px 0 0;"><a href="${esc(overview)}" style="color:#111111;">Open the Overview</a></p>` : '',
    `<p style="margin:24px 0 0; color:#555555; font-size:12px;">${esc(footer)}</p>`,
    '</body></html>',
  ].join('\n');

  return { to: opts.to, subject, text, html };
}

/** Principals and project managers who may get a digest in the current firm (the caller set it with withFirm). */
async function recipients(tx: pg.PoolClient) {
  return (await tx.query(
    `select pe.id, pe.name, pe.work_email from person pe
     where pe.employment_state = 'Active' and pe.login_state = 'Enabled' and pe.password_hash is not null
       and (exists (select 1 from permission_grant g join permission_set s on s.id = g.permission_set_id where g.person_id = pe.id and s.key = 'principal')
         or exists (select 1 from project p where p.pm_id = pe.id and p.status <> 'Archived')
         or exists (select 1 from project_membership m join project p on p.id = m.project_id where m.person_id = pe.id and m.project_role = 'pm' and p.status <> 'Archived'))
     order by pe.ref_code`,
  )).rows as { id: string; name: string; work_email: string }[];
}

/** Builds and sends this week's digests. Each recipient runs in its own transaction, so one failure stops no one else. */
export async function sendWeeklyDigests(pool: pg.Pool, transport: MailTransport, opts: DigestOptions = {}): Promise<DigestRun> {
  const run: DigestRun = { transport: transport.name, dry_run: !!opts.dryRun, firms: 0, sent: [], previews: [], skipped: [], failed: [] };
  const firms = (await pool.query('select id, trading_name, timezone from digest_firms()')).rows as { id: string; trading_name: string; timezone: string }[];
  for (const firm of firms.filter((f) => !opts.firmIds || opts.firmIds.includes(f.id))) {
    run.firms += 1;
    const tz = firm.timezone || 'Asia/Kolkata';
    const today = opts.asOf ?? localDate(tz);
    const week = weekStart(today);
    const people = await withFirm(pool, firm.id, recipients);
    for (const p of people) {
      const who: Who = { firm_id: firm.id, firm: firm.trading_name, person_id: p.id, name: p.name, to: p.work_email };
      try {
        await withFirm(pool, firm.id, async (tx) => {
          const actor = await loadActor(tx, p.id, firm.id, '');
          if (!readsWeek(actor)) { run.skipped.push({ ...who, reason: 'may not read the week view' }); return; }
          if (!opts.force && !opts.dryRun && (await tx.query(
            'select 1 from digest_delivery where person_id = $1 and week_start = $2 and transport = $3', [p.id, week, transport.name],
          )).rowCount) { run.skipped.push({ ...who, reason: 'already sent this week' }); return; }
          const digest = await weekDigest(tx, actor, today, tz);
          if (digest.total === 0) { run.skipped.push({ ...who, reason: 'nothing to report' }); return; }
          const message = renderDigest(digest, { firm: firm.trading_name, name: p.name, to: p.work_email, appUrl: opts.appUrl });
          if (opts.dryRun) { run.previews.push({ ...who, message }); return; }
          // Claim this week's slot before the network call. A second run that overlaps this one (a cron retry, a run
          // by hand) waits on the unique index until this transaction ends, then finds the claim and skips; if this
          // send fails, the claim rolls back with it and the next run tries again.
          const row = (await tx.query(
            `insert into digest_delivery (firm_id, person_id, week_start, transport, message_id, item_count, created_by)
             values ($1,$2,$3,$4,null,$5,null) on conflict (firm_id, person_id, week_start, transport) do nothing returning id`,
            [firm.id, p.id, week, transport.name, digest.total],
          )).rows[0] as { id: string } | undefined;
          if (!row && !opts.force) { run.skipped.push({ ...who, reason: 'already sent this week' }); return; }
          const sent = await transport.send(message);
          if (row) await tx.query('update digest_delivery set message_id = $2 where id = $1', [row.id, sent.id.slice(0, 200) || null]);
          await audit(tx, null, firm.id, {
            recordType: 'digest_delivery', recordId: row?.id ?? null, action: 'send',
            next: { person_id: p.id, week_start: week, transport: transport.name, items: digest.total, resend: !row, message_id: sent.id.slice(0, 200) },
          });
          run.sent.push({ ...who, items: digest.total, message_id: sent.id, week_start: week });
        });
      } catch (e) {
        run.failed.push({ ...who, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
  return run;
}
