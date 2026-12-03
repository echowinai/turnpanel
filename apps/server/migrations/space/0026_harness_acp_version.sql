-- The version of a harness's ACP package installed next to it (`acp.wrapper`, harnesses.md section 1). Null for a
-- harness that has none, and for one installed before TurnPanel drove Claude Code and Codex through ACP, which the
-- Tools page then offers to update.
alter table harness_installs add column acp_version text;
