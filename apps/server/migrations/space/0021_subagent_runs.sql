-- Claude Code's earlier Agent results kept the durable id in the parent's output footer.
-- Recover it before grouping, so the first SendMessage after an upgrade can find its agent.
create temp table subagent_identities as
with recursive outputs as (
  select j.id, e.seq, replace(json_extract(e.data, '$.text'), char(13), '') as text
  from jobs j join job_events e on e.job_id = j.parent_job_id
  where j.harness = 'claude-code' and json_extract(j.origin, '$.kind') = 'harness_subagent'
    and json_extract(j.origin, '$.agentId') is null and e.kind = 'tool.output'
    and json_extract(e.data, '$.callId') = json_extract(j.origin, '$.callId')
), lines(id, seq, n, line, rest) as (
  select id, seq, 0, '', text || char(10) from outputs
  union all
  select id, seq, n + 1, substr(rest, 1, instr(rest, char(10)) - 1),
    substr(rest, instr(rest, char(10)) + 1) from lines where rest != ''
), candidates as (
  select id, substr(line, 10, instr(substr(line, 10), ' ') - 1) as agent_id,
    row_number() over (partition by id order by seq desc, n desc) as newest
  from lines where line glob 'agentId: * (use SendMessage with to: * to continue this agent)'
    or line glob 'agentId: * (internal ID - do not mention to user.)'
)
select id, agent_id from candidates where newest = 1 and agent_id != '';
update jobs set origin = json_set(origin, '$.agentId', (select agent_id from subagent_identities where id = jobs.id limit 1))
where id in (select id from subagent_identities);
drop table subagent_identities;

-- Preserve old transcripts, but expose only the latest run of each logical harness agent.
create temp table subagent_replacements as
with recursive agents as (
  select id, parent_job_id, harness, created_at,
    json_extract(origin, '$.callId') as call_id,
    json_extract(origin, '$.agentId') as agent_id
  from jobs where json_extract(origin, '$.kind') = 'harness_subagent'
), related(id, other) as (
  select id, id from agents
  union
  select r.id, b.id from related r join agents a on a.id = r.other
    join agents b on a.parent_job_id = b.parent_job_id and a.harness = b.harness
      and ((a.call_id is not null and a.call_id = b.call_id)
        or (a.agent_id is not null and a.agent_id = b.agent_id))
)
select a.id, (select b.id from related r join agents b on b.id = r.other
  where r.id = a.id order by b.created_at desc, b.id desc limit 1) as replacement
from agents a;

update jobs set status = 'superseded',
  origin = json_set(origin, '$.supersededBy', (select replacement from subagent_replacements where id = jobs.id))
where id in (select id from subagent_replacements where id != replacement);

-- Resolve old idle sub-agents from their final recorded turn, preserving genuine failures.
update jobs set status = case (
  select json_extract(data, '$.outcome') from job_events
  where job_id = jobs.id and kind = 'turn.ended' order by seq desc limit 1
) when 'done' then 'completed' when 'stopped' then 'stopped' else status end
where status = 'idle' and json_extract(origin, '$.kind') = 'harness_subagent';
drop table subagent_replacements;
