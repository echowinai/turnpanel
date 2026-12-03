-- A person's own display preferences (screens.md section 7, Settings > Chat), one row per preference, so they
-- follow the person to every device. A preference with no row is at its default.
create table person_preferences (
  person_id text not null references "user" ("id") on delete cascade,
  key text not null,
  value text not null,
  updated_at text not null,
  primary key (person_id, key)
);
