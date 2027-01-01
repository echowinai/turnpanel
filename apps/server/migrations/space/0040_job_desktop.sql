-- Sharing belongs to one job and one authorized member desktop. Control
-- itself is short-lived and never restored from storage.
alter table jobs add column desktop_service_id text references services(id) on delete set null;

create trigger clear_job_desktop after update of owner_id, archived_at on jobs
when old.desktop_service_id is not null and (new.owner_id is not old.owner_id or new.archived_at is not null)
begin
  update jobs set desktop_service_id = null where id = new.id;
end;

create trigger clear_service_desktop after update of authorization on services
when old.authorization is not new.authorization
begin
  update jobs set desktop_service_id = null where desktop_service_id = new.id;
end;
