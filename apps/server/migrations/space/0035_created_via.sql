-- What Director made in this space (director.md §7, §14): it may keep working on these on its own judgement.
alter table automations add column created_via text check (created_via is null or created_via in ('director'));
alter table apps add column created_via text check (created_via is null or created_via in ('director'));
alter table services add column created_via text check (created_via is null or created_via in ('director'));
