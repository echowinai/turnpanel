-- Consensus and replication state for the cluster (docs/specs/cluster.md). The Raft implementation
-- owns raft_log and raft_state; nothing else reads or writes them, and they are never replicated.

create table raft_log (
  idx integer not null primary key,
  term integer not null,
  kind text not null check (kind in ('write', 'config', 'noop')),
  data text not null
);

create table raft_state (
  key text not null primary key,
  value text not null
);

-- Each node's signed audit seals, replicated so every node holds evidence of every other node's
-- chain (docs/specs/audit.md section 5).
create table audit_seals (
  node_id text not null references nodes (id),
  segment text not null,
  first_seq integer not null,
  last_seq integer not null,
  last_hash text not null,
  event_count integer not null,
  from_time text not null,
  to_time text not null,
  clock_offset_ms integer not null default 0,
  signature text not null,
  primary key (node_id, segment)
);

-- The approving node's signature over a new node's directory entry (cluster.md section 2).
alter table nodes add column joined_signature text;
