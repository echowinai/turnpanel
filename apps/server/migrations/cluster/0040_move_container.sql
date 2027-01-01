-- Keep the administrator's explicit conversion choice across interrupted transfers.
alter table space_moves add column convert_to_container integer not null default 0 check (convert_to_container in (0, 1));
