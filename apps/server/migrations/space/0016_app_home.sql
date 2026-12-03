-- Each person's Home app in this space (docs/specs/apps.md section 3a, "Home app"): the app opening the space shows
-- instead of the new job page. One per person; uninstalling the app clears it.
create table app_home (
  user_id text not null primary key,
  app_id text not null references apps (id) on delete cascade,
  set_at text not null
);
create index app_home_app_idx on app_home (app_id);
