alter table director_settings add column public_reads text not null default '[]';
alter table director_settings add column public_reads_revision integer not null default 0;
