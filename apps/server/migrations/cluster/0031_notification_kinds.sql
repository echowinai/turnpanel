-- Notification kinds, priorities and rules (docs/specs/notifications.md section 2).
-- Every notification names the kind it is (`job.failed`, or `custom:<space>:<slug>` for one an agent declared)
-- and a priority. A request it can be answered from (an approval's options) is kept with it for the inbox.
alter table notifications add column kind text not null default '';
alter table notifications add column priority text not null default 'info'
  check (priority in ('info', 'important', 'urgent'));
alter table notifications add column request text;

-- Notifications sent before kinds existed keep their group's nearest kind.
update notifications set kind = case type
    when 'needs_you' then 'job.needs_approval'
    when 'job_finished' then 'job.finished'
    when 'automation_failed' then 'automation.failed'
    when 'access' then 'job.taken_over'
    when 'integration' then 'integration.failing'
    when 'system' then 'system.health'
    else 'custom:' || coalesce(space_id, '') || ':note'
  end,
  priority = case type
    when 'needs_you' then 'urgent'
    when 'job_finished' then 'info'
    else 'important'
  end;
create index notifications_user_space_idx on notifications (user_id, space_id, read_at);

-- The custom kinds agents declared with notify.send, so Settings can list them before the next one arrives.
create table notification_kinds (
  id text not null primary key,
  space_id text not null references spaces (id) on delete cascade,
  slug text not null,
  label text not null,
  priority text not null check (priority in ('info', 'important', 'urgent')),
  created_at text not null,
  last_used_at text not null,
  unique (space_id, slug)
);

-- A person's choices: kind (or '*') and priority (or '*'), whether it is on, and whether it also comes by
-- push and email. In the app is implied by on.
create table notification_rules (
  user_id text not null references "user" ("id") on delete cascade,
  kind text not null,
  priority text not null check (priority in ('*', 'info', 'important', 'urgent')),
  enabled integer not null check (enabled in (0, 1)),
  push integer not null check (push in (0, 1)),
  email integer not null check (email in (0, 1)),
  primary key (user_id, kind, priority)
);

-- Choices made per group become rules for every kind in that group.
with kinds (type, kind) as (values
    ('needs_you', 'job.needs_approval'), ('needs_you', 'job.question'), ('needs_you', 'job.input'),
    ('needs_you', 'job.browser_handoff'), ('needs_you', 'automation.needs_approval'),
    ('job_finished', 'job.finished'), ('job_finished', 'job.failed'), ('job_finished', 'job.usage_paused'),
    ('job_finished', 'automation.finished'),
    ('automation_failed', 'automation.failed'),
    ('access', 'job.taken_over'), ('access', 'automation.consent'), ('access', 'automation.blocked'),
    ('integration', 'integration.needs_sign_in'), ('integration', 'integration.failing'),
    ('system', 'job.account'), ('system', 'system.health'), ('system', 'system.backups'),
    ('system', 'system.update'))
insert into notification_rules (user_id, kind, priority, enabled, push, email)
select p.user_id, k.kind, '*', case when p.app + p.push + p.email > 0 then 1 else 0 end, p.push, p.email
  from notification_preferences p join kinds k on k.type = p.type;
delete from notification_preferences where type <> '*';
