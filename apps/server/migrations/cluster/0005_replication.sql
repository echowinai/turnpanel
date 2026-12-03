-- Changes this node made to the directory that the cluster has not confirmed yet (cluster.md
-- section 3). Written in the same moment as the collected changes, kept until the log applies them,
-- so a restart or a lost primary never loses a write. Never replicated (the raft_ prefix).
create table raft_outbox (
  seq integer primary key autoincrement,
  changes blob not null,
  created_at text not null
);
