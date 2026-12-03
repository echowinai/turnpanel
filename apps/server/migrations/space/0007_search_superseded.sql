-- A message that a rewind superseded (docs/specs/jobs.md section 5b) must not match a search.
-- When a history.rewound event is stored, the job's message rows are rebuilt from the events that survive.
create trigger job_search_history_rewound after insert on job_events
  when new.kind = 'history.rewound' begin
  delete from job_search where job_id = new.job_id and kind in ('user', 'assistant');
  insert into job_search (job_id, kind, text)
    select e.job_id, substr(e.kind, 9), json_extract(e.data, '$.text')
    from job_events e
    where e.job_id = new.job_id
      and e.kind in ('message.user', 'message.assistant')
      and json_extract(e.data, '$.text') is not null
      and not exists (
        select 1
        from job_events h
        join job_events t on t.job_id = h.job_id
          and t.kind = 'turn.started'
          and json_extract(t.data, '$.messageId') = json_extract(h.data, '$.fromMessageId')
        where h.job_id = e.job_id and h.kind = 'history.rewound'
          and t.seq <= e.seq and e.seq < h.seq
      );
end;
