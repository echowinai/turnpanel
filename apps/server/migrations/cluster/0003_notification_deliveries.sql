-- Push and email sends that are waiting, sent or given up (docs/specs/notifications.md section 3).
-- A row is made when a notification is created, due when quiet hours end or, for the "needs you"
-- email, 30 minutes later, so a restart loses nothing.
create table notification_deliveries (
  notification_id text not null references notifications (id) on delete cascade,
  channel text not null check (channel in ('push', 'email')),
  due_at text not null,
  state text not null default 'pending' check (state in ('pending', 'sent', 'skipped', 'failed')),
  sent_at text,
  primary key (notification_id, channel)
);
create index notification_deliveries_due_idx on notification_deliveries (due_at) where state = 'pending';
