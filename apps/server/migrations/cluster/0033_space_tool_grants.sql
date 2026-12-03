create table space_tool_grants (
  id text primary key,
  source_space text not null references spaces(id) on delete cascade,
  destination_space text not null references spaces(id) on delete cascade,
  policy text,
  unique(source_space, destination_space),
  check(source_space <> destination_space)
) strict;

create index space_tool_grants_destination_idx on space_tool_grants(destination_space);
