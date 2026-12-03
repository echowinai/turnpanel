-- The organization's logo (screens.md section 7): one row, the picture itself and a version that goes up with every
-- change so a cached copy is never shown after a replace or a removal. `data` is null while there is no logo.
create table workspace_logo (
  id integer not null primary key check (id = 1),
  content_type text,
  data blob,
  version integer not null,
  updated_at text not null
);
