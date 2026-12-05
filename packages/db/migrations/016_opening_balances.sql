-- Moving in: opening balances for projects that were already running before the studio used Practice (round 3).
-- Opening hours already live on phase.opening_actual_hours (001) and count as actual hours everywhere. This adds:
--   phase.opening_billed     fees invoiced on the phase before Practice, in rupees. Counts as already invoiced wherever
--                            entitlement, remaining fee, NTE room or the billing claim is worked out.
--   project.opening_as_of    the date the opening balances were taken ("as of"), one per project.
-- Both are plain columns on tables that already have firm_id, row-level security and grants to ams_app, so nothing
-- else is needed for isolation. Safe to run once; existing rows get 0 and null.
alter table phase add column opening_billed numeric(14,2) not null default 0;
alter table phase add constraint phase_opening_billed_nonnegative check (opening_billed >= 0);
alter table phase add constraint phase_opening_hours_nonnegative check (opening_actual_hours >= 0) not valid;
alter table project add column opening_as_of date;
