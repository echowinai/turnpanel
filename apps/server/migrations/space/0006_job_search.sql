-- Full-text search over job titles and the text of user and assistant messages (docs/specs/jobs.md section 9).
-- Triggers keep it in step with jobs and job_events, so every writer (the job service, the v1 importer) is covered.
-- Event text is indexed after redaction, because job_events only ever holds redacted data.
create virtual table job_search using fts5(
  job_id unindexed,
  kind unindexed, -- title, user or assistant
  text,
  tokenize = 'unicode61 remove_diacritics 2'
);

insert into job_search (job_id, kind, text)
  select id, 'title', title from jobs where title is not null;
insert into job_search (job_id, kind, text)
  select job_id, substr(kind, 9), json_extract(data, '$.text')
  from job_events
  where kind in ('message.user', 'message.assistant') and json_extract(data, '$.text') is not null;

create trigger job_search_job_added after insert on jobs begin
  insert into job_search (job_id, kind, text) select new.id, 'title', new.title where new.title is not null;
end;

create trigger job_search_title_changed after update of title on jobs begin
  delete from job_search where job_id = old.id and kind = 'title';
  insert into job_search (job_id, kind, text) select new.id, 'title', new.title where new.title is not null;
end;

create trigger job_search_job_removed after delete on jobs begin
  delete from job_search where job_id = old.id;
end;

create trigger job_search_message_added after insert on job_events
  when new.kind in ('message.user', 'message.assistant') begin
  insert into job_search (job_id, kind, text)
    select new.job_id, substr(new.kind, 9), json_extract(new.data, '$.text')
    where json_extract(new.data, '$.text') is not null;
end;
