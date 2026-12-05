-- 015: the Monday "This week" digest by email (npm run digest:send in apps/api).
--
-- digest_firms(): the command runs as ams_app, which sees one firm at a time (firm_self policy). This is the only way
-- for it to learn which studios exist: ids, names and timezones of Active firms, nothing else.
--
-- digest_delivery: one row per digest sent, claimed before the send, so a re-run in the same week (a retried or
-- overlapping cron job) does not mail anyone twice. Unique per person, week and transport: messages recorded by the
-- dev 'log' transport never block real sends.

create function digest_firms() returns table (id uuid, trading_name text, timezone text)
  language sql stable security definer set search_path = public as $$
  select f.id, f.trading_name, f.timezone from firm f where f.status = 'Active' order by f.trading_name
$$;
revoke all on function digest_firms() from public;
grant execute on function digest_firms() to ams_app;

create table digest_delivery (
  id uuid primary key default gen_random_uuid(),
  person_id uuid not null references person(id),
  week_start date not null,
  transport text not null check (transport in ('log', 'ses')),
  message_id text check (message_id is null or length(message_id) <= 200),
  item_count int not null default 0 check (item_count >= 0),
  sent_at timestamptz not null default now()
);
select ams_base('digest_delivery');
create unique index digest_delivery_once on digest_delivery (firm_id, person_id, week_start, transport);

alter table digest_delivery enable row level security;
alter table digest_delivery force row level security;
create policy firm_isolation on digest_delivery
  using (firm_id = nullif(current_setting('app.firm_id', true), '')::uuid)
  with check (firm_id = nullif(current_setting('app.firm_id', true), '')::uuid);
-- A delivery is history: the application records and reads them, never removes one. The row is claimed before the
-- message goes out (so overlapping runs cannot both send), and only the provider's message id is filled in after.
grant select, insert on digest_delivery to ams_app;
grant update (message_id) on digest_delivery to ams_app;
