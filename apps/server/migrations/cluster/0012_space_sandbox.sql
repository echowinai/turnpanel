-- What runs a regular space (space-runtime.md §9): its own VM, or on Linux TurnPanel Server a container. Fixed when
-- the space is made; every space before this ran in a VM.
alter table spaces add column sandbox text not null default 'vm' check (sandbox in ('vm', 'container'));
