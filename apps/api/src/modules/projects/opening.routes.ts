import { fromPaise, toPaise } from '@ams/domain';
import { ApiError, conflict, notFound } from '../../http/errors';
import { audit } from '../../audit/audit';
import { assertProjectVisible, can } from '../../auth/authorize';
import { hours, money } from '../../http/responses';
import { isoDate, moneyAmount, uuidParam } from '../../http/validation';
import type { Actor } from '../../auth/actor';
import type { Tx } from '../../db/pool';
import type { Api } from '../../http/api';
import { firmClock } from '../schedule/plan';
import { phasesOf, phaseView } from './projects.routes';

/**
 * Moving in: a project that was already running brings its history as opening balances (migration 016).
 *  - phase.opening_actual_hours  hours spent before Practice. Counted as actual hours everywhere actuals are worked out.
 *  - phase.opening_billed        fees invoiced before Practice (rupees). Counted as already invoiced wherever entitlement,
 *                                remaining fee, NTE room or the fixed-fee claim is worked out.
 *  - project.opening_as_of       the date the balances were taken, one per project.
 * Who: projects.create, or the project's PM. Never on an archived project (409, as other phase edits).
 */

const bad = (field: string, code: string, message: string) => new ApiError(400, 'VALIDATION', message, [{ field, code }]);
export const OPENING_HOURS_MAX = 99_999.99;
const FIXED = ['fixed_percent', 'fixed_milestone'];

/** Opening hours: a number (or numeric string) from 0 to 99999.99, at most two decimals. */
export function openingHours(v: unknown, field: string): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw bad(field, 'number', 'Opening hours must be a number.');
  if (n < 0 || n > OPENING_HOURS_MAX) throw bad(field, 'range', `Opening hours must be from 0 to ${OPENING_HOURS_MAX} h.`);
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) throw bad(field, 'precision', 'Opening hours can have at most two decimals.');
  return n;
}

/** May this person set the project's opening balances? projects.create (firm) or the project's PM. */
export const mayEditOpening = (actor: Actor, project: { id: string; pm_id: string }) => can(actor, 'projects.create') || project.pm_id === actor.id;

/** The phase's fee on its fixed fee, or null when the phase is not on a fixed fee (then opening billed has no ceiling). */
export async function fixedPhaseFee(tx: Tx, phaseId: string): Promise<number | null> {
  const r = (await tx.query(
    `select a.amount from phase_fee_allocation a join fee_component c on c.id = a.fee_component_id
     where a.phase_id = $1 and c.billing_method = any($2::text[]) order by c.created_at limit 1`, [phaseId, FIXED],
  )).rows[0];
  return r ? toPaise(r.amount) : null;
}

const overFee = (message: string) => new ApiError(400, 'VALIDATION', message, [{ field: 'opening_billed', code: 'over_fee' }]);

/**
 * Opening billed on a phase, against what each of its fees already holds (the same rules as the CSV import, and as the
 * routes that bill or schedule later):
 *  - fixed_percent   opening + Practice claims on the phase (drafts not Rejected) <= the phase fee
 *  - fixed_milestone opening billed of the fee's phases + every milestone scheduled on it <= the fee
 *  - hourly_nte      opening billed of the fee's phases <= the cap
 */
export async function checkOpeningRoom(tx: Tx, phaseId: string, phaseName: string, billed: number) {
  const fees = (await tx.query(
    `select c.id, c.billing_method, c.contracted_amount, c.cap_amount, a.amount,
       (select coalesce(sum(ph.opening_billed), 0) from phase ph join phase_fee_allocation x on x.phase_id = ph.id
         where x.fee_component_id = c.id and ph.id <> $1) as other_opening,
       (select coalesce(sum(l.current_claim), 0) from billing_line l join billing_draft d on d.id = l.billing_draft_id
         where l.phase_id = $1 and l.fee_component_id = c.id and d.approval_state <> 'Rejected') as claimed,
       (select coalesce(sum(m.amount), 0) from billing_milestone m where m.fee_component_id = c.id) as scheduled
     from phase_fee_allocation a join fee_component c on c.id = a.fee_component_id where a.phase_id = $1 order by c.created_at`, [phaseId],
  )).rows;
  for (const c of fees) {
    if (c.billing_method === 'fixed_percent') {
      const claimed = toPaise(c.claimed);
      if (claimed > 0 && billed + claimed > toPaise(c.amount)) {
        throw overFee(`Opening billed and the ${fromPaise(claimed)} already claimed in Practice come to more than the ${phaseName} fee of ${fromPaise(toPaise(c.amount))}.`);
      }
    } else if (c.billing_method === 'fixed_milestone' && c.contracted_amount != null) {
      const fee = toPaise(c.contracted_amount);
      const scheduled = toPaise(c.scheduled);
      if (scheduled > 0 && billed + toPaise(c.other_opening) + scheduled > fee) {
        throw overFee(`Opening billed and the ${fromPaise(scheduled)} of milestones already scheduled come to more than the fee of ${fromPaise(fee)}. Remove or reduce a milestone first.`);
      }
    } else if (c.billing_method === 'hourly_nte' && c.cap_amount != null) {
      const cap = toPaise(c.cap_amount);
      if (billed + toPaise(c.other_opening) > cap) throw overFee(`Opening billed on this fee's phases adds up to more than its cap of ${fromPaise(cap)}.`);
    }
  }
}

export function openingRoutes({ put }: Api) {
  /**
   * PUT /phases/:id/opening { opening_hours?, opening_billed?, as_of? }. as_of is the project's date (null clears it)
   * and may not be after the studio's today. On a fixed fee, opening billed cannot exceed the phase fee; raising it must
   * leave room for Practice claims, scheduled milestones and an NTE cap (checkOpeningRoom).
   * One audit row on the phase lists what changed; returns the phase as GET /projects/:code shows it, plus opening_as_of.
   */
  put('/phases/:id/opening', async ({ tx, actor, firmId, params, body }) => {
    const id = uuidParam(params.id, 'Phase');
    const found = (await tx.query('select project_id from phase where id = $1', [id])).rows[0];
    if (!found) throw notFound('Phase');
    assertProjectVisible(actor, found.project_id);
    // Project first, then the phase: the same lock order as the other phase edits.
    const project = (await tx.query('select id, pm_id, status, opening_as_of from project where id = $1 for update', [found.project_id])).rows[0];
    if (!mayEditOpening(actor, project)) {
      throw new ApiError(403, 'FORBIDDEN_CAPABILITY', 'Opening balances need projects.create, or being the project’s PM.', [], { capability: 'projects.create' });
    }
    if (project.status === 'Archived') throw conflict('PROJECT_CLOSED', 'Restore the project before changing it.');
    const ph = (await tx.query('select id, name, opening_actual_hours, opening_billed from phase where id = $1 for update', [id])).rows[0];

    const b = body ?? {};
    const hoursIn = b.opening_hours === undefined ? undefined : openingHours(b.opening_hours ?? 0, 'opening_hours');
    const billedIn = b.opening_billed === undefined ? undefined : moneyAmount(b.opening_billed ?? 0, 'opening_billed', 'Opening billed');
    let asOf: string | null | undefined;
    if (b.as_of !== undefined) {
      asOf = b.as_of === null || b.as_of === '' ? null : isoDate(b.as_of, 'as_of');
      if (asOf) {
        const { today } = await firmClock(tx, null);
        if (asOf > today) throw bad('as_of', 'future', 'The as-of date cannot be after today.');
      }
    }
    if (billedIn !== undefined && billedIn > 0) {
      const fee = await fixedPhaseFee(tx, id);
      if (fee != null && toPaise(billedIn) > fee) {
        throw new ApiError(400, 'VALIDATION', `Opening billed is more than the ${ph.name} fee of ${fromPaise(fee)}.`, [{ field: 'opening_billed', code: 'over_fee' }]);
      }
      // Raising it must also leave room for what is already billed or scheduled in Practice (lowering it never hurts).
      if (toPaise(billedIn) > toPaise(ph.opening_billed)) await checkOpeningRoom(tx, id, ph.name, toPaise(billedIn));
    }

    const previous: Record<string, unknown> = {};
    const next: Record<string, unknown> = {};
    if (hoursIn !== undefined && toPaise(hoursIn) !== toPaise(ph.opening_actual_hours)) {
      previous.opening_hours = hours(ph.opening_actual_hours); next.opening_hours = hours(hoursIn);
      await tx.query('update phase set opening_actual_hours = $2, updated_by = $3, updated_at = now() where id = $1', [id, hoursIn, actor.id]);
    }
    if (billedIn !== undefined && toPaise(billedIn) !== toPaise(ph.opening_billed)) {
      previous.opening_billed = money(ph.opening_billed)!.amount; next.opening_billed = fromPaise(toPaise(billedIn));
      await tx.query('update phase set opening_billed = $2, updated_by = $3, updated_at = now() where id = $1', [id, billedIn, actor.id]);
    }
    const asOfBefore = project.opening_as_of ?? null;
    if (asOf !== undefined && asOf !== asOfBefore) {
      previous.as_of = asOfBefore; next.as_of = asOf;
      await tx.query('update project set opening_as_of = $2, updated_by = $3, updated_at = now() where id = $1', [project.id, asOf, actor.id]);
    }
    const audit_event_id = Object.keys(next).length
      ? await audit(tx, actor, firmId, { recordType: 'phase', recordId: id, action: 'set_opening_balance', previous, next: { ...next, project_id: project.id } })
      : null;
    const view = phaseView((await phasesOf(tx, project.id)).find((x) => x.id === id));
    return { ...view, opening_as_of: asOf !== undefined ? asOf : asOfBefore, audit_event_id };
  });
}
