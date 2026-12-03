-- System rows never enter conversation search, including injections in older immutable logs.
create view searchable_job_messages as
select e.* from job_events e
where e.kind in ('message.user', 'message.assistant')
  and json_extract(e.data, '$.text') is not null
  and not (e.kind = 'message.user' and (
        (json_extract(e.data, '$.text') glob '[[]System: helper status]*' or
          (instr(json_extract(e.data, '$.text'), char(10)) = 0
           and instr(json_extract(e.data, '$.text'), ']') = length(json_extract(e.data, '$.text')) and (
            json_extract(e.data, '$.text') glob '[[]System: GitHub connection changed.*]' or
            json_extract(e.data, '$.text') glob '[[]System: Account switched*]' or
            json_extract(e.data, '$.text') glob '[[]System: Switched account*]' or
            json_extract(e.data, '$.text') glob '[[]System: Permission mode changed*]' or
            json_extract(e.data, '$.text') glob '[[]System: Usage resumed*]' or
            json_extract(e.data, '$.text') glob '[[]System: Space restarted*]'
          ))) or
        json_extract(e.data, '$.text') glob '[[]TurnPanel system note] *' or
        json_extract(e.data, '$.text') like '<turnpanel-system-note id="%' or
        json_extract(e.data, '$.text') like 'Your last turn was cut off because the account ran out of usage,%' or
        json_extract(e.data, '$.text') like 'TurnPanel restarted while you were working on this,%'
      ));

drop trigger job_search_message_added;
create trigger job_search_message_added after insert on job_events
  when new.kind in ('message.user', 'message.assistant') begin
  insert into job_search (job_id, kind, text)
    select job_id, substr(kind, 9), json_extract(data, '$.text') from searchable_job_messages
    where job_id = new.job_id and seq = new.seq;
end;

drop trigger job_search_history_rewound;
create trigger job_search_history_rewound after insert on job_events
  when new.kind = 'history.rewound' begin
  delete from job_search where job_id = new.job_id and kind in ('user', 'assistant');
  insert into job_search (job_id, kind, text)
    select e.job_id, substr(e.kind, 9), json_extract(e.data, '$.text')
    from searchable_job_messages e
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

-- Rebuild only the message projection, retaining title matches and rewind semantics.
delete from job_search where kind in ('user', 'assistant');
insert into job_search (job_id, kind, text)
select e.job_id, substr(e.kind, 9), json_extract(e.data, '$.text')
from searchable_job_messages e
where not exists (
  select 1 from job_events h
  join job_events t on t.job_id = h.job_id and t.kind = 'turn.started'
    and json_extract(t.data, '$.messageId') = json_extract(h.data, '$.fromMessageId')
  where h.job_id = e.job_id and h.kind = 'history.rewound'
    and t.seq <= e.seq and e.seq < h.seq
);
