-- 017: project details (site, built-up area, client contact), client GSTIN and state, and phase templates per studio.
--
-- Project details are all optional. The API validates them (apps/api/src/modules/projects/details.routes.ts); the
-- checks here only keep a stray write from storing something the screens cannot show.
--   pin_code: an Indian PIN, six digits, never starting with 0.
--   built_up_area and its unit: both or neither; the unit is 'sq ft' or 'sq m'.
--   client.gstin: 15 characters, a two-digit state code, the PAN, the entity number, 'Z' and a check character.
--   client.state: the state or union territory name (the API keeps it in step with the GSTIN's state code).

alter table project
  add column site_address text check (site_address is null or length(site_address) between 1 and 500),
  add column city text check (city is null or length(city) between 1 and 120),
  add column pin_code text check (pin_code is null or pin_code ~ '^[1-9][0-9]{5}$'),
  add column built_up_area numeric(12,2) check (built_up_area is null or (built_up_area > 0 and built_up_area <= 9999999999.99)),
  add column built_up_area_unit text check (built_up_area_unit is null or built_up_area_unit in ('sq ft', 'sq m')),
  add column client_contact_name text check (client_contact_name is null or length(client_contact_name) between 1 and 120),
  add column client_contact_phone text check (client_contact_phone is null or length(client_contact_phone) between 6 and 20),
  add column client_contact_email text check (client_contact_email is null or length(client_contact_email) between 3 and 254),
  add constraint project_built_up_area_unit check ((built_up_area is null) = (built_up_area_unit is null));

alter table client
  add column gstin text check (gstin is null or gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'),
  add column state text check (state is null or length(state) between 1 and 60);

-- Phase templates: what the create wizard offers. Each studio gets the three built-in templates the first time its
-- templates are read (GET /phase-templates), so a new studio starts with them and can change them from there.
-- A template is archived rather than deleted: it leaves the wizard but stays in Settings, where it can be restored.
create table phase_template (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 1 and 120),
  -- The fee basis the wizard preselects for this template (null: leave the wizard's own default).
  billing_method text check (billing_method is null or billing_method in ('fixed_percent', 'percent_construction', 'hourly', 'hourly_nte')),
  -- Order in the wizard and in Settings, lowest first.
  position int not null default 0 check (position >= 0),
  archived boolean not null default false
);
select ams_base('phase_template');
-- Two live templates of a studio never share a name (case-insensitive). An archived one may.
create unique index phase_template_name on phase_template (firm_id, lower(btrim(name))) where not archived;

create table phase_template_phase (
  id uuid primary key default gen_random_uuid(),
  template_id uuid not null references phase_template(id) on delete cascade,
  position int not null check (position >= 0),
  code text not null check (length(btrim(code)) between 1 and 10),
  name text not null check (length(btrim(name)) between 1 and 120),
  -- Share of a fixed fee the wizard proposes for this phase. All of a template's phases have one (adding up to 100)
  -- or none do (the wizard then splits the fee evenly); the API enforces that.
  default_fee_pct numeric(5,2) check (default_fee_pct is null or default_fee_pct between 0 and 100)
);
select ams_base('phase_template_phase');
create unique index phase_template_phase_position on phase_template_phase (template_id, position);
create unique index phase_template_phase_code on phase_template_phase (template_id, lower(btrim(code)));

do $$
declare t text;
begin
  foreach t in array array['phase_template', 'phase_template_phase'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy firm_isolation on %I using (firm_id = nullif(current_setting('app.firm_id', true), '')::uuid) with check (firm_id = nullif(current_setting('app.firm_id', true), '')::uuid)$p$, t);
  end loop;
end $$;
grant select, insert, update, delete on phase_template, phase_template_phase to ams_app;
