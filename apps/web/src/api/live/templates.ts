/**
 * The studio's phase templates (Settings, Templates; offered by the create wizard).
 *   GET  /phase-templates[?include_archived=true]   firm.settings.manage or projects.create (seeds the three built-ins on first read)
 *   POST /phase-templates                            firm.settings.manage
 *   PUT  /phase-templates/:id                        any of name, billing_method, phases, archived
 *   PUT  /phase-templates/order                      { ids } every live template in its new order
 */
import { apiFetch, type ListResponse } from '../live';
import type { FeeBasis } from './setup';

export type TemplatePhase = { id?: string; position?: number; code: string; name: string; default_fee_pct: string | null };
export type PhaseTemplate = { id: string; name: string; billing_method: FeeBasis | null; position: number; archived: boolean; phases: TemplatePhase[] };
export type TemplateList = ListResponse<PhaseTemplate> & { can_manage: boolean };
export type TemplateInput = {
  name: string; billing_method: FeeBasis | null;
  phases: { code: string; name: string; default_fee_pct: number | null }[];
};

export const listTemplates = (opts: { includeArchived?: boolean } = {}) =>
  apiFetch<TemplateList>(`/phase-templates${opts.includeArchived ? '?include_archived=true' : ''}`);
export const createTemplate = (body: TemplateInput) => apiFetch<PhaseTemplate & { audit_event_id: string }>('/phase-templates', { method: 'POST', body });
export const updateTemplate = (id: string, body: Partial<TemplateInput> & { archived?: boolean }) =>
  apiFetch<PhaseTemplate & { audit_event_id: string | null }>(`/phase-templates/${encodeURIComponent(id)}`, { method: 'PUT', body });
export const reorderTemplates = (ids: string[]) => apiFetch<{ ids: string[] }>('/phase-templates/order', { method: 'PUT', body: { ids } });

/**
 * Splits a fee by the template's percents in whole rupees, the remainder on the last phase, so the parts add up
 * exactly. Null when the percents are not all set (the wizard then splits evenly).
 */
export function splitFeeByPercent(fee: number, percents: (string | number | null)[]): number[] | null {
  if (!percents.length || percents.some((p) => p == null || p === '')) return null;
  const paise = Math.round(fee * 100);
  const parts = percents.map((p) => Math.floor((paise * Number(p)) / 100 / 100) * 100);
  const head = parts.slice(0, -1).reduce((s, x) => s + x, 0);
  parts[parts.length - 1] = paise - head;
  return parts.map((x) => x / 100);
}
