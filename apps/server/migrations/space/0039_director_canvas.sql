-- Persistent generative UI Canvas owned by Director in its Director space (director.md §10, §11).
create table director_canvas (
  id text not null primary key,
  title text not null,
  subtitle text,
  icon text,
  surface text not null,
  focus integer not null default 1,
  revision integer not null default 1,
  last_interaction text,
  created_at text not null,
  updated_at text not null
);
