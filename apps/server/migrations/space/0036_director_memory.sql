-- Scheduled maintenance shares the existing queue and retry history.
alter table memory_maintenance add column schedule text;
drop index memory_maintenance_review;
create unique index memory_maintenance_review on memory_maintenance(coalesce(schedule, 'skills'), seq) where job_id is null;

-- A file edit or a restore clears eligibility for automatic archival.
alter table memory_index add column managed integer not null default 0;
