-- 018: statutory approvals. A project tracks its submissions to the authorities (BBMP building plan sanction, fire NOC,
-- heritage committee, occupancy certificate...) from preparation to a decision. A planner of the project
-- (projects.plan: principal, operations, its PM or a lead) records and moves them; anyone who can see the project reads them.
-- Every status change is written to audit_event (record_type 'statutory_submission'), which is also the trail the app shows.
--
-- authority is free text (the app suggests BBMP, BDA, Fire, Heritage committee, Pollution board, Airport authority).
-- decided_on is set only for a decision (Approved or Rejected). A submission is overdue when it is still open
-- (Preparing, Submitted or Query raised) and its expected_by date has passed in the studio's time zone; that is computed,
-- never stored.
--
-- A task can wait on a submission (task.blocked_by_submission_id, same project, checked by the API and by the trigger
-- below). The task shows "Waiting for <authority> <kind>" until the submission is Approved; its own status is untouched.

create table statutory_submission (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references project(id),
  phase_id uuid references phase(id),
  authority text not null check (length(btrim(authority)) between 1 and 120),
  kind text not null check (kind in ('Building plan sanction', 'NOC', 'Occupancy certificate', 'Other')),
  reference_no text check (reference_no is null or length(reference_no) <= 120),
  submitted_on date,
  expected_by date,
  decided_on date,
  status text not null default 'Preparing'
    check (status in ('Preparing', 'Submitted', 'Query raised', 'Approved', 'Rejected', 'Withdrawn')),
  notes text check (notes is null or length(notes) <= 4000),
  owner_id uuid references person(id),
  constraint statutory_expected_after_submitted check (expected_by is null or submitted_on is null or expected_by >= submitted_on),
  constraint statutory_decided_after_submitted check (decided_on is null or submitted_on is null or decided_on >= submitted_on),
  constraint statutory_decided_only_when_decided check (decided_on is null or status in ('Approved', 'Rejected'))
);
select ams_base('statutory_submission');
create index statutory_submission_project on statutory_submission (project_id, status, expected_by);
create index statutory_submission_open on statutory_submission (firm_id, expected_by)
  where status in ('Preparing', 'Submitted', 'Query raised');

-- The phase of a submission belongs to its project.
create function statutory_submission_phase_check() returns trigger language plpgsql as $$
begin
  if new.phase_id is not null and not exists (select 1 from phase where id = new.phase_id and project_id = new.project_id) then
    raise exception 'The phase must belong to the submission''s project.' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger statutory_submission_phase_check before insert or update of phase_id, project_id on statutory_submission
  for each row execute function statutory_submission_phase_check();

-- A task can wait on a statutory submission of its own project. Deleting the submission only drops the link.
alter table task add column blocked_by_submission_id uuid references statutory_submission(id) on delete set null;
create index task_blocked_by_submission on task (blocked_by_submission_id) where blocked_by_submission_id is not null;

create function task_submission_check() returns trigger language plpgsql as $$
begin
  if new.blocked_by_submission_id is null then return new; end if;
  if not exists (select 1 from statutory_submission s where s.id = new.blocked_by_submission_id and s.project_id = new.project_id) then
    raise exception 'A task can only wait on a statutory submission of its own project.' using errcode = 'P0001';
  end if;
  return new;
end $$;
create trigger task_submission_check before insert or update of blocked_by_submission_id, project_id on task
  for each row execute function task_submission_check();

alter table statutory_submission enable row level security;
alter table statutory_submission force row level security;
create policy firm_isolation on statutory_submission
  using (firm_id = nullif(current_setting('app.firm_id', true), '')::uuid)
  with check (firm_id = nullif(current_setting('app.firm_id', true), '')::uuid);
grant select, insert, update, delete on statutory_submission to ams_app;
