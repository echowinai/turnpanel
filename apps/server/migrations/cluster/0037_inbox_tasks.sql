-- Person-scoped Inbox Kanban backlog for decisions, feedback, input and reviews (notifications.md §3b).
create table inbox_tasks (
  id text not null primary key,
  person_id text not null,
  title text not null,
  description text,
  kind text not null default 'task',
  status text not null default 'backlog',
  priority text not null default 'normal',
  created_by text not null default 'person',
  space_id text,
  job_id text,
  outcome_id text,
  link_route text,
  response text,
  due_at text,
  resolved_at text,
  created_at text not null,
  updated_at text not null
);

create index inbox_tasks_by_person
  on inbox_tasks(person_id, status, updated_at desc);
